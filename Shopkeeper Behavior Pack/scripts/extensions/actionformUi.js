/**
 * ActionForm presentation layer for the unified addon.
 *
 * PURE PRESENTATION: every business/DP/storage write is delegated to helpers
 * supplied by origin/main via initActionFormUi(). No handler is copied from the
 * untracked ActionForm edition; screens are re-implemented on top of upstream
 * helpers (tradeStore / Storage / policyStore / fsetCore / shopFeatures).
 */

import * as mc from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import Storage from "../storage.js";
import { plainLocalizationKey } from "../serialize.js";
import { log } from "../logger.js";
import { openMailboxUi } from "./mailboxUi.js";
import { nextChildNamespace, nextFreeSlot } from "./fsetCore.js";
import { loadShulkerCache } from "../shulker.js";
import { openActionFormDeleteNode } from "./actionformAdminUi.js";

// Upstream getFreeOffset() allocates a fixed 10-slot block per trade. Keep the
// same schema so the a15f5b0 offset-ID fix is not regressed by a private allocator.
const TRADE_INGREDIENT_SLOTS = 9;
const TRADE_BLOCK_NEW = TRADE_INGREDIENT_SLOTS + 1;
const TRADE_BLOCK_LEGACY = 10;
const TRADE_SUCCESS_RATE = 100;
const ACTIONFORM_PAGE_SIZE = 8;
const PICK_TIMEOUT_TICKS = 600;

/** Upstream helpers injected once by main.js. Do not replace with local logic. */
let ctx = null;
export function initActionFormUi(context) { ctx = context; }
export function getCtx() { return ctx; }

function _guardForm(promise, tag) {
	if (!promise || typeof promise.catch !== "function") return promise;
	promise.catch(error => {
		const value = String(error?.message || "").toLowerCase();
		if (error?.name === "UserCancelledError" || value.includes("user cancelled") || value.includes("canceled form")) return;
		if (value.includes("another form") || value.includes("already open")) return;
		log.err("ui", error, { action: tag + ".show" });
	});
	return promise;
}

function actionIcon(icon) {
	if (icon === null || icon === undefined || icon === "") return "minecraft:barrier";
	const s = String(icon);
	return s; // numeric id, texture path or item id: pass through
}

function navActions(opts = {}) {
	const out = [];
	if (opts.back) out.push({ label: { translate: "shopkeeper.ui.back" }, icon: "textures/ui/arrow_left", run: opts.back });
	if (opts.prev) out.push({ label: { translate: "shopkeeper.ui.prev" }, icon: "textures/ui/arrow_left", run: opts.prev });
	if (opts.next) out.push({ label: { translate: "shopkeeper.ui.next" }, icon: "textures/ui/arrow_right", run: opts.next });
	return out;
}

/** Normalise any label/body value into a rawtext component array. */
function toRaw(value) {
	if (value === null || value === undefined) return [];
	if (typeof value === "string") return [{ text: value }];
	if (Array.isArray(value)) {
		const out = [];
		for (const v of value) out.push(...toRaw(v));
		return out;
	}
	if (typeof value === "object") {
		if (Array.isArray(value.rawtext)) {
			const out = [];
			for (const v of value.rawtext) out.push(...toRaw(v));
			return out;
		}
		if (value.text !== undefined) return [{ text: String(value.text) }];
		if (value.translate) return [value];
	}
	return [{ text: String(value) }];
}

/** Single ActionForm list renderer used by every ActionForm-mode screen. */
function showActionList(player, title, body, actions, tag = "actionList", onCancel) {
	if (!ctx.isPlayerValid(player)) return;
	const form = new ActionFormData().title(title);
	if (body) form.body(body);
	for (const a of actions) {
		const label = a.body ? { rawtext: [...toRaw(a.label), { text: "\n" }, ...toRaw(a.body)] } : a.label;
		form.button(label, actionIcon(a.icon));
	}
	mc.system.run(() => {
		_guardForm(form.show(player).then(res => {
			if (res.canceled || res.selection === undefined) {
				if (typeof onCancel === "function") onCancel();
				return;
			}
			const a = actions[res.selection];
			if (a && typeof a.run === "function") a.run();
		}), tag);
	});
}

function tradeIngredientCount(node) {
	const n = Number.isInteger(node?.ingredientSlots) && node.ingredientSlots > 0
		? node.ingredientSlots : TRADE_BLOCK_LEGACY - 1;
	return Math.min(TRADE_INGREDIENT_SLOTS, Math.max(1, n));
}

function pageWindow(items, requestedPage, pageSize = ACTIONFORM_PAGE_SIZE) {
	const arr = Array.isArray(items) ? items : [];
	const size = Math.max(1, Math.floor(pageSize));
	const maxPage = Math.max(0, Math.ceil(arr.length / size) - 1);
	const page = Math.min(maxPage, Math.max(0, Number.isInteger(requestedPage) ? requestedPage : 0));
	return { page, maxPage, items: arr.slice(page * size, page * size + size) };
}

/** Presentation-only container peek; reads via upstream shulker cache. */
function itemContents(item, storageName, slot) {
	const out = [];
	try {
		if (String(item?.typeId ?? "").includes("shulker_box")) {
			const cached = loadShulkerCache(storageName, slot);
			if (cached?.items) for (const c of cached.items) if (c) out.push(c);
		}
	} catch (_) { /* cache miss / unrelated item */ }
	try {
		const inv = item?.getComponent?.("minecraft:inventory");
		if (inv?.container) {
			for (let i = 0; i < inv.container.size; i++) {
				const it = inv.container.getItem(i);
				if (it) out.push(it);
			}
		}
	} catch (_) { /* no container component */ }
	return out;
}

function buildItemInlineRaw(item) {
	if (!item) return [{ translate: "shopkeeper.ui.empty" }];
	const out = [];
	const lore = ctx.getDisplayLore ? ctx.getDisplayLore(item, "", 0) : null;
	if (lore?.rawtext && lore.rawtext.length) out.push(...lore.rawtext.slice(0, 4));
	return out.length ? out : [{ text: String(item.typeId ?? "?") }];
}

function buildItemDetailRaw(item) {
	if (!item) return [{ translate: "shopkeeper.ui.empty" }];
	const out = [];
	out.push({ translate: "shopkeeper.ui.detail.name" }, { text: ": " }, ...ctx.getItemNameRawtext(item), { text: "\n" });
	out.push({ translate: "shopkeeper.ui.detail.id" }, { text: ": " + String(item.typeId ?? "?") + "§r\n" });
	out.push({ translate: "shopkeeper.ui.detail.amount" }, { text: ": §e" + String(item.amount ?? 1) + "§r\n" });
	try {
		const d = ctx.getDisplayDurability(item);
		if (typeof d === "number" && d >= 0) out.push({ translate: "shopkeeper.ui.detail.durability" }, { text: ": " + String(d) + "§r\n" });
	} catch (_) { /* optional component */ }
	const lore = ctx.getDisplayLore ? ctx.getDisplayLore(item, "", 0) : null;
	if (lore?.rawtext?.length) {
		out.push({ text: "\n" }, { translate: "shopkeeper.ui.detail.lore" }, { text: ":\n" }, ...lore.rawtext);
	}
	return out;
}

/* ===================== item-pick engine ===================== */
const pendingPicks = new Map();
const lastPickTick = new Map();
const craftBackMap = new WeakMap();
const folderPages = new WeakMap();

function pickKeyOf(player) { return player?.id ?? "?"; }

function pickBar(player, key) {
	mc.system.run(() => {
		try { player.onScreenDisplay.setActionBar({ rawtext: [{ translate: "shopkeeper.prefix" }, { translate: key }] }); } catch (_) {}
	});
}

function showPickPrompt(player) {
	mc.system.run(() => {
		try { ctx.sendTitle(player, "shopkeeper.ui.pick.prompt"); } catch (_) {}
	});
	pickBar(player, "shopkeeper.ui.pick.hint");
}

function cancelPick(player, reasonKey) {
	const k = pickKeyOf(player);
	if (!pendingPicks.has(k)) return;
	pendingPicks.delete(k);
	if (reasonKey) pickBar(player, reasonKey);
}

export function beginItemPick(player, pick) {
	if (!ctx.isPlayerValid(player) || !ctx.isAdminNow(player)) return;
	const k = pickKeyOf(player);
	if (pendingPicks.has(k)) {
		pendingPicks.delete(k);
		ctx.sendTitle(player, "shopkeeper.ui.pick.conflict");
	}
	lastPickTick.delete(k);
	pendingPicks.set(k, {
		...pick,
		startedTick: mc.system.currentTick,
		expiresTick: mc.system.currentTick + PICK_TIMEOUT_TICKS,
		startedSlot: player.selectedSlotIndex
	});
	showPickPrompt(player);
}

/**
 * Consume a restricted `beforeEvents.itemUse`/interact event.
 * The stack is cloned in the event; every DP/world write is deferred via
 * system.run() and routed through upstream helpers.
 */
export function handlePickEvent(ev) {
	const player = ev.source || ev.player;
	if (!player) return false;
	const k = pickKeyOf(player);
	const now = mc.system.currentTick;
	if (lastPickTick.get(k) === now) {
		if ("cancel" in ev) ev.cancel = true;
		return true;
	}
	const pick = pendingPicks.get(k);
	if (!pick) return false;
	if ("cancel" in ev) ev.cancel = true;
	lastPickTick.set(k, now);
	if (now > pick.expiresTick) { cancelPick(player, "shopkeeper.ui.pick.timeout"); return true; }
	if (player.isSneaking) { cancelPick(player, "shopkeeper.ui.pick.cancelled"); return true; }
	const stack = ev.itemStack;
	if (!stack || stack.typeId === "minecraft:air") { cancelPick(player, "shopkeeper.ui.pick.cancelled"); return true; }
	if (stack.typeId === "shopkeeper:tool") { cancelPick(player, "shopkeeper.ui.pick.cancelled"); return true; }
	if (pick.startedSlot != null && player.selectedSlotIndex !== pick.startedSlot) {
		cancelPick(player, "shopkeeper.ui.pick.cancelled");
		return true;
	}
	let cloned;
	try { cloned = stack.clone(); } catch (_) { cancelPick(player, "shopkeeper.ui.pick.noitem"); return true; }
	pendingPicks.delete(k);
	mc.system.run(() => {
		if (!ctx.isPlayerValid(player)) return;
		try {
			if (typeof pick.onDone === "function") pick.onDone(cloned);
			ctx.sendTitle(player, "shopkeeper.ui.pick.success");
		} catch (error) {
			log.err("ui", error, { action: "pick.onDone", target: pick.target || "callback" });
		}
	});
	return true;
}

function beginIngredientPick(player, rootName, tradeNode, link, slot, backToList) {
	if (slot < 1 || slot > tradeIngredientCount(tradeNode)) return;
	beginItemPick(player, {
		target: "ingredient",
		slot,
		onDone: (item) => {
			const storageName = tradeNode.storage ?? rootName;
			const offset = tradeNode.storageOffset || 0;
			// P0 fix: upstream safe writer, never raw Storage.set.
			ctx.storageWriteForUi(player, storageName, offset + slot, item);
			mc.system.run(() => { if (typeof backToList === "function") backToList(); });
		}
	});
}

function openCraft(player, rootName, tradeNode, link, back) {
	if (typeof back === "function") craftBackMap.set(player, back);
	else craftBackMap.delete(player);
	openActionFormTrade(player, rootName, tradeNode, link);
}
function craftBackOf(player) { return craftBackMap.get(player) || null; }
function runCraftBack(player) {
	const back = craftBackOf(player);
	craftBackMap.delete(player);
	if (typeof back === "function") back();
}

/* ===================== shared admin-directory helpers ===================== */
function writeSellItem(player, rootName, tradeNode, link, item) {
	const storageName = tradeNode.storage ?? rootName;
	const offset = tradeNode.storageOffset || 0;
	ctx.storageWriteForUi(player, storageName, offset, item);
	const root = ctx.loadTradeRoot(rootName);
	if (root) {
		const holder = ctx.getNode(root, link);
		const child = holder?.children?.find(c => c && c.namespace === tradeNode.namespace);
		if (child) child.display_name = ctx.getItemDisplayName(item);
		ctx.saveTradeRoot(rootName, root);
	}
	tradeNode.display_name = ctx.getItemDisplayName(item);
}

/* ===================== folder browse (ActionForm buttons) ===================== */
function resolvePage(player, rootName, link, requestedPage, parentPage) {
	const previous = folderPages.get(player)?.get(`${rootName}\0${link}`);
	return {
		page: Number.isInteger(requestedPage) ? requestedPage : (previous?.page ?? 0),
		parentPage: Number.isInteger(parentPage) ? parentPage : (previous?.parentPage ?? 0)
	};
}
function rememberPage(player, rootName, link, page, parentPage) {
	let pages = folderPages.get(player);
	if (!pages) { pages = new Map(); folderPages.set(player, pages); }
	pages.set(`${rootName}\0${link}`, { page, parentPage });
}

export function openActionFormFolder(player, name, link, requestedPage, parentPage) {
	link = typeof link === "string" ? link : "";
	if (!ctx.isPlayerValid(player)) return;
	const root = ctx.loadTradeRoot(name);
	const node = root && ctx.getNode(root, link);
	if (!node) { log.w("ui", "actionform folder: missing node", { name, link }); return; }

	if (node.type === "item") {
		openCraft(player, name, node, ctx.getParentLink(link), () => openActionFormFolder(player, name, ctx.getParentLink(link)));
		return;
	}
	if (link === "" && ctx.isItemShopRoot(root)) {
		const child = (root.children || [])[0];
		if (child?.type === "item") { openCraft(player, name, child, "", null); return; }
		if (ctx.isAdminNow(player)) { openActionFormSellPick(player, name); return; }
	}

	const requested = resolvePage(player, name, link, requestedPage, parentPage);
	let children = node.children || [];
	const isSetNode = node.type === "folderSet" || (link === "" && root?.shop_type === "folderSet");
	if (isSetNode && children.some(c => c && Number.isInteger(c.slot))) {
		// Match the chest grid order: slot-bearing children first by slot, slot-less last.
		children = children.slice().sort((a, b) => {
			const as = a && Number.isInteger(a.slot) ? a.slot : Number.MAX_SAFE_INTEGER;
			const bs = b && Number.isInteger(b.slot) ? b.slot : Number.MAX_SAFE_INTEGER;
			return as - bs;
		});
	}
	const win = pageWindow(children, requested.page, 28);
	const page = win.page;
	parentPage = requested.parentPage;
	rememberPage(player, name, link, page, parentPage);
	const dailyNamespace = ctx.getDailySpecialNamespace(name, root);
	const isAdmin = ctx.isAdminNow(player);
	const actions = [];

	if (link.length > 0) actions.push({
		label: { translate: "shopkeeper.back" }, icon: "textures/ui/arrow_left",
		run: () => {
			const parts = link.split("/"); parts.pop();
			openActionFormFolder(player, name, parts.join("/"), parentPage);
		}
	});
	if (page > 0) actions.push({
		label: { translate: "shopkeeper.page.previous" }, icon: "textures/ui/arrow_left",
		run: () => openActionFormFolder(player, name, link, page - 1, parentPage)
	});
	if (page < win.maxPage) actions.push({
		label: { translate: "shopkeeper.page.next" }, icon: "textures/ui/arrow_right",
		run: () => openActionFormFolder(player, name, link, page + 1, parentPage)
	});

	const playerInv = player.getComponent("minecraft:inventory")?.container;
	const invMap = new Map();
	if (playerInv) {
		for (let s = 0; s < (playerInv.size ?? 36); s++) {
			const it = playerInv.getItem(s);
			if (!it) continue;
			const key = JSON.stringify(ctx.normalizeItem(it));
			invMap.set(key, (invMap.get(key) || 0) + (it.amount ?? 0));
		}
	}
	const storageCache = new Map();
	const readStorage = (storageName) => {
		if (storageCache.has(storageName)) return storageCache.get(storageName);
		const value = ctx.storageReadForUi(player, storageName);
		storageCache.set(storageName, value);
		return value;
	};

	for (const child of win.items) {
		if (child.type === "category" || child.type === "folderSet") {
			const sub = typeof child.sub_name === "string" && child.sub_name.trim()
				? { rawtext: child.sub_name.split("\n").map(v => ({ text: v.trim() })).filter(v => v.text) } : undefined;
			actions.push({
				label: child.display_name ?? child.namespace,
				icon: child.type === "folderSet" ? "minecraft:ender_chest" : (child.texture ?? "minecraft:chest"),
				body: sub,
				run: () => {
					const next = link ? `${link}/${child.namespace}` : child.namespace;
					openActionFormFolder(player, name, next, 0, page); // folderSet renders as ordinary folder
				}
			});
			continue;
		}
		if (child.type === "item") {
			if (!isAdmin && !ctx.isTradeOpen(root, child, player)) continue;
			const storageName = child.storage ?? name;
			const offset = child.storageOffset || 0;
			const all = readStorage(storageName);
			const sell = all?.[offset];
			if (!sell) {
				if (isAdmin) actions.push({
					label: { translate: "shopkeeper.sellitem.missing" }, icon: "minecraft:barrier",
					body: { rawtext: [{ translate: "shopkeeper.item.notfound" }, { text: "\n" }, { translate: "shopkeeper.admin.choose.sellitem" }] },
					run: () => openActionFormSellPick(player, name, child, link)
				});
				continue;
			}
			const childPath = link ? `${link}/${child.namespace}` : child.namespace;
			const reduction = ctx.effectiveReduction(player, name, root, child, childPath, dailyNamespace);
			const local = new Map(invMap);
			let enough = true;
			for (let j = 1; j <= tradeIngredientCount(child); j++) {
				const mat = all?.[offset + j];
				if (!mat) continue;
				const key = JSON.stringify(ctx.normalizeItem(mat));
				const need = ctx.discountedAmount(mat.amount ?? 1, reduction);
				const have = local.get(key) || 0;
				local.set(key, Math.max(0, have - need));
				if (need > have) enough = false;
			}
			const body = { rawtext: [
				{ translate: enough ? "shopkeeper.ui.ingredient.enough_short" : "shopkeeper.ui.ingredient.notenough_short" },
				{ text: "\n" }, ...ctx.stockDisplay(name, root, child).rawtext
			] };
			if (childPath === dailyNamespace) body.rawtext.push({ text: "\n" }, { translate: "shopkeeper.daily.special.label" });
			actions.push({
				label: ctx.getItemDisplayName(sell), icon: sell.typeId, body,
				run: () => openCraft(player, name, child, link, () => openActionFormFolder(player, name, link, page, parentPage))
			});
		}
	}

	actions.push({ label: { translate: "shopkeeper.daily.order.button" }, icon: "minecraft:chest", run: () => ctx.openDailyOrderBoard(player, name) });
	actions.push({ label: { translate: "shopkeeper.mailbox.open" }, icon: "minecraft:ender_chest", run: () => openMailboxUi(player, { back: () => openActionFormFolder(player, name, link, page, parentPage) }) });
	if (isAdmin) {
		actions.push({ label: { translate: "shopkeeper.create.folder" }, icon: "textures/ui/color_plus", run: () => ctx.createCategory(player, name, link, "category") });
		actions.push({ label: { translate: "shopkeeper.create.item" }, icon: "minecraft:chest", run: () => ctx.createNewTradeItem(player, name, link) });
		actions.push({ label: { translate: "shopkeeper.delete" }, icon: "textures/ui/trash", run: () => openActionFormDeleteNode(player, name, link) });
		actions.push({ label: { translate: "shopkeeper.properties" }, icon: "textures/ui/book_edit_default", run: () => ctx.editFolderProperties(player, name, link) });
	}
	showActionList(player, node.display_name ?? name, { rawtext: [
		{ translate: "shopkeeper.ui.page", with: [String(page + 1), String(win.maxPage + 1)] },
		{ text: "\n" }, { translate: "shopkeeper.ui.folder.itemcount", with: [String(children.length)] }
	] }, actions, "actionformFolder");
}

/** Admin picks the sell item by holding + right-click (no Chest inventory form). */
function openActionFormSellPick(player, shopId, existingChild, link) {
	beginItemPick(player, {
		target: "sell",
		onDone: (item) => {
			const data = ctx.loadTradeRoot(shopId);
			if (!data) return;
			let child = existingChild;
			if (!child && data.shop_type === "item" && data.children?.length) {
				child = data.children[0];
			}
			if (child) {
				child.type = "item";
				child.namespace = child.namespace || shopId;
				child.display_name = ctx.getItemDisplayName(item);
				child.storage = child.storage || shopId;
				if (child.storageOffset === undefined) child.storageOffset = 0;
			} else {
				const isSetContainer = data.shop_type === "folderSet" || data.type === "folderSet";
				let slot;
				if (isSetContainer) {
					slot = nextFreeSlot(data.children || []);
					if (slot === -1) { ctx.sendTitle(player, "shopkeeper.storage.full"); return; }
				}
				child = {
					type: "item", namespace: nextChildNamespace(data.children || [], "trade"),
					tradeId: ctx.newTradeId(), offerPolicyId: "default",
					display_name: ctx.getItemDisplayName(item), storage: shopId,
					storageOffset: ctx.getFreeOffset(data, shopId),
					ingredientSlots: TRADE_INGREDIENT_SLOTS
				};
				if (slot !== undefined) child.slot = slot;
				if (!data.children) data.children = [];
				data.children.push(child);
			}
			if (!child.tradeId) child.tradeId = ctx.newTradeId();
			if (!child.offerPolicyId) child.offerPolicyId = "default";
			if (!ctx.saveTradeRoot(shopId, data)) { ctx.sendTitle(player, "shopkeeper.policy.save.failed"); return; }
			ctx.bumpDataVersion();
			ctx.storageWriteForUi(player, shopId, (child.storageOffset || 0), item);
			ctx.sendTitle(player, "shopkeeper.item.added");
			mc.system.run(() => openCraft(player, shopId, child, link || "", null));
		}
	});
}

/* ===================== ingredient list & item detail ===================== */
function contentListUi(player, contents, back) {
	const actions = navActions({ back });
	contents.forEach((raw, i) => {
		const it = ctx._wrapDisplay(raw);
		actions.push({
			label: { rawtext: [{ text: `[${i + 1}] ` }, ...ctx.getItemNameRawtext(it)] },
			icon: it.typeId,
			run: () => itemDetailUi(player, { item: it, back: () => contentListUi(player, contents, back) })
		});
	});
	showActionList(player, { translate: "shopkeeper.ui.detail.inside" }, null, actions, "actionformContentList");
}

function itemDetailUi(player, opts) {
	const item = opts.item ? ctx._wrapDisplay(opts.item) : null;
	const title = { rawtext: [
		{ translate: "shopkeeper.ui.detail.title" }, { text: " · " },
		...(item ? ctx.getItemNameRawtext(item) : [{ text: "?" }])
	] };
	const actions = navActions({ back: opts.back || null });
	const contents = item ? itemContents(item, opts.storageName, opts.slot) : [];
	if (contents.length) actions.push({
		label: { translate: "shopkeeper.ui.detail.view_inside" }, icon: "minecraft:chest",
		run: () => contentListUi(player, contents, () => itemDetailUi(player, opts))
	});
	if (opts.ingredientIndex != null && ctx.isAdminNow(player)) {
		const idx = opts.ingredientIndex;
		const backToList = () => ingredientListUi(player, opts.rootName, opts.tradeNode, opts.link,
			opts.listPage ?? Math.floor((idx - 1) / ACTIONFORM_PAGE_SIZE));
		actions.push({
			label: { translate: item ? "shopkeeper.ui.ingredient.replace" : "shopkeeper.ui.ingredient.set", with: [String(idx)] },
			icon: "textures/ui/editIcon",
			run: () => beginIngredientPick(player, opts.rootName, opts.tradeNode, opts.link, idx, backToList)
		});
		if (item) actions.push({
			label: { translate: "shopkeeper.ui.ingredient.remove", with: [String(idx)] }, icon: "textures/ui/cancel",
			run: () => {
				const storageName = opts.tradeNode.storage ?? opts.rootName;
				const offset = opts.tradeNode.storageOffset || 0;
				ctx.storageWriteForUi(player, storageName, offset + idx, undefined);
				ctx.sendTitle(player, "shopkeeper.ingredient.deleted");
				mc.system.run(backToList);
			}
		});
	}
	showActionList(player, title, { rawtext: buildItemDetailRaw(item) }, actions, "actionformItemDetail");
}

function ingredientListUi(player, rootName, tradeNode, link, page = 0) {
	const storageName = tradeNode.storage ?? rootName;
	const offset = tradeNode.storageOffset || 0;
	const nSlots = tradeIngredientCount(tradeNode);
	const all = ctx.storageReadForUi(player, storageName) || [];
	const items = Array.from({ length: nSlots }, (_, i) => all[offset + 1 + i] || null);
	const filled = items.map((mat, i) => ({ mat, idx: i + 1 })).filter(x => x.mat);
	const win = pageWindow(filled, page);
	const inv = player.getComponent("minecraft:inventory")?.container;
	const avail = new Map();
	if (inv) {
		for (let i = 0; i < (inv.size ?? 36); i++) {
			const it = inv.getItem(i);
			if (!it) continue;
			const k = ctx.itemKeyOf(it);
			avail.set(k, (avail.get(k) || 0) + (it.amount ?? 0));
		}
	}
	let enough = 0, lacking = 0;
	for (const mat of items) {
		if (!mat) continue;
		const k = ctx.itemKeyOf(mat);
		const required = ctx.ingredientAmount(mat);
		const has = avail.get(k) || 0;
		avail.set(k, Math.max(0, has - required));
		if (required <= has) enough++; else lacking++;
	}
	const actions = navActions({
		back: () => openActionFormTrade(player, rootName, tradeNode, link),
		prev: win.page > 0 ? () => ingredientListUi(player, rootName, tradeNode, link, win.page - 1) : null,
		next: win.page < win.maxPage ? () => ingredientListUi(player, rootName, tradeNode, link, win.page + 1) : null
	});
	for (let i = 0; i < win.items.length; i++) {
		const { mat, idx } = win.items[i];
		actions.push({
			label: { rawtext: [
				{ text: `[${i + 1}] ` }, ...ctx.getItemNameRawtext(mat), { text: "\n" },
				...buildItemInlineRaw(ctx._wrapDisplay(mat))
			] },
			icon: mat.typeId,
			run: () => itemDetailUi(player, {
				item: ctx._wrapDisplay(mat), storageName, slot: offset + idx,
				rootName, tradeNode, link, ingredientIndex: idx, listPage: win.page,
				back: () => ingredientListUi(player, rootName, tradeNode, link, win.page)
			})
		});
	}
	if (ctx.isAdminNow(player) && filled.length < nSlots) {
		const emptyIdx = items.findIndex(m => !m) + 1;
		actions.push({
			label: { translate: "shopkeeper.ui.ingredient.add" }, icon: "textures/ui/color_plus",
			run: () => beginIngredientPick(player, rootName, tradeNode, link, emptyIdx,
				() => ingredientListUi(player, rootName, tradeNode, link, Math.floor(filled.length / ACTIONFORM_PAGE_SIZE)))
		});
	}
	showActionList(player,
		{ rawtext: [{ translate: "shopkeeper.ui.ingredient.title" }, { text: ` (${win.page + 1}/${win.maxPage + 1})` }] },
		{ translate: "shopkeeper.ui.ingredient.summary", with: [String(filled.length), String(enough), String(lacking)] },
		actions, "actionformIngredientList");
}

/* ===================== trade detail + craft ===================== */
export function openActionFormTrade(player, rootName, tradeNode, link) {
	if (!ctx.isPlayerValid(player)) return;
	const storageName = tradeNode.storage ?? rootName;
	const offset = tradeNode.storageOffset || 0;
	const nSlots = tradeIngredientCount(tradeNode);
	const all = ctx.storageReadForUi(player, storageName);
	const sellItem = all?.[offset];
	if (!sellItem) {
		if (ctx.isAdminNow(player)) openActionFormSellPick(player, rootName, tradeNode, link);
		else ctx.sendTitle(player, "shopkeeper.sellitem.missing");
		return;
	}
	const trade = ctx.activeTrade(rootName, tradeNode, link);
	if (!trade) return;
	if (!ctx.isAdminNow(player) && !ctx.checkTradeAccess(player, trade)) {
		const blockedBack = craftBackOf(player);
		const actions = navActions({ back: blockedBack ? () => runCraftBack(player) : null });
		actions.push({ label: { translate: "shopkeeper.mailbox.open" }, icon: "minecraft:ender_chest", run: () => openMailboxUi(player, { back: () => openActionFormTrade(player, rootName, tradeNode, link) }) });
		showActionList(player, { translate: "shopkeeper.mailbox.open" }, { translate: "shopkeeper.policy.blocked" }, actions, "actionformBlockedTrade");
		return;
	}

	const progress = ctx.playerShopProgress(player, rootName);
	const shopPolicy = ctx.effectiveShopPolicy(trade.root);
	const { level } = ctx.shopLevel(progress.purchases, shopPolicy);
	const tradePath = link ? `${link}/${trade.node.namespace}` : trade.node.namespace;
	const isDaily = shopPolicy.dailySpecialEnabled && ctx.getDailySpecialNamespace(rootName, trade.root) === tradePath;
	const reduction = ctx.effectiveReduction(player, rootName, trade.root, trade.node, tradePath);
	const base = Array.from({ length: nSlots }, (_, i) => all[offset + 1 + i] || null);
	const ingredients = ctx.discountedIngredients(base, reduction);
	const inv = player.getComponent("minecraft:inventory")?.container;
	const rate = Number(trade.policy.successRate ?? TRADE_SUCCESS_RATE);
	const available = new Map();
	if (inv) {
		for (let i = 0; i < (inv.size ?? 36); i++) {
			const it = inv.getItem(i);
			if (!it) continue;
			const k = ctx.itemKeyOf(it);
			available.set(k, (available.get(k) || 0) + (it.amount ?? 0));
		}
	}
	const body = [];
	body.push({ translate: "shopkeeper.level.info", with: [
		String(ctx.shopLevel(trade.root.totalSales, shopPolicy).level), String(level), String(reduction)
	] });
	body.push({ text: "\n" }, ...ctx.stockDisplay(rootName, trade.root, trade.node).rawtext);
	if (isDaily) body.push({ text: "\n" }, { translate: "shopkeeper.daily.special.label" });
	if (trade.policy.questTarget > 0) {
		const q = ctx.questStatus(progress, trade.node, trade.policy);
		body.push({ text: "\n" }, { translate: "shopkeeper.quest.info", with: [String(q.progress), String(q.target)] });
	}
	if (trade.policy.season && trade.policy.season !== "all") body.push({ text: "\n" }, { translate: `shopkeeper.season.${trade.policy.season}` });
	body.push({ text: "\n────────────────" });
	let enough = 0, lacking = 0, shown = 0;
	ingredients.forEach((mat) => {
		if (!mat) return;
		const k = ctx.itemKeyOf(mat);
		const required = ctx.ingredientAmount(mat);
		const have = available.get(k) || 0;
		const missing = Math.max(0, required - have);
		available.set(k, Math.max(0, have - required));
		if (missing === 0) enough++; else lacking++;
		shown++;
		body.push({ text: `\n${shown}. ` }, ...ctx.getItemNameRawtext(mat), { text: " — " });
		body.push(missing === 0
			? { translate: "shopkeeper.ui.ingredient.enough" }
			: { translate: "shopkeeper.ui.ingredient.missing", with: [String(missing)] });
	});
	body.push({ text: "\n" }, { translate: "shopkeeper.ui.ingredient.summary", with: [String(enough + lacking), String(enough), String(lacking)] });
	body.push({ text: "\n\n────────────────" }, ...buildItemDetailRaw(ctx._wrapDisplay(sellItem)));

	const back = craftBackOf(player);
	const backToTrade = () => openActionFormTrade(player, rootName, tradeNode, link);
	const actions = navActions({ back: back ? () => runCraftBack(player) : null });
	actions.push({ label: { translate: "shopkeeper.ui.ingredient.list" }, icon: "minecraft:book", run: () => ingredientListUi(player, rootName, tradeNode, link, 0) });
	actions.push({ label: { translate: "shopkeeper.craft" }, icon: "minecraft:crafting_table",
		run: () => ctx.craftOnce(player, storageName, sellItem, ingredients, inv, rootName, tradeNode, link, rate, JSON.stringify(trade.policy)) });
	actions.push({ label: { translate: "shopkeeper.craft.multiple" }, icon: "minecraft:crafting_table",
		run: () => ctx.craftMultiple(player, storageName, sellItem, ingredients, inv, rootName, tradeNode, link, rate, JSON.stringify(trade.policy)) });
	actions.push({ label: { translate: "shopkeeper.mailbox.open" }, icon: "minecraft:ender_chest", run: () => openMailboxUi(player, { back: backToTrade }) });
	actions.push({ label: { translate: "shopkeeper.daily.order.button" }, icon: "minecraft:chest", run: () => ctx.openDailyOrderBoard(player, rootName) });
	if (ctx.isAdminNow(player)) {
		actions.push({ label: { translate: "shopkeeper.ui.sellitem.change" }, icon: "textures/ui/editIcon",
			run: () => beginItemPick(player, { target: "sell", onDone: (item) => {
				writeSellItem(player, rootName, tradeNode, link, item);
				mc.system.run(backToTrade);
			} }) });
		actions.push({ label: { translate: "shopkeeper.settings" }, icon: "textures/ui/settings_glyph_color_2x", run: () => ctx.setting(player, tradeNode, rootName, link) });
		actions.push({ label: { translate: "shopkeeper.delete" }, icon: "textures/ui/trash",
			run: () => deleteTradeFromCraft(player, rootName, tradeNode, link, sellItem, storageName) });
	}
	showActionList(player, ctx.getItemDisplayName(sellItem), { rawtext: body }, actions, "actionformTrade");
}

function deleteTradeFromCraft(player, rootName, tradeNode, link, sellItem, storageName) {
	const offset = tradeNode.storageOffset || 0;
	const refs = [{ storage: storageName, offset, blockSize: TRADE_BLOCK_LEGACY }];
	ctx.deleteChoiceForm(player, {
		refs,
		bodyKey: "shopkeeper.ui.delete.trade.body",
		bodyParams: [ctx.getItemDisplayName(sellItem)],
		onConfirmed: () => ctx.removeSellItemAsAdmin(player, rootName, tradeNode, link, sellItem, storageName),
		onReturn: () => {
			ctx.returnRefsToPlayer(player, refs);
			ctx.clearStorageRefs(player, refs);
			const root = ctx.loadTradeRoot(rootName);
			if (root) {
				const parent = ctx.getNode(root, link);
				if (parent?.children) {
					const idx = parent.children.findIndex(c => c && c.namespace === tradeNode.namespace);
					if (idx !== -1) { parent.children.splice(idx, 1); ctx.saveTradeRoot(rootName, root); }
				}
			}
			ctx.sendItemTitle(player, "shopkeeper.deleted", sellItem);
			const after = ctx.loadTradeRoot(rootName);
			if (!ctx.isItemShopRoot(after)) openActionFormFolder(player, rootName, ctx.getParentLink(link));
		},
		onCancel: () => mc.system.run(() => openActionFormTrade(player, rootName, tradeNode, link)),
		onDismiss: () => {}
	});
}

/** Cleanup on player leave so pending picks never leak. */
export function clearActionFormPickState(player) {
	const k = pickKeyOf(player);
	pendingPicks.delete(k);
	lastPickTick.delete(k);
	craftBackMap.delete(player);
	folderPages.delete(player);
}

mc.system.runInterval(() => {
	const now = mc.system.currentTick;
	for (const [k, tick] of lastPickTick) if (tick < now) lastPickTick.delete(k);
	if (pendingPicks.size === 0) return;
	for (const p of mc.world.getPlayers()) {
		const k = pickKeyOf(p);
		const pick = pendingPicks.get(k);
		if (!pick) continue;
		if (now > pick.expiresTick) cancelPick(p, "shopkeeper.ui.pick.timeout");
		else if (pick.startedSlot != null && p.selectedSlotIndex !== pick.startedSlot) cancelPick(p, "shopkeeper.ui.pick.cancelled");
	}
}, 10);

export {
	showActionList, navActions, pageWindow, _guardForm,
	beginIngredientPick, ingredientListUi, writeSellItem, TRADE_BLOCK_LEGACY,
	tradeIngredientCount
};
