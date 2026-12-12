import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import * as mc from "@minecraft/server";
import { ChestFormData } from "./forms.js";
import { DEFAULT_SHOP_POLICY, DEFAULT_OFFER_POLICY, parseUtcDateTime } from "./policyStore.js";
import { DECO_CMD_MAX, DECO_LORE_MAX, parseDecoFormValues } from "./fsetCore.js";

const KINDS = ["shop", "offer", "event", "deco"];
const SEASONS = ["all", "spring", "summer", "autumn", "winter"];

function notice(player, key) { player.sendMessage({ rawtext: [{ translate: key }] }); }
function policyErrorKey(error) {
	if (error?.message === "Create policy before scheduling an update") return "shopkeeper.policy.schedule.first";
	if (error?.message === "Scheduled policy update pending") return "shopkeeper.policy.schedule.pending";
	if (error?.message === "Policy revision changed") return "shopkeeper.policy.revision.changed";
	if (error?.message === "Cannot delete default policy") return "shopkeeper.policy.delete.default";
	if (error?.message === "Policy is assigned or referenced") return "shopkeeper.policy.delete.referenced";
	return "shopkeeper.policy.invalid";
}
function showPolicyForm(form, player, onResult) {
	return form.show(player)
		.then(result => result.canceled && result.cancelationReason === "UserBusy" ? undefined : onResult(result))
		.catch(error => console.warn(`[Shopkeeper policy UI] ${error}`));
}
function showChestForm(form, player, onResult, onCancel) {
	mc.system.run(() => form.show(player).then(result => {
		if (result.canceled || result.selection === undefined) return onCancel?.();
		if (result.inventorySlot !== null && result.inventorySlot !== undefined) return onCancel?.();
		onResult(result.selection);
	}).catch(error => console.warn(`[Shopkeeper policy UI] ${error}`)));
}
function newId() { return `p_${Date.now().toString(36)}_${Math.floor(Math.random() * 0x100000).toString(36)}`; }
function entryName(store, kind, id) {
	try { return `${store.get(kind, id)?.name || id} (${id})`; } catch (_) { return id; }
}
function parseShopLevels(text) {
	return text.split(",").map(part => {
		const [sales, level] = part.split(":").map(value => Number(value.trim()));
		return { sales, level };
	});
}
function parseReputation(text) {
	return text.split(",").map(part => {
		const [purchases, discount] = part.split(":").map(value => Number(value.trim()));
		return { purchases, discount };
	});
}

export function policyLibraryUi(player, store, onBack, kind = null, page = 0) {
	if (!player.hasTag("admin")) return;
	if (!kind) {
		const form = new ActionFormData().title({ translate: "shopkeeper.policy.library" });
		for (const type of KINDS) form.button({ translate: type === "deco" ? "shopkeeper.decolayout.kind" : `shopkeeper.policy.kind.${type}` });
		form.button({ translate: "shopkeeper.back" });
		showPolicyForm(form, player, result => {
			if (result.canceled) return onBack();
			if (result.selection < KINDS.length) policyLibraryUi(player, store, onBack, KINDS[result.selection]);
			else onBack();
		});
		return;
	}
	let ids;
	try { ids = store.list(kind); } catch (_) { notice(player, "shopkeeper.policy.save.failed"); return onBack(); }
	const start = Math.max(0, page) * 20;
	const visible = ids.slice(start, start + 20);
	const form = new ActionFormData().title({ translate: kind === "deco" ? "shopkeeper.decolayout.kind" : `shopkeeper.policy.kind.${kind}` });
	for (const id of visible) form.button({ text: entryName(store, kind, id) });
	form.button({ translate: "shopkeeper.policy.new" });
	if (page > 0) form.button({ translate: "shopkeeper.policy.prev" });
	if (start + 20 < ids.length) form.button({ translate: "shopkeeper.policy.next" });
	form.button({ translate: "shopkeeper.back" });
	showPolicyForm(form, player, result => {
		if (result.canceled) return policyLibraryUi(player, store, onBack);
		const choice = result.selection;
		if (choice < visible.length) return policyDetailUi(player, store, kind, visible[choice], () => policyLibraryUi(player, store, onBack, kind, page));
		let cursor = visible.length;
		if (choice === cursor++) return policyEditUi(player, store, kind, null, () => policyLibraryUi(player, store, onBack, kind, page));
		if (page > 0 && choice === cursor++) return policyLibraryUi(player, store, onBack, kind, page - 1);
		if (start + 20 < ids.length && choice === cursor++) return policyLibraryUi(player, store, onBack, kind, page + 1);
		policyLibraryUi(player, store, onBack);
	});
}

export function policySelectUi(player, store, kind, currentId, onSelect, onBack, page = 0) {
	if (!player.hasTag("admin")) return;
	const ids = store.list(kind);
	const start = page * 20;
	const visible = ids.slice(start, start + 20);
	const form = new ActionFormData().title({ translate: "shopkeeper.policy.assign" })
		.body({ rawtext: [{ translate: "shopkeeper.policy.current" }, { text: ` ${entryName(store, kind, currentId)}` }] });
	for (const id of visible) form.button({ text: entryName(store, kind, id) });
	if (page > 0) form.button({ translate: "shopkeeper.policy.prev" });
	if (start + 20 < ids.length) form.button({ translate: "shopkeeper.policy.next" });
	form.button({ translate: "shopkeeper.back" });
	showPolicyForm(form, player, result => {
		if (result.canceled) return onBack();
		if (result.selection < visible.length) {
			if (!player.hasTag("admin")) return notice(player, "shopkeeper.policy.admin.required");
			return onSelect(visible[result.selection]);
		}
		let cursor = visible.length;
		if (page > 0 && result.selection === cursor++) return policySelectUi(player, store, kind, currentId, onSelect, onBack, page - 1);
		if (start + 20 < ids.length && result.selection === cursor++) return policySelectUi(player, store, kind, currentId, onSelect, onBack, page + 1);
		onBack();
	});
}

export function decoLayoutPageUi(player, store, currentId, onSelect, onUnassign, onBack) {
	if (!player.hasTag("admin")) return;
	const form = new ActionFormData().title({ translate: "shopkeeper.decolayout.page" });
	form.button({ translate: "shopkeeper.policy.assign" });
	if (currentId) form.button({ translate: "shopkeeper.decolayout.unassign" });
	form.button({ translate: "shopkeeper.back" });
	showPolicyForm(form, player, result => {
		if (result.canceled || result.selection === undefined) return onBack();
		if (result.selection === 0) return policySelectUi(player, store, "deco", currentId, onSelect, onBack);
		if (currentId && result.selection === 1) return onUnassign();
		onBack();
	});
}

export function editAssignedPolicyUi(player, store, kind, id, onBack) {
	if (!player.hasTag("admin")) return notice(player, "shopkeeper.policy.admin.required");
	if (!store.get(kind, id)) return onBack();
	policyEditUi(player, store, kind, id, onBack);
}

export function editAssignedSuccessRateUi(player, store, id, onBack) {
	if (!player.hasTag("admin")) return notice(player, "shopkeeper.policy.admin.required");
	const current = store.get("offer", id);
	if (!current) return onBack();
	const form = new ModalFormData().title({ translate: "shopkeeper.settings.title" })
		.slider({ translate: "shopkeeper.settings.successrate.label" }, 0, 100, { defaultValue: current.data.successRate });
	showPolicyForm(form, player, result => {
		if (result.canceled) return onBack();
		if (!player.hasTag("admin")) return notice(player, "shopkeeper.policy.admin.required");
		const data = JSON.parse(JSON.stringify(current.data));
		data.successRate = Number(result.formValues?.[0]);
		try {
			store.publish("offer", id, current.name, data, Date.now(), current.revision);
		player.sendMessage({ rawtext: [{ translate: "shopkeeper.success.rate.set", with: [String(data.successRate)] }] });
			onBack();
		} catch (error) {
			notice(player, policyErrorKey(error));
		}
	});
}

function policyDetailUi(player, store, kind, id, onBack) {
	const current = store.get(kind, id);
	if (!current) return onBack();
	const form = new ActionFormData().title({ text: current.name }).body({ text: `${id} · v${current.revision}` });
	form.button({ translate: "shopkeeper.policy.edit" });
	form.button({ translate: "shopkeeper.policy.clone" });
	if (kind === "shop") form.button({ translate: "shopkeeper.policy.groups" });
	const entriesIndex = kind === "deco" ? 2 : -1;
	if (kind === "deco") form.button({ translate: "shopkeeper.deco.edit.title" });
	const cancelIndex = current.scheduledAt > Date.now() ? (kind === "shop" ? 3 : 2) : -1;
	if (cancelIndex >= 0) form.button({ translate: "shopkeeper.policy.schedule.cancel" });
	const deleteIndex = (kind === "shop" ? 3 : kind === "deco" ? 3 : 2) + (cancelIndex >= 0 ? 1 : 0);
	if (id !== "default") form.button({ translate: "shopkeeper.policy.delete" });
	form.button({ translate: "shopkeeper.back" });
	showPolicyForm(form, player, result => {
		if (result.canceled) return onBack();
		if (result.selection === 0) return policyEditUi(player, store, kind, id, onBack);
		if (result.selection === 1) return policyEditUi(player, store, kind, null, onBack, current.data);
		if (kind === "shop" && result.selection === 2) return groupListUi(player, store, id, onBack);
		if (kind === "deco" && result.selection === entriesIndex) return decoLayoutEntriesUi(player, store, id, onBack);
		if (cancelIndex >= 0 && result.selection === cancelIndex) {
			const confirm = new ActionFormData().title({ translate: "shopkeeper.policy.schedule.cancel" })
				.body({ translate: "shopkeeper.policy.schedule.cancel.confirm" })
				.button({ translate: "shopkeeper.policy.schedule.cancel" }).button({ translate: "shopkeeper.back" });
			return showPolicyForm(confirm, player, answer => {
				if (answer.canceled || answer.selection !== 0) return policyDetailUi(player, store, kind, id, onBack);
				if (!player.hasTag("admin")) return notice(player, "shopkeeper.policy.admin.required");
				try { store.cancelPending(kind, id, current.revision); notice(player, "shopkeeper.policy.schedule.canceled"); }
				catch (error) { notice(player, policyErrorKey(error)); }
				policyDetailUi(player, store, kind, id, onBack);
			});
		}
		if (id !== "default" && result.selection === deleteIndex) {
			const confirm = new ActionFormData().title({ translate: "shopkeeper.policy.delete" })
				.body({ rawtext: [{ translate: "shopkeeper.policy.delete.confirm" }, { text: `\n${current.name} (${id})` }] })
				.button({ translate: "shopkeeper.policy.delete" }).button({ translate: "shopkeeper.back" });
			return showPolicyForm(confirm, player, answer => {
				if (answer.canceled || answer.selection !== 0) return policyDetailUi(player, store, kind, id, onBack);
				if (!player.hasTag("admin")) return notice(player, "shopkeeper.policy.admin.required");
				try { store.deletePolicy(kind, id); notice(player, "shopkeeper.policy.deleted"); onBack(); }
				catch (error) { notice(player, policyErrorKey(error)); policyDetailUi(player, store, kind, id, onBack); }
			});
		}
		onBack();
	});
}

function policyEditUi(player, store, kind, id, onBack, cloneData = null) {
	const existing = id ? store.get(kind, id) : null;
	if (kind === "deco") return decoLayoutNameUi(player, store, existing, cloneData, onBack);
	const data = JSON.parse(JSON.stringify(cloneData || existing?.data || (kind === "shop" ? DEFAULT_SHOP_POLICY : kind === "offer" ? DEFAULT_OFFER_POLICY :
		{ start: "2026-01-01T00:00:00Z", end: "2026-01-02T00:00:00Z", repeat: "once", priority: 0, discount: 0 })));
	const form = new ModalFormData().title({ translate: "shopkeeper.policy.edit" })
		.textField({ translate: "shopkeeper.policy.name" }, "", { defaultValue: existing?.name || "" });
	if (kind !== "deco") form.textField({ translate: "shopkeeper.policy.apply.at" }, "YYYY-MM-DDTHH:mm:ssZ", { defaultValue: "" });
	if (kind === "shop") {
		form.textField({ translate: "shopkeeper.policy.shop.levels" }, "0:1,5:2,20:3,50:4", { defaultValue: data.shopLevels.map(row => `${row.sales}:${row.level}`).join(",") })
			.textField({ translate: "shopkeeper.policy.shop.reputation" }, "0:0,5:5,20:10,50:15", { defaultValue: data.reputation.map(row => `${row.purchases}:${row.discount}`).join(",") })
			.textField({ translate: "shopkeeper.policy.shop.maxdiscount" }, "25", { defaultValue: String(data.maxDiscount) })
			.textField({ translate: "shopkeeper.policy.shop.maxsurcharge" }, "100", { defaultValue: String(data.maxSurcharge) })
			.textField({ translate: "shopkeeper.policy.shop.specialdiscount" }, "10", { defaultValue: String(data.dailySpecialDiscount) })
			.toggle({ translate: "shopkeeper.policy.shop.specialenabled" }, { defaultValue: data.dailySpecialEnabled })
			.toggle({ translate: "shopkeeper.policy.shop.orderenabled" }, { defaultValue: data.dailyOrderEnabled });
	} else if (kind === "offer") {
		form.textField({ translate: "shopkeeper.settings.successrate.label" }, "100", { defaultValue: String(data.successRate) })
			.textField({ translate: "shopkeeper.policy.offer.stock" }, "0", { defaultValue: String(data.stockMax) })
			.textField({ translate: "shopkeeper.policy.offer.restock" }, "1440", { defaultValue: String(data.restockMinutes) })
			.textField({ translate: "shopkeeper.policy.offer.quest" }, "0", { defaultValue: String(data.questTarget) })
			.dropdown({ translate: "shopkeeper.policy.offer.questmode" }, [
				{ translate: "shopkeeper.policy.offer.questmode.repeat" }, { translate: "shopkeeper.policy.offer.questmode.daily" },
				{ translate: "shopkeeper.policy.offer.questmode.once" }
			], { defaultValueIndex: Math.max(0, ["repeat", "daily", "once"].indexOf(data.questMode || "repeat")) })
			.textField({ translate: "shopkeeper.policy.offer.reward" }, "1", { defaultValue: String(data.questRewardStacks) })
			.textField({ translate: "shopkeeper.policy.offer.level" }, "1", { defaultValue: String(data.requiredLevel) })
			.dropdown({ translate: "shopkeeper.settings.season.label" }, SEASONS.map(season => ({ translate: `shopkeeper.season.${season}` })), { defaultValueIndex: Math.max(0, SEASONS.indexOf(data.season)) })
			.toggle({ translate: "shopkeeper.policy.offer.special" }, { defaultValue: data.dailySpecialEligible })
			.toggle({ translate: "shopkeeper.daily.order.admin.enabled" }, { defaultValue: data.dailyOrderEnabled })
			.textField({ translate: "shopkeeper.daily.order.admin.quantity" }, "1", { defaultValue: String(data.dailyOrderTarget) })
			.textField({ translate: "shopkeeper.policy.offer.calendar" }, "event_a,event_b", { defaultValue: (data.calendarIds || (data.calendarId ? [data.calendarId] : [])).join(",") });
	} else if (kind === "event") {
		form.dropdown({ translate: "shopkeeper.policy.event.repeat" }, [{ translate: "shopkeeper.policy.event.once" }, { translate: "shopkeeper.policy.event.annual" }], { defaultValueIndex: data.repeat === "annual" ? 1 : 0 })
			.textField({ translate: "shopkeeper.policy.event.start" }, "", { defaultValue: data.start })
			.textField({ translate: "shopkeeper.policy.event.end" }, "", { defaultValue: data.end })
			.textField({ translate: "shopkeeper.policy.event.priority" }, "0", { defaultValue: String(data.priority) })
			.textField({ translate: "shopkeeper.policy.event.discount" }, "0", { defaultValue: String(data.discount) });
	}
	showPolicyForm(form, player, result => {
		if (result.canceled) return onBack();
		if (!player.hasTag("admin")) return notice(player, "shopkeeper.policy.admin.required");
		const values = result.formValues;
		const name = String(values[0]).trim();
		const scheduleText = kind === "deco" ? "" : String(values[1] || "").trim();
		const at = scheduleText ? parseUtcDateTime(scheduleText, true) : Date.now();
		try {
			if (kind === "shop") {
				data.shopLevels = parseShopLevels(String(values[2]));
				data.reputation = parseReputation(String(values[3]));
				data.maxDiscount = Number(values[4]); data.maxSurcharge = Number(values[5]);
				data.dailySpecialDiscount = Number(values[6]); data.dailySpecialEnabled = values[7] === true; data.dailyOrderEnabled = values[8] === true;
			} else if (kind === "offer") {
				data.successRate = Number(values[2]); data.stockMax = Number(values[3]); data.restockMinutes = Number(values[4]);
				data.questTarget = Number(values[5]); data.questMode = ["repeat", "daily", "once"][values[6]];
				data.questRewardStacks = Number(values[7]); data.requiredLevel = Number(values[8]);
				data.season = SEASONS[values[9]]; data.dailySpecialEligible = values[10] === true; data.dailyOrderEnabled = values[11] === true;
				data.dailyOrderTarget = Number(values[12]);
				data.calendarIds = String(values[13] || "").split(",").map(value => value.trim()).filter(Boolean);
				delete data.calendarId;
				if (data.calendarIds.some(eventId => !store.get("event", eventId))) throw new Error("Unknown calendar");
			} else if (kind === "event") {
				data.repeat = values[2] === 1 ? "annual" : "once"; data.start = String(values[3]); data.end = String(values[4]);
				data.priority = Number(values[5]); data.discount = Number(values[6]);
			}
			const policyId = id || newId();
			store.publish(kind, policyId, name, data, at, existing?.revision ?? null);
			notice(player, "shopkeeper.policy.saved");
			if (kind === "deco") return decoLayoutEntriesUi(player, store, policyId, onBack);
			onBack();
		} catch (error) {
			notice(player, policyErrorKey(error));
			policyEditUi(player, store, kind, id, onBack, cloneData);
		}
	});
}

function decoLayoutNameUi(player, store, existing, cloneData, onBack, name = existing?.name || (cloneData ? "Copy" : "")) {
	if (!player.hasTag("admin")) return notice(player, "shopkeeper.policy.admin.required");
	const form = new ModalFormData().title({ translate: "shopkeeper.decolayout.name" })
		.textField({ translate: "shopkeeper.policy.name" }, "", { defaultValue: name });
	showPolicyForm(form, player, result => {
		if (result.canceled) return onBack();
		if (!player.hasTag("admin")) return notice(player, "shopkeeper.policy.admin.required");
		const nextName = String(result.formValues?.[0] ?? "").trim();
		if (!nextName) { notice(player, "shopkeeper.policy.invalid"); return decoLayoutNameUi(player, store, existing, cloneData, onBack, name); }
		const id = existing?.id || newId();
		const data = cloneData || existing?.data || { decorations: [] };
		try {
			store.publish("deco", id, nextName, data, Date.now(), existing?.revision ?? null);
			notice(player, "shopkeeper.policy.saved");
			if (!existing) return decoLayoutEntriesUi(player, store, id, onBack);
			onBack();
		} catch (error) {
			notice(player, policyErrorKey(error));
			decoLayoutNameUi(player, store, existing, cloneData, onBack, nextName);
		}
	});
}

function decoLayoutEntriesUi(player, store, id, onBack) {
	if (!player.hasTag("admin")) return;
	const current = store.get("deco", id);
	if (!current) return onBack();
	const entries = [...current.data.decorations].sort((a, b) => a.slot - b.slot);
	const bySlot = new Map(entries.map(entry => [entry.slot, entry]));
	const form = new ChestFormData("54").title(`${current.name} · v${current.revision}`);
	for (let slot = 0; slot < 45; slot++) {
		const entry = bySlot.get(slot);
		if (entry) form.button(slot, entry.display_name || { translate: "shopkeeper.deco.default" }, [entry.texture, { translate: "shopkeeper.decolayout.entry.hint", with: [String(entry.lore.length), String(entry.commands.length)] }], entry.texture || "minecraft:item_frame", 1, entry.durability, entry.glint);
		else form.button(slot, { translate: "shopkeeper.decolayout.add.hint" }, [], "textures/ui/color_plus");
	}
	form.button(47, { translate: "shopkeeper.back" }, [], "textures/ui/arrow_left");
	form.button(49, { translate: "shopkeeper.decolayout.rename" }, [], "minecraft:name_tag");
	form.button(53, { translate: "shopkeeper.policy.delete" }, [], "textures/ui/trash");
	showChestForm(form, player, selection => {
		if (selection === 47) return onBack();
		if (selection === 49) return decoLayoutNameUi(player, store, current, null, () => decoLayoutEntriesUi(player, store, id, onBack));
		if (selection === 53) return decoLayoutDeleteUi(player, store, id, onBack);
		if (selection >= 0 && selection < 45) {
			const entry = bySlot.get(selection);
			return entry
				? decoLayoutEntryForm(player, store, id, selection, onBack, entry)
				: decoLayoutEntryForm(player, store, id, selection, onBack);
		}
		decoLayoutEntriesUi(player, store, id, onBack);
	});
}

function decoLayoutDeleteUi(player, store, id, onBack) {
	const current = store.get("deco", id);
	if (!current) return onBack();
	const entries = [...current.data.decorations].sort((a, b) => a.slot - b.slot);
	if (!entries.length) { notice(player, "shopkeeper.policy.invalid"); return decoLayoutEntriesUi(player, store, id, onBack); }
	const form = new ActionFormData().title({ translate: "shopkeeper.policy.delete" });
	for (const entry of entries) form.button(`${entry.slot + 1}: ${entry.display_name || entry.texture}`);
	form.button({ translate: "shopkeeper.back" });
	showPolicyForm(form, player, result => {
		if (result.canceled) return;
		if (result.selection === entries.length) return decoLayoutEntriesUi(player, store, id, onBack);
		const entry = entries[result.selection];
		if (!entry) return decoLayoutEntriesUi(player, store, id, onBack);
		const confirm = new ActionFormData().title({ translate: "shopkeeper.policy.delete" })
			.body({ rawtext: [{ translate: "shopkeeper.policy.delete.confirm" }, { text: "\n" }, { translate: "shopkeeper.decolayout.entry.slot", with: [entry.display_name || entry.texture, String(entry.slot + 1)] }] })
			.button({ translate: "shopkeeper.policy.delete" })
			.button({ translate: "shopkeeper.back" });
		showPolicyForm(confirm, player, answer => {
			if (answer.canceled) return;
			if (answer.selection !== 0) return decoLayoutDeleteUi(player, store, id, onBack);
			if (!player.hasTag("admin")) return notice(player, "shopkeeper.policy.admin.required");
			const current = store.get("deco", id);
			if (!current) return onBack();
			try {
				store.publish("deco", id, current.name, { decorations: current.data.decorations.filter(item => item.entryId !== entry.entryId) }, Date.now(), current.revision);
				decoLayoutEntriesUi(player, store, id, onBack);
			} catch (error) {
				notice(player, policyErrorKey(error));
				decoLayoutEntriesUi(player, store, id, onBack);
			}
		});
	});
}

function decoLayoutEntryForm(player, store, id, slot, onBack, existing = null, draft = null) {
	const value = draft || (existing ? { ...existing, lore: [...existing.lore], commands: [...existing.commands] } : {
		slot, display_name: "", texture: "minecraft:item_frame", glint: false, durability: 0, lore: [], commands: []
	});
	const loreCount = Math.min(DECO_LORE_MAX, value.lore.length);
	const cmdCount = Math.min(DECO_CMD_MAX, value.commands.length);
	const form = new ModalFormData().title({ translate: existing ? "shopkeeper.deco.edit.title" : "shopkeeper.deco.create.title" })
		.textField({ translate: "shopkeeper.deco.name.label" }, "", { defaultValue: value.display_name })
		.textField({ translate: "shopkeeper.deco.texture.label" }, "", { defaultValue: value.texture })
		.toggle({ translate: "shopkeeper.deco.glint.label" }, { defaultValue: !!value.glint })
		.slider({ translate: "shopkeeper.deco.durability.label" }, 0, 100, { defaultValue: Number(value.durability) || 0 });
	for (let i = 0; i < loreCount; i++) form.textField({ translate: "shopkeeper.deco.lore.index", with: [String(i + 1)] }, "", { defaultValue: value.lore[i] ?? "" });
	form.toggle({ translate: "shopkeeper.deco.lore.add" }, { defaultValue: false });
	if (loreCount >= 1) form.toggle({ translate: "shopkeeper.deco.lore.remove" }, { defaultValue: false });
	for (let i = 0; i < cmdCount; i++) form.textField({ translate: "shopkeeper.deco.command.index", with: [String(i + 1)] }, "", { defaultValue: value.commands[i] ?? "" });
	form.toggle({ translate: "shopkeeper.deco.cmd.add" }, { defaultValue: false });
	if (cmdCount >= 1) form.toggle({ translate: "shopkeeper.deco.cmd.remove" }, { defaultValue: false });
	const slotIndex = 4 + loreCount + 1 + (loreCount >= 1 ? 1 : 0) + cmdCount + 1 + (cmdCount >= 1 ? 1 : 0);
	form.dropdown({ translate: "shopkeeper.decolayout.slot" }, Array.from({ length: 45 }, (_, i) => String(i + 1)), { defaultValueIndex: value.slot });
	showPolicyForm(form, player, result => {
		if (result.canceled) return decoLayoutEntriesUi(player, store, id, onBack);
		if (!player.hasTag("admin")) return notice(player, "shopkeeper.policy.admin.required");
		const parsed = parseDecoFormValues(loreCount, cmdCount, result.formValues);
		const targetSlot = Number(result.formValues?.[slotIndex] ?? value.slot);
		const next = { display_name: parsed.name, texture: parsed.texture, glint: parsed.glint, durability: parsed.durability, slot: targetSlot, lore: parsed.lore, commands: parsed.cmds };
		if (parsed.action === "lore-add") next.lore.push("");
		if (parsed.action === "cmd-add") next.commands.push("");
		if (parsed.action === "lore-add" || parsed.action === "cmd-add") return decoLayoutEntryForm(player, store, id, slot, onBack, existing, next);
		if (parsed.action === "lore-remove") next.lore.pop();
		if (parsed.action === "cmd-remove") next.commands.pop();
		if (parsed.action === "lore-remove" || parsed.action === "cmd-remove") return decoLayoutEntryForm(player, store, id, slot, onBack, existing, next);
		const current = store.get("deco", id);
		if (!current) return onBack();
		const entryId = existing?.entryId || newId();
		if (current.data.decorations.some(entry => entry.entryId !== entryId && entry.slot === targetSlot)) {
			notice(player, "shopkeeper.policy.invalid");
			return decoLayoutEntryForm(player, store, id, slot, onBack, existing, next);
		}
		const entry = {
			entryId, slot: targetSlot, display_name: String(next.display_name).trim(), texture: String(next.texture).trim() || "minecraft:item_frame",
			glint: !!next.glint, durability: Math.max(0, Math.min(100, Math.floor(next.durability))),
			lore: next.lore.map(line => line.trim()).filter(Boolean), commands: next.commands.map(line => line.trim()).filter(Boolean)
		};
		const decorations = [...current.data.decorations.filter(item => item.entryId !== entryId), entry].sort((a, b) => a.slot - b.slot);
		try {
			store.publish("deco", id, current.name, { decorations }, Date.now(), current.revision);
			decoLayoutEntriesUi(player, store, id, onBack);
		} catch (error) {
			notice(player, policyErrorKey(error));
			if (error?.message === "Policy revision changed") return decoLayoutEntriesUi(player, store, id, onBack);
			decoLayoutEntryForm(player, store, id, slot, onBack, existing, next);
		}
	});
}

function groupListUi(player, store, id, onBack) {
	const current = store.get("shop", id);
	const groups = current?.data.groups || [];
	const form = new ActionFormData().title({ translate: "shopkeeper.policy.groups" });
	for (const group of groups) form.button({ text: `${group.id} · ${group.source}:${group.value}` });
	form.button({ translate: "shopkeeper.policy.new" });
	form.button({ translate: "shopkeeper.back" });
	showPolicyForm(form, player, result => {
		if (result.canceled || result.selection === groups.length + 1) return onBack();
		groupEditUi(player, store, id, result.selection < groups.length ? result.selection : -1, onBack);
	});
}

function groupEditUi(player, store, id, index, onBack) {
	const current = store.get("shop", id);
	const old = current.data.groups[index] || { id: "", source: "tag", value: "", priority: 0, deny: false, discount: 0, min: 0, max: 0 };
	const form = new ModalFormData().title({ translate: "shopkeeper.policy.groups" })
		.textField({ translate: "shopkeeper.policy.group.id" }, "", { defaultValue: old.id })
		.dropdown({ translate: "shopkeeper.policy.group.source" }, [{ translate: "shopkeeper.policy.group.source.tag" }, { translate: "shopkeeper.policy.group.source.scoreboard" }], { defaultValueIndex: old.source === "scoreboard" ? 1 : 0 })
		.textField({ translate: "shopkeeper.policy.group.value" }, "", { defaultValue: old.value })
		.textField({ translate: "shopkeeper.policy.event.priority" }, "0", { defaultValue: String(old.priority) })
		.textField({ translate: "shopkeeper.policy.group.discount" }, "0", { defaultValue: String(old.discount) })
		.toggle({ translate: "shopkeeper.policy.group.deny" }, { defaultValue: old.deny })
		.textField({ translate: "shopkeeper.policy.group.min" }, "0", { defaultValue: String(old.min) })
		.textField({ translate: "shopkeeper.policy.group.max" }, "0", { defaultValue: String(old.max) })
		.toggle({ translate: "shopkeeper.policy.group.delete" }, { defaultValue: false });
	showPolicyForm(form, player, result => {
			if (result.canceled) return groupListUi(player, store, id, onBack);
			if (!player.hasTag("admin")) return notice(player, "shopkeeper.policy.admin.required");
			const v = result.formValues;
			const data = JSON.parse(JSON.stringify(current.data));
			if (index >= 0 && v[8]) data.groups.splice(index, 1);
			else {
				const group = { id: String(v[0]).trim(), source: v[1] === 1 ? "scoreboard" : "tag", value: String(v[2]).trim(),
					priority: Number(v[3]), discount: Number(v[4]), deny: v[5] === true, min: Number(v[6]), max: Number(v[7]) };
				if (index < 0) data.groups.push(group); else data.groups[index] = group;
			}
			try { store.publish("shop", id, current.name, data, Date.now(), current.revision); notice(player, "shopkeeper.policy.saved"); groupListUi(player, store, id, onBack); }
			catch (error) { notice(player, policyErrorKey(error)); groupListUi(player, store, id, onBack); }
		});
}
