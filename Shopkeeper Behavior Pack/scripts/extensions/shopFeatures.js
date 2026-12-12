const RESTOCK_MS = 24 * 60 * 60 * 1000;

function tierAt(count, rows, key, field, fallback) {
	if (!Array.isArray(rows)) return fallback;
	let result = fallback;
	for (const row of rows) if (count >= row[key]) result = row[field];
	return result;
}

export function shopLevel(purchases, policy) {
	const count = Math.max(0, Number(purchases) || 0);
	if (policy) return {
		level: tierAt(count, policy.shopLevels, "sales", "level", 1),
		discount: tierAt(count, policy.reputation, "purchases", "discount", 0)
	};
	if (count >= 50) return { level: 4, discount: 15 };
	if (count >= 20) return { level: 3, discount: 10 };
	if (count >= 5) return { level: 2, discount: 5 };
	return { level: 1, discount: 0 };
}

export function discountedAmount(amount, discount) {
	return Math.max(1, Math.ceil(amount * (100 - discount) / 100));
}

export function policyDiscount(policy, purchases, groupDiscount, eventDiscount, dailySpecial) {
	const sum = shopLevel(purchases, policy).discount + groupDiscount + eventDiscount +
		(dailySpecial ? policy.dailySpecialDiscount : 0);
	return Math.max(-policy.maxSurcharge, Math.min(policy.maxDiscount, sum));
}

export function tradeAccessReason(shopPolicy, offerPolicy, sales, now, eventOpen, groupDenied) {
	if (!shopPolicy || !offerPolicy) return "policy";
	if (!isSeasonOpen(offerPolicy, new Date(now))) return "season";
	if (shopLevel(sales, shopPolicy).level < offerPolicy.requiredLevel) return "level";
	if (!eventOpen) return "event";
	return groupDenied ? "group" : "open";
}

export function currentSeason(now = new Date()) {
	return ["winter", "spring", "summer", "autumn"][Math.floor(((now.getUTCMonth() + 1) % 12) / 3)];
}

export function isSeasonOpen(node, now = new Date()) {
	return !node.season || node.season === "all" || node.season === currentSeason(now);
}

export function availableStock(node, now = Date.now(), policy = node) {
	const max = Number(policy.stockMax) || 0;
	if (max <= 0) return Infinity;
	const interval = Number.isInteger(policy.restockMinutes) && policy.restockMinutes > 0 ? policy.restockMinutes * 60000 : RESTOCK_MS;
	if (!Number.isInteger(node.stockRemaining) || !Number.isFinite(node.restockAt) || now >= node.restockAt) {
		node.stockRemaining = max;
		node.restockAt = now + interval;
	}
	node.stockRemaining = Math.max(0, Math.min(max, node.stockRemaining));
	return node.stockRemaining;
}

export function restockTime(node, now = Date.now(), policy = node) {
	return Number(policy.stockMax) > 0 && Number.isFinite(node.restockAt) && now < node.restockAt ? node.restockAt : null;
}

function annualDate(part, year) {
	const match = new RegExp("^([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2})$").exec(part);
	if (!match) return null;
	const [, month, day, hour, minute] = match.map(Number);
	const value = new Date(Date.UTC(year, month - 1, day, hour, minute));
	return value.getUTCFullYear() === year && value.getUTCMonth() + 1 === month && value.getUTCDate() === day &&
		value.getUTCHours() === hour && value.getUTCMinutes() === minute ? value.getTime() : null;
}

export function eventWindow(event, now = Date.now()) {
	if (!event || !Number.isFinite(now)) return null;
	if (event.repeat === "once") {
		const start = Date.parse(event.start);
		const end = Date.parse(event.end);
		return Number.isFinite(start) && end > start ? { start, end, active: now >= start && now < end, nextStart: now < start ? start : null } : null;
	}
	if (event.repeat !== "annual") return null;
	const year = new Date(now).getUTCFullYear();
	for (const candidateYear of [year - 1, year]) {
		const start = annualDate(event.start, candidateYear);
		if (start === null) continue; // February 29 skips non-leap years.
		const sameYearEnd = annualDate(event.end, candidateYear);
		const end = sameYearEnd !== null && sameYearEnd > start ? sameYearEnd : annualDate(event.end, candidateYear + 1);
		if (end !== null && end > start && now >= start && now < end) return { start, end, active: true };
	}
	for (let offset = 0; offset <= 8; offset++) {
		const start = annualDate(event.start, year + offset);
		if (start !== null && start > now) return { active: false, nextStart: start };
	}
	return { active: false, nextStart: null };
}

export function advanceQuest(previous, target, purchases) {
	if (!Number.isInteger(target) || target <= 0) return { progress: 0, rewards: 0 };
	const total = Math.max(0, Number(previous) || 0) + purchases;
	return { progress: total % target, rewards: Math.floor(total / target) };
}

export function dailySpecialNamespace(shopName, namespaces, now = new Date()) {
	const choices = [...new Set((Array.isArray(namespaces) ? namespaces : [])
		.filter(value => typeof value === "string" && /^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(value)))].sort();
	if (!choices.length) return null;

	const key = `${shopName}\0${now.toISOString().slice(0, 10)}`;
	let hash = 2166136261;
	for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619) >>> 0;
	return choices[hash % choices.length];
}

export function dailyOrderCandidate(shopName, candidates, now = new Date()) {
	if (typeof shopName !== "string" || !shopName || !(now instanceof Date) || !Number.isFinite(now.getTime())) return null;
	const valid = (Array.isArray(candidates) ? candidates : [])
		.filter(candidate => candidate && typeof candidate.id === "string" && candidate.id.trim());
	const counts = new Map();
	for (const candidate of valid) counts.set(candidate.id, (counts.get(candidate.id) ?? 0) + 1);
	const choices = valid.filter(candidate => counts.get(candidate.id) === 1)
		.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
	if (!choices.length) return null;
	const selected = dailySpecialNamespace(shopName, choices.map((_, index) => `order:${index}`), now);
	return choices[Number(selected.slice("order:".length))] ?? null;
}
