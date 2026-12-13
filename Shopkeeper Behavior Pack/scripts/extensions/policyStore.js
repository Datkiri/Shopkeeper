const PREFIX = "shopkeeper:policy:";
const KINDS = new Set(["shop", "offer", "event", "deco"]);

export const DEFAULT_SHOP_POLICY = Object.freeze({
	shopLevels: [{ sales: 0, level: 1 }, { sales: 5, level: 2 }, { sales: 20, level: 3 }, { sales: 50, level: 4 }],
	reputation: [{ purchases: 0, discount: 0 }, { purchases: 5, discount: 0 }, { purchases: 20, discount: 0 }, { purchases: 50, discount: 0 }],
	maxDiscount: 0,
	maxSurcharge: 0,
	dailySpecialDiscount: 0,
	dailySpecialEnabled: false,
	dailyOrderEnabled: false,
	groups: []
});

export const DEFAULT_OFFER_POLICY = Object.freeze({
	successRate: 100,
	stockMax: 0,
	restockMinutes: 1440,
	questTarget: 0,
	questMode: "repeat",
	questRewardStacks: 1,
	requiredLevel: 1,
	season: "all",
	dailySpecialEligible: false,
	dailyOrderEnabled: false,
	dailyOrderTarget: 1
});

function whole(value, min, max) {
	return Number.isInteger(value) && value >= min && value <= max;
}

function percent(value, min = 0, max = 100) {
	return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function orderedTiers(rows, countKey, valueKey, valueMin, valueMax) {
	if (!Array.isArray(rows) || rows.length < 1 || rows.length > 32 || rows[0]?.[countKey] !== 0) return false;
	let previous = -1;
	for (const row of rows) {
		if (!whole(row?.[countKey], 0, 1000000000) || row[countKey] <= previous || !whole(row[valueKey], valueMin, valueMax)) return false;
		previous = row[countKey];
	}
	return true;
}

export function parseUtcDateTime(value, allowMinutes = false) {
	if (typeof value !== "string") return NaN;
	const normalized = allowMinutes ? value.replace(/(T\d{2}:\d{2})Z$/, "$1:00Z") : value;
	if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(normalized)) return NaN;
	const time = Date.parse(normalized);
	const canonical = normalized.includes(".") ? normalized : normalized.slice(0, -1) + ".000Z";
	return Number.isFinite(time) && new Date(time).toISOString() === canonical ? time : NaN;
}

export function validatePolicy(kind, data) {
	if (!KINDS.has(kind) || !data || typeof data !== "object" || Array.isArray(data)) return false;
	if (kind === "shop") {
		return orderedTiers(data.shopLevels, "sales", "level", 1, 1000) &&
			orderedTiers(data.reputation, "purchases", "discount", 0, 100) &&
			percent(data.maxDiscount) && percent(data.maxSurcharge, 0, 500) &&
			percent(data.dailySpecialDiscount) && typeof data.dailySpecialEnabled === "boolean" &&
			typeof data.dailyOrderEnabled === "boolean" && Array.isArray(data.groups) && data.groups.length <= 32 &&
			new Set(data.groups.map(group => group?.id)).size === data.groups.length &&
			data.groups.every(group => group && typeof group.id === "string" && /^[a-z0-9_-]{1,32}$/.test(group.id) &&
				["tag", "scoreboard"].includes(group.source) && typeof group.value === "string" && group.value.length > 0 && group.value.length <= 80 &&
				whole(group.priority, -1000, 1000) && typeof group.deny === "boolean" && percent(group.discount, -500, 100) &&
				(group.source !== "scoreboard" || (whole(group.min, -2147483648, 2147483647) && whole(group.max, group.min, 2147483647))));
	}
	if (kind === "offer") {
		return percent(data.successRate) && whole(data.stockMax, 0, 100000) && whole(data.restockMinutes, 1, 525600) &&
			whole(data.questTarget, 0, 100000) && ["repeat", "daily", "once"].includes(data.questMode || "repeat") &&
			whole(data.questRewardStacks, 1, 16) && whole(data.requiredLevel, 1, 1000) &&
			["all", "spring", "summer", "autumn", "winter"].includes(data.season) &&
			typeof data.dailySpecialEligible === "boolean" && typeof data.dailyOrderEnabled === "boolean" && whole(data.dailyOrderTarget, 1, 100000) &&
			(data.calendarId === undefined || (typeof data.calendarId === "string" && /^[a-z0-9_-]{1,64}$/.test(data.calendarId))) &&
			(data.calendarIds === undefined || (Array.isArray(data.calendarIds) && data.calendarIds.length <= 16 &&
				new Set(data.calendarIds).size === data.calendarIds.length &&
				data.calendarIds.every(id => typeof id === "string" && /^[a-z0-9_-]{1,64}$/.test(id))));
	}
	if (kind === "deco") {
		const entries = data.decorations;
		return Array.isArray(entries) && entries.length <= 45 &&
			new Set(entries.map(entry => entry?.entryId)).size === entries.length &&
			new Set(entries.map(entry => entry?.slot)).size === entries.length &&
			entries.every(entry => entry && typeof entry.entryId === "string" && /^[a-z0-9_-]{1,64}$/.test(entry.entryId) &&
				whole(entry.slot, 0, 44) && typeof entry.display_name === "string" && entry.display_name.length <= 256 &&
				typeof entry.texture === "string" && entry.texture.length <= 256 && typeof entry.glint === "boolean" &&
				whole(entry.durability, 0, 100) && Array.isArray(entry.lore) && entry.lore.length <= 15 &&
				entry.lore.every(line => typeof line === "string" && line.length <= 256) &&
				Array.isArray(entry.commands) && entry.commands.length <= 10 &&
				entry.commands.every(command => typeof command === "string" && command.length <= 512)) &&
			JSON.stringify(data).length <= 24000;
	}
	if (!whole(data.priority, -1000, 1000) || !percent(data.discount, -500, 100)) return false;
	if (data.repeat === "once") {
		const start = parseUtcDateTime(data.start), end = parseUtcDateTime(data.end);
		return Number.isFinite(start) && Number.isFinite(end) && end > start;
	}
	if (data.repeat !== "annual") return false;
	function validAnnual(part) {
		const match = typeof part === "string" && new RegExp("^([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2})$").exec(part);
		if (!match) return false;
		const month = Number(match[1]), day = Number(match[2]), hour = Number(match[3]), minute = Number(match[4]);
		const date = new Date(Date.UTC(2024, month - 1, day, hour, minute));
		return date.getUTCMonth() + 1 === month && date.getUTCDate() === day && date.getUTCHours() === hour && date.getUTCMinutes() === minute;
	}
	return validAnnual(data.start) && validAnnual(data.end) && data.start !== data.end;
}

function key(kind, id, suffix) { return `${PREFIX}${kind}:${id}:${suffix}`; }

function assertKindAndId(kind, id) {
	if (!KINDS.has(kind) || typeof id !== "string" || !/^[a-z0-9_-]{1,64}$/.test(id)) throw new Error("Invalid policy key");
}

export function createPolicyStore(world, tradeStore = null) {
	const cache = new Map();
	function get(kind, id, now = Date.now()) {
		assertKindAndId(kind, id);
		const rawPointer = world.getDynamicProperty(key(kind, id, "pointer"));
		if (typeof rawPointer !== "string") return null;
		const pointer = JSON.parse(rawPointer);
		const rev = pointer.pending && now >= pointer.pendingAt ? pointer.pending : pointer.active;
		if (!whole(rev, 1, 1000000000)) throw new Error("Invalid policy pointer");
		const cacheKey = `${kind}:${id}:${rev}`;
		let record = cache.get(cacheKey);
		if (!record) {
			const raw = world.getDynamicProperty(key(kind, id, String(rev)));
			if (typeof raw !== "string") throw new Error("Missing policy revision");
			record = JSON.parse(raw);
			if (!validatePolicy(kind, record.data)) throw new Error("Invalid policy revision");
			cache.set(cacheKey, record);
		}
		return { ...record, id, revision: rev, scheduledAt: pointer.pendingAt || null };
	}
	function publish(kind, id, name, data, at = Date.now(), expectedRevision) {
		assertKindAndId(kind, id);
		if (typeof name !== "string" || !name.trim() || name.length > 80 || !validatePolicy(kind, data) || !Number.isFinite(at)) {
			throw new Error("Invalid policy");
		}
		const pointerKey = key(kind, id, "pointer");
		const oldRaw = world.getDynamicProperty(pointerKey);
		const old = oldRaw ? JSON.parse(oldRaw) : null;
		const now = Date.now();
		const active = old?.pending && now >= old.pendingAt ? old.pending : old?.active;
		if (old?.pending && now < old.pendingAt) throw new Error("Scheduled policy update pending");
		if (expectedRevision !== undefined && (active ?? null) !== expectedRevision) throw new Error("Policy revision changed");
		// A new policy has no active revision to serve before a future publish time.
		if (!active && at > now) throw new Error("Create policy before scheduling an update");
		let revision = Math.max(old?.active || 0, old?.pending || 0) + 1;
		while (world.getDynamicProperty(key(kind, id, String(revision))) !== undefined) revision++;
		const record = { name: name.trim(), data: JSON.parse(JSON.stringify(data)) };
		const rawRecord = JSON.stringify(record);
		world.setDynamicProperty(key(kind, id, String(revision)), rawRecord);
		if (world.getDynamicProperty(key(kind, id, String(revision))) !== rawRecord) throw new Error("Policy revision write failed");
		const pointer = !active || at <= now ? { active: revision } : { active, pending: revision, pendingAt: at };
		const rawPointer = JSON.stringify(pointer);
		world.setDynamicProperty(pointerKey, rawPointer);
		if (world.getDynamicProperty(pointerKey) !== rawPointer) throw new Error("Policy pointer write failed");
		cache.set(`${kind}:${id}:${revision}`, record);
		return { id, revision, scheduledAt: pointer.pendingAt || null };
	}
	function cancelPending(kind, id, expectedRevision) {
		assertKindAndId(kind, id);
		const pointerKey = key(kind, id, "pointer");
		const raw = world.getDynamicProperty(pointerKey);
		const pointer = raw ? JSON.parse(raw) : null;
		if (!pointer?.pending || Date.now() >= pointer.pendingAt || pointer.active !== expectedRevision) {
			throw new Error("Policy revision changed");
		}
		const next = JSON.stringify({ active: pointer.active });
		world.setDynamicProperty(pointerKey, next);
		if (world.getDynamicProperty(pointerKey) !== next) throw new Error("Policy pointer write failed");
	}
	function list(kind) {
		if (!KINDS.has(kind)) throw new Error("Invalid policy kind");
		const prefix = `${PREFIX}${kind}:`;
		return world.getDynamicPropertyIds().filter(id => id.startsWith(prefix) && id.endsWith(":pointer"))
			.map(id => id.slice(prefix.length, -":pointer".length)).sort();
	}
	function deletePolicy(kind, id) {
		assertKindAndId(kind, id);
		if (id === "default") throw new Error("Cannot delete default policy");
		const refs = kind === "shop" ? ["shopPolicyId"] : kind === "offer" ? ["offerPolicyId"] : [];
		// Quét mọi cây trade để tìm reference. Dùng tradeStore khi có (đọc được
		// cả shop đã phân đoạn); fallback đường cũ nếu caller không truyền.
		const containsReference = value => value && typeof value === "object" &&
			(Object.entries(value).some(([name, child]) => refs.includes(name) &&
				(name === "calendarIds" ? Array.isArray(child) && child.includes(id) : child === id)) ||
			Object.values(value).some(containsReference));
		const checkRaw = raw => {
			if (typeof raw !== "string") return;
			try { if (containsReference(JSON.parse(raw))) throw new Error("Policy is assigned or referenced"); }
			catch (error) { if (error.message === "Policy is assigned or referenced") throw error; }
		};
		if (kind !== "deco" && tradeStore && typeof tradeStore.listNames === "function") {
			for (const name of tradeStore.listNames(world.getDynamicPropertyIds())) {
				let raw;
				try { raw = tradeStore.readRaw(name); } catch (_) { raw = null; }
				checkRaw(raw);
			}
		} else if (kind !== "deco") {
			for (const propertyId of world.getDynamicPropertyIds()) {
				if (!propertyId.startsWith("trade:")) continue;
				checkRaw(world.getDynamicProperty(propertyId));
			}
		}
		if (kind === "event") {
			for (const offerId of list("offer")) {
				const pointer = JSON.parse(world.getDynamicProperty(key("offer", offerId, "pointer")) || "{}");
				for (const revision of new Set([pointer.active, pointer.pending])) {
					if (!whole(revision, 1, 1000000000)) continue;
					const raw = world.getDynamicProperty(key("offer", offerId, String(revision)));
					if (typeof raw !== "string") continue;
					const data = JSON.parse(raw)?.data;
					if (data?.calendarId === id || data?.calendarIds?.includes(id)) throw new Error("Policy is assigned or referenced");
				}
			}
		}
		const pointerKey = key(kind, id, "pointer");
		const rawPointer = world.getDynamicProperty(pointerKey);
		if (typeof rawPointer !== "string") return false;
		const pointer = JSON.parse(rawPointer);
		world.setDynamicProperty(pointerKey, undefined);
		if (world.getDynamicProperty(pointerKey) !== undefined) throw new Error("Policy delete failed");
		for (const revision of new Set([pointer.active, pointer.pending])) {
			if (whole(revision, 1, 1000000000)) world.setDynamicProperty(key(kind, id, String(revision)), undefined);
		}
		for (const cacheKey of cache.keys()) if (cacheKey.startsWith(`${kind}:${id}:`)) cache.delete(cacheKey);
		return true;
	}
	return { get, publish, cancelPending, list, deletePolicy };
}
