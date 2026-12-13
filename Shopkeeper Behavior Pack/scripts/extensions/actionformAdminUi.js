/**
 * ActionForm-mode admin screens for the unified addon.
 *
 * Split from actionformUi.js to keep both presentation modules readable.
 * All writes/reads still go through the upstream context supplied by main.js.
 */

import * as mc from "@minecraft/server";
import { ModalFormData } from "@minecraft/server-ui";
import Storage from "../storage.js";
import { plainLocalizationKey } from "../serialize.js";
import { openMailboxAdminUi } from "./mailboxUi.js";
import { collectSubtreeStorageRefs } from "./fsetCore.js";
import {
	showActionList, navActions, pageWindow, _guardForm, tradeIngredientCount
} from "./actionformUi.js";

/** Upstream helpers injected by main.js (same object as actionformUi). */
let ctx = null;
export function initActionFormAdminUi(context) { ctx = context; }

/** Ingredient select: list the non-empty ingredient slots and delete the picked one. */
export function openActionFormIngredientSelect(player, storageName, sellItem, inventory, rootName, tradeNode, link) {
	const offset = tradeNode.storageOffset || 0;
	const all = ctx.storageReadForUi(player, storageName);
	if (!all) return;
	const count = tradeIngredientCount(tradeNode);
	const entries = [];
	for (let slot = 1; slot <= count; slot++) {
		const item = all[offset + slot];
		if (item) entries.push({ slot, item });
	}
	if (entries.length === 0) {
		ctx.sendTitle(player, "shopkeeper.ingredient.none");
		return;
	}
	const back = () => ctx.openActionFormTrade(player, rootName, tradeNode, link);
	const actions = navActions({ back });
	for (const { slot, item } of entries) {
		const lore = ctx.getDisplayLore(item, storageName, offset + slot);
		actions.push({
			label: { rawtext: ctx.getItemNameRawtext(item) },
			icon: item.typeId,
			body: lore?.rawtext?.length ? { rawtext: lore.rawtext } : undefined,
			run: () => {
				const res = ctx.storageWriteForUi(player, storageName, offset + slot, undefined);
				if (!res || !res.ok) return;
				ctx.sendTitle(player, "shopkeeper.ingredient.deleted");
				mc.system.run(back);
			}
		});
	}
	showActionList(player, { translate: "shopkeeper.ingredient.select.title" }, null, actions, "actionformIngredientSelect");
}

/** Same-signature replacement for selectItemFromInventory(): callback(invIndex) or callback(null). */
export function openActionFormInventorySelect(player, previewItem, callback) {
	if (!ctx.isPlayerValid(player)) return;
	let settled = false;
	const finish = (value) => {
		if (settled) return;
		if (typeof callback !== "function") { settled = true; return; }
		if (!ctx.isPlayerValid(player)) return;
		settled = true;
		callback(value);
	};
	const inv = player.getComponent("minecraft:inventory")?.container;
	const entries = [];
	if (inv) {
		for (let i = 0; i < inv.size; i++) {
			const item = inv.getItem(i);
			if (item) entries.push({ slot: i, item });
		}
	}
	const title = { translate: "shopkeeper.inventory.select.title" };
	const previewRaw = previewItem ? ctx.getItemNameRawtext(previewItem) : [];
	if (entries.length === 0) {
		showActionList(player, title, { translate: "shopkeeper.item.notfound" },
			navActions({ back: () => finish(null) }), "actionformInventorySelect", () => finish(null));
		return;
	}
	const render = (requestedPage) => {
		const win = pageWindow(entries, requestedPage, 8);
		const actions = navActions({
			back: () => finish(null),
			prev: win.page > 0 ? () => render(win.page - 1) : null,
			next: win.page < win.maxPage ? () => render(win.page + 1) : null
		});
		for (const { slot, item } of win.items) {
			actions.push({
				label: { rawtext: ctx.getItemNameRawtext(item) },
				icon: item.typeId,
				run: () => finish(slot)
			});
		}
		const body = { rawtext: [
			...(previewRaw.length ? [...previewRaw, { text: "\n" }] : []),
			{ translate: "shopkeeper.ui.page", with: [String(win.page + 1), String(win.maxPage + 1)] }
		] };
		showActionList(player, title, body, actions, "actionformInventorySelect", () => finish(null));
	};
	render(0);
}

/** Delete-node confirmation (ActionForm list instead of 54-slot grid). */
export function openActionFormDeleteNode(player, rootName, parentLink) {
	if (!ctx.isAdminNow(player)) return;
	const root = ctx.loadTradeRoot(rootName);
	const parent = root && ctx.getNode(root, parentLink);
	if (!parent?.children?.length) { ctx.sendTitle(player, "shopkeeper.delete.empty"); return; }
	const actions = navActions({ back: () => ctx.openActionFormFolder(player, rootName, parentLink) });
	parent.children.forEach((child, i) => {
		actions.push({
			label: { rawtext: [{ text: `[${i + 1}] ` }, { text: String(child.display_name ?? child.namespace ?? "?") }] },
			icon: child.type === "item" ? "minecraft:chest" : "minecraft:ender_chest",
			run: () => {
				const refs = collectSubtreeStorageRefs(child, []);
				ctx.deleteChoiceForm(player, {
					refs,
					bodyKey: "shopkeeper.delete.body",
					bodyParams: [String(child.display_name ?? child.namespace ?? "?")],
					onConfirmed: () => {
						const fresh = ctx.loadTradeRoot(rootName);
						const p = fresh && ctx.getNode(fresh, parentLink);
						if (p?.children) {
							const at = p.children.findIndex(c => c && c.namespace === child.namespace);
							if (at !== -1) p.children.splice(at, 1);
							ctx.saveTradeRoot(rootName, fresh);
						}
						ctx.clearStorageRefs(player, refs);
						ctx.bumpDataVersion();
						ctx.sendTitle(player, "shopkeeper.deleted");
						mc.system.run(() => ctx.openActionFormFolder(player, rootName, parentLink));
					},
					onReturn: () => {
						ctx.returnRefsToPlayer(player, refs);
						ctx.clearStorageRefs(player, refs);
						const fresh = ctx.loadTradeRoot(rootName);
						const p = fresh && ctx.getNode(fresh, parentLink);
						if (p?.children) {
							const at = p.children.findIndex(c => c && c.namespace === child.namespace);
							if (at !== -1) p.children.splice(at, 1);
							ctx.saveTradeRoot(rootName, fresh);
						}
						ctx.bumpDataVersion();
						mc.system.run(() => ctx.openActionFormFolder(player, rootName, parentLink));
					},
					onCancel: () => mc.system.run(() => openActionFormDeleteNode(player, rootName, parentLink)),
					onDismiss: () => {}
				});
			}
		});
	});
	showActionList(player, { translate: "shopkeeper.delete.title" }, null, actions, "actionformDeleteNode");
}

/** Folder import screen; the actual trade creation is upstream storeImportedTrade(). */
export function openActionFormImportFolder(player, rootName, link, items, page = 0, back = null) {
	const win = pageWindow(items, page, 8);
	const actions = navActions({
		back: () => (typeof back === "function" ? back() : ctx.openActionFormFolder(player, rootName, link)),
		prev: win.page > 0 ? () => openActionFormImportFolder(player, rootName, link, items, win.page - 1, back) : null,
		next: win.page < win.maxPage ? () => openActionFormImportFolder(player, rootName, link, items, win.page + 1, back) : null
	});
	win.items.forEach((it) => {
		if (!it) return;
		actions.push({
			label: { rawtext: ctx.getItemNameRawtext(it) }, icon: it.typeId,
			run: () => {
				ctx.storeImportedTrade(player, rootName, link, items);
				mc.system.run(() => openActionFormImportFolder(player, rootName, link, items, win.page, back));
			}
		});
	});
	showActionList(player,
		{ rawtext: [{ translate: "shopkeeper.import.title" }, { text: ` (${win.page + 1}/${win.maxPage + 1})` }] },
		null, actions, "actionformImportFolder");
}

/** Shop manager (ActionForm buttons); admin actions delegate to upstream. */
export function openActionFormShopManager(player, page = 0, query = "", onBack = null) {
	const back = typeof onBack === "function" ? onBack : () => ctx.toolMenuUi(player);
	const shops = ctx.getAllShops().filter(s => `${s.name} ${s.displayName}`.toLowerCase().includes(String(query).toLowerCase()));
	const win = pageWindow(shops, page, 8);
	const actions = navActions({
		back,
		prev: win.page > 0 ? () => openActionFormShopManager(player, win.page - 1, query, back) : null,
		next: win.page < win.maxPage ? () => openActionFormShopManager(player, win.page + 1, query, back) : null
	});
	actions.push({ label: { translate: "shopkeeper.policy.search" }, icon: "minecraft:compass", run: () => {
		_guardForm(new ModalFormData().title({ translate: "shopkeeper.policy.search" })
			.textField({ translate: "shopkeeper.policy.search" }, "", { defaultValue: query })
			.show(player).then(res => {
				if (res.canceled) return openActionFormShopManager(player, win.page, query, back);
				openActionFormShopManager(player, 0, String(res.formValues[0] || ""), back);
			}), "actionformShopSearch");
	} });
	if (ctx.isAdminNow(player)) {
		actions.push({ label: { translate: "shopkeeper.policy.library" }, icon: "minecraft:book",
			run: () => ctx.policyLibraryUi(player, ctx.policyStore, () => openActionFormShopManager(player, win.page, query, back)) });
		actions.push({ label: { translate: "shopkeeper.mailbox.admin_title" }, icon: "minecraft:ender_chest",
			run: () => openMailboxAdminUi(player, { back: () => openActionFormShopManager(player, win.page, query, back) }) });
	}
	if (win.items.length === 0) actions.push({ label: { translate: "shopkeeper.manager.empty" }, icon: "minecraft:barrier", run: () => {} });
	win.items.forEach(shop => {
		actions.push({
			label: { rawtext: [
				{ translate: shop.shopType === "item" ? "shopkeeper.manager.type.item" : "shopkeeper.manager.type.folder" },
				{ text: ` ${shop.displayName}` }
			] },
			icon: shop.shopType === "item" ? "minecraft:emerald" : "minecraft:chest",
			run: () => ctx.showShopActions(player, shop, () => openActionFormShopManager(player, win.page, query, back))
		});
	});
	showActionList(player, { translate: "shopkeeper.manager.title" },
		{ translate: "shopkeeper.ui.page", with: [String(win.page + 1), String(win.maxPage + 1)] },
		actions, "actionformShopManager");
}

/** Storage page (admin only). Withdrawal always goes through upstream Storage.withdraw. */
export function openActionFormStoragePage(player, storageName, page, searchKey, onBack = null) {
	if (!ctx.isAdminNow(player)) { ctx.sendTitle(player, "shopkeeper.policy.admin.required"); return; }
	const back = typeof onBack === "function" ? onBack : () => openActionFormShopManager(player);
	const all = ctx.storageReadForUi(player, storageName);
	if (!all) return;
	const filtered = [];
	for (let i = 0; i < all.length; i++) {
		const item = all[i];
		if (!item) continue;
		if (!searchKey) { filtered.push({ item, slot: i }); continue; }
		const key = String(searchKey).toLowerCase();
		let lk = "";
		try { lk = String(plainLocalizationKey(item) ?? "").toLowerCase(); } catch (_) {}
		if (String(item.nameTag ?? "").toLowerCase().includes(key) ||
			String(item.typeId ?? "").toLowerCase().includes(key) || lk.includes(key)) filtered.push({ item, slot: i });
	}
	const win = pageWindow(filtered, page, 8);
	const actions = navActions({
		back,
		prev: win.page > 0 ? () => openActionFormStoragePage(player, storageName, win.page - 1, searchKey, back) : null,
		next: win.page < win.maxPage ? () => openActionFormStoragePage(player, storageName, win.page + 1, searchKey, back) : null
	});
	actions.push({ label: { translate: "shopkeeper.search" }, icon: "minecraft:compass", run: () => {
		_guardForm(new ModalFormData().title({ translate: "shopkeeper.search.title" })
			.textField({ translate: "shopkeeper.search.input.label" }, "", { defaultValue: searchKey ?? "" })
			.show(player).then(res => {
				if (res.canceled) return openActionFormStoragePage(player, storageName, win.page, searchKey, back);
				openActionFormStoragePage(player, storageName, 0, String(res.formValues[0] ?? ""), back);
			}), "actionformStorageSearch");
	} });
	for (const data of win.items) {
		const item = data.item;
		actions.push({
			label: { rawtext: ctx.getItemNameRawtext(item) }, icon: item.typeId,
			run: () => {
				// Re-check admin at execution time, then use the upstream asset lock + withdraw.
				if (!ctx.isAdminNow(player)) { ctx.sendTitle(player, "shopkeeper.policy.admin.required"); return; }
				if (!ctx.beginAssetOp(player, "storage-take")) { ctx.sendTitle(player, "shopkeeper.mailbox.stopped"); return; }
				let take;
				try {
					const inv = player.getComponent("minecraft:inventory")?.container;
					take = Storage.withdraw(player, storageName, data.slot, (itemToAdd) => {
						if (!inv) return itemToAdd;
						try { return inv.addItem(itemToAdd); } catch (_) { return itemToAdd; }
					});
				} finally {
					ctx.endAssetOp(player, "storage-take");
				}
				if (!take.ok) {
					if (take.status === "FULL") ctx.sendTitle(player, "shopkeeper.inventory.full");
					else ctx.storageStatusNotice(player, take.status, { shop: storageName, reason: take.reason });
					return;
				}
				if (take.leftover > 0) ctx.sendTitle(player, "shopkeeper.inventory.full");
				mc.system.run(() => openActionFormStoragePage(player, storageName, win.page, searchKey, back));
			}
		});
	}
	showActionList(player, { translate: "shopkeeper.storage.title", with: [String(win.page + 1)] },
		null, actions, "actionformStoragePage");
}
