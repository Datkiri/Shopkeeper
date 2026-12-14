import * as mc from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { ChestFormData } from "./extensions/forms";
import { setManualOffsetOverride, clearManualOffsetOverride, getTotalCustomItemOffset } from "./extensions/itemIdConfig.js";
import Storage from "./storage.js";
import { createTradeStore } from "./tradeStore.js";
import { Mailbox } from "./mailbox.js";
import { openMailboxUi, openMailboxAdminUi } from "./extensions/mailboxUi.js";
import { loadShulkerCache, sweepExpiredShulkerCache } from "./shulker.js";
import { plainLocalizationKey } from "./serialize.js";
import { log, isLogEnabled, LOG_ENABLED } from "./logger.js";
// fsetCore: chỉ import những gì main.js THỰC SỰ dùng. Các helper khác
// (FSET_PAGE_SIZE, fsetIsSetNode, parseDecoFormValues, ...) do folderSetUi.js
// tự import trực tiếp — không kéo vào đây để tránh import thừa gây nhiễu.
// LƯU Ý: createCategory() gọi nextChildNamespace() nên BẮT BUỘC phải có ở đây.
import { STORAGE_MAX_SLOT, fsetSlotToPage, collectSubtreeStorageRefs, nextChildNamespace, nextFreeSlot } from "./extensions/fsetCore.js";
import { folderSetUi, setFolderSetContext, fsetOpenParent } from "./extensions/folderSetUi.js";
import { shopLevel, discountedAmount, isSeasonOpen, availableStock, restockTime, eventWindow, advanceQuest, dailyOrderCandidate, policyDiscount, tradeAccessReason } from "./extensions/shopFeatures.js";
import { createPolicyStore, DEFAULT_SHOP_POLICY, DEFAULT_OFFER_POLICY } from "./extensions/policyStore.js";
import { editAssignedPolicyUi, editAssignedSuccessRateUi, policyLibraryUi, policySelectUi, decoLayoutPageUi } from "./extensions/policyAdminUi.js";
// Unified UI: mode switch + ActionForm presentation. Business logic stays here.
import { getUiMode, setUiMode, isActionFormMode, getUiModeStatus } from "./extensions/uiMode.js";
import { typeIdToDataId, typeIdToID } from "./extensions/typeIds.js";
import { custom_content, custom_content_keys, number_of_custom_items } from "./extensions/constants.js";

/** Cửa hàng trade DP — tự phân đoạn shop lớn, đọc/ghi/xoá có verify. */
const tradeStore = createTradeStore(mc.world);
const policyStore = createPolicyStore(mc.world, tradeStore);

/* =====================================================================
 * ACTIONFORM EDITION — ported verbatim from the ActionForm pack.
 * 16 ingredients / trade (block 17). Block length varies per node, so old
 * 10-slot data and new 17-slot data coexist in one 2550-slot space.
 * Items are picked with beforeEvents.itemUse (no form).
 * ===================================================================== */
const TRADE_INGREDIENT_SLOTS = 16;
const TRADE_BLOCK_NEW = TRADE_INGREDIENT_SLOTS + 1;
const TRADE_BLOCK_LEGACY = 10;
const ACTIONFORM_PAGE_SIZE = 8;
const PICK_TIMEOUT_TICKS = 600;

function tradeIngredientCount(node) {
	const n = Number.isInteger(node?.ingredientSlots) && node.ingredientSlots > 0
		? node.ingredientSlots
		: TRADE_BLOCK_LEGACY - 1;
	// Data nguon khong tin cay (import tay / parse sai) khong duoc tao block vuot 255.
	return Math.min(TRADE_INGREDIENT_SLOTS, Math.max(1, n));
}

function tradeBlockSize(node) { return tradeIngredientCount(node) + 1; }

function allocateTradeOffset(root, blockSize, storageName) {
	const used = [];
	function scan(node) {
		if (!node) return;
		if (typeof node.storageOffset === 'number' &&
			(storageName === undefined || !node.storage || node.storage === storageName)) {
			used.push([node.storageOffset, node.storageOffset + tradeBlockSize(node)]);
		}
		if (node.children) for (const c of node.children) scan(c);
	}
	scan(root);
	used.sort((a, b) => a[0] - b[0]);
	let start = 0;
	for (const [a, b] of used) {
		if (start + blockSize <= a) break;
		if (start < b) start = b;
	}
	if (start + blockSize - 1 > STORAGE_MAX_SLOT) return -1;
	return start;
}

/* ---------------------------------------------------------------------
 * Icon helpers. extensions/forms.js in this tree does not export
 * resolveIcon()/getDisplayTexture(), so both are copied verbatim from the
 * ActionForm pack (extensions/forms.js) instead of being imported.
 * ------------------------------------------------------------------- */
function getDisplayTexture(texture) {
	if (custom_content_keys.has(texture)) {
		return custom_content[texture].texture;
	}

	if (texture.includes('/') || texture.includes('.png')) {
		return texture;
	}

	const targetTexture = texture;

	const isRegistered = typeIdToDataId.has(targetTexture) || typeIdToID.has(targetTexture);

	if (!isRegistered) {
		return 'minecraft:info_update2';
	}

	return targetTexture;
}

function resolveIcon(texture, enchanted) {
	const t = getDisplayTexture(texture || "minecraft:barrier");
	const ID = typeIdToDataId.get(t) ?? typeIdToID.get(t);
	if (ID !== undefined) {
		const totalOffset = getTotalCustomItemOffset() || number_of_custom_items;
		const safeID = ID + (ID < 256 ? 0 : totalOffset);
		return String((safeID * 65536) + (enchanted ? 32768 : 0));
	}
	return t;
}

/* ---------------------------------------------------------------------
 * storage.js in this tree is frozen and has no getBlock(); the ported
 * ActionForm bodies call Storage.getBlock(player, key, offset, size).
 * Attached here, verbatim, so `this` is still the Storage singleton.
 * ------------------------------------------------------------------- */
Storage.getBlock = function getBlock(player, nameKey, offset, size) {
	const out = [];
	if (!nameKey || !Number.isInteger(offset) || offset < 0 || !Number.isInteger(size) || size <= 0) return out;
	for (let i = 0; i < size; i++) {
		const slot = offset + i;
		if (slot > 2549) { out.push(undefined); continue; }
		try { out[i] = this.getLive(player, nameKey, slot); }
		catch (_) { out[i] = undefined; }
	}
	return out;
};

function itemFingerprint(item) {
	if (!item) return null;
	let typeId = null;
	try { typeId = item.typeId ?? null; } catch (_) { return null; }
	if (!typeId) return null;
	try {
		const base = normalizeItem(item);
		return base ? JSON.stringify({ t: base.typeId, n: base.nameTag, l: base.lore, e: base.enchantments, d: base.damage }) : typeId;
	} catch (_) {
		return typeId;
	}
}

/** Memo fingerprint theo identity của chính object ItemStack (WeakMap). */
const _fingerprintMemo = new WeakMap();

function itemFingerprintOf(item) {
	if (!item || (typeof item !== "object" && typeof item !== "function")) return itemFingerprint(item);
	let cached = _fingerprintMemo.get(item);
	if (cached === undefined) {
		cached = itemFingerprint(item);
		_fingerprintMemo.set(item, cached);
	}
	return cached;
}

function buildInventoryIndex(inventory) {
	const index = new Map();
	if (!inventory || typeof inventory.size !== "number" || typeof inventory.getItem !== "function") return index;
	for (let slot = 0; slot < inventory.size; slot++) {
		const stack = inventory.getItem(slot);
		if (!stack) continue;
		const fp = itemFingerprintOf(stack);
		if (fp === null) continue;
		let bucket = index.get(fp);
		if (!bucket) { bucket = { count: 0, slots: [], items: [] }; index.set(fp, bucket); }
		bucket.count += stack.amount ?? 0;
		bucket.slots.push(slot);
		bucket.items.push(stack);
	}
	return index;
}

function aggregateRequirements(ingredients) {
	const byFingerprint = new Map();
	const ordered = [];
	for (const mat of ingredients || []) {
		if (!mat) continue;
		const amount = ingredientAmount(mat);
		if (!Number.isInteger(amount) || amount <= 0) continue;
		const fp = itemFingerprintOf(mat);
		const existing = fp !== null ? byFingerprint.get(fp) : undefined;
		if (existing) existing.amount += amount;
		else {
			const entry = { item: mat, amount, fingerprint: fp };
			if (fp !== null) byFingerprint.set(fp, entry);
			ordered.push(entry);
		}
	}
	return ordered;
}

function countMatchingInInventory(inventory, template, index) {
	let total = 0;
	if (index) {
		const fp = itemFingerprintOf(template);
		const bucket = fp !== null ? index.get(fp) : undefined;
		if (!bucket) return 0;
		for (const stack of bucket.items) if (itemMatches(stack, template)) total += stack.amount ?? 0;
		return total;
	}
	for (let slot = 0; slot < inventory.size; slot++) {
		const stack = inventory.getItem(slot);
		if (stack && itemMatches(stack, template)) total += stack.amount ?? 0;
	}
	return total;
}

/**
 * Back / Previous / Next luon dung TRUOC cac nut noi dung.
 * Chi la THU TU TUONG DOI: thieu Back thi Prev/Next doi index, nhung
 * showActionList() map index -> action object theo dung thu tu nay nen
 * khong co nut nao bi doi nghia (review gstack §1 R1).
 */
function navActions(opts = {}) {
	const out = [];
	if (opts.back) out.push({ label: { translate: "shopkeeper.ui.back" }, icon: "textures/ui/arrow_left", run: opts.back });
	if (opts.prev) out.push({ label: { translate: "shopkeeper.ui.prev" }, icon: "textures/ui/arrow_left", run: opts.prev });
	if (opts.next) out.push({ label: { translate: "shopkeeper.ui.next" }, icon: "textures/ui/arrow_right", run: opts.next });
	return out;
}

/**
 * Chuan hoa icon truoc khi dua vao ActionFormData.button().
 *  - so (numeric-ID cua item, CO THE AM) -> giu nguyen, KHONG resolve lai
 *  - "textures/..."              -> giu nguyen (resolveIcon tra ve chinh no)
 *  - "minecraft:xxx"             -> doi sang numeric-ID qua resolveIcon()
 */
function actionIcon(icon) {
	if (icon === null || icon === undefined || icon === "") return "minecraft:barrier";
	const s = String(icon);
	// minecraft:barrier co ID -161 -> numeric -10551296. Regex cu /^\d+$/
	// khong khop so am => resolve lan 2 => fallback info_update2.
	if (/^-?\d+$/.test(s)) return s;
	return resolveIcon(s, false);
}

/** Cancel (X) = DONG. Khong mo lai man hinh cha, khong ghi du lieu. */
function showActionList(player, title, body, actions, tag = "actionList") {
	if (!isPlayerValid(player)) return;
	const form = new ActionFormData().title(title);
	if (body) form.body(body);
	for (const a of actions) form.button(a.label, actionIcon(a.icon));
	mc.system.run(() => {
		_guardForm(form.show(player).then(res => {
			if (res.canceled || res.selection === undefined) return;
			const a = actions[res.selection];
			if (a && typeof a.run === 'function') a.run();
		}), tag);
	});
}

/* ---------------------------------------------------------------------
 * Back cua Craft theo ngu canh:
 *  - Mo truc tiep tu NPC (goc)        -> KHONG co Back
 *  - Mo tu 1 nhanh trong Tool Menu     -> CO Back ve dung man hinh do
 * ------------------------------------------------------------------- */
const craftBackMap = new WeakMap();
function openCraft(player, rootName, tradeNode, link, back) {
	// back === null/undefined -> xoa sach Back cu, tranh nut Back "dinh" tu
	// lan mo Craft qua Tool Menu khi sau do player mo thang shop tu NPC.
	if (typeof back === 'function') craftBackMap.set(player, back);
	else craftBackMap.delete(player);
	enhancedTradeUi(player, rootName, tradeNode, link);
}
function craftBackOf(player) { return craftBackMap.get(player) || null; }
function runCraftBack(player) {
	const back = craftBackOf(player);
	craftBackMap.delete(player);
	if (typeof back === 'function') back();
}

/* ---------------------------------------------------------------------
 * Item-pick engine: khong co form nao duoc mo.
 * ------------------------------------------------------------------- */
const pendingPicks = new Map();
// Mot cu giu / right-click co the ban NHIEU beforeEvent trong cung tick.
// Event dau tieu thu pendingPick; cac event cung tick sau phai bi cancel de
// game khong tu tieu item / dat block (review gstack 2026-12-06, P0).
const lastPickTick = new Map();

function pickKeyOf(player) { return player?.id ?? "?"; }

/**
 * beforeEvents chay o restricted-execution mode: setActionBar/setTitle KHONG
 * duoc goi truc tiep o day. Moi hien thi phai defer qua system.run().
 */
function pickBar(player, key) {
	mc.system.run(() => {
		try { player.onScreenDisplay.setActionBar({ rawtext: [{ text: "[§l§6 Server §r] " }, { translate: key }] }); } catch (_) {}
	});
}

function showPickPrompt(player) {
	// Title that bi cat chuoi dai -> gui qua chat co prefix (quy tac 4.2/4.4).
	// Van defer qua system.run vi ham nay chay trong beforeEvent.
	mc.system.run(() => {
		try { sendTitle(player, "shopkeeper.ui.pick.prompt"); } catch (_) {}
	});
	pickBar(player, "shopkeeper.ui.pick.hint");
}

function cancelPick(player, reasonKey) {
	const k = pickKeyOf(player);
	if (!pendingPicks.has(k)) return;
	pendingPicks.delete(k);
	if (reasonKey) pickBar(player, reasonKey);
}

function beginItemPick(player, pick) {
	if (!isPlayerValid(player) || !player.hasTag("admin")) return;
	const k = pickKeyOf(player);
	if (pendingPicks.has(k)) {
		pendingPicks.delete(k);
		sendTitle(player, "shopkeeper.ui.pick.conflict");
	}
	// Pick moi phai co the duoc tieu thu ngay trong tick hien tai.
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
 * Dispatcher duy nhat. Tra ve true neu event da duoc tieu thu boi pending pick.
 * beforeEvents chay o restricted-execution -> clone stack NGAY, moi ghi trong system.run().
 */
function handlePickEvent(ev) {
	const player = ev.source || ev.player;
	if (!player) return false;
	const k = pickKeyOf(player);
	const now = mc.system.currentTick;
	// De-dup theo tick: event thu 2 tro len cua cung mot cu giu KHONG duoc
	// roi xuong logic thuong (game se tieu item / dat block) va KHONG duoc
	// goi onDone lan nua.
	if (lastPickTick.get(k) === now) {
		if ('cancel' in ev) ev.cancel = true;
		return true;
	}
	const pick = pendingPicks.get(k);
	if (!pick) return false;
	if ('cancel' in ev) ev.cancel = true;
	lastPickTick.set(k, now);
	if (now > pick.expiresTick) { cancelPick(player, "shopkeeper.ui.pick.timeout"); return true; }
	if (player.isSneaking) { cancelPick(player, "shopkeeper.ui.pick.cancelled"); return true; }
	const stack = ev.itemStack;
	if (!stack || stack.typeId === "minecraft:air") { cancelPick(player, "shopkeeper.ui.pick.cancelled"); return true; }
	// Cam dung chinh tool admin = huy (khong set tool lam nguyen lieu).
	if (stack.typeId === "shopkeeper:tool") { cancelPick(player, "shopkeeper.ui.pick.cancelled"); return true; }
	if (pick.startedSlot != null && player.selectedSlotIndex !== pick.startedSlot) {
		cancelPick(player, "shopkeeper.ui.pick.cancelled");
		return true;
	}
	let cloned;
	try { cloned = stack.clone(); } catch (_) { cancelPick(player, "shopkeeper.ui.pick.noitem"); return true; }
	pendingPicks.delete(k);
	mc.system.run(() => {
		if (!isPlayerValid(player)) return;
		try {
			if (typeof pick.onDone === 'function') pick.onDone(cloned);
			sendTitle(player, "shopkeeper.ui.pick.success");
		} catch (e) {
			log.err("ui", e, { action: "pick.onDone", target: pick.target || "callback" });
		}
	});
	return true;
}

/** Duong huy thu dong: doi hotbar / het han 30s (khong can event nao). */
mc.system.runInterval(() => {
	const now = mc.system.currentTick;
	// Don cờ de-dup cu (tranh Map phinh dan theo thoi gian).
	for (const [k, tick] of lastPickTick) if (tick < now) lastPickTick.delete(k);
	if (pendingPicks.size === 0) return;
	for (const p of mc.world.getPlayers()) {
		const k = pickKeyOf(p);
		const pick = pendingPicks.get(k);
		if (!pick) continue;
		if (now > pick.expiresTick) { cancelPick(p, "shopkeeper.ui.pick.timeout"); continue; }
		if (pick.startedSlot != null && p.selectedSlotIndex !== pick.startedSlot) cancelPick(p, "shopkeeper.ui.pick.cancelled");
	}
}, 10);

mc.world.beforeEvents.playerLeave.subscribe(ev => {
	const k = pickKeyOf(ev.player);
	pendingPicks.delete(k);
	lastPickTick.delete(k);
	craftBackMap.delete(ev.player);
});

function beginIngredientPick(player, rootName, tradeNode, link, slot, backToList) {
	if (slot < 1 || slot > tradeIngredientCount(tradeNode)) return;
	beginItemPick(player, {
		target: "ingredient",
		slot,
		onDone: (item) => {
			const storageName = tradeNode.storage ?? rootName;
			const offset = tradeNode.storageOffset || 0;
			Storage.set(player, storageName, offset + slot, item);
			mc.system.run(() => { if (typeof backToList === 'function') backToList(); });
		}
	});
}

/* ---------------------------------------------------------------------
 * Chi tiet vat pham
 * ------------------------------------------------------------------- */
function buildItemDetailRaw(item) {
	if (!item) return [{ translate: "shopkeeper.ui.empty" }];
	const out = [];
	out.push({ translate: "shopkeeper.ui.detail.name" }, { text: ": " }, ...getItemNameRawtext(item), { text: "\n" });
	out.push({ translate: "shopkeeper.ui.detail.id" }, { text: ": " + String(item.typeId ?? "?") + "§r\n" });
	out.push({ translate: "shopkeeper.ui.detail.amount" }, { text: ": §e" + String(item.amount ?? 1) + "§r\n" });
	try {
		const d = item.getComponent && item.getComponent("minecraft:durability");
		if (d) out.push({ translate: "shopkeeper.ui.detail.durability" }, { text: `: ${d.damage} / ${d.maxDurability}§r\n` });
	} catch (_) {}
	try {
		const ench = getEnchantmentInfo(item);
		if (ench.hasEnchants) {
			out.push({ translate: "shopkeeper.ui.detail.enchants" }, { text: ": " });
			for (let i = 0; i < ench.enchantList.length; i++) {
				out.push(...ench.enchantList[i].rawtext);
				if (i < ench.enchantList.length - 1) out.push({ text: ", " });
			}
			out.push({ text: "\n" });
		}
	} catch (_) {}
	try {
		const lore = item.getLore ? item.getLore() : (item.lore || []);
		if (lore && lore.length) {
			out.push({ translate: "shopkeeper.ui.detail.lore" }, { text: ":\n" });
			for (const l of lore) out.push({ text: String(l) + "§r\n" });
		}
	} catch (_) {}
	try {
		const dp = item.getDynamicProperties ? item.getDynamicProperties() : [];
		if (dp && dp.length) out.push({ text: `${dp.length} dynamic properties§r\n` });
	} catch (_) {}
	return out;
}

/** Tom tat thong tin item ngay tren nut/body — khong can bam vao xem chi tiet. */
function buildItemInlineRaw(item) {
	if (!item) return [];
	const out = [];
	out.push({ translate: "shopkeeper.ui.detail.amount" }, { text: `: §e${item.amount ?? 1}§r` });
	try {
		const d = item.getComponent && item.getComponent("minecraft:durability");
		if (d && Number(d.maxDurability) > 0) out.push({ text: " · " }, { translate: "shopkeeper.ui.detail.durability" }, { text: `: ${d.damage} / ${d.maxDurability}§r` });
	} catch (_) {}
	try {
		const ench = getEnchantmentInfo(item);
		if (ench.hasEnchants) {
			if (out.length) out.push({ text: " · " });
			out.push({ translate: "shopkeeper.ui.detail.enchants" }, { text: ": " });
			for (let i = 0; i < ench.enchantList.length; i++) {
				out.push(...ench.enchantList[i].rawtext);
				if (i < ench.enchantList.length - 1) out.push({ text: ", " });
			}
		}
	} catch (_) {}
	try {
		const lore = item.getLore ? item.getLore() : (item.lore || []);
		if (lore && lore.length) {
			if (out.length) out.push({ text: " · " });
			out.push({ translate: "shopkeeper.ui.detail.lore" }, { text: ": " + lore.map(l => String(l)).join(" | ") + "§r" });
		}
	} catch (_) {}
	if (!out.length) out.push({ text: "—" });
	return out;
}

function itemContents(item, storageName, slot) {
	const out = [];
	try {
		if (String(item.typeId).includes("shulker_box")) {
			const cached = loadShulkerCache(storageName, slot);
			if (cached && cached.items) for (const c of cached.items) if (c) out.push(c);
		}
	} catch (_) {}
	try {
		const inv = item.getComponent && item.getComponent("minecraft:inventory");
		if (inv && inv.container) {
			for (let i = 0; i < inv.container.size; i++) {
				const it = inv.container.getItem(i);
				if (it) out.push(it);
			}
		}
	} catch (_) {}
	return out;
}

function contentListUi(player, contents, back) {
	const actions = navActions({ back });
	for (let i = 0; i < contents.length; i++) {
		const it = _wrapDisplay(contents[i]);
		actions.push({
			label: { rawtext: [{ text: `[${i + 1}] ` }, ...getItemNameRawtext(it)] },
			icon: resolveIcon(it.typeId, hasGlint(it)),
			run: () => itemDetailUi(player, { item: it, back: () => contentListUi(player, contents, back) })
		});
	}
	showActionList(player, { translate: "shopkeeper.ui.detail.inside" }, null, actions, "contentListUi");
}

function itemDetailUi(player, opts) {
	const item = opts.item ? _wrapDisplay(opts.item) : null;
	const title = {
		rawtext: [
			{ translate: "shopkeeper.ui.detail.title" },
			{ text: " · " },
			...(item ? getItemNameRawtext(item) : [{ text: "?" }])
		]
	};
	const actions = navActions({ back: opts.back || null });
	const contents = item ? itemContents(item, opts.storageName, opts.slot) : [];
	if (contents.length) {
		actions.push({
			label: { translate: "shopkeeper.ui.detail.view_inside" },
			icon: "minecraft:chest",
			run: () => contentListUi(player, contents, () => itemDetailUi(player, opts))
		});
	}
	if (opts.ingredientIndex != null) {
		const idx = opts.ingredientIndex;
		const backToList = () => ingredientListUi(
			player, opts.rootName, opts.tradeNode, opts.link,
			opts.listPage ?? Math.floor((idx - 1) / ACTIONFORM_PAGE_SIZE)
		);
		if (player.hasTag("admin")) {
			actions.push({
				label: {
					translate: item ? "shopkeeper.ui.ingredient.replace" : "shopkeeper.ui.ingredient.set",
					with: [String(idx)]
				},
				icon: "textures/ui/editIcon",
				run: () => beginIngredientPick(player, opts.rootName, opts.tradeNode, opts.link, idx, backToList)
			});
			if (item) actions.push({
				label: { translate: "shopkeeper.ui.ingredient.remove", with: [String(idx)] },
				icon: "textures/ui/cancel",
				run: () => {
					const storageName = opts.tradeNode.storage ?? opts.rootName;
					const offset = opts.tradeNode.storageOffset || 0;
					Storage.set(player, storageName, offset + idx, undefined);
					sendTitle(player, "shopkeeper.ingredient.deleted");
					mc.system.run(backToList);
				}
			});
		}
	}
	showActionList(player, title, { rawtext: buildItemDetailRaw(item) }, actions, "itemDetailUi");
}

/* ---------------------------------------------------------------------
 * Danh sach nguyen lieu: danh so lien tuc, 8/trang, header o dau
 * ------------------------------------------------------------------- */
function ingredientListUi(player, rootName, tradeNode, link, page = 0) {
	const storageName = tradeNode.storage ?? rootName;
	const offset = tradeNode.storageOffset || 0;
	const nSlots = tradeIngredientCount(tradeNode);
	// Đọc đúng 1 block (sell + ingredients) qua live cache thay vì quét cả
	// 10 box x 255 slot. getBlock giữ quy ước của getAll (undefined = trống).
	const block = Storage.getBlock(player, storageName, offset, nSlots + 1);
	const items = [];
	for (let i = 1; i <= nSlots; i++) {
		items.push(block[i] ?? null);
	}
	// Quy tac 4.5: chi hien slot co nguyen lieu (loc o tang hien thi, khong doi
	// nSlots/tradeIngredientCount). idx giu so slot goc de beginIngredientPick
	// va Storage.set dung offset co dinh.
	const filled = items.map((mat, i) => ({ mat, idx: i + 1, pos: items.slice(0, i).filter(Boolean).length })).filter(x => x.mat);
	const maxPage = Math.max(0, Math.ceil(Math.max(1, filled.length) / ACTIONFORM_PAGE_SIZE) - 1);
	page = Math.max(0, Math.min(page, maxPage));
	const playerInv = player.getComponent("minecraft:inventory").container;
	const avail = {};
	for (let i = 0; i < (playerInv.size ?? 36); i++) {
		const it = playerInv.getItem(i);
		if (!it) continue;
		const k = itemKeyOf(it);
		avail[k] = (avail[k] || 0) + (it.amount ?? 0);
	}
	let enough = 0, lacking = 0;
	for (const mat of items) {
		if (!mat) continue;
		const k = itemKeyOf(mat);
		const required = ingredientAmount(mat);
		const has = avail[k] || 0;
		avail[k] = Math.max(0, has - required);
		if (required <= has) enough++; else lacking++;
	}
	const actions = navActions({
		back: () => enhancedTradeUi(player, rootName, tradeNode, link),
		prev: page > 0 ? () => ingredientListUi(player, rootName, tradeNode, link, page - 1) : null,
		next: page < maxPage ? () => ingredientListUi(player, rootName, tradeNode, link, page + 1) : null
	});
	for (let i = page * ACTIONFORM_PAGE_SIZE; i < Math.min(filled.length, (page + 1) * ACTIONFORM_PAGE_SIZE); i++) {
		const { mat, idx } = filled[i];
		const label = {
			rawtext: [
				{ text: `[${i + 1}] ` },
				...getItemNameRawtext(mat)
			]
		};
		label.rawtext.push({ text: "\n" }, ...buildItemInlineRaw(_wrapDisplay(mat)));
		actions.push({
			label,
			icon: resolveIcon(mat.typeId, hasGlint(mat)),
			run: () => itemDetailUi(player, {
				item: _wrapDisplay(mat),
				storageName,
				slot: offset + idx,
				rootName, tradeNode, link,
				ingredientIndex: idx,
				listPage: page,
				back: () => ingredientListUi(player, rootName, tradeNode, link, page)
			})
		});
	}
	// Giu duong dien nguyen lieu cho admin: 1 nut "them" o cuoi danh sach tro thang
	// toi beginIngredientPick voi slot trong dau tien (khong mo itemDetailUi rong).
	if (player.hasTag("admin") && filled.length < nSlots) {
		const emptyIdx = items.findIndex(m => !m) + 1;
		actions.push({
			label: { translate: "shopkeeper.ui.ingredient.add" },
			icon: "textures/ui/color_plus",
			run: () => beginIngredientPick(player, rootName, tradeNode, link, emptyIdx,
				() => ingredientListUi(player, rootName, tradeNode, link, Math.floor(filled.length / ACTIONFORM_PAGE_SIZE)))
		});
	}
	showActionList(
		player,
		{ rawtext: [{ translate: "shopkeeper.ui.ingredient.title" }, { text: ` (${page + 1}/${maxPage + 1})` }] },
		{ translate: "shopkeeper.ui.ingredient.summary", with: [String(filled.length), String(enough), String(lacking)] },
		actions,
		"ingredientListUi"
	);
}

function deleteTradeFromCraft(player, rootName, tradeNode, link, sellItem, storageName) {
	const off = tradeNode.storageOffset || 0;
	// 1 ref = 1 block (do dai bien doi). Khong push 1 ref moi slot vi
	// clearStorageRefs se xoa blockSize slot TUNG offset -> lan sang trade ke tiep.
	const refs = [{ storage: storageName, offset: off, blockSize: tradeBlockSize(tradeNode) }];
	deleteChoiceForm(player, {
		refs,
		bodyKey: "shopkeeper.ui.delete.trade.body",
		bodyParams: [getItemDisplayName(sellItem)],
		onConfirmed: () => removeSellItemAsAdmin(player, rootName, tradeNode, link, sellItem, storageName),
		// Q4: "Lay ve tui" = tra thang vao inventory (khong qua Mailbox),
		// xoa block storage roi moi splice node. Truoc day fallback sang
		// onConfirmed -> item bi reserve vao Mailbox, nguoi choi khong thay.
		onReturn: () => {
			returnRefsToPlayer(player, refs);
			clearStorageRefs(player, refs);
			const root = loadTradeRoot(rootName);
			if (root) {
				const parent = getNode(root, link);
				if (parent && parent.children) {
					const idx = parent.children.findIndex(c => c && c.namespace === tradeNode.namespace);
					if (idx !== -1) {
						parent.children.splice(idx, 1);
						if (!saveTradeRoot(rootName, root)) sendTitle(player, "shopkeeper.policy.save.failed");
					}
				}
			}
			sendItemTitle(player, "shopkeeper.deleted", sellItem);
			const rootAfterDel = loadTradeRoot(rootName);
			if (!isItemShopRoot(rootAfterDel)) folderUi(player, rootName, getParentLink(link));
		},
		onCancel: () => mc.system.run(() => enhancedTradeUi(player, rootName, tradeNode, link)),
		onDismiss: () => {}   // nut X: dong im lang, khong mo lai Craft
	});
}


function _isUserCancelled(error) {
	const value = String(error?.message || "").toLowerCase();
	return error?.name === "UserCancelledError" || value.includes("user cancelled") || value.includes("canceled form");
}

function _isFormConflict(error) {
	const value = String(error?.message || "").toLowerCase();
	return value.includes("another form") || value.includes("already open");
}

// Observe the final promise in each form chain so handler failures are logged too.
// Return the original promise to preserve existing callers' control flow.
function _guardForm(promise, tag) {
	if (!promise || typeof promise.catch !== "function") return promise;
	promise.catch(error => {
		if (_isUserCancelled(error)) return;
		if (_isFormConflict(error)) { log.d("ui", tag + ".show form conflict"); return; }
		log.err("ui", error, { action: tag + ".show" });
	});
	return promise;
}

/**
 * Operation lock theo (player, op) — chống double-submit / click liên tục trên
 * các luồng CÓ THAY ĐỔI TÀI SẢN (mua, craft, nhận mailbox, rút kho). Khác với
 * debounce UI chung, khóa này chỉ chặn cùng một thao tác tài sản của cùng 1
 * player đang chạy; điều hướng form bình thường không bị ảnh hưởng.
 */
const _activeAssetOps = new Set();
function _beginAssetOp(player, op) {
	const key = (player && player.id ? player.id : "?") + "|" + op;
	if (_activeAssetOps.has(key)) return false;
	_activeAssetOps.add(key);
	return true;
}
function _endAssetOp(player, op) {
	const key = (player && player.id ? player.id : "?") + "|" + op;
	_activeAssetOps.delete(key);
}

// Protect storage entities from any damage so they never disappear or get killed.
mc.world.beforeEvents.entityHurt.subscribe((ev) => {
	const hurt = ev.hurtEntity;
	if (!hurt) return;

	const type = hurt.typeId;
	const hasTag = typeof hurt.hasTag === "function" ? hurt.hasTag("shopstorage") : false;

	if (type === "shopkeeper:storage_entity" || type === "shopkeeper:mailbox_entity" || hasTag) {
		ev.cancel = true;
	}
});

// Load shop DP data vao RAM cache khi world start
const queueShopBoot = () => {
	mc.system.runTimeout(() => {
		log.i("flow", "worldLoad → boot", { enabled: isLogEnabled() });
		try { if (typeof Storage.loadAllToRam === "function") Storage.loadAllToRam(); }
		catch (e) { log.err("flow", e, { action: "loadAllToRam" }); }
		try { migrateBundleContentsOnce(); }
		catch (e) { log.err("mig", e, { action: "migrateBundleContentsOnce" }); }
		// Chạy SAU bundle migration: backfill localizationKey cho record đã persist.
		try { migrateLocalizationKeyOnce(); }
		catch (e) { log.err("mig", e, { action: "migrateLocalizationKeyOnce" }); }
		try { migrateTradePolicies(); }
		catch (e) { log.err("mig", e, { action: "migrateTradePolicies" }); }
		// Reconcile mailbox entries left in `claiming` by an interrupted claim
		// (script reload / crash). Physical slot is the source of truth.
		try { if (typeof Mailbox.recoverClaiming === "function") Mailbox.recoverClaiming(); }
		catch (e) { log.err("flow", e, { action: "recoverClaiming" }); }
	}, 20);
};
if (mc.world.afterEvents.worldLoad?.subscribe) mc.world.afterEvents.worldLoad.subscribe(queueShopBoot);
else mc.system.run(queueShopBoot);

/** Cờ DP đánh dấu migration bundle-contents (v1 -> v2) đã chạy. */
const MIGRATION_FLAG_BUNDLE = "mig:bundleContents:v2";

/**
 * Migration MỘT LẦN: các bundle lưu trước khi addon hỗ trợ persist contents
 * sẽ không có field `contents` trong display data. Thay vì "self-heal" từng
 * entry mỗi lần mở folder (tốn entity read), ta quét một lần khi vào world.
 */
function migrateBundleContentsOnce() {
	try {
		if (mc.world.getDynamicProperty(MIGRATION_FLAG_BUNDLE)) return;
	} catch (_) {
		return;
	}

	let migrated = 0;
	try {
		const ids = (typeof mc.world.getDynamicPropertyIds === "function") ? mc.world.getDynamicPropertyIds() : [];
		for (const id of ids) {
			if (typeof id !== "string" || !id.startsWith("db:shop:")) continue;
			const nameKey = id.slice("db:shop:".length);
			const data = Storage.getDisplayData(nameKey);
			if (!data) continue;
			for (const slotStr of Object.keys(data)) {
				const rec = data[slotStr];
				if (!rec || typeof rec.typeId !== "string" || !rec.typeId.includes("bundle")) continue;
				if (Array.isArray(rec.contents)) continue; // đã có -> bỏ qua
				const slot = Number(slotStr);
				try {
					const live = Storage.get(null, nameKey, slot);
					if (live && live.typeId && live.typeId.includes("bundle")) {
						Storage.set(null, nameKey, slot, live.clone());
						migrated++;
					} else if (storageSlotAccessible(nameKey, slot)) {
						// Không đọc được item sống nhưng kho truy cập được -> đánh dấu contents rỗng.
						rec.contents = [];
					}
				} catch (_) {
					if (storageSlotAccessible(nameKey, slot)) rec.contents = [];
				}
			}
		}
	} catch (e) {
		log.err("mig", e, { action: "migrateBundleContentsOnce scan" });
	}

	try { mc.world.setDynamicProperty(MIGRATION_FLAG_BUNDLE, true); } catch (_) {}
	if (migrated > 0) {
		log.mig("bundleContents done", { updated: migrated });
	}
}

/** Cờ DP đánh dấu migration backfill localizationKey đã chạy. */
const MIGRATION_FLAG_LK = "mig:localizationKey:v1";

/**
 * Migration MỘT LẦN: backfill `localizationKey` cho các record đã persist.
 *
 * Lý do: trước khi sửa, serializeItem() đọc `item.localizationKey` trực tiếp
 * không bọc try/catch. Property này @throws EngineError, nên nhiều record bị
 * lưu với `localizationKey: null` → UI hiển thị typeId thô ("item.red_bundle").
 *
 * Code đã sửa chỉ áp dụng cho lần GHI TIẾP THEO. Record cũ trong DP vẫn null,
 * nên phải backfill một lần: đọc ItemStack sống từ entity rồi ghi lại record.
 *
 * Record nào không đọc được item sống thì để nguyên (không bịa key) — lần
 * người chơi thao tác với slot đó, record sẽ được ghi lại đúng.
 */
function migrateLocalizationKeyOnce() {
	try {
		if (mc.world.getDynamicProperty(MIGRATION_FLAG_LK)) return;
	} catch (_) {
		return;
	}

	let migrated = 0;
	try {
		const ids = (typeof mc.world.getDynamicPropertyIds === "function") ? mc.world.getDynamicPropertyIds() : [];
		for (const id of ids) {
			if (typeof id !== "string" || !id.startsWith("db:shop:")) continue;
			const nameKey = id.slice("db:shop:".length);
			const data = Storage.getDisplayData(nameKey);
			if (!data) continue;
			for (const slotStr of Object.keys(data)) {
				const rec = data[slotStr];
				if (!rec || typeof rec.typeId !== "string") continue;
				// Đã có key hợp lệ -> bỏ qua.
				if (typeof rec.localizationKey === "string" && rec.localizationKey.length > 0) continue;
				const slot = Number(slotStr);
				try {
					const live = Storage.get(null, nameKey, slot);
					if (live) {
						const lk = plainLocalizationKey(live);
						// Chỉ ghi lại khi THỰC SỰ lấy được key, tránh ghi rác vô ích.
						if (lk) {
							Storage.set(null, nameKey, slot, live.clone());
							migrated++;
						}
					}
				} catch (_) {}
			}
		}
	} catch (e) {
		log.err("mig", e, { action: "migrateLocalizationKeyOnce scan" });
	}

	try { mc.world.setDynamicProperty(MIGRATION_FLAG_LK, true); } catch (_) {}
	if (migrated > 0) {
		log.mig("localizationKey done", { backfilled: migrated });
	}
}

function getNode(root, link) {
	if (!link || link.length === 0) return root;
	const parts = link.split("/");
	let current = root;
	for (let i = 0; i < parts.length; i++) {
		if (!current.children) return null;
		current = current.children.find(c => c.namespace === parts[i]);
		if (!current) return null;
	}
	return current;
}

function sendTitle(player, key, params = []) {
	player.sendMessage({
		rawtext: [
			{ translate: "shopkeeper.prefix" },
			{ translate: key, with: params }
		]
	});
}

/**
 * Storage status guards. Kho không truy cập được KHÔNG ĐƯỢC hiển thị như kho rỗng:
 * nếu không có guard này, admin sẽ chọn item mới → Storage.set() → spawn entity
 * thay thế → duplicate khi entity cũ load lại.
 */
const STORAGE_STATUS_TEXT = {
	UNAVAILABLE: "Kho tạm thời không truy cập được (chunk có thể chưa load). Dữ liệu cũ vẫn được giữ; hãy đứng gần vị trí kho rồi mở lại, hoặc nhờ admin khôi phục.",
	CONFLICT: "Phát hiện nhiều storage entity trùng tag với dữ liệu xung đột. Không có item nào bị di chuyển hay ghi đè; cần admin kiểm tra."
};
function storageStatusNotice(player, status, detail = {}) {
	if (!player || (status !== "UNAVAILABLE" && status !== "CONFLICT")) return false;
	const text = STORAGE_STATUS_TEXT[status] || STORAGE_STATUS_TEXT.UNAVAILABLE;
	try {
		player.sendMessage({ rawtext: [{ translate: "shopkeeper.prefix" }, { text: " §c" + text }] });
	} catch (_) {}
	log.w("flow", "storage status blocked UI", { shop: detail.shop, status, reason: detail.reason });
	return true;
}
/** Đọc an toàn cho UI: trả null khi không phải FOUND/EMPTY. */
function storageReadForUi(player, nameKey) {
	const res = Storage.getAllDetailed(player, nameKey);
	if (res.status === "UNAVAILABLE" || res.status === "CONFLICT") {
		const detail = res.details?.find(d => d.status === res.status);
		storageStatusNotice(player, res.status, { shop: nameKey, reason: detail?.reason });
		return null;
	}
	return res.items;
}
/** Kiểm tra box chứa slot có đang truy cập được không (dùng cho migration an toàn). */
function storageSlotAccessible(nameKey, slot) {
	try {
		const box = Math.floor(slot / Storage.MAX_SLOTS) + 1;
		const r = Storage.resolve(nameKey, box, null);
		return r.status === "FOUND" || r.status === "EMPTY";
	} catch (_) { return false; }
}
/** Ghi an toàn cho UI: không spawn/ghi đè khi kho unavailable/conflict. */
function storageWriteForUi(player, nameKey, slot, item) {
	const res = Storage.setWithStatus(player, nameKey, slot, item);
	if (!res.ok) {
		storageStatusNotice(player, res.status, { shop: nameKey, reason: res.reason });
		if (res.status !== "UNAVAILABLE" && res.status !== "CONFLICT" && res.status !== "FOUND") {
			log.w("flow", "storage write failed", { shop: nameKey, slot, status: res.status, reason: res.reason });
		}
	}
	return res;
}

/** RAM cache cho trade JSON — tránh đọc Dynamic Property mỗi lần */
const _tradeRam = new Map();

/**
 * Bộ đếm phiên bản dữ liệu shop (trade + storage).
 * Mọi thao tác ghi (tạo/xoá/sửa shop, set item) đều bump số này.
 * Các cache phái sinh (danh sách shop, active storage names) so sánh version
 * để biết khi nào cần dựng lại — thay vì JSON.parse toàn bộ cây mỗi lần gọi.
 */
let _dataVersion = 0;
function bumpDataVersion() { _dataVersion++; }
function getDataVersion() { return _dataVersion; }

/** Cache getDynamicPropertyIds — tránh gọi nhiều lần trong 1 tick */
let _dpIdsCache = null;
let _dpIdsCacheTs = 0;
let _dpIdsCacheVersion = -1;
function getCachedDpIds() {
	const now = Date.now();
	// Bust sớm khi có ghi dữ liệu: id mới (vd "trade:<name>") phải hiện ngay,
	// không chờ hết TTL 2s.
	if (_dpIdsCache && _dpIdsCacheVersion === _dataVersion && (now - _dpIdsCacheTs) < 2000) return _dpIdsCache;
	_dpIdsCache = (typeof mc.world.getDynamicPropertyIds === "function") ? mc.world.getDynamicPropertyIds() : [];
	_dpIdsCacheTs = now;
	_dpIdsCacheVersion = _dataVersion;
	return _dpIdsCache;
}

/** Xoá cache id DP (gọi khi chắc chắn có key thêm/bớt). */
function invalidateDpIdsCache() {
	_dpIdsCache = null;
	_dpIdsCacheVersion = -1;
}

/**
 * Vô hiệu hoá toàn bộ cache liên quan tới một shop: trade RAM, DP ids,
 * và display data của storage. Dùng cho cả xoá, tạo, và ghi đè shop.
 *
 * An toàn dữ liệu: flush các thay đổi storage đang chờ xuống DP TRƯỚC khi
 * bỏ RAM cache, để không mất ghi chưa kịp flush (write-behind).
 * Riêng luồng xoá shop thì caller đã tự gọi Storage.deleteFor() sau đó.
 */
function invalidateShopCache(name, opts = {}) {
	const { discardPending = false } = opts;
	if (!discardPending) {
		try { if (typeof Storage.flushNow === "function") Storage.flushNow(); } catch (_) {}
	}
	if (name) {
		_tradeRam.delete(name);
		try {
			if (typeof Storage._ramDelete === "function") Storage._ramDelete(name);
		} catch (_) {}
	}
	invalidateDpIdsCache();
	bumpDataVersion();
}

function loadTradeRoot(name) {
	const cached = _tradeRam.get(name);
	if (cached !== undefined) {
		log.d("trade", "loadTradeRoot RAM hit", { name });
		return cached;
	}
	try {
		// tradeStore tự nhận diện shop legacy (DP đơn) lẫn shop đã phân đoạn.
		const raw = tradeStore.readRaw(name);
		const result = raw ? JSON.parse(raw) : null;
		_tradeRam.set(name, result);
		log.trade("loadTradeRoot disk", {
			name,
			found: !!raw,
			bytes: raw ? raw.length : 0,
			children: result && Array.isArray(result.children) ? result.children.length : 0,
		});
		return result;
	} catch (e) {
		log.err("trade", e, { action: "loadTradeRoot", name });
		return null;
	}
}

function saveTradeRoot(name, root) {
	try {
		const json = JSON.stringify(root);
		// writeRaw tự phân đoạn nếu vượt ngưỡng DP và verify đọc lại.
		tradeStore.writeRaw(name, json);
		_tradeRam.set(name, root); // update RAM cache
		log.disk("saveTradeRoot DP+RAM", {
			name,
			bytes: json.length,
			children: root && Array.isArray(root.children) ? root.children.length : 0,
		});
		// Dữ liệu shop đã đổi → danh sách shop & registry phải dựng lại.
		bumpDataVersion();
		return true;
	} catch (e) {
		log.err("trade", e, { action: "saveTradeRoot", name });
		return false;
	}
}

function legacyOfferPolicy(node) {
	return {
		...DEFAULT_OFFER_POLICY,
		successRate: Number(node.successRate ?? DEFAULT_OFFER_POLICY.successRate),
		stockMax: Number(node.stockMax ?? 0),
		restockMinutes: Number(node.restockMinutes ?? 1440),
		questTarget: Number(node.questTarget ?? 0),
		questMode: node.questMode || "repeat",
		questRewardStacks: Number(node.questRewardStacks ?? 1),
		requiredLevel: Number(node.requiredLevel ?? 1),
		season: "all",
		calendarId: node.season && node.season !== "all" ? node.season : undefined,
		dailyOrderEnabled: node.dailyOrderEnabled === true,
		dailyOrderTarget: Number(node.dailyOrderTarget ?? 1)
	};
}

function effectiveShopPolicy(root) {
	if (!root?.shopPolicyId) return DEFAULT_SHOP_POLICY;
	try { return policyStore.get("shop", root.shopPolicyId)?.data || null; }
	catch (e) { log.err("trade", e, { action: "effectiveShopPolicy", id: root.shopPolicyId }); return null; }
}

function effectiveOfferPolicy(node) {
	if (!node?.offerPolicyId) return legacyOfferPolicy(node || {});
	try { return policyStore.get("offer", node.offerPolicyId)?.data || null; }
	catch (e) { log.err("trade", e, { action: "effectiveOfferPolicy", id: node.offerPolicyId }); return null; }
}

function policyFingerprint(data) {
	const raw = JSON.stringify(data);
	let hash = 2166136261;
	for (let i = 0; i < raw.length; i++) hash = Math.imul(hash ^ raw.charCodeAt(i), 16777619) >>> 0;
	return hash.toString(36);
}

function newTradeId() { return `t_${Date.now().toString(36)}_${Math.floor(Math.random() * 0x100000000).toString(36)}`; }

function migrateTradePolicies() {
	const shopDefault = policyStore.get("shop", "default");
	if (!shopDefault) policyStore.publish("shop", "default", "Default shop", DEFAULT_SHOP_POLICY);
	else if (shopDefault.revision === 1 && shopDefault.data.maxDiscount === 25 && shopDefault.data.maxSurcharge === 100 &&
		shopDefault.data.dailySpecialDiscount === 10 && shopDefault.data.dailySpecialEnabled === true && shopDefault.data.dailyOrderEnabled === true &&
		JSON.stringify(shopDefault.data.reputation) === JSON.stringify([{ purchases: 0, discount: 0 }, { purchases: 5, discount: 5 }, { purchases: 20, discount: 10 }, { purchases: 50, discount: 15 }])) {
		policyStore.publish("shop", "default", shopDefault.name, DEFAULT_SHOP_POLICY, Date.now(), shopDefault.revision);
	}
	const offerDefault = policyStore.get("offer", "default");
	if (!offerDefault) policyStore.publish("offer", "default", "Default offer", DEFAULT_OFFER_POLICY);
	else if (offerDefault.revision === 1 && offerDefault.data.dailySpecialEligible === true &&
		offerDefault.data.successRate === 100 && offerDefault.data.stockMax === 0 && offerDefault.data.questTarget === 0) {
		const neutralOfferDefault = { ...DEFAULT_OFFER_POLICY, dailySpecialEligible: false };
		policyStore.publish("offer", "default", offerDefault.name, neutralOfferDefault, Date.now(), offerDefault.revision);
	}
	const seasons = [
		["spring", "03-01T00:00", "06-01T00:00"], ["summer", "06-01T00:00", "09-01T00:00"],
		["autumn", "09-01T00:00", "12-01T00:00"], ["winter", "12-01T00:00", "03-01T00:00"]
	];
	for (const [id, start, end] of seasons) {
		if (!policyStore.get("event", id)) policyStore.publish("event", id, id, { repeat: "annual", start, end, priority: 0, discount: 0 });
	}
	for (const shop of getAllShops()) {
		const original = loadTradeRoot(shop.name);
		if (!original) continue;
		const root = JSON.parse(JSON.stringify(original));
		let changed = false;
		if (!root.shopId) { root.shopId = `s_${shop.name}`; changed = true; }
		if (!root.shopPolicyId) { root.shopPolicyId = "default"; changed = true; }
		function visit(node) {
			for (const child of node.children || []) {
				if (child.type === "item") {
					if (!child.tradeId) {
						child.tradeId = newTradeId();
						changed = true;
					}
					if (!child.offerPolicyId) {
						const data = legacyOfferPolicy(child);
						const id = JSON.stringify(data) === JSON.stringify(DEFAULT_OFFER_POLICY) ? "default" : `legacy_${policyFingerprint(data)}`;
						const existing = policyStore.get("offer", id);
						if (!existing) policyStore.publish("offer", id, `Legacy ${id}`, data);
						else if (JSON.stringify(existing.data) !== JSON.stringify(data)) throw new Error(`Policy hash collision: ${id}`);
						child.offerPolicyId = id;
						changed = true;
					}
				} else if (child.children) visit(child);
			}
		}
		visit(root);
		if (changed && !saveTradeRoot(shop.name, root)) throw new Error(`Failed policy migration for ${shop.name}`);
	}
}

function isPlayerValid(p) {
	try {
		if (!p || p.typeId !== "minecraft:player") return false;
		const validity = p.isValid;
		return typeof validity === "function" ? validity.call(p) === true : validity === true;
	} catch (_) { return false; }
}

/** Re-check quyền admin TẠI THỜI ĐIỂM callback — không tin biến `admin` bắt lúc mở form. */
function isAdminNow(player) {
	try { return !!player && typeof player.hasTag === "function" && player.hasTag("admin") === true; }
	catch (_) { return false; }
}

function saveTradeNode(name, link, modifier) {
	const root = loadTradeRoot(name);
	if (!root) return false;
	const node = getNode(root, link);
	if (!node) return false;
	modifier(node);
	return saveTradeRoot(name, root);
}

// Internal direct access kept only inside load/saveTradeRoot for the safe wrappers.
// All other code should prefer loadTradeRoot / saveTradeRoot.

function isItemShopRoot(root) {
	if (!root) return false;
	if (root.shop_type === "item") return true;
	if (root.shop_type === "folder") return false;
	// BẮT BUỘC: Thư mục Set là shop dạng LƯỚI, không bao giờ là shop 1-vật-phẩm.
	// Thiếu nhánh này thì nó rơi xuống heuristic legacy bên dưới: shop Thư mục Set
	// chỉ có đúng 1 item ở slot 0 sẽ bị nhận NHẦM là "Vật phẩm" → isItemShopRoot
	// trả true → nút Back trong enhancedTradeUi bị bỏ qua (if (!isItemShop))
	// và NPC mở thẳng UI trade, không bao giờ vào lại được Thư mục Set.
	if (root.shop_type === "folderSet") return false;
	// legacy without shop_type set: single direct item child
	const ch = root.children || [];
	return ch.length === 1 && ch[0] && ch[0].type === "item";
}

function getParentLink(link) {
	if (!link) return "";
	const parts = link.split("/");
	parts.pop();
	return parts.join("/");
}

function isSameItemDetailed(itemA, itemB) {
	const a = normalizeItem(itemA);
	const b = normalizeItem(itemB);
	if (!a || !b) return false;
	return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * So khớp item bằng ItemStack thật và các thuộc tính Script API đọc được.
 *
 * Vì sao cần: normalizeItem() chỉ so typeId + nameTag + lore + enchantments +
 * damage. Nó BỎ QUA trim, dyed leather, map, potion, firework, banner, sách,
 * và mọi addon component. Hệ quả: hai item khác nhau về NBT vẫn bị coi là
 * "giống nhau" → craft tiêu nhầm item.
 *
 * Script API không có equals/getRawNbt chính thức. Raw NBT chỉ là nhánh mở
 * rộng nếu host cung cấp; native isStackableWith bảo vệ item xếp chồng.
 * Live so với plain record phải fail-closed.
 *
 * @param {ItemStack|object} a
 * @param {ItemStack|object} b
 * @returns {boolean}
 */
function itemMatches(a, b, matchContext) {
	if (!a || !b) return false;

	// Đọc typeId AN TOÀN: handle invalid (entity nguồn đã chết) sẽ throw ở
	// bất kỳ truy cập thuộc tính nào, kể cả typeId. Phải bọc riêng, vì nếu
	// throw ở đây thì cả hàm thoát ra ngoài.
	let aType = null, bType = null;
	try { aType = a.typeId ?? null; } catch (_) { return false; }
	try { bType = b.typeId ?? null; } catch (_) { return false; }

	// Đường nhanh: typeId khác → chắc chắn không khớp.
	if (aType && bType && aType !== bType) return false;

	const aLive = isLiveStack(a);
	const bLive = isLiveStack(b);
	// A plain DP record cannot prove equivalence to a live stack's hidden NBT.
	if (aLive !== bLive) return false;

	if (aLive && bLive) {
		try {
			const aProperties = itemDynamicProperties(a);
			const bProperties = itemDynamicProperties(b);
			// Unsupported on both stacks is compatible; a read failure is not proof of equality.
			if (aProperties === null || bProperties === null || JSON.stringify(aProperties) !== JSON.stringify(bProperties)) return false;
			// equals() không phải API ItemStack chính thức.
			return compareStackComponents(a, b, matchContext?.depth || 0, matchContext?.seen || []);
		} catch (_) {
			// Live item không đọc đủ dữ liệu thì fail closed.
			return false;
		}
	}

	try {
		return isSameItemDetailed(a, b);
	} catch (_) {
		return false;
	}
}

function itemDynamicProperties(item) {
	try {
		if (typeof item.getDynamicPropertyIds !== "function" || typeof item.getDynamicProperty !== "function") return undefined;
		return item.getDynamicPropertyIds().sort().map(id => [id, item.getDynamicProperty(id)]);
	} catch (_) { return null; }
}

/** Kiểm tra object có phải ItemStack sống (có API native) không. */
function isLiveStack(x) {
	if (!x) return false;
	try {
		return typeof x.typeId === "string" && typeof x.clone === "function";
	} catch (_) {
		return false;
	}
}

/**
 * Tạo khoá so khớp ổn định cho một item.
 *
 * Với ItemStack sống, khoá gồm các component đọc được và dynamic properties.
 * Không khẳng định bao phủ NBT ẩn mà Script API không expose.
 *
 * Plain record chỉ dùng cho hiển thị hoặc so plain với plain; không chứng minh
 * tương đương với ItemStack sống.
 *
 * QUAN TRỌNG: khoá KHÔNG bao gồm `amount`. Số lượng là thuộc tính của STACK,
 * không phải của LOẠI item. Nếu gộp amount vào khoá thì 3 apple và 64 apple
 * sẽ ra hai khoá khác nhau → không cộng dồn được số lượng khi so khớp
 * (mỗi stack trong túi là một khoá riêng → luôn báo "thiếu nguyên liệu").
 *
 * QUAN TRỌNG: hai vế so sánh phải cùng đi qua hàm này để khoá khớp định dạng.
 */
function itemKeyOf(item) {
	if (!item) return "null";

	if (isLiveStack(item)) {
		try {
			const base = normalizeItem(item);
			// Bỏ `amount` — xem ghi chú đầu hàm.
			delete base.amount;

			// Bổ sung dấu vân NBT nếu API cho phép; nếu không, vẫn hơn bản cũ
			// nhờ các component bên dưới.
			let nbt = null;
			try {
				if (typeof item.getRawNbt === "function") nbt = item.getRawNbt();
			} catch (_) {}

			const extra = {
				nbt: nbt ?? undefined,
				dynamicProperties: itemDynamicProperties(item),
				enchantable: safeComponentData(safeComponent(item, "minecraft:enchantable")),
				dyeable: safeComponentData(safeComponent(item, "minecraft:dyeable")),
				potion: safeComponentData(safeComponent(item, "minecraft:potion")),
			};

			// Nếu getRawNbt() có dữ liệu thì đó là tín hiệu mạnh nhất.
			if (nbt != null) {
				return JSON.stringify({ t: base.typeId, n: base.nameTag, nbt, dynamicProperties: extra.dynamicProperties });
			}
			return JSON.stringify({ ...base, ...extra });
		} catch (_) {
			// rơi về nhánh plain bên dưới
		}
	}

	const plain = normalizeItem(item);
	if (plain) delete plain.amount;
	return JSON.stringify(plain);
}

/**
 * So sánh hai ItemStack sống theo các component ảnh hưởng đến "danh tính" item.
 * Không coi component không đọc được là bằng nhau.
 */
function compareStackComponents(a, b, depth = 0, seen = []) {
	if (depth > 8) return false;
	if (seen.some(pair => pair[0] === a && pair[1] === b)) return true;
	seen.push([a, b]);
	function read(item, getter) {
		try { return { ok: true, value: getter(item) }; } catch (_) { return { ok: false }; }
	}
	function same(getter, normalize) {
		const left = read(a, getter), right = read(b, getter);
		if (!left.ok || !right.ok) return false;
		const leftValue = normalize ? normalize(left.value) : left.value;
		const rightValue = normalize ? normalize(right.value) : right.value;
		return JSON.stringify(leftValue) === JSON.stringify(rightValue);
	}
	function identity(value) { return value; }
	// Check outside raw NBT: some hosts do not include these fields in raw NBT.
	if (!same(function (item) { return item.lockMode; }, identity)) return false;
	if (!same(function (item) { return item.keepOnDeath; }, identity)) return false;
	if (!same(function (item) { return item.getTags(); }, function (value) { return [...(value || [])].sort(); })) return false;
	if (!same(function (item) { return item.getCanDestroy(); }, function (value) { return [...(value || [])].sort(); })) return false;
	if (!same(function (item) { return item.getCanPlaceOn(); }, function (value) { return [...(value || [])].sort(); })) return false;

	try {
		const stackable = Number(a.maxAmount) > 1 || Number(b.maxAmount) > 1;
		if (stackable && (typeof a.isStackableWith !== "function" || typeof b.isStackableWith !== "function")) return false;
		if (stackable && (!a.isStackableWith(b) || !b.isStackableWith(a))) return false;
	} catch (_) { return false; }

	// An inventory component without an inspectable container is unverifiable.
	function readComponent(item, id) {
		try { return { ok: true, value: item.getComponent ? item.getComponent(id) : null }; } catch (_) { return { ok: false, value: null }; }
	}
	const aiResult = readComponent(a, "minecraft:inventory");
	const biResult = readComponent(b, "minecraft:inventory");
	if (!aiResult.ok || !biResult.ok) return false;
	const ai = aiResult.value;
	const bi = biResult.value;
	if (!!ai !== !!bi) return false;
	if (ai || bi) {
		try {
			const ac = ai?.container, bc = bi?.container;
			if (!ac || !bc || ac.size !== bc.size || typeof ac.getItem !== "function" || typeof bc.getItem !== "function") return false;
			for (let i = 0; i < ac.size; i++) {
				const av = ac.getItem(i), bv = bc.getItem(i);
				if (!!av !== !!bv) return false;
				if (av && (av.amount !== bv.amount || !itemMatches(av, bv, { depth: depth + 1, seen }))) return false;
			}
		} catch (_) { return false; }
	}

	// Dữ liệu NBT thô nếu API expose (Bedrock: getComponent("minecraft:..."))
	let aNbt = null, bNbt = null, hasRawNbt = false;
	try {
		if (typeof a.getRawNbt === "function" && typeof b.getRawNbt === "function") {
			aNbt = a.getRawNbt();
			bNbt = b.getRawNbt();
			hasRawNbt = aNbt != null && bNbt != null;
		} else if (typeof a.getRawNbt === "function" || typeof b.getRawNbt === "function") return false;
		if (aNbt != null || bNbt != null) return JSON.stringify(aNbt) === JSON.stringify(bNbt);
	} catch (_) { return false; }
	if (!hasRawNbt && /(?:shulker_box|bundle)/.test(String(a.typeId)) && !ai && !bi) return false;

	// Không có NBT thô → so từng component quan trọng.
	const checks = [
		"minecraft:enchantable",
		"minecraft:durability",
		"minecraft:dyeable",
		"minecraft:damage",
		"minecraft:potion",
		"minecraft:cooldown",
	];
	for (const id of checks) {
		const caResult = readComponent(a, id), cbResult = readComponent(b, id);
		if (!caResult.ok || !cbResult.ok) return false;
		const ca = caResult.value, cb = cbResult.value;
		const da = safeComponentData(ca);
		const db = safeComponentData(cb);
		if ((ca && da === null) || (cb && db === null)) return false;
		if (JSON.stringify(da) !== JSON.stringify(db)) return false;
	}

	// Cuối cùng vẫn phải khớp name + lore.
	return isSameItemDetailed(a, b);
}

function safeComponent(item, id) {
	try { return item.getComponent ? item.getComponent(id) : null; } catch (_) { return null; }
}

function safeComponentData(comp) {
	if (!comp) return null;
	try {
		if (typeof comp.getEnchantments === "function") {
			return (comp.getEnchantments() || []).map(e => ({ id: e.type?.id ?? e.id, level: e.level }));
		}
		if (typeof comp.damage === "number") return { damage: comp.damage };
		if (typeof comp.color !== "undefined") return { color: comp.color };
		if (typeof comp.getPotionType === "function") return comp.getPotionType();
		return { present: true };
	} catch (_) {
		return null;
	}
}

/**
 * Lấy ItemStack thật cho một ingredient/slot, ưu tiên live cache.
 * Trả về object có API native nếu có, else plain record từ DP.
 */
function resolveLiveItem(player, storageName, slot) {
	try {
		if (Storage && typeof Storage.getLive === "function") {
			const live = Storage.getLive(player, storageName, slot);
			if (live) return live;
		}
	} catch (_) {}
	return Storage.get(player, storageName, slot);
}

/**
 * Best-effort item identity for matching ingredients vs inventory contents.
 * Limitations (by design - Bedrock script ItemStack has limited public API):
 *  - Does NOT deeply compare custom NBT, CanPlaceOn, CanDestroy, potion effects,
 *    firework data, book pages, trims, dyed leather, maps, etc.
 *  - Two items that "look the same" to a player may still fail to match if they
 *    carry addon-specific components.
 *  - We always clone on storage boundaries to avoid accidental mutation.
 *
 * LƯU Ý: nếu bạn cần so khớp CHÍNH XÁC, dùng itemMatches() (có hỗ trợ live
 * ItemStack + NBT). Hàm này chỉ là fallback mềm cho dữ liệu plain.
 */
function normalizeItem(item) {
	if (!item) return null;

	const lore = item.getLore ? item.getLore() ?? [] : (item.lore ?? []);
	const cleanLore = lore.filter(v => typeof v === "string");

	let enchantments = [];
	const enchantComp = item.getComponent ? item.getComponent("minecraft:enchantable") : null;
	if (enchantComp) {
		const ench = enchantComp.getEnchantments() || [];
		enchantments = ench.map(e => ({
			id: e.type.id,
			level: e.level
		}));
	} else if (item.enchantments) {
		enchantments = item.enchantments;
	}
	enchantments.sort((a, b) => {
		const ia = (a.id || "").toString().toLowerCase();
		const ib = (b.id || "").toString().toLowerCase();
		if (ia > ib) return 1;
		if (ia < ib) return -1;
		return (a.level || 0) - (b.level || 0);
	});

	// Prefer the component for durability/damage
	let damage = 0;
	const durComp = item.getComponent ? item.getComponent("minecraft:durability") : null;
	if (durComp) {
		damage = durComp.damage || 0;
	} else if (item.damage != null) {
		damage = item.damage;
	}

	return {
		typeId: item.typeId,
		nameTag: item.nameTag ?? null,
		lore: cleanLore,
		enchantments,
		damage
	};
}

function getDisplayDurability(item) {
	if (typeof item.getComponent === "function") {
		const durability = item.getComponent("minecraft:durability");
		if (durability) {
			const damage = durability.damage;
			const max = durability.maxDurability;
			if (max === 0) return 0;
			const percent = damage / max;
			const value = Math.floor(percent * 99);
			if (value < 0) return 0;
			if (value > 99) return 99;
			return value;
		}
	}
	// Plain display data fallback
	if (item.damage != null && item.maxDamage != null && item.maxDamage > 0) {
		const percent = (item.damage || 0) / item.maxDamage;
		const value = Math.floor(percent * 99);
		return Math.max(0, Math.min(99, value));
	}
	return 0;
}

function hasGlint(item) {
	if (typeof item.getComponent === "function") {
		const enchant = item.getComponent("minecraft:enchantable");
		if (enchant) {
			const list = enchant.getEnchantments();
			return list.length > 0;
		}
	}
	return (item.enchantments && item.enchantments.length > 0) || false;
}

const ENCHANT_MAP = {
	"power": "enchantment.arrowDamage",
	"flame": "enchantment.arrowFire",
	"infinity": "enchantment.arrowInfinite",
	"punch": "enchantment.arrowKnockback",
	"multishot": "enchantment.crossbowMultishot",
	"piercing": "enchantment.crossbowPiercing",
	"quick_charge": "enchantment.crossbowQuickCharge",
	"curse_of_binding": "enchantment.curse.binding",
	"curse_of_vanishing": "enchantment.curse.vanishing",
	"sharpness": "enchantment.damage.all",
	"bane_of_arthropods": "enchantment.damage.arthropods",
	"smite": "enchantment.damage.undead",
	"efficiency": "enchantment.digging",
	"unbreaking": "enchantment.durability",
	"fire_aspect": "enchantment.fire",
	"lure": "enchantment.fishingSpeed",
	"frost_walker": "enchantment.frostwalker",
	"breach": "enchantment.heavy_weapon.breach",
	"density": "enchantment.heavy_weapon.density",
	"wind_burst": "enchantment.heavy_weapon.windburst",
	"knockback": "enchantment.knockback",
	"looting": "enchantment.lootBonus",
	"fortune": "enchantment.lootBonusDigger",
	"luck_of_the_sea": "enchantment.lootBonusFishing",
	"mending": "enchantment.mending",
	"respiration": "enchantment.oxygen",
	"protection": "enchantment.protect.all",
	"blast_protection": "enchantment.protect.explosion",
	"feather_falling": "enchantment.protect.fall",
	"fire_protection": "enchantment.protect.fire",
	"projectile_protection": "enchantment.protect.projectile",
	"soul_speed": "enchantment.soul_speed",
	"swift_sneak": "enchantment.swift_sneak",
	"thorns": "enchantment.thorns",
	"silk_touch": "enchantment.untouching",
	"depth_strider": "enchantment.waterWalker",
	"aqua_affinity": "enchantment.waterWorker",
	"channeling": "enchantment.tridentChanneling",
	"loyalty": "enchantment.tridentLoyalty",
	"riptide": "enchantment.tridentRiptide",
	"impaling": "enchantment.tridentImpaling",
	"1": "enchantment.level.1",
	"2": "enchantment.level.2",
	"3": "enchantment.level.3",
	"4": "enchantment.level.4",
	"5": "enchantment.level.5",
	"6": "enchantment.level.6",
	"7": "enchantment.level.7",
	"8": "enchantment.level.8",
	"9": "enchantment.level.9",
	"10": "enchantment.level.10"
};

function getDisplayLore(item, storageName, slot) {
	const lore = item.getLore() ?? [];
	const enchantInfo = getEnchantmentInfo(item);
	const rawtext = [];
	if (enchantInfo.hasEnchants) {
		for (let i = 0; i < enchantInfo.enchantList.length; i++) {
			const rawMsg = enchantInfo.enchantList[i];
			for (let j = 0; j < rawMsg.rawtext.length; j++) {
				rawtext.push(rawMsg.rawtext[j]);
			}
			if (i < enchantInfo.enchantList.length - 1) {
				rawtext.push({ text: "\n" });
			}
		}
	}
	if (lore.length > 0) {
		if (enchantInfo.hasEnchants) {
			rawtext.push({ text: "\n" });
		}
		for (let i = 0; i < lore.length; i++) {
			rawtext.push({ text: lore[i] });
			if (i < lore.length - 1) {
				rawtext.push({ text: "\n" });
			}
		}
	}

	if (item && item.typeId.includes("shulker_box")) {
		const cached = loadShulkerCache(storageName, slot);
		if (cached) {
			if (rawtext.length > 0) rawtext.push({ text: "\n" });
			if (cached.loading) {
				rawtext.push({ translate: "shopkeeper.shulker.loading" });
			} else if (cached.items && cached.items.length > 0) {
				for (let i = 0; i < cached.items.length; i++) {
					const cItem = cached.items[i];
					const nameParts = getItemNameRawtext(cItem);

					rawtext.push({ text: "§i" }, ...nameParts, { text: ` x${cItem.amount}` });

					if (cItem.enchantments && cItem.enchantments.length > 0) {
						for (const ench of cItem.enchantments) {
							const enchName = ENCHANT_MAP[ench.id] || ench.id;
							const lvlName = ENCHANT_MAP[String(ench.level)] || String(ench.level);
							rawtext.push({ text: "\n  §9" }, { translate: enchName }, { text: " " },
								ENCHANT_MAP[String(ench.level)] ? { translate: lvlName } : { text: lvlName });
						}
					}

					if (cItem.lore && cItem.lore.length > 0) {
						for (const l of cItem.lore) {
							rawtext.push({ text: `\n  ${l}` });
						}
					}

					if (i < cached.items.length - 1) {
						rawtext.push({ text: "\n" });
					}
				}
			} else {
				rawtext.push({ translate: "shopkeeper.shulker.empty" });
			}
		}
	}

	if (item && item.typeId.includes("bundle")) {
		const invComp = item.getComponent("minecraft:inventory");
		const bundleItems = [];
		if (invComp && invComp.container) {
			const container = invComp.container;
			for (let j = 0; j < container.size; j++) {
				const it = container.getItem(j);
				if (it) bundleItems.push(it);
			}
		}
		if (bundleItems.length > 0) {
				if (rawtext.length > 0) rawtext.push({ text: "\n" });
				for (let i = 0; i < bundleItems.length; i++) {
					const bItem = bundleItems[i];
					if (!bItem) continue;

					const nameParts = getItemNameRawtext(bItem);

					rawtext.push({ text: "§i" }, ...nameParts, { text: ` x${bItem.amount}` });

					const enchComp = bItem.getComponent && bItem.getComponent("minecraft:enchantable");
					if (enchComp) {
						const enchList = enchComp.getEnchantments();
						if (enchList && enchList.length > 0) {
							for (const ench of enchList) {
								const enchName = ENCHANT_MAP[ench.type.id] || ench.type.id;
								const lvlName = ENCHANT_MAP[String(ench.level)] || String(ench.level);
								rawtext.push({ text: "\n  §9" }, { translate: enchName }, { text: " " },
									ENCHANT_MAP[String(ench.level)] ? { translate: lvlName } : { text: lvlName });
							}
						}
					}

					const bLore = bItem.getLore && bItem.getLore();
					if (bLore && bLore.length > 0) {
						for (const l of bLore) {
							rawtext.push({ text: `\n  ${l}` });
						}
					}

					if (i < bundleItems.length - 1) {
						rawtext.push({ text: "\n" });
					}
				}
			} else {
				if (rawtext.length > 0) rawtext.push({ text: "\n" });
					rawtext.push({ translate: "shopkeeper.bundle.empty" });
			}
		}
	return { rawtext };
}

function getEnchantmentInfo(item) {
	if (!item) return { hasEnchants: false, enchantList: [] };
	const comp = item.getComponent("minecraft:enchantable");
	if (!comp) return { hasEnchants: false, enchantList: [] };
	const enchantments = comp.getEnchantments();
	if (!enchantments || enchantments.length === 0) {
		return { hasEnchants: false, enchantList: [] };
	}
	const list = [];
	for (let i = 0; i < enchantments.length; i++) {
		const ench = enchantments[i];
		const fullId = ench.type.id;
		const level = ench.level || 1;
		const enchantName = ENCHANT_MAP[fullId] || fullId;

		let levelPart;
		const levelKey = String(level);
		if (ENCHANT_MAP[levelKey]) {
			levelPart = { translate: ENCHANT_MAP[levelKey] };
		} else {
			levelPart = { text: String(level) };
		}

		list.push({
			rawtext: [
				{ text: "§9" },
				{ translate: enchantName },
				{ text: " " },
				levelPart
			]
		});
	}
	return {
		hasEnchants: list.length > 0,
		enchantList: list
	};
}

/**
 * Gửi thông báo có chèn TÊN ITEM đã bản địa hoá đúng cách.
 *
 * VẤN ĐỀ: sendTitle() đẩy `params` vào `with` của translate → mỗi phần tử
 * PHẢI là string. Nhưng tên item đã bản địa hoá là `{translate: "item.red_bundle"}`,
 * object không nhét vào `with` được. Nếu ép thành string thì lại in ra typeId thô
 * — đúng lỗi "item.red_bundle" trong ảnh.
 *
 * CÁCH GIẢI: không dùng `with`. Tự dựng rawtext gồm 3 phần:
 *   [prefix] [key đã cắt %s] [tên item dạng {translate: lk} hoặc {text: nameTag}]
 * Client resolve `{translate}` theo ngôn ngữ người chơi, nên tên item đúng.
 *
 * `key` phải là chuỗi có chứa `%s`; ta cắt bỏ `%s` rồi nối tên item vào sau,
 * giữ nguyên màu sắc của phần trước.
 */
function sendItemTitle(player, key, item) {
	const nameParts = getItemNameRawtext(item);

	// Lấy chuỗi gốc của key để biết nó có %s hay không. Script API không có hàm
	// resolve .lang, nên ta không đọc được nội dung — thay vào đó dựng rawtext
	// gồm [key-không-tham-số] + [tên item]. Với các key kết thúc bằng "%s",
	// client sẽ render "%s" thành tên item khi ta truyền qua `with`; mà `with`
	// không nhận object. Vì vậy ta TÁCH: dùng translate với chuỗi rỗng cho `%s`
	// (Minecraft bỏ qua %s thiếu tham số thành chuỗi rỗng), rồi nối tên item.
	player.sendMessage({
			rawtext: [
			{ translate: "shopkeeper.prefix" },
			{ translate: key, with: [""] },
			...nameParts,
		]
	});
}

/**
 * Tên hiển thị của một item, theo thứ tự ưu tiên:
 *   1. nameTag  (tên người chơi đặt — LUÔN thắng)
 *   2. localizationKey (tên đã bản địa hoá, resolve qua .lang của vanilla/addon)
 *   3. typeId   (fallback cuối, hiện dạng thô "item.red_bundle")
 *
 * Mọi truy cập thuộc tính đều bọc try/catch vì hàm này nhận CẢ ItemStack sống
 * lẫn plain record:
 *  - ItemStack invalid (entity nguồn chết) throw ở mọi property;
 *  - ItemStack.localizationKey được đánh dấu @throws EngineError trong API.
 * Nếu đọc thô không bọc, hàm ném ra ngoài → cả form không render được.
 */
function getItemDisplayName(item) {
	if (!item) return "Unknown";

	try {
		if (typeof item.nameTag === "string" && item.nameTag.trim() !== "") {
			return item.nameTag;
		}
	} catch (_) {}

	// plainLocalizationKey tự bọc try/catch + có fallback qua item.type.
	const lk = (() => { try { return plainLocalizationKey(item); } catch (_) { return null; } })();
	if (lk) {
		return { rawtext: [{ translate: lk }] };
	}

	try { return item.typeId || "Unknown"; } catch (_) { return "Unknown"; }
}

const PROGRESS_KEY = "shopkeeper:progress:";
const DAILY_ORDER_PROGRESS_KEY = "shopkeeper:daily-orders:";

function utcDateKey(now = new Date()) {
	return now.toISOString().slice(0, 10);
}

function dailyOrderProgress(player, shopName, now = new Date()) {
	const today = utcDateKey(now);
	try {
		const saved = JSON.parse(player.getDynamicProperty(DAILY_ORDER_PROGRESS_KEY + shopName) || "{}");
		if (saved && saved.date === today && typeof saved.orderId === "string") {
			return {
				date: today,
				orderId: saved.orderId,
				progress: Math.max(0, Math.floor(Number(saved.progress) || 0)),
				completed: saved.completed === true
			};
		}
	} catch (e) {
		log.err("flow", e, { action: "dailyOrderProgress", shopName });
	}
	return { date: today, orderId: "", progress: 0, completed: false };
}

function currentOrderProgress(player, shopName, order) {
	const progress = dailyOrderProgress(player, shopName);
	if (order && progress.date !== order.date) return { date: order.date, orderId: "", progress: 0, completed: false };
	if (order && progress.orderId === order.path && order.id !== order.path) {
		progress.orderId = order.id;
		saveDailyOrderProgress(player, shopName, progress);
	}
	return progress;
}

function saveDailyOrderProgress(player, shopName, progress) {
	try {
		player.setDynamicProperty(DAILY_ORDER_PROGRESS_KEY + shopName, JSON.stringify(progress));
		return true;
	} catch (e) {
		log.err("flow", e, { action: "saveDailyOrderProgress", shopName });
		return false;
	}
}

function itemIdentityMatches(a, b) {
	if (!a || !b) return false;
	try {
		const left = a.clone();
		const right = b.clone();
		left.amount = 1;
		right.amount = 1;
		return itemMatches(left, right);
	} catch (_) {
		return itemMatches(a, b);
	}
}

function removeMatchingAmount(inventory, template, count) {
	let remaining = count;
	for (let i = 0; i < inventory.size && remaining > 0; i++) {
		const stack = inventory.getItem(i);
		if (!itemIdentityMatches(stack, template)) continue;
		const take = Math.min(stack.amount, remaining);
		if (take >= stack.amount) inventory.setItem(i, undefined);
		else { stack.amount -= take; inventory.setItem(i, stack); }
		remaining -= take;
	}
	return remaining === 0;
}

function playerShopProgress(player, shopName) {
	try {
		const entry = JSON.parse(player.getDynamicProperty(PROGRESS_KEY + shopName) || "{}");
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid progress");
		if (!entry.quests || typeof entry.quests !== "object") entry.quests = {};
		return entry;
	} catch (e) {
		log.err("flow", e, { action: "playerShopProgress", shopName });
		return { purchases: 0, quests: {} };
	}
}

// A price may exceed one physical stack (for example a 100% surcharge on 64).
// Keep ItemStack itself valid and carry the required count separately.
const ingredientAmounts = new WeakMap();
function ingredientAmount(item) {
	return item ? (ingredientAmounts.get(item) ?? item.amount ?? 1) : 0;
}

function discountedIngredients(ingredients, discount) {
	if (!discount) return ingredients;
	return ingredients.map(item => {
		if (!item) return item;
		const copy = typeof item.clone === "function" ? item.clone() : { ...item };
		const required = discountedAmount(item.amount, discount);
		let maxStack = 64;
		try { if (Number.isInteger(copy.maxAmount) && copy.maxAmount > 0) maxStack = copy.maxAmount; } catch (_) {}
		if (required <= maxStack) copy.amount = required;
		ingredientAmounts.set(copy, required);
		return copy;
	});
}

function questStatus(entry, tradeNode, policy) {
	const id = tradeNode.tradeId || tradeNode.namespace;
	const mode = policy.questMode || "repeat";
	const saved = entry.quests[id] ?? entry.quests[tradeNode.namespace] ?? 0;
	const target = Number.isInteger(saved?.target) && saved.target > 0 ? saved.target : policy.questTarget;
	if (mode === "repeat") return { progress: Math.max(0, Number(typeof saved === "object" ? saved.progress : saved) || 0), completed: false, target };
	if (!saved || typeof saved !== "object") return { progress: 0, completed: false, target: policy.questTarget };
	if (mode === "daily" && saved.date !== utcDateKey()) return { progress: 0, completed: false, target: policy.questTarget };
	return { progress: Math.max(0, Number(saved.progress) || 0), completed: saved.completed === true, target };
}

function prepareQuestReward(player, shopName, tradeNode, sellItem, count) {
	const policy = effectiveOfferPolicy(tradeNode);
	if (!policy || Number(policy.questTarget) <= 0) return { ok: true, ids: [] };
	const entry = playerShopProgress(player, shopName);
	const status = questStatus(entry, tradeNode, policy);
	if (status.completed) return { ok: true, ids: [] };
	const quest = advanceQuest(status.progress, status.target, count);
	const rewardCount = policy.questMode === "repeat" ? quest.rewards : Math.min(1, quest.rewards);
	if (!rewardCount) return { ok: true, ids: [] };
	return stageMailboxReward(player, sellItem, (sellItem.amount || 1) * rewardCount * (policy.questRewardStacks || 1), `quest:${shopName}`);
}

function recordSuccessfulTrades(player, shopName, tradeNode, sellItem, count, inventory, quiet = false, preparedReward = null) {
	const entry = playerShopProgress(player, shopName);
	entry.purchases = Math.max(0, Number(entry.purchases) || 0) + count;
	const policy = effectiveOfferPolicy(tradeNode);
	if (!policy) return;
	const enabled = Number(policy.questTarget) > 0;
	const id = tradeNode.tradeId || tradeNode.namespace;
	const mode = policy.questMode || "repeat";
	const status = questStatus(entry, tradeNode, policy);
	const target = status.target;
	const quest = !enabled || status.completed ? { progress: status.progress, rewards: 0 } : advanceQuest(status.progress, target, count);
	if (enabled) {
		if (mode === "repeat") entry.quests[id] = { progress: quest.rewards ? Math.min(quest.progress, policy.questTarget - 1) : quest.progress,
			target: quest.rewards ? policy.questTarget : target };
		else entry.quests[id] = { progress: Math.min(target, status.progress + count), target,
			completed: quest.rewards > 0 || status.completed,
			...(mode === "daily" ? { date: utcDateKey() } : {}) };
	}
	const rewardCount = mode === "repeat" ? quest.rewards : Math.min(1, quest.rewards);
	let reward = preparedReward || { ok: true, ids: [] };
	if (rewardCount > 0) {
		if (!preparedReward) {
			const expected = (sellItem.amount || 1) * rewardCount * (policy.questRewardStacks || 1);
			reward = stageMailboxReward(player, sellItem, expected, `quest:${shopName}`);
		}
		if (!reward.ok) { if (!quiet) sendTitle(player, "shopkeeper.mailbox.write_error"); return { failed: 1, queued: 0 }; }
	}
	try {
		player.setDynamicProperty(PROGRESS_KEY + shopName, JSON.stringify(entry));
	} catch (e) {
		// The sale has already committed. Keep and activate a staged reward even if
		// progress persistence fails, so the player never loses the physical item.
		if (reward.ids.length) deliverMailboxReward(player, reward.ids);
		log.err("flow", e, { action: "recordSuccessfulTrades", shopName });
		if (!quiet) sendTitle(player, "shopkeeper.mailbox.write_error");
		return { failed: 1, queued: 0 };
	}
	if (rewardCount > 0) {
		const delivery = deliverMailboxReward(player, reward.ids);
		if (!quiet) {
			if (delivery.failed) sendTitle(player, "shopkeeper.mailbox.write_error");
			else if (delivery.queued) sendTitle(player, "shopkeeper.mailbox.queued", [String(delivery.queued)]);
			else sendTitle(player, "shopkeeper.quest.complete", [String(rewardCount)]);
		}
		return delivery;
	}
	return { failed: 0, queued: 0 };
}

function activeTrade(rootName, tradeNode, link) {
	const root = loadTradeRoot(rootName);
	const node = (getNode(root, link)?.children || []).find(child => child?.namespace === tradeNode.namespace);
	if (!node) return null;
	const policy = effectiveOfferPolicy(node);
	if (!policy || !effectiveShopPolicy(root)) return null;
	const previousStock = node.stockRemaining, previousRestock = node.restockAt;
	const stock = availableStock(node, Date.now(), policy);
	if ((node.stockRemaining !== previousStock || node.restockAt !== previousRestock) && !saveTradeRoot(rootName, root)) {
		node.stockRemaining = previousStock;
		node.restockAt = previousRestock;
		return null;
	}
	return { root, node, stock, policy };
}

function stockDisplay(rootName, root, node) {
	const policy = effectiveOfferPolicy(node);
	if (!policy) return { rawtext: [] };
	const previousStock = node.stockRemaining, previousRestock = node.restockAt;
	const now = Date.now();
	const remaining = availableStock(node, now, policy);
	if ((node.stockRemaining !== previousStock || node.restockAt !== previousRestock) && !saveTradeRoot(rootName, root)) {
		node.stockRemaining = previousStock;
		node.restockAt = previousRestock;
		return { rawtext: [{ translate: "shopkeeper.policy.save.failed" }] };
	}
	if (!Number.isFinite(remaining)) return { rawtext: [{ translate: "shopkeeper.stock.unlimited" }] };
	const rawtext = [{ translate: "shopkeeper.stock.count", with: [String(remaining), String(policy.stockMax)] }];
	const next = restockTime(node, now, policy);
	if (next !== null) rawtext.push({ text: "\n" }, { translate: "shopkeeper.stock.refill", with: [String(Math.ceil((next - now) / 60000)), new Date(next).toISOString().replace("T", " ").slice(0, 16)] });
	return { rawtext };
}

function showOutOfStock(player, trade) {
	const next = restockTime(trade.node, Date.now(), trade.policy);
	if (next === null) return sendTitle(player, "shopkeeper.stock.empty");
	sendTitle(player, "shopkeeper.stock.empty.eta", [String(Math.ceil((next - Date.now()) / 60000)), new Date(next).toISOString().replace("T", " ").slice(0, 16)]);
}

function matchingGroup(player, policy) {
	if (!player || !policy?.groups?.length) return null;
	let selected = null;
	for (const group of policy.groups) {
		let matches = false;
		try {
			if (group.source === "tag") matches = player.hasTag(group.value);
			else {
				const score = mc.world.scoreboard.getObjective(group.value)?.getScore(player);
				matches = Number.isInteger(score) && score >= group.min && score <= group.max;
			}
		} catch (_) {}
		if (!matches) continue;
		if (group.deny) return group;
		if (!selected || group.priority > selected.priority || (group.priority === selected.priority && group.id < selected.id)) selected = group;
	}
	return selected;
}

function linkedEventIds(offerPolicy) {
	return Array.isArray(offerPolicy?.calendarIds) ? offerPolicy.calendarIds : offerPolicy?.calendarId ? [offerPolicy.calendarId] : [];
}

function activeOfferEvent(offerPolicy, now = Date.now()) {
	let selected = null;
	for (const id of linkedEventIds(offerPolicy)) {
		try {
			const event = policyStore.get("event", id, now)?.data;
			if (!event || !eventWindow(event, now)?.active) continue;
			if (!selected || event.priority > selected.event.priority || (event.priority === selected.event.priority && id < selected.id)) {
				selected = { id, event };
			}
		} catch (_) {}
	}
	return selected?.event || null;
}

function effectiveReduction(player, shopName, root, node, path, dailyNamespace, purchasesOverride) {
	const shopPolicy = effectiveShopPolicy(root);
	const offerPolicy = effectiveOfferPolicy(node);
	if (!shopPolicy || !offerPolicy) return 0;
	const purchases = purchasesOverride === undefined ? playerShopProgress(player, shopName).purchases : purchasesOverride;
	const special = shopPolicy.dailySpecialEnabled && (dailyNamespace === undefined ? getDailySpecialNamespace(shopName, root) : dailyNamespace) === path;
	return policyDiscount(shopPolicy, purchases, matchingGroup(player, shopPolicy)?.discount || 0,
		activeOfferEvent(offerPolicy)?.discount || 0, special);
}

function tradeAccessStatus(root, node, player, now = Date.now()) {
	const shopPolicy = effectiveShopPolicy(root);
	const offerPolicy = effectiveOfferPolicy(node);
	if (!shopPolicy || !offerPolicy) return "policy";
	const eventOpen = !linkedEventIds(offerPolicy).length || !!activeOfferEvent(offerPolicy, now);
	return tradeAccessReason(shopPolicy, offerPolicy, root.totalSales, now, eventOpen,
		!!matchingGroup(player, shopPolicy)?.deny);
}

function isTradeOpen(root, node, player, now = Date.now()) {
	return tradeAccessStatus(root, node, player, now) === "open";
}

function fixedDailyChoice(shopName, kind, choices) {
	const now = Date.now();
	const date = utcDateKey(new Date(now));
	const key = `shopkeeper:rotation:${kind}:${shopName}`;
	try {
		const old = JSON.parse(mc.world.getDynamicProperty(key) || "null");
		if (old?.date === date) {
			if (old.id !== null || choices.length === 0) {
				const choice = choices.find(candidate => candidate.id === old.id);
				if (!choice || (old.ingredientKey && (old.ingredientKey !== itemKeyOf(choice.ingredient) || old.rewardKey !== itemKeyOf(choice.reward)))) return null;
				return old.target ? { ...choice, target: old.target, date } : { ...choice, date };
			}
		}
		// A missing storage entity can make the list empty temporarily. Never
		// freeze that transient state as today's permanent "no order".
		if (choices.length === 0) return null;
		const picked = dailyOrderCandidate(`${shopName}:${kind}`, choices, new Date(now));
		if (!picked) return null;
		const raw = JSON.stringify({ date, id: picked?.id || null, target: picked?.target || null,
			ingredientKey: picked?.ingredient ? itemKeyOf(picked.ingredient) : null,
			rewardKey: picked?.reward ? itemKeyOf(picked.reward) : null });
		mc.world.setDynamicProperty(key, raw);
		if (mc.world.getDynamicProperty(key) !== raw) return null;
		return picked ? { ...picked, date } : null;
	} catch (e) {
		log.err("trade", e, { action: "fixedDailyChoice", shopName, kind });
		return null;
	}
}

function getDailySpecialNamespace(shopName, root) {
	if (!effectiveShopPolicy(root)?.dailySpecialEnabled) return null;
	const namespaces = [];
	const shopNamespace = String(shopName).toLowerCase();
	function collect(node, parentPath = "") {
		for (const child of node?.children || []) {
			const path = parentPath ? `${parentPath}/${child.namespace}` : child.namespace;
			if (child.type === "item" && effectiveOfferPolicy(child)?.dailySpecialEligible && isTradeOpen(root, child)) namespaces.push(`${shopNamespace}:${path}`);
			else if (child.children) collect(child, path);
		}
	}
	collect(root);
	const selected = fixedDailyChoice(shopName, "special", namespaces.map(id => ({ id })));
	return selected ? selected.id.slice(shopNamespace.length + 1) : null;
}

function getDailyOrder(shopName, root, player) {
	if (!effectiveShopPolicy(root)?.dailyOrderEnabled) return null;
	const candidates = [];
	function collect(node, parentPath = "") {
		for (const child of node?.children || []) {
			const path = parentPath ? `${parentPath}/${child.namespace}` : child.namespace;
			if (child.type === "item") {
				const policy = effectiveOfferPolicy(child);
				const slot = Number(child.dailyOrderIngredientSlot);
				const target = Number(policy?.dailyOrderTarget);
				if (policy?.dailyOrderEnabled !== true || !Number.isInteger(slot) || slot < 1 || slot > 9 || !Number.isInteger(target) || target < 1 || !isTradeOpen(root, child)) continue;
				const storageName = child.storage ?? shopName;
				const offset = child.storageOffset || 0;
				// Delivery and NBT matching require real ItemStacks; display records
				// from the DP cache cannot be cloned or prove hidden item identity.
				let reward = null, ingredient = null;
				try { reward = Storage.getLive(player, storageName, offset); } catch (_) {}
				try { ingredient = Storage.getLive(player, storageName, offset + slot); } catch (_) {}
				if (!reward || !ingredient) continue;
				candidates.push({ id: child.tradeId || path, path, node: child, storageName, offset, reward, ingredient, target });
			} else if (Array.isArray(child.children)) {
				collect(child, path);
			}
		}
	}
	collect(root);
	const selected = fixedDailyChoice(shopName, "order", candidates);
	return selected && isTradeOpen(root, selected.node, player) ? selected : null;
}

function openDailyOrderBoard(player, shopName) {
	const root = loadTradeRoot(shopName);
	if (!root) return;
	const order = getDailyOrder(shopName, root, player);
	const progress = currentOrderProgress(player, shopName, order);
	const form = new ActionFormData().title({ translate: "shopkeeper.daily.order.title" });
	if (!order) {
		form.body({ rawtext: [{ translate: "shopkeeper.daily.order.none" }] });
		form.button({ translate: "shopkeeper.back" });
		_guardForm(form.show(player), "dailyOrderBoard.empty");
		return;
	}
	const remaining = Math.max(0, order.target - (progress.orderId === order.id ? progress.progress : 0));
	const body = [
		{ translate: "shopkeeper.daily.order.requested.label" }, { text: " " }, ...getItemNameRawtext(order.ingredient),
		{ text: "\n" }, { translate: "shopkeeper.daily.order.progress", with: [String(progress.orderId === order.id ? progress.progress : 0), String(order.target)] },
		{ text: "\n" }, { translate: "shopkeeper.daily.order.remaining", with: [String(remaining)] },
		{ text: "\n" }, { translate: "shopkeeper.daily.order.reward.label" }, { text: " " }, ...getItemNameRawtext(order.reward)
	];
	if (progress.completed) body.push({ text: "\n" }, { translate: "shopkeeper.daily.order.already.completed" });
	form.body({ rawtext: body });
	form.button({ translate: progress.completed ? "shopkeeper.daily.order.already.completed" : "shopkeeper.daily.order.deliver" });
	_guardForm(form.show(player).then(res => {
		if (!isPlayerValid(player) || res.canceled || res.selection !== 0 || progress.completed) return;
		promptDailyOrderDelivery(player, shopName, order.id, order.date);
	}), "dailyOrderBoard");
}

function promptDailyOrderDelivery(player, shopName, expectedOrderId, expectedDate) {
	const root = loadTradeRoot(shopName);
	const order = root && getDailyOrder(shopName, root, player);
	if (!order || order.id !== expectedOrderId || order.date !== expectedDate) return openDailyOrderBoard(player, shopName);
	const progress = currentOrderProgress(player, shopName, order);
	if (progress.completed) {
		sendTitle(player, "shopkeeper.daily.order.already.completed");
		return;
	}
	const form = new ModalFormData().title({ translate: "shopkeeper.daily.order.title" })
		.textField({ translate: "shopkeeper.daily.order.amount.prompt" }, "1", { defaultValue: "1" });
	_guardForm(form.show(player).then(res => {
		if (!isPlayerValid(player) || res.canceled) return;
		const amount = Number(res.formValues?.[0]);
		if (!Number.isInteger(amount) || amount < 1) {
			sendTitle(player, "shopkeeper.daily.order.amount.invalid");
			return;
		}
		const latestRoot = loadTradeRoot(shopName);
		const currentOrder = latestRoot && getDailyOrder(shopName, latestRoot, player);
		const currentProgress = currentOrderProgress(player, shopName, currentOrder);
		if (!currentOrder || currentOrder.id !== expectedOrderId || currentOrder.date !== expectedDate || currentProgress.completed) {
			sendTitle(player, currentProgress.completed ? "shopkeeper.daily.order.already.completed" : "shopkeeper.daily.order.none");
			return;
		}
		if (utcDateKey() !== expectedDate) return openDailyOrderBoard(player, shopName);
		const needed = Math.max(0, currentOrder.target - (currentProgress.orderId === currentOrder.id ? currentProgress.progress : 0));
		const accepted = Math.min(amount, needed);
		const inventory = player.getComponent("minecraft:inventory").container;
		let available = 0;
		for (let i = 0; i < inventory.size; i++) {
			const stack = inventory.getItem(i);
			if (itemIdentityMatches(stack, currentOrder.ingredient)) available += stack.amount;
		}
		if (available < accepted) {
			sendTitle(player, "shopkeeper.daily.order.amount.insufficient");
			return;
		}
		const reward = accepted === needed
			? stageMailboxReward(player, currentOrder.reward, currentOrder.reward.amount || 1, `order:${shopName}`)
			: { ok: true, ids: [] };
		if (!reward.ok) { sendTitle(player, "shopkeeper.mailbox.stopped"); return; }
		if (!removeMatchingAmount(inventory, currentOrder.ingredient, accepted)) {
			for (const id of reward.ids) if (!Mailbox.cancel(player, id)) log.err("flow", new Error("Reward cancellation failed"), { action: "cancelReward", id, player: player.id });
			sendTitle(player, "shopkeeper.daily.order.amount.insufficient");
			return;
		}
		const next = {
			date: expectedDate, orderId: currentOrder.id,
			progress: (currentProgress.orderId === currentOrder.id ? currentProgress.progress : 0) + accepted,
			completed: false
		};
		if (next.progress >= currentOrder.target) {
			next.progress = currentOrder.target;
			next.completed = true;
		}
		if (!saveDailyOrderProgress(player, shopName, next)) {
			for (const id of reward.ids) if (!Mailbox.cancel(player, id)) log.err("flow", new Error("Reward cancellation failed"), { action: "cancelReward", id, player: player.id });
			const result = addItemCountSafe(inventory, currentOrder.ingredient, accepted);
			const spawned = spawnLeftovers(player, result.leftovers);
			const missing = result.failed + result.uncertain + result.leftovers.reduce((n, item) => n + item.amount, 0) - spawned;
			if (missing) reportUndeliveredReward(player, "orderRefund", missing);
			return;
		}
		if (next.completed) {
			const delivery = deliverMailboxReward(player, reward.ids);
			if (delivery.failed) sendTitle(player, "shopkeeper.mailbox.write_error");
			else if (delivery.queued) sendTitle(player, "shopkeeper.mailbox.queued", [String(delivery.queued)]);
			else player.sendMessage({ rawtext: [
				{ translate: "shopkeeper.prefix" },
				{ translate: "shopkeeper.daily.order.delivery.completed" },
				...getItemNameRawtext(currentOrder.reward)
			] });
		} else {
			sendTitle(player, "shopkeeper.daily.order.delivery.progress", [String(accepted), String(next.progress), String(currentOrder.target)]);
		}
		openDailyOrderBoard(player, shopName);
	}), "dailyOrderDelivery");
}

function checkTradeAccess(player, trade) {
	const status = tradeAccessStatus(trade.root, trade.node, player);
	if (status === "open") return true;
	if (status === "season") { sendTitle(player, "shopkeeper.season.closed"); return false; }
	if (status === "level") {
		sendTitle(player, "shopkeeper.level.locked", [String(effectiveOfferPolicy(trade.node).requiredLevel)]); return false;
	}
	if (status === "event") {
		const offerPolicy = effectiveOfferPolicy(trade.node);
		let next = null;
		for (const id of linkedEventIds(offerPolicy)) {
			try {
				const start = eventWindow(policyStore.get("event", id)?.data)?.nextStart;
				if (start && (!next || start < next)) next = start;
			} catch (_) {}
		}
		if (next) sendTitle(player, "shopkeeper.event.opens", [new Date(next).toISOString().replace("T", " ").slice(0, 16)]);
		else sendTitle(player, "shopkeeper.event.closed");
		return false;
	}
	sendTitle(player, "shopkeeper.policy.blocked");
	return false;
}

function commitSale(rootName, trade, count) {
	const previousStock = trade.node.stockRemaining;
	const previousSales = trade.root.totalSales;
	if (Number.isFinite(trade.stock)) trade.node.stockRemaining = Math.max(0, trade.stock - count);
	trade.root.totalSales = Math.max(0, Number(trade.root.totalSales) || 0) + count;
	if (saveTradeRoot(rootName, trade.root)) return true;
	trade.node.stockRemaining = previousStock;
	trade.root.totalSales = previousSales;
	return false;
}

function getItemNameRawtext(item) {
	const name = getItemDisplayName(item);
	if (typeof name === "string") return [{ text: name }];
	if (name?.rawtext && Array.isArray(name.rawtext)) return name.rawtext;
	if (name?.translate) return [name];
	return [{ text: "Unknown" }];
}

function selectItemUi(player, shopId, link) { return isActionFormMode(mc.world) ? selectItemUi_AF(player, shopId, link) : selectItemUi_Chest(player, shopId, link); }

function selectItemUi_AF(player, shopId, link) {
	log.open("selectItemUi", { player: player.name, shopId, link });
	// ActionForm edition: KHONG mo form chon tu inventory. Admin cam item tren
	// tay roi giu / right click -> beforeEvents.itemUse tra ve item can set.
	// Cancel (sneak / doi slot / tay khong / timeout / tool) = dong im lang.
	beginItemPick(player, {
		target: "sell",
		onDone: (item) => {
			const data = loadTradeRoot(shopId);
			if (!data) return;
			let ch;
			if (data.shop_type === "item" && data.children && data.children.length > 0) {
				ch = data.children[0];
				ch.type = "item";
				ch.namespace = shopId;
				ch.display_name = getItemDisplayName(item);
				ch.storage = shopId;
				if (ch.storageOffset === undefined) ch.storageOffset = 0;
			} else {
				ch = {
					type: "item",
					namespace: shopId,
					display_name: getItemDisplayName(item),
					storage: shopId,
					storageOffset: 0,
					ingredientSlots: TRADE_INGREDIENT_SLOTS
				};
				if (!data.children) data.children = [];
				data.children.push(ch);
			}
			if (ch.storageOffset === undefined) ch.storageOffset = 0;
			if (!ch.tradeId) ch.tradeId = newTradeId();
			if (!ch.offerPolicyId) ch.offerPolicyId = "default";
			saveTradeRoot(shopId, data);
			Storage.set(player, shopId, ch.storageOffset + 0, item.clone());
			sendTitle(player, "shopkeeper.item.added");
			// Delay de Storage.set kip flush truoc khi UI doc getAll.
			mc.system.run(() => openCraft(player, shopId, ch, "", null));
		}
	});
}

function selectItemUi_Chest(player, shopId, link) {
	log.open("selectItemUi", { player: player.name, shopId, link });
	selectItemFromInventory(player, null, (invIndex) => {
		if (invIndex === null) {
			// For Vật phẩm (item) shop, on cancel during choose: if no child yet, do nothing (avoid folder).
			// Only fallback to folder for non-item or if child exists.
			const r = loadTradeRoot(shopId);
			// Chỉ shop "Vật phẩm" mới quay lại UI trade. Shop Thư mục Set là dạng
			// lưới nên phải mở folderSetUi, không được rơi vào enhancedTradeUi.
			const isItem = isItemShopRoot(r);
			const isSet = !!(r && r.shop_type === "folderSet");
			if (isItem && r.children && r.children.length > 0) {
				const ch = r.children[0];
				enhancedTradeUi(player, shopId, ch, "");
			} else if (isSet) {
				folderSetUi(player, shopId, "", 0);
			} else if (!isItem) {
				folderUi(player, shopId, "");
			}
			// else: item shop, no child yet -> silent cancel, next NPC click will re-trigger select for admin
			return;
		}
		const inv = player.getComponent("minecraft:inventory").container;
		const item = inv.getItem(invIndex);
		if (!item) {
			sendTitle(player, "shopkeeper.item.invalid");
			return;
		}
		const data = loadTradeRoot(shopId);
		if (!data) return;

		// For Vật phẩm item shop, ensure single child at [0], do not dupe
		let ch;
		if (data.shop_type === "item" && data.children && data.children.length > 0) {
			ch = data.children[0];
			ch.type = "item";
			ch.namespace = shopId;
			ch.display_name = getItemDisplayName(item);
			ch.storage = shopId;
			if (ch.storageOffset === undefined) ch.storageOffset = 0;
		} else {
			ch = {
				type: "item",
				namespace: shopId,
				display_name: getItemDisplayName(item),
				storage: shopId,
				storageOffset: 0
			};
			if (!data.children) data.children = [];
			data.children.push(ch);
		}
		if (ch.storageOffset === undefined) ch.storageOffset = 0;
		if (!ch.tradeId) ch.tradeId = newTradeId();
		if (!ch.offerPolicyId) ch.offerPolicyId = "default";
		saveTradeRoot(shopId, data);
		if (!storageWriteForUi(player, shopId, ch.storageOffset + 0, item.clone()).ok) return;
		sendTitle(player, "shopkeeper.item.added");
		// Delay the UI open (and any immediate getAll inside enhancedTradeUi) 
		// to give the queued spawn + delayed write in Storage.set time to complete.
		// This prevents the "no sell item" path from re-showing the select UI.
		mc.system.run(() => {
			enhancedTradeUi(player, shopId, ch, "");
		});
	});
}

const toolEntityUseTick = new WeakMap();
const toolBlockUseTick = new WeakMap();
const pendingTradeImports = new WeakMap();

function isContainerBlock(block) {
	const id = block?.typeId || "";
	return id === "minecraft:chest" || id === "minecraft:trapped_chest" || id === "minecraft:barrel" || id.endsWith("_shulker_box");
}

mc.world.beforeEvents.playerInteractWithBlock.subscribe(ev => {
	const { player, block, itemStack } = ev;
	if (!player?.hasTag("admin") || itemStack?.typeId !== "shopkeeper:tool") return;
	toolBlockUseTick.set(player, mc.system.currentTick);
	const importState = pendingTradeImports.get(player);
	if (!isContainerBlock(block) || !importState) return;
	ev.cancel = true;
	if (importState.phase !== "awaitingContainer") return sendTitle(player, "shopkeeper.tool.import.ready");
	mc.system.runTimeout(() => {
		try {
			if (pendingTradeImports.get(player)?.phase !== "awaitingContainer") return;
			const container = block.getComponent("inventory")?.container;
			const items = Array.from({ length: 10 }, (_, slot) => container?.getItem(slot)?.clone() ?? null);
			if (!items[0]) return sendTitle(player, "shopkeeper.item.notfound");
			pendingTradeImports.set(player, { phase: "awaitingShop", items });
			sendTitle(player, "shopkeeper.tool.import.ready");
		} catch (error) {
			log.err("ui", error, { action: "toolImport.readContainer", player: player.name });
		}
	}, 1);
});

function storeImportedTrade(player, rootName, link, items, setSlot) { return isActionFormMode(mc.world) ? storeImportedTrade_AF(player, rootName, link, items, setSlot) : storeImportedTrade_Chest(player, rootName, link, items, setSlot); }

function storeImportedTrade_AF(player, rootName, link, items, setSlot) {
	if (!player.hasTag("admin") || !items?.[0]) return;
	const root = loadTradeRoot(rootName);
	const node = root && getNode(root, link);
	if (!node) return;
	const offset = getFreeOffset(root, TRADE_BLOCK_NEW, rootName);
	if (offset + TRADE_BLOCK_NEW - 1 > STORAGE_MAX_SLOT) return sendTitle(player, "shopkeeper.storage.full");
	let trade;
	if (setSlot !== undefined) {
		if (!node.children) node.children = [];
		if (node.children.some(child => child.slot === setSlot)) return;
		trade = { type: "item", slot: setSlot, namespace: nextChildNamespace(node.children, "trade"), tradeId: newTradeId(), offerPolicyId: "default", display_name: getItemDisplayName(items[0]), storage: rootName, storageOffset: offset, ingredientSlots: TRADE_INGREDIENT_SLOTS };
		node.children.push(trade);
	} else {
		trade = { type: "item", namespace: nextChildNamespace(node.children, "trade"), tradeId: newTradeId(), offerPolicyId: "default", display_name: getItemDisplayName(items[0]), storage: rootName, storageOffset: offset, ingredientSlots: TRADE_INGREDIENT_SLOTS };
		node.children = node.children || [];
		node.children.push(trade);
	}
	if (!saveTradeRoot(rootName, root)) return;
	const storageName = trade.storage ?? rootName;
	for (let i = 0; i < tradeBlockSize(trade); i++) Storage.set(player, storageName, offset + i, items[i]?.clone());
	sendTitle(player, "shopkeeper.trade.item.created");
}

function storeImportedTrade_Chest(player, rootName, link, items, setSlot) {
	if (!player.hasTag("admin") || !items?.[0]) return;
	const root = loadTradeRoot(rootName);
	const node = root && getNode(root, link);
	if (!node) return;
	const offset = getFreeOffset(root, rootName);
	if (offset + 9 > STORAGE_MAX_SLOT) return sendTitle(player, "shopkeeper.storage.full");
	let trade;
	if (setSlot !== undefined) {
		if (!node.children) node.children = [];
		if (node.children.some(child => child.slot === setSlot)) return;
		trade = { type: "item", slot: setSlot, namespace: nextChildNamespace(node.children, "trade"), tradeId: newTradeId(), offerPolicyId: "default", display_name: getItemDisplayName(items[0]), storage: rootName, storageOffset: offset };
		node.children.push(trade);
	} else {
		trade = { type: "item", namespace: nextChildNamespace(node.children, "trade"), tradeId: newTradeId(), offerPolicyId: "default", display_name: getItemDisplayName(items[0]), storage: rootName, storageOffset: offset };
		node.children = node.children || [];
		node.children.push(trade);
	}
	if (!saveTradeRoot(rootName, root)) return;
	const storageName = trade.storage ?? rootName;
	for (let i = 0; i < 10; i++) {
		if (!storageWriteForUi(player, storageName, offset + i, items[i]?.clone()).ok) return;
	}
	sendTitle(player, "shopkeeper.trade.item.created");
}

function importFolderUi(player, rootName, link, items, page = 0, back = null) { return isActionFormMode(mc.world) ? importFolderUi_AF(player, rootName, link, items, page, back) : importFolderUi_Chest(player, rootName, link, items, page, back); }

function importFolderUi_AF(player, rootName, link, items, page = 0, back = null) {
	const root = loadTradeRoot(rootName);
	const node = root && getNode(root, link);
	if (!node) return;
	const children = node.children || [];
	const maxPage = Math.max(0, Math.ceil(children.length / 28) - 1);
	page = Math.max(0, Math.min(page, maxPage));
	const form = new ChestFormData("54").title(maxPage ? `${node.display_name ?? rootName} (${page + 1}/${maxPage + 1})` : node.display_name ?? rootName);
	applyFolderPattern(form);
	const inventory = player.getComponent("minecraft:inventory")?.container;
	const inventoryCounts = new Map();
	if (inventory) for (let i = 0; i < inventory.size; i++) {
		const item = inventory.getItem(i);
		if (item) {
			const key = JSON.stringify(normalizeItem(item));
			inventoryCounts.set(key, (inventoryCounts.get(key) || 0) + item.amount);
		}
	}
	// Hoist khỏi vòng lặp con: namespace phụ thuộc root + ngày, không đổi theo từng child.
	const dailyNamespace = getDailySpecialNamespace(rootName, root);
	for (let i = page * 28; i < Math.min(children.length, (page + 1) * 28); i++) {
		const child = children[i];
		const row = Math.floor((i - page * 28) / 7) + 1;
		const col = (i - page * 28) % 7 + 1;
		const slot = row * 9 + col;
		if (child.type === "category" || child.type === "folderSet") {
			form.button(slot, child.display_name ?? child.namespace, child.sub_name || "", child.texture || (child.type === "folderSet" ? "minecraft:ender_chest" : "minecraft:chest"), 1, 0, child.glint ?? false);
		} else if (child.type === "item") {
			const storage = child.storage ?? rootName;
			const offset = child.storageOffset || 0;
			const all = Storage.getDisplayData(storage) || {};
			const sell = _wrapDisplay(all[String(offset)]);
			if (sell) {
				const lore = getDisplayLore(sell, storage, offset);
				lore.rawtext.push({ text: "\n" }, ...stockDisplay(rootName, root, child).rawtext);
				const localCounts = new Map(inventoryCounts);
				const childPath = link ? `${link}/${child.namespace}` : child.namespace;
				const reduction = effectiveReduction(player, rootName, root, child, childPath, dailyNamespace);
				for (let i = 1; i <= tradeIngredientCount(child); i++) {
					const ingredient = _wrapDisplay(all[String(offset + i)]);
					if (!ingredient) continue;
					const key = JSON.stringify(normalizeItem(ingredient));
					const required = discountedAmount(ingredient.amount ?? 1, reduction);
					const available = localCounts.get(key) || 0;
					const missing = Math.max(0, required - available);
					localCounts.set(key, Math.max(0, available - required));
					lore.rawtext.push(...getStatusRaw({ ...ingredient, amount: required }, missing).rawtext);
				}
				form.button(slot, getItemDisplayName(sell), lore, sell.typeId, sell.amount ?? 1, getDisplayDurability(sell), hasGlint(sell));
			}
		}
	}
	if (back) form.button(47, { translate: "shopkeeper.back" }, { rawtext: [{ translate: "shopkeeper.back.hint" }] }, "textures/ui/arrow_left", 1);
	form.button(49, "✓", { translate: "shopkeeper.tool.import.apply" }, "textures/ui/confirm", 1);
	form.button(51, { translate: "shopkeeper.tool.import.cancel" }, { translate: "shopkeeper.tool.import.cancel" }, "textures/ui/cancel", 1);
	if (page > 0) form.button(45, { translate: "shopkeeper.prevpage" }, { rawtext: [{ translate: "shopkeeper.prevpage.hint" }] }, "textures/ui/arrow_left", 1);
	if (page < maxPage) form.button(53, { translate: "shopkeeper.nextpage" }, { rawtext: [{ translate: "shopkeeper.nextpage.hint" }] }, "textures/ui/arrow_right", 1);
	_guardForm(form.show(player).then(res => {
		if (res.canceled) return;
		if (res.selection === 51) return;
		if (res.selection === 49) { storeImportedTrade(player, rootName, link, items); return importFolderUi(player, rootName, link, items, page, back); }
		if (res.selection === 47 && back) return back();
		if (res.selection === 45 && page > 0) return importFolderUi(player, rootName, link, items, page - 1, back);
		if (res.selection === 53 && page < maxPage) return importFolderUi(player, rootName, link, items, page + 1, back);
		const row = Math.floor(res.selection / 9), col = res.selection % 9;
		if (row < 1 || row > 4 || col < 1 || col > 7) return;
		const child = children[page * 28 + (row - 1) * 7 + col - 1];
		if (!child || (child.type !== "category" && child.type !== "folderSet")) return;
		const next = link ? `${link}/${child.namespace}` : child.namespace;
		const parent = () => importFolderUi(player, rootName, link, items, page, back);
		// folderSet cu cung duoc import nhu mot thu muc thuong (bo luoi slot).
		importFolderUi(player, rootName, next, items, 0, parent);
	}), "toolImportFolderUi");
}

function importFolderUi_Chest(player, rootName, link, items, page = 0, back = null) {
	const root = loadTradeRoot(rootName);
	const node = root && getNode(root, link);
	if (!node) return;
	const children = node.children || [];
	const maxPage = Math.max(0, Math.ceil(children.length / 28) - 1);
	page = Math.max(0, Math.min(page, maxPage));
	const form = new ChestFormData("54").title(maxPage ? `${node.display_name ?? rootName} (${page + 1}/${maxPage + 1})` : node.display_name ?? rootName);
	applyFolderPattern(form);
	const inventory = player.getComponent("minecraft:inventory")?.container;
	const inventoryCounts = new Map();
	if (inventory) for (let i = 0; i < inventory.size; i++) {
		const item = inventory.getItem(i);
		if (item) {
			const key = JSON.stringify(normalizeItem(item));
			inventoryCounts.set(key, (inventoryCounts.get(key) || 0) + item.amount);
		}
	}
	for (let i = page * 28; i < Math.min(children.length, (page + 1) * 28); i++) {
		const child = children[i];
		const row = Math.floor((i - page * 28) / 7) + 1;
		const col = (i - page * 28) % 7 + 1;
		const slot = row * 9 + col;
		if (child.type === "category" || child.type === "folderSet") {
			form.button(slot, child.display_name ?? child.namespace, child.sub_name || "", child.texture || (child.type === "folderSet" ? "minecraft:ender_chest" : "minecraft:chest"), 1, 0, child.glint ?? false);
		} else if (child.type === "item") {
			const storage = child.storage ?? rootName;
			const offset = child.storageOffset || 0;
			const all = Storage.getDisplayData(storage) || {};
			const sell = _wrapDisplay(all[String(offset)]);
			if (sell) {
				const lore = getDisplayLore(sell, storage, offset);
				lore.rawtext.push({ text: "\n" }, ...stockDisplay(rootName, root, child).rawtext);
				const localCounts = new Map(inventoryCounts);
				const childPath = link ? `${link}/${child.namespace}` : child.namespace;
				const dailyNamespace = getDailySpecialNamespace(rootName, root);
				const reduction = effectiveReduction(player, rootName, root, child, childPath, dailyNamespace);
				for (let i = 1; i <= 9; i++) {
					const ingredient = _wrapDisplay(all[String(offset + i)]);
					if (!ingredient) continue;
					const key = JSON.stringify(normalizeItem(ingredient));
					const required = discountedAmount(ingredient.amount ?? 1, reduction);
					const available = localCounts.get(key) || 0;
					const missing = Math.max(0, required - available);
					localCounts.set(key, Math.max(0, available - required));
					lore.rawtext.push(...getStatusRaw({ ...ingredient, amount: required }, missing).rawtext);
				}
				form.button(slot, getItemDisplayName(sell), lore, sell.typeId, sell.amount ?? 1, getDisplayDurability(sell), hasGlint(sell));
			}
		}
	}
	if (back) form.button(47, { translate: "shopkeeper.back" }, { rawtext: [{ translate: "shopkeeper.back.hint" }] }, "textures/ui/arrow_left", 1);
	form.button(49, "✓", { translate: "shopkeeper.tool.import.apply" }, "textures/ui/confirm", 1);
	form.button(51, { translate: "shopkeeper.tool.import.cancel" }, { translate: "shopkeeper.tool.import.cancel" }, "textures/ui/cancel", 1);
	if (page > 0) form.button(45, { translate: "shopkeeper.prevpage" }, { rawtext: [{ translate: "shopkeeper.prevpage.hint" }] }, "textures/ui/arrow_left", 1);
	if (page < maxPage) form.button(53, { translate: "shopkeeper.nextpage" }, { rawtext: [{ translate: "shopkeeper.nextpage.hint" }] }, "textures/ui/arrow_right", 1);
	_guardForm(form.show(player).then(res => {
		if (res.canceled) return;
		if (res.selection === 51) return;
		if (res.selection === 49) { storeImportedTrade(player, rootName, link, items); return importFolderUi(player, rootName, link, items, page, back); }
		if (res.selection === 47 && back) return back();
		if (res.selection === 45 && page > 0) return importFolderUi(player, rootName, link, items, page - 1, back);
		if (res.selection === 53 && page < maxPage) return importFolderUi(player, rootName, link, items, page + 1, back);
		const row = Math.floor(res.selection / 9), col = res.selection % 9;
		if (row < 1 || row > 4 || col < 1 || col > 7) return;
		const child = children[page * 28 + (row - 1) * 7 + col - 1];
		if (!child || (child.type !== "category" && child.type !== "folderSet")) return;
		const next = link ? `${link}/${child.namespace}` : child.namespace;
		const parent = () => importFolderUi(player, rootName, link, items, page, back);
		if (child.type === "folderSet") return folderSetUi(player, rootName, next, 0, makeImportContext(player, rootName, next, items, parent));
		importFolderUi(player, rootName, next, items, 0, parent);
	}), "toolImportFolderUi");
}

function makeImportContext(player, rootName, link, items, back) {
	return {
		back,
		openFolder(nextLink) { const previous = () => folderSetUi(player, rootName, link, 0, makeImportContext(player, rootName, link, items, back)); importFolderUi(player, rootName, nextLink, items, 0, previous); },
		openSet(nextLink, page) { const previous = () => folderSetUi(player, rootName, link, page, makeImportContext(player, rootName, link, items, back)); folderSetUi(player, rootName, nextLink, 0, makeImportContext(player, rootName, nextLink, items, previous)); },
		addSet(targetLink, slot) { storeImportedTrade(player, rootName, targetLink, items, slot); folderSetUi(player, rootName, targetLink, Math.floor(slot / 45), makeImportContext(player, rootName, targetLink, items, back)); }
	};
}

function beginTradeImport(player, rootName) { return isActionFormMode(mc.world) ? beginTradeImport_AF(player, rootName) : beginTradeImport_Chest(player, rootName); }

function beginTradeImport_AF(player, rootName) {
	const pending = pendingTradeImports.get(player);
	if (pending?.phase !== "awaitingShop") return false;
	pendingTradeImports.delete(player);
	const { items } = pending;
	const root = loadTradeRoot(rootName);
	if (!root) return true;
	if (isItemShopRoot(root)) {
		const form = new ActionFormData().title({ translate: "shopkeeper.create.item" })
			.body({ rawtext: getItemNameRawtext(items[0]) })
			.button({ translate: "shopkeeper.tool.import.apply" }).button({ translate: "shopkeeper.tool.import.cancel" });
		_guardForm(form.show(player).then(answer => {
			if (answer.selection !== 0) return;
			const node = getNode(root, "");
			const trade = (node.children || []).find(child => child.type === "item");
			if (trade) {
				const offset = trade.storageOffset || 0;
				for (let i = 0; i < tradeBlockSize(trade); i++) Storage.set(player, trade.storage ?? rootName, offset + i, items[i]?.clone());
				trade.display_name = getItemDisplayName(items[0]);
				if (saveTradeRoot(rootName, root)) sendTitle(player, "shopkeeper.sellitem.changed");
			} else storeImportedTrade(player, rootName, "", items);
		}), "toolImportItemShop");
	} else importFolderUi(player, rootName, "", items);
	return true;
}

function beginTradeImport_Chest(player, rootName) {
	const pending = pendingTradeImports.get(player);
	if (pending?.phase !== "awaitingShop") return false;
	pendingTradeImports.delete(player);
	const { items } = pending;
	const root = loadTradeRoot(rootName);
	if (!root) return true;
	if (isItemShopRoot(root)) {
		const form = new ActionFormData().title({ translate: "shopkeeper.create.item" })
			.body({ rawtext: getItemNameRawtext(items[0]) })
			.button({ translate: "shopkeeper.tool.import.apply" }).button({ translate: "shopkeeper.tool.import.cancel" });
		_guardForm(form.show(player).then(answer => {
			if (answer.selection !== 0) return;
			const node = getNode(root, "");
			const trade = (node.children || []).find(child => child.type === "item");
			if (trade) {
				const offset = trade.storageOffset || 0;
				let ok = true;
				for (let i = 0; i < 10; i++) {
					if (!storageWriteForUi(player, trade.storage ?? rootName, offset + i, items[i]?.clone()).ok) { ok = false; break; }
				}
				if (!ok) return;
				trade.display_name = getItemDisplayName(items[0]);
				if (saveTradeRoot(rootName, root)) sendTitle(player, "shopkeeper.sellitem.changed");
			} else storeImportedTrade(player, rootName, "", items);
		}), "toolImportItemShop");
	} else if (root.shop_type === "folderSet") {
		folderSetUi(player, rootName, "", 0, makeImportContext(player, rootName, "", items, null));
	} else importFolderUi(player, rootName, "", items);
	return true;
}

/**
 * Shared ModalFormData used when tagging an NPC with a shop.
 * Extracted verbatim from the playerInteractWithEntity path so the admin
 * quick-spawn scriptevent can reuse the exact same setup flow.
 */
function setupNpcUi(player, npc, opts = {}) {
	_guardForm(new ModalFormData()
		.title({ translate: "shopkeeper.setup.title" })
		.dropdown({ translate: "shopkeeper.setup.type.label" }, [
			{ translate: "shopkeeper.setup.type.item" },
			{ translate: "shopkeeper.setup.type.folder" },
			{ translate: "shopkeeper.setup.type.folderset" }
		])
		.textField({ translate: "shopkeeper.setup.tag.label" }, "", { defaultValue: "" })
		.show(player)
		.then(res => {
			if (res.canceled) {
				if (opts.discardOnAbort) {
					try { npc.remove(); } catch (_) { }
					sendTitle(player, "shopkeeper.npc.quick.cancelled");
				}
				return;
			}
			const shopType = res.formValues[0];
			const rawTag = res.formValues[1]?.trim();
			if (!rawTag || !/^[a-zA-Z0-9_]+$/.test(rawTag)) {
				sendTitle(player, "shopkeeper.tag.invalid");
				mc.system.run(() => setupNpcUi(player, npc, opts));
				return;
			}
			const existingRoot = loadTradeRoot(rawTag);
			// Giữ nguyên shop_type thật của data khi gắn thêm NPC cho shop sẵn có
			// (trước đây: root folderSet bị hạ về "folder" → UI sai loại).
			const actualType = existingRoot
				? (existingRoot.shop_type === "item" ? "item" : existingRoot.shop_type === "folderSet" ? "folderSet" : "folder")
				: (shopType === 0 ? "item" : shopType === 2 ? "folderSet" : "folder");
			const typeStr = actualType;
			const finalTag = `shopkeeper:${rawTag}:${typeStr}`;
			npc.addTag(finalTag);
			if (!existingRoot) {
				const root = {
					namespace: "root",
					shopId: `s_${rawTag}`,
					shopPolicyId: "default",
					display_name: "Shop",
					children: [],
					shop_type: shopType === 0 ? "item" : shopType === 2 ? "folderSet" : "folder"
				};
				saveTradeRoot(rawTag, root);
			}
			if (!existingRoot) {
				if (shopType === 0) {
					selectItemUi(player, rawTag);
				} else if (shopType === 1) {
					sendTitle(player, "shopkeeper.folder.shop.created", [rawTag]);
				} else if (shopType === 2) {
					sendTitle(player, "shopkeeper.folderset.shop.created", [rawTag]);
					// Mở ngay UI set (toàn slot "+") để admin bắt đầu đặt item
					mc.system.run(() => folderSetUi(player, rawTag, "", 0));
				}
			} else {
				// Reusing existing shop tag for additional NPC/entity for the same shop.
				// Do not force selectItemUi again. Use actual type from data for the tag.
				player.sendMessage({
					rawtext: [{ translate: "shopkeeper.npc.assigned", with: [rawTag, typeStr] }]
				});
			}
		}), "shopSetup");
}

function toolMenuUi(player) { return isActionFormMode(mc.world) ? toolMenuUi_AF(player) : toolMenuUi_Chest(player); }

function toolMenuUi_AF(player) {
	if (!isPlayerValid(player) || !player.hasTag("admin")) return;
	const importState = pendingTradeImports.get(player);
	const form = new ActionFormData()
		.title({ translate: "shopkeeper.tool.menu.title" })
		.button({ translate: "shopkeeper.tool.menu.spawn_egg" })
		.button({ translate: "shopkeeper.tool.menu.manager" })
		.button(importState
			? { rawtext: [{ translate: "shopkeeper.tool.menu.add_chest" }, { text: "\n" }, { translate: "shopkeeper.tool.menu.cancel_hint" }] }
			: { translate: "shopkeeper.tool.menu.add_chest" })
		.button({ translate: "shopkeeper.mailbox.open" })
		.button({ translate: "shopkeeper.mailbox.admin_title" });
	_guardForm(form.show(player).then(result => {
		if (result.canceled) return;
		if (result.selection === 0) {
			try {
				const inventory = player.getComponent("minecraft:inventory")?.container;
				if (!inventory) return;
				const result = addItemCountSafe(inventory, new mc.ItemStack("minecraft:npc_spawn_egg", 1), 1);
				const spawned = spawnLeftovers(player, result.leftovers);
				if (result.added + spawned !== 1) reportUndeliveredReward(player, "toolMenu.spawnEgg", 1);
			} catch (error) {
				log.err("ui", error, { action: "toolMenu.spawnEgg", player: player.name });
			}
			return;
		}
		if (result.selection === 1) return shopManagerUi(player, 0, "", () => toolMenuUi(player));
		if (result.selection === 2) {
			if (pendingTradeImports.has(player)) {
				pendingTradeImports.delete(player);
				sendTitle(player, "shopkeeper.tool.import.cancelled");
			} else {
				pendingTradeImports.set(player, { phase: "awaitingContainer" });
				sendTitle(player, "shopkeeper.tool.import.prompt");
			}
		}
		if (result.selection === 3) return openMailboxUi(player, { back: () => toolMenuUi(player) });
		if (result.selection === 4) return openMailboxAdminUi(player, { back: () => toolMenuUi(player) });
	}), "toolMenu");
}

function toolMenuUi_Chest(player) {
	if (!isPlayerValid(player) || !player.hasTag("admin")) return;
	const importState = pendingTradeImports.get(player);
	const form = new ActionFormData()
		.title({ translate: "shopkeeper.tool.menu.title" })
		.button({ translate: "shopkeeper.tool.menu.spawn_egg" })
		.button({ translate: "shopkeeper.tool.menu.manager" })
		.button(importState
			? { rawtext: [{ translate: "shopkeeper.tool.menu.add_chest" }, { text: "\n" }, { translate: "shopkeeper.tool.menu.cancel_hint" }] }
			: { translate: "shopkeeper.tool.menu.add_chest" })
		.button({ translate: "shopkeeper.mailbox.open" })
		.button({ translate: "shopkeeper.mailbox.admin_title" });
	_guardForm(form.show(player).then(result => {
		if (result.canceled) return;
		if (result.selection === 0) {
			try {
				const inventory = player.getComponent("minecraft:inventory")?.container;
				if (!inventory) return;
				const result = addItemCountSafe(inventory, new mc.ItemStack("minecraft:npc_spawn_egg", 1), 1);
				const spawned = spawnLeftovers(player, result.leftovers);
				if (result.added + spawned !== 1) reportUndeliveredReward(player, "toolMenu.spawnEgg", 1);
			} catch (error) {
				log.err("ui", error, { action: "toolMenu.spawnEgg", player: player.name });
			}
			return;
		}
		if (result.selection === 1) return shopManagerUi(player, 0, "", () => toolMenuUi(player));
		if (result.selection === 2) {
			if (pendingTradeImports.has(player)) {
				pendingTradeImports.delete(player);
				sendTitle(player, "shopkeeper.tool.import.cancelled");
			} else {
				pendingTradeImports.set(player, { phase: "awaitingContainer" });
				sendTitle(player, "shopkeeper.tool.import.prompt");
			}
		}
		if (result.selection === 3) return openMailboxUi(player, { back: () => toolMenuUi(player) });
		if (result.selection === 4) return openMailboxAdminUi(player, { back: () => toolMenuUi(player) });
	}), "toolMenu");
}

mc.world.beforeEvents.itemUse.subscribe(ev => {
	// ActionForm mode: hold an item + right-click confirms an ingredient/sell pick.
	// handlePickEvent() clones in the restricted event; all writes are deferred.
	if (isActionFormMode(mc.world) && handlePickEvent(ev)) return;
	const player = ev.source;
	if (!player?.hasTag("admin") || ev.itemStack?.typeId !== "shopkeeper:tool") return;
	const useTick = mc.system.currentTick;
	mc.system.runTimeout(() => {
		if (toolEntityUseTick.get(player) === useTick || toolBlockUseTick.get(player) === useTick) return;
		toolMenuUi(player);
	}, 1);
});

mc.world.beforeEvents.playerInteractWithEntity.subscribe((ev) => {
	const player = ev.player;
	const npc = ev.target;
	const item = ev.itemStack;
	if (npc.typeId === "minecraft:npc" && item?.typeId === "shopkeeper:tool") toolEntityUseTick.set(player, mc.system.currentTick);
	if (npc.typeId !== "minecraft:npc") return;
	const shopTag = npc.getTags().find(tag => tag.startsWith("shopkeeper:"));
	if (shopTag) {
		// Support both old format "shopkeeper:a" and new "shopkeeper:a:item" / "shopkeeper:a:folder"
		let shopName = shopTag.replace("shopkeeper:", "");
		if (shopName.includes(":")) {
			shopName = shopName.split(":")[0];
		}
		if (player.hasTag("admin") && pendingTradeImports.get(player)?.phase === "awaitingShop") {
			ev.cancel = true;
			mc.system.run(() => beginTradeImport(player, shopName));
			return;
		}
			// For admin with "ngối" (sneaking/sitting), do not cancel the event and do not open the shop UI
		if (player.hasTag("admin") && player.isSneaking) {
			return;
		}

		const root = loadTradeRoot(shopName);

		if (!root) {
			// Shop data không còn tồn tại (đã bị xóa qua manager hoặc thủ công) → dọn tag mồ côi trên NPC
			try {
				if (typeof npc.removeTag === "function") {
					npc.removeTag(shopTag);
				}
			} catch (e) { }
			// Gửi thông báo nhẹ và hủy tương tác để tránh mở UI rác (thư mục trống)
			player.sendMessage({ rawtext: [{ translate: "shopkeeper.shop.invalid.orphan" }] });
			ev.cancel = true;
			return;
		}

		ev.cancel = true;
		mc.system.run(() => {
			const children = root.children || [];
			const isItemShop = isItemShopRoot(root);

			if (isItemShop) {
				if (children.length === 1 && children[0].type === "item") {
					// Normal case: has the sell item -> direct craft UI
					enhancedTradeUi(player, shopName, children[0], "");
				} else if (player.hasTag("admin")) {
					// Admin on "Vật phẩm" shop with no item child yet (e.g. after remove, or first time incomplete):
					// Directly trigger item selection (will add child + set storage + open craft on success)
					selectItemUi(player, shopName);
				} else {
					sendTitle(player, "shopkeeper.sellitem.missing");
				}
		} else if (root.shop_type === "folderSet") {
			// Shop "Thư mục Set": 54-slot chest, 45 slot set mỗi trang
			folderSetUi(player, shopName, "", 0);
		} else {
			// Folder / category style (or multi-item): show the list browser
			folderUi(player, shopName, "");
		}
		});
		return;
	}
	if (!player.hasTag("admin") || !item || item.typeId !== "shopkeeper:tool") return;
	ev.cancel = true;
	mc.system.run(() => setupNpcUi(player, npc));

});

function createCategory(player, rootName, parentLink, kind = "category") { return isActionFormMode(mc.world) ? createCategory_AF(player, rootName, parentLink, kind) : createCategory_Chest(player, rootName, parentLink, kind); }

function createCategory_AF(player, rootName, parentLink, kind = "category") {
	const defName = "Thư mục mới";
	const defTex = "minecraft:chest";
	_guardForm(new ModalFormData()
		.title({ translate: "shopkeeper.folder.create.title" })
		.textField({ translate: "shopkeeper.folder.create.name.label" }, "", { defaultValue: defName })
		.textField({ translate: "shopkeeper.folder.create.subname.label" }, "", { defaultValue: "" })
		.textField({ translate: "shopkeeper.folder.create.texture.label" }, "", { defaultValue: defTex })
		.toggle({ translate: "shopkeeper.folder.create.glint.label" }, { defaultValue: false })
		.show(player)
		.then(res => {
			if (res.canceled) return;  // ActionForm edition: X = dong im lang
			const displayName = res.formValues[0] || defName;
			const subName = res.formValues[1] || "";
			const texture = res.formValues[2] || defTex;
			const glint = !!res.formValues[3];
			const root = loadTradeRoot(rootName);
			if (!root) return;
			const parent = getNode(root, parentLink);
			if (!parent) return;
			if (!parent.children) parent.children = [];
			const namespace = nextChildNamespace(parent.children, "cat");
			parent.children.push({
				namespace,
				type: "category",
				display_name: displayName,
				sub_name: subName,
				texture,
				glint,
				children: []
			});
			const newLink = parentLink && parentLink.length > 0
				? parentLink + "/" + namespace
				: namespace;
			saveTradeRoot(rootName, root);
			sendTitle(player, "shopkeeper.folder.created");
			mc.system.run(() => folderUi(player, rootName, newLink));
		}), "createCategory");
}

function createCategory_Chest(player, rootName, parentLink, kind = "category") {
	const isSet = kind === "folderSet";
	const defName = isSet ? "Thư mục Set mới" : "Thư mục mới";
	const defTex = isSet ? "minecraft:ender_chest" : "minecraft:chest";
	_guardForm(new ModalFormData()
		.title({ translate: "shopkeeper.folder.create.title" })
		.textField({ translate: "shopkeeper.folder.create.name.label" }, "", { defaultValue: defName })
		.textField({ translate: "shopkeeper.folder.create.subname.label" }, "", { defaultValue: "" })
		.textField({ translate: "shopkeeper.folder.create.texture.label" }, "", { defaultValue: defTex })
		.toggle({ translate: "shopkeeper.folder.create.glint.label" }, { defaultValue: false })
		.show(player)
		.then(res => {
			if (res.canceled) return folderUi(player, rootName, parentLink);
			const displayName = res.formValues[0] || defName;
			const subName = res.formValues[1] || "";
			const texture = res.formValues[2] || defTex;
			const glint = !!res.formValues[3];
			const root = loadTradeRoot(rootName);
			if (!root) return;
			const parent = getNode(root, parentLink);
			if (!parent) return;
			if (!parent.children) parent.children = [];
			const namespace = nextChildNamespace(parent.children, isSet ? "fset" : "cat");
			parent.children.push({
				namespace,
				type: isSet ? "folderSet" : "category",
				display_name: displayName,
				sub_name: subName,
				texture,
				glint,
				children: []
			});
			const newLink = parentLink && parentLink.length > 0
				? parentLink + "/" + namespace
				: namespace;
			saveTradeRoot(rootName, root);
			sendTitle(player, "shopkeeper.folder.created");
			if (isSet) {
				// Thư mục Set mới: mở ngay UI set 45 slot để bắt đầu đặt item
				mc.system.run(() => folderSetUi(player, rootName, newLink, 0));
			} else {
				mc.system.run(() => folderUi(player, rootName, newLink));
			}
		}), "createCategory");
}

function getFreeOffset(root, blockSizeOrStorageName = TRADE_BLOCK_LEGACY, storageName) {
	let blockSize = blockSizeOrStorageName;
	if (typeof blockSizeOrStorageName === 'string') { storageName = blockSizeOrStorageName; blockSize = TRADE_BLOCK_LEGACY; }
	const start = allocateTradeOffset(root, blockSize, storageName);
	return start < 0 ? STORAGE_MAX_SLOT + 1 : start;
}

function createNewTradeItem(player, name, link) { return isActionFormMode(mc.world) ? createNewTradeItem_AF(player, name, link) : createNewTradeItem_Chest(player, name, link); }

function createNewTradeItem_AF(player, name, link) {
	const root = loadTradeRoot(name);
	if (!root) return;
	const node = getNode(root, link);
	if (!node) return;
	// Use timestamp + small random to reduce collision chance on rapid creation
	const namespace = "trade_" + Date.now() + "_" + Math.floor(Math.random() * 10000);
	// ActionForm edition: chon item bang BeforeItemUse, khong mo form inventory.
	beginItemPick(player, {
		target: "sell",
		onDone: (item) => {
			const currentRoot = loadTradeRoot(name) || root;
			const currentNode = getNode(currentRoot, link) || node;
			const offset = getFreeOffset(currentRoot, TRADE_BLOCK_NEW, name);
			if (offset + TRADE_BLOCK_NEW - 1 > STORAGE_MAX_SLOT) {
				sendTitle(player, "shopkeeper.storage.full");
				return;
			}
			currentNode.children = currentNode.children || [];
			currentNode.children.push({
				type: "item",
				namespace,
				tradeId: newTradeId(),
				offerPolicyId: "default",
				display_name: getItemDisplayName(item),
				storage: name,
				storageOffset: offset,
				ingredientSlots: TRADE_INGREDIENT_SLOTS
			});
			saveTradeRoot(name, currentRoot);
			Storage.set(player, name, offset + 0, item.clone());
			sendTitle(player, "shopkeeper.trade.item.created");
			mc.system.run(() => folderUi(player, name, link));
		}
	});
}

function createNewTradeItem_Chest(player, name, link) {
	const root = loadTradeRoot(name);
	if (!root) return;
	const node = getNode(root, link);
	if (!node) return;
	// Use timestamp + small random to reduce collision chance on rapid creation
	const namespace = "trade_" + Date.now() + "_" + Math.floor(Math.random() * 10000);
	selectItemFromInventory(player, null, (slot) => {
		if (slot === null || slot === undefined) {
			folderUi(player, name, link);
			return;
		}
		const inv = player.getComponent("minecraft:inventory").container;
		const item = inv.getItem(slot);
		if (!item) {
			sendTitle(player, "shopkeeper.slot.empty");
			return;
		}
		const currentRoot = loadTradeRoot(name) || root;
		const currentNode = getNode(currentRoot, link) || node;
		const offset = getFreeOffset(currentRoot, name);
		// Guard: offset vượt khỏi 10 box x 255 slot sẽ rơi vào box 11+ mà
		// Storage.getAll KHÔNG bao giờ đọc → item bị "mất trắng".
		if (offset + 9 > STORAGE_MAX_SLOT) {
			sendTitle(player, "shopkeeper.storage.full");
			return;
		}

		const isSetContainer = currentRoot.shop_type === "folderSet" || currentNode.type === "folderSet";
		let gridSlot;
		if (isSetContainer) {
			gridSlot = nextFreeSlot(currentNode.children || []);
			if (gridSlot === -1) { sendTitle(player, "shopkeeper.storage.full"); return; }
		}
		currentNode.children = currentNode.children || [];
		const newTrade = {
			type: "item",
			namespace,
			tradeId: newTradeId(),
			offerPolicyId: "default",
			display_name: getItemDisplayName(item),
			storage: name,
			storageOffset: offset
		};
		if (gridSlot !== undefined) newTrade.slot = gridSlot;
		currentNode.children.push(newTrade);
		saveTradeRoot(name, currentRoot);
		if (!storageWriteForUi(player, name, offset + 0, item.clone()).ok) return;
		sendTitle(player, "shopkeeper.trade.item.created");
		// Delay folder re-render to allow Storage.set's queued write (for newly spawned entity) to take effect.
		mc.system.run(() => {
			folderUi(player, name, link);
		});
	});
}

function deleteNodeUI(player, rootName, parentLink) { return isActionFormMode(mc.world) ? deleteNodeUI_AF(player, rootName, parentLink) : deleteNodeUI_Chest(player, rootName, parentLink); }

function deleteNodeUI_AF(player, rootName, parentLink) {
	const root = loadTradeRoot(rootName);
	if (!root) return;
	const parent = getNode(root, parentLink);
	if (!parent || !parent.children || parent.children.length === 0) {
		sendTitle(player, "shopkeeper.delete.noitems");
		return;
	}
	function nameToPlain(n) {
		if (typeof n === "string") return n;
		if (n && n.rawtext && Array.isArray(n.rawtext)) {
			let out = "";
			for (const p of n.rawtext) {
				if (typeof p.text === "string") out += p.text;
				else if (typeof p.translate === "string") out += p.translate;
			}
			return out.trim();
		}
		return String(n);
	}
	const form = new ChestFormData("54").title({ translate: "shopkeeper.delete.title" });
	applyFolderPattern(form);
	const children = parent.children;
	for (let i = 0; i < children.length && i < 28; i++) {
		const row = Math.floor(i / 7) + 1;
		const col = (i % 7) + 1;
		const slot = row * 9 + col;
		const child = children[i];
		if (child.type === "category" || child.type === "folderSet") {
			const defTex = child.type === "folderSet" ? "minecraft:ender_chest" : "minecraft:chest";
			let loreArr = [];
			if (typeof child.sub_name === "string" && child.sub_name.length > 0) {
				loreArr = child.sub_name
					.split("\n")
					.map(v => v.trim())
					.filter(v => v.length > 0);
			}
			const loreObj = { rawtext: [] };
			for (const line of loreArr) {
				loreObj.rawtext.push({ text: line });
				loreObj.rawtext.push({ text: "\n" });
			}
			loreObj.rawtext.push({ translate: "shopkeeper.delete.click" });
			form.button(
				slot,
				child.display_name ?? child.namespace,
				loreObj,
				child.texture ?? defTex,
				1,
				0,
				child.glint ?? false
			);
		} else if (child.type === "item") {
			const storageName = child.storage ?? rootName;
			const offset = child.storageOffset || 0;
			const sellItem = Storage.get(player, storageName, offset + 0);
			if (!sellItem) {
				form.button(
					slot,
					{ translate: "shopkeeper.item.error" },
					{ rawtext: [{ translate: "shopkeeper.item.notfound" }, { text: "\n" }, { translate: "shopkeeper.delete.click" }] },
					"minecraft:barrier",
					1,
					0,
					false
				);
				continue;
			}
			const baseLore = getDisplayLore(sellItem, storageName, 0);
			const deleteLore = { rawtext: [...baseLore.rawtext] };
			if (deleteLore.rawtext.length > 0) {
				deleteLore.rawtext.push({ text: "\n" });
			}
			deleteLore.rawtext.push({ translate: "shopkeeper.delete.click" });
			form.button(
				slot,
				getItemDisplayName(sellItem),
				deleteLore,
				sellItem.typeId,
				sellItem.amount ?? 1,
				getDisplayDurability(sellItem),
				hasGlint(sellItem)
			);
		}
	}
	form.button(47, { translate: "shopkeeper.back" }, { rawtext: [{ translate: "shopkeeper.back.hint" }] }, "textures/ui/arrow_left", 1);
	mc.system.run(() => {
		_guardForm(form.show(player).then(res => {
			if (!isPlayerValid(player)) return;
			if (res.canceled) return;  // ActionForm edition: X = dong im lang
			const slot = res.selection;
			if (slot === 47) {
				mc.system.run(() => folderUi(player, rootName, parentLink));
				return;
			}
		const row = Math.floor(slot / 9);
		const col = slot % 9;
		if (row === 0 || row === 5 || col === 0 || col === 8) return;
		const index = (row - 1) * 7 + (col - 1);
		if (index < 0 || index >= children.length) return;
		const child = children[index];
		if (!child) return;
		// Trước đây: splice thẳng → item trong subtree bị MẤT SÓT storage vĩnh viễn.
		// Giờ: subtree có item → hỏi "Xóa luôn | Lấy về túi" (Q4) rồi mới splice.
		const refs = collectSubtreeStorageRefs(child);
		const doSplice = () => {
			children.splice(index, 1);
			saveTradeRoot(rootName, root);
			sendTitle(player, "shopkeeper.deleted", [nameToPlain(child.display_name ?? child.namespace)]);
			if (parent.children && parent.children.length > 0) {
				mc.system.run(() => deleteNodeUI(player, rootName, parentLink));
			} else {
				mc.system.run(() => folderUi(player, rootName, parentLink));
			}
		};
		if (refs.length > 0) {
			deleteChoiceForm(player, {
				refs,
				bodyKey: "shopkeeper.folderset.delete.choice.node.body",
				bodyParams: [child.display_name ?? child.namespace, String(refs.length)],
				onConfirmed: doSplice,
				// Q4: "Lay ve tui" phai that su tra item ROI xoa storage ROI splice node.
				// Truoc day fallback sang onConfirmed -> item mat o storage.
				onReturn: () => {
					returnRefsToPlayer(player, refs);
					clearStorageRefs(player, refs);
					doSplice();
				},
				onCancel: () => mc.system.run(() => deleteNodeUI(player, rootName, parentLink))
			});
			return;
		}
		doSplice();
		}), "deleteNodeUI");
	});  // close the system.run wrapper for form.show
}

function deleteNodeUI_Chest(player, rootName, parentLink) {
	const root = loadTradeRoot(rootName);
	if (!root) return;
	const parent = getNode(root, parentLink);
	if (!parent || !parent.children || parent.children.length === 0) {
		sendTitle(player, "shopkeeper.delete.noitems");
		return;
	}
	function nameToPlain(n) {
		if (typeof n === "string") return n;
		if (n && n.rawtext && Array.isArray(n.rawtext)) {
			let out = "";
			for (const p of n.rawtext) {
				if (typeof p.text === "string") out += p.text;
				else if (typeof p.translate === "string") out += p.translate;
			}
			return out.trim();
		}
		return String(n);
	}
	const form = new ChestFormData("54").title({ translate: "shopkeeper.delete.title" });
	applyFolderPattern(form);
	const children = parent.children;
	for (let i = 0; i < children.length && i < 28; i++) {
		const row = Math.floor(i / 7) + 1;
		const col = (i % 7) + 1;
		const slot = row * 9 + col;
		const child = children[i];
		if (child.type === "category" || child.type === "folderSet") {
			const defTex = child.type === "folderSet" ? "minecraft:ender_chest" : "minecraft:chest";
			let loreArr = [];
			if (typeof child.sub_name === "string" && child.sub_name.length > 0) {
				loreArr = child.sub_name
					.split("\n")
					.map(v => v.trim())
					.filter(v => v.length > 0);
			}
			const loreObj = { rawtext: [] };
			for (const line of loreArr) {
				loreObj.rawtext.push({ text: line });
				loreObj.rawtext.push({ text: "\n" });
			}
			loreObj.rawtext.push({ translate: "shopkeeper.delete.click" });
			form.button(
				slot,
				child.display_name ?? child.namespace,
				loreObj,
				child.texture ?? defTex,
				1,
				0,
				child.glint ?? false
			);
		} else if (child.type === "item") {
			const storageName = child.storage ?? rootName;
			const offset = child.storageOffset || 0;
			const sellItem = Storage.get(player, storageName, offset + 0);
			if (!sellItem) {
				form.button(
					slot,
					{ translate: "shopkeeper.item.error" },
					{ rawtext: [{ translate: "shopkeeper.item.notfound" }, { text: "\n" }, { translate: "shopkeeper.delete.click" }] },
					"minecraft:barrier",
					1,
					0,
					false
				);
				continue;
			}
			const baseLore = getDisplayLore(sellItem, storageName, 0);
			const deleteLore = { rawtext: [...baseLore.rawtext] };
			if (deleteLore.rawtext.length > 0) {
				deleteLore.rawtext.push({ text: "\n" });
			}
			deleteLore.rawtext.push({ translate: "shopkeeper.delete.click" });
			form.button(
				slot,
				getItemDisplayName(sellItem),
				deleteLore,
				sellItem.typeId,
				sellItem.amount ?? 1,
				getDisplayDurability(sellItem),
				hasGlint(sellItem)
			);
		}
	}
	form.button(47, { translate: "shopkeeper.back" }, { rawtext: [{ translate: "shopkeeper.back.hint" }] }, "textures/ui/arrow_left", 1);
	mc.system.run(() => {
		_guardForm(form.show(player).then(res => {
			if (!isPlayerValid(player)) return;
			if (res.canceled) {
				mc.system.run(() => folderUi(player, rootName, parentLink));
				return;
			}
			const slot = res.selection;
			if (slot === 47) {
				mc.system.run(() => folderUi(player, rootName, parentLink));
				return;
			}
		const row = Math.floor(slot / 9);
		const col = slot % 9;
		if (row === 0 || row === 5 || col === 0 || col === 8) return;
		const index = (row - 1) * 7 + (col - 1);
		if (index < 0 || index >= children.length) return;
		const child = children[index];
		if (!child) return;
		// Trước đây: splice thẳng → item trong subtree bị MẤT SÓT storage vĩnh viễn.
		// Giờ: subtree có item → hỏi "Xóa luôn | Lấy về túi" (Q4) rồi mới splice.
		const refs = collectSubtreeStorageRefs(child);
		const doSplice = () => {
			children.splice(index, 1);
			saveTradeRoot(rootName, root);
			sendTitle(player, "shopkeeper.deleted", [nameToPlain(child.display_name ?? child.namespace)]);
			if (parent.children && parent.children.length > 0) {
				mc.system.run(() => deleteNodeUI(player, rootName, parentLink));
			} else {
				mc.system.run(() => folderUi(player, rootName, parentLink));
			}
		};
		if (refs.length > 0) {
			deleteChoiceForm(player, {
				refs,
				bodyKey: "shopkeeper.folderset.delete.choice.node.body",
				bodyParams: [child.display_name ?? child.namespace, String(refs.length)],
				onConfirmed: doSplice,
				onCancel: () => mc.system.run(() => deleteNodeUI(player, rootName, parentLink))
			});
			return;
		}
		doSplice();
		}), "deleteNodeUI");
	});  // close the system.run wrapper for form.show
}

function applyFolderPattern(form) {
	form.pattern(
		[
			"#########",
			"#_______#",
			"#_______#",
			"#_______#",
			"#_______#",
			"#########"
		],
		{
			"#": { texture: "textures/blocks/glass_black", itemName: "", stackAmount: 1 }
		},
		{
			"_": {
				texture: "textures/ui/color_plus",
				itemName: { translate: "shopkeeper.slot.empty" },
				itemDesc: { rawtext: [{ translate: "shopkeeper.slot.hint" }] },
				stackAmount: 1
			}
		}
	);
}

const TRADE_SUCCESS_RATE = 100;

function getStatusRaw(item, missing, required = item?.amount ?? 1) {
	const nameObj = getItemDisplayName(item);
	const ok = (missing === 0);
	const out = { rawtext: [] };
	out.rawtext.push({ text: "\n" }, { translate: "shopkeeper.craft.need" }, { text: "§e" }, { text: `x${required}` }, { text: "§r " });
	if (typeof nameObj === "string") {
		out.rawtext.push({ text: nameObj });
	} else if (nameObj?.rawtext) {
		out.rawtext.push(...nameObj.rawtext);
	} else {
		out.rawtext.push({ text: item?.typeId ?? "" });
	}
	out.rawtext.push({ text: "§r |:" }, { translate: ok ? "shopkeeper.craft.enough" : "shopkeeper.craft.notenough" });
	return out;
}

/** Wrap plain display data → object quack như ItemStack cho UI functions (getLore, getComponent, ...) */
function _wrapDisplay(data) {
	if (!data || typeof data.getLore === "function") return data;
	return {
		typeId: data.typeId || "minecraft:air",
		amount: data.amount ?? 1,
		nameTag: data.nameTag ?? null,
		localizationKey: data.localizationKey ?? null,
		damage: data.damage ?? 0,
		maxDamage: data.maxDamage ?? (data.damage ? 999 : 0),
		enchantments: data.enchantments || [],
		lore: data.lore || [],
		contents: data.contents || [],
		getLore: function () { return this.lore; },
		setLore: function (arr) { this.lore = arr; },
		getComponent: function (id) {
			if (id === "minecraft:enchantable") {
				return this.enchantments.length > 0 ? { getEnchantments: () => this.enchantments.map(e => ({ type: { id: e.id }, level: e.level })) } : null;
			}
			if (id === "minecraft:durability") {
				return this.maxDamage > 0 ? { damage: this.damage || 0, maxDurability: this.maxDamage } : null;
			}
			// Bundle (and any container-like item) stored as plain display data:
			// replay the persisted contents so getDisplayLore() can list them in the
			// folder view instead of falling through to "shopkeeper.bundle.empty".
			if (id === "minecraft:inventory") {
				const contents = this.contents || [];
				return {
					container: {
						size: contents.length,
						getItem: (i) => {
							const c = contents[i];
							return c ? _wrapDisplay(c) : undefined;
						}
					}
				};
			}
			return null;
		},
	};
}

/**
 * Đếm số mục con hiển thị được của 1 node cha (bỏ node deco/lore-only và
 * con chưa có slot trong Thư mục Set). Dùng cho Shop Manager.
 */
function countDisplayChildren(children) {
	let n = 0;
	for (const c of children || []) {
		if (!c) continue;
		if (c.type === "deco") continue;
		if (c.type === "item" || c.type === "category" || c.type === "folderSet") n++;
	}
	return n;
}

/**
 * Đưa một tập storage ref {storage, offset} về túi người chơi.
 * Mỗi ref tương ứng 10 slot (0 = sell, 1..9 = nguyên liệu).
 * Dùng khi admin chọn "Lấy về túi" lúc xóa (Q4).
 */
function returnRefsToPlayer(player, refs) {
	if (!refs || refs.length === 0) return;
	let inv = null;
	try { inv = player.getComponent("minecraft:inventory")?.container; } catch (_) { }
	if (!inv) return;
	const byStorage = new Map();
	for (const r of refs) {
		if (!r || typeof r.storage !== "string") continue;
		if (!byStorage.has(r.storage)) byStorage.set(r.storage, []);
		byStorage.get(r.storage).push(r);
	}
	for (const [storageName, offsets] of byStorage) {
		for (const ref of offsets) {
			const size = ref.blockSize ?? TRADE_BLOCK_LEGACY;
			// Đọc đúng block của ref qua live cache, không quét cả 2.550 slot.
			const block = Storage.getBlock(player, storageName, ref.offset, size);
			for (let s = 0; s < size; s++) {
				const item = block[s];
				if (!item) continue;
				try {
					const result = addItemCountSafe(inv, item, item.amount ?? 1);
					const spawned = spawnLeftovers(player, result.leftovers);
					const missing = result.failed + result.uncertain + result.leftovers.reduce((n, stack) => n + stack.amount, 0) - spawned;
					if (missing) reportUndeliveredReward(player, "returnRefsToPlayer", missing);
				} catch (e) {
					log.err("flow", e, { action: "returnRefsToPlayer", storageName, offset: ref.offset });
				}
			}
		}
	}
}

/** Xóa sạch storage của một tập ref (10 slot mỗi ref). */
function clearStorageRefs(player, refs) {
	if (!refs || refs.length === 0) return;
	for (const r of refs) {
		if (!r || typeof r.storage !== "string") continue;
		const size = r.blockSize ?? TRADE_BLOCK_LEGACY;
		for (let s = 0; s < size; s++) {
			try { Storage.set(player, r.storage, r.offset + s, undefined); } catch (_) { }
		}
	}
}

/**
 * ActionForm dùng chung cho luồng xóa: [Xóa luôn | Lấy về túi | Hủy] (Q4).
 * Chỉ hiện nút "Lấy về túi" khi subtree thực sự có item.
 */
function deleteChoiceForm(player, opts) { return isActionFormMode(mc.world) ? deleteChoiceForm_AF(player, opts) : deleteChoiceForm_Chest(player, opts); }

function deleteChoiceForm_AF(player, opts) {
	const refs = opts.refs || [];
	const hasItems = refs.length > 0;
	const bodyParams = (opts.bodyParams || []).map(value => {
		if (value && typeof value === "object" && (value.rawtext || value.text || value.translate)) return value;
		return { text: String(value ?? "") };
	});
	// ActionForm edition: Back o dau, nut X (cancel) = dong im lang.
	const actions = navActions({ back: opts.onCancel });
	actions.push({
		label: { translate: "shopkeeper.ui.delete.hard" },
		icon: "textures/ui/trash",
		run: opts.onConfirmed
	});
	if (hasItems) actions.push({
		label: { translate: "shopkeeper.ui.delete.return" },
		icon: "textures/ui/icon_recipe_item",
		run: opts.onReturn || opts.onConfirmed
	});
	showActionList(player,
		{ translate: "shopkeeper.ui.delete.title" },
		{ rawtext: [{ translate: opts.bodyKey, with: { rawtext: bodyParams } }] },
		actions, "deleteChoiceForm");
}

function deleteChoiceForm_Chest(player, opts) {
	const refs = opts.refs || [];
	const hasItems = refs.length > 0;
	const bodyParams = (opts.bodyParams || []).map(value => {
		if (value && typeof value === "object" && (value.rawtext || value.text || value.translate)) return value;
		return { text: String(value ?? "") };
	});
	const form = new ActionFormData()
		.title({ translate: "shopkeeper.folderset.delete.choice.title" })
		.body({ rawtext: [{ translate: opts.bodyKey, with: { rawtext: bodyParams } }] });
	form.button({ translate: "shopkeeper.folderset.delete.hard" }, "textures/ui/trash");
	if (hasItems) {
		form.button({ translate: "shopkeeper.folderset.delete.return" }, "textures/ui/icon_recipe_item");
	}
	form.button({ translate: "shopkeeper.back" }, "textures/ui/arrow_left");

	mc.system.run(() => {
		_guardForm(form.show(player).then(res => {
			if (!isPlayerValid(player)) return;
			if (res.canceled || res.selection === undefined) {
				if (opts.onCancel) opts.onCancel();
				return;
			}
			if (res.selection === 0) {
				if (opts.onConfirmed) opts.onConfirmed();
				return;
			}
			if (hasItems && res.selection === 1) {
				if (opts.onReturn) opts.onReturn();
				else if (opts.onConfirmed) opts.onConfirmed();
				return;
			}
			if (opts.onCancel) opts.onCancel();
		}), "deleteChoiceForm");
	});
}

/**
 * Bước chọn loại khi bấm nút "Thư mục" ở UI folder: Thư mục hay Thư mục Set.
 */
function chooseFolderKindUi(player, rootName, link) {
	const form = new ActionFormData()
		.title({ translate: "shopkeeper.folderset.choosekind.title" })
		.body({ translate: "shopkeeper.folderset.choosekind.body" });
	form.button({ translate: "shopkeeper.folderset.opt.folder" }, "textures/ui/icon_recipe_equipment");
	form.button({ translate: "shopkeeper.folderset.opt.folderSet" }, "textures/ui/icon_recipe_nature");
	form.button({ translate: "shopkeeper.back" }, "textures/ui/arrow_left");

	mc.system.run(() => {
		_guardForm(form.show(player).then(res => {
			if (!isPlayerValid(player)) return;
			if (res.canceled || res.selection === undefined) {
				folderUi(player, rootName, link);
				return;
			}
			if (res.selection === 0) createCategory(player, rootName, link, "category");
			else if (res.selection === 1) createCategory(player, rootName, link, "folderSet");
			else folderUi(player, rootName, link);
		}), "chooseFolderKindUi");
	});
}

/**
 * Cầu nối cho module folderSetUi (tránh circular import).
 * Module này cần một số hàm/logic của main.js — inject qua context.
 * `openActionFormFolder` chỉ còn là bí danh: folderSetUi.js (đóng băng) vẫn
 * hỏi key đó, nay chuyển thẳng vào dispatcher folderUi.
 */
setFolderSetContext({
	loadTradeRoot,
	saveTradeRoot,
	getNode,
	getParentLink,
	isActionFormMode,
	openActionFormFolder: (player, rootName, link, page) => folderUi(player, rootName, link, page),
	folderUi,
	enhancedTradeUi,
	selectItemFromInventory,
	getFreeOffset,
	getItemDisplayName,
	getDisplayLore,
	getDisplayDurability,
	hasGlint,
	getStatusRaw,
	isTradeOpen,
	stockDisplay,
	effectiveReduction,
	discountedAmount,
	wrapDisplay: _wrapDisplay,
	itemKey: (it) => {
		if (!it) return null;
		try { return JSON.stringify(normalizeItem(it)); } catch (_) { return null; }
	},
	returnRefsToPlayer,
	clearStorageRefs,
	storageStatusForUi: (p, storageName) => {
		const r = Storage.getAllDetailed(p, storageName);
		if (r.status === "UNAVAILABLE" || r.status === "CONFLICT") {
			const detail = r.details?.find(d => d.status === r.status);
			storageStatusNotice(p, r.status, { shop: storageName, reason: detail?.reason });
			return false;
		}
		return true;
	},
	storageWriteForUi,
	deleteChoiceForm,
	getDailySpecialNamespace,
	openDailyOrderBoard,
	getDecoLayout: (id) => policyStore.get("deco", id),
	decoLayoutPageUi: (player, currentId, onSelect, onUnassign, onBack) => decoLayoutPageUi(
		player, policyStore, currentId, onSelect, onUnassign, onBack
	)
});

function folderPageWindow(children, requestedPage, pageSize = 28) {
	const items = Array.isArray(children) ? children : [];
	const size = Math.max(1, Math.floor(pageSize));
	const maxPage = Math.max(0, Math.ceil(items.length / size) - 1);
	const page = Math.min(maxPage, Math.max(0, Number.isInteger(requestedPage) ? requestedPage : 0));
	const start = page * size;
	return { page, maxPage, start, items: items.slice(start, start + size) };
}

const folderUiPages = new WeakMap();
const folderTradeBacks = new WeakMap();

function resolveFolderUiPage(player, rootName, link, requestedPage, parentPage) {
	const previous = folderUiPages.get(player)?.get(`${rootName}\0${link}`);
	return {
		page: Number.isInteger(requestedPage) ? requestedPage : (previous?.page ?? 0),
		parentPage: Number.isInteger(parentPage) ? parentPage : (previous?.parentPage ?? 0)
	};
}

function rememberFolderUiPage(player, rootName, link, page, parentPage) {
	let pages = folderUiPages.get(player);
	if (!pages) { pages = new Map(); folderUiPages.set(player, pages); }
	pages.set(`${rootName}\0${link}`, { page, parentPage });
}

function takeFolderTradeBack(player, rootName, tradeNode, link) {
	const route = folderTradeBacks.get(player);
	if (!route || route.rootName !== rootName || route.namespace !== tradeNode.namespace || route.link !== link) return false;
	folderTradeBacks.delete(player);
	route.back();
	return true;
}


function folderUi(player, name, link, requestedPage, parentPage) { return isActionFormMode(mc.world) ? folderUi_AF(player, name, link, requestedPage, parentPage) : folderUi_Chest(player, name, link, requestedPage, parentPage); }

function folderUi_AF(player, name, link, requestedPage, parentPage) {
	link = typeof link === "string" ? link : "";
	log.open("folderUi", { player: player.name, name, link });
	const root = loadTradeRoot(name);
	if (!root) {
		log.w("ui", "folderUi: no trade root", { name });
		return;
	}
	const node = getNode(root, link);
	if (!node) {
		log.w("ui", "folderUi: node not found", { name, link });
		return;
	}
	log.d("ui", "folderUi node", { type: node.type, children: (node.children || []).length });

	if (node.type === "item") {
		const backLink = getParentLink(link);
		// Craft mo tu 1 nhanh UI (folder) -> CO Back ve dung man hinh do.
		openCraft(player, name, node, backLink, () => folderUi(player, name, backLink));
		return;
	}

	// Strict separation: for "Vật phẩm" (item) shop root (even with 0 children after remove), 
	// always avoid folder/list UI. Redirect to craft or (for admin) to item selection.
	// This ensures item type never shows thư mục interface.
	if (link === "" && isItemShopRoot(root)) {
		const ch = (root.children || [])[0];
		if (ch && ch.type === "item") {
			// Shop Vat pham mo thang -> KHONG co Back.
			openCraft(player, name, ch, "", null);
			return;
		} else if (player.hasTag("admin")) {
			// Admin on empty item shop: show selection UI instead of empty folder list
			selectItemUi(player, name);
			return;
		}
		// Non-admin on empty: fall through to empty list (shouldn't normally happen due to interact logic)
	}

	let shopTitle = node.display_name ?? name;
	// Note: for pure "Vật phẩm" roots we redirect before reaching here (see isItemShopRoot guard above).
	// No need for special [Vật phẩm] prefix in this path.
	const form = new ChestFormData("54").title(shopTitle);
	applyFolderPattern(form);
	const children = node.children || [];
	const requested = resolveFolderUiPage(player, name, link, requestedPage, parentPage);
	const pageWindow = folderPageWindow(children, requested.page);
	const page = pageWindow.page;
	parentPage = requested.parentPage;
	rememberFolderUiPage(player, name, link, page, parentPage);
	const dailyNamespace = getDailySpecialNamespace(name, root);
	// Cache Storage.getAll per storageName — tránh đọc entity 28 lần khi render 1 page
	const _storageCache = new Map();
	const _getStorage = (sn) => {
		if (!_storageCache.has(sn)) _storageCache.set(sn, Storage.getDisplayData(sn));
		return _storageCache.get(sn);
	};
	const _wrapCache = new Map();
	const _getWrapped = (sn, offset) => {
		const key = sn + "@" + offset;
		const cached = _wrapCache.get(key);
		if (cached !== undefined) return cached;
		const all = _getStorage(sn);
		const data = all[String(offset)];
		const result = data ? _wrapDisplay(data) : null;
		_wrapCache.set(key, result);
		return result;
	};
	// Batch inventory scan — 1 lần cho toàn bộ page, thay vì 28 lần
	const playerInv = player.getComponent("minecraft:inventory").container;
	const _invMap = new Map();
	const _getKey = (it) => {
		if (!it) return null;
		const n = normalizeItem(it);
		return JSON.stringify(n);
	};
	for (let s = 0; s < (playerInv.size ?? 36); s++) {
		const invItem = playerInv.getItem(s);
		if (!invItem) continue;
		const key = _getKey(invItem);
		_invMap.set(key, (_invMap.get(key) || 0) + (invItem.amount ?? 0));
	}
	for (let i = 0; i < pageWindow.items.length; i++) {
		const row = Math.floor(i / 7) + 1;
		const col = (i % 7) + 1;
		const slot = row * 9 + col;
		const child = pageWindow.items[i];
		if (child.type === "category" || child.type === "folderSet") {
			const defTex = child.type === "folderSet" ? "minecraft:ender_chest" : "minecraft:chest";
			let loreArr = [];
			if (typeof child.sub_name === "string" && child.sub_name.length > 0) {
				loreArr = child.sub_name
					.split("\n")
					.map(v => v.trim())
					.filter(v => v.length > 0);
			}
			// ActionForm edition: khong con dong "UI: /scriptevent" trong lore admin.
			const loreObj = { rawtext: [] };
			for (let li = 0; li < loreArr.length; li++) {
				loreObj.rawtext.push({ text: loreArr[li] });
				if (li < loreArr.length - 1) loreObj.rawtext.push({ text: "\n" });
			}
			form.button(
				slot,
				child.display_name ?? child.namespace,
				loreObj,
				child.texture ?? defTex,
				1,
				0,
				child.glint ?? false
			);
			continue;
		}
		if (child.type === "item") {
			if (!player.hasTag("admin") && !isTradeOpen(root, child, player)) continue;
			const storageName = child.storage ?? name;
			const offset = child.storageOffset || 0;
			const sellItem = _getWrapped(storageName, offset + 0);
			if (!sellItem) {
				if (player.hasTag("admin")) {
					// For admin, render a placeholder button; clicking it will trigger selection in enhancedTradeUi
					form.button(
						slot,
						{ translate: "shopkeeper.sellitem.missing" },
						{ rawtext: [{ translate: "shopkeeper.item.notfound" }, { text: "\n" }, { translate: "shopkeeper.admin.choose.sellitem" }] },
						"minecraft:barrier",
						1
					);
					continue;
				}
				continue;
			}
			// ActionForm edition: dong 2 cua nut = "Du / Khong du nguyen lieu".
			// Khong con liet ke tung nguyen lieu (xem UI Craft / Danh sach NL).
			const nSlots = tradeIngredientCount(child);
			const childPath = link ? `${link}/${child.namespace}` : child.namespace;
			const reduction = effectiveReduction(player, name, root, child, childPath, dailyNamespace);
			const _localAvail = new Map(_invMap);
			let allEnough = true;
			for (let j = 1; j <= nSlots; j++) {
				const mat = _getWrapped(storageName, offset + j);
				if (!mat) continue;
				const key = _getKey(mat);
				const required = discountedAmount(mat.amount ?? 1, reduction);
				const available = _localAvail.get(key) || 0;
				_localAvail.set(key, Math.max(0, available - required));
				if (required > available) allEnough = false;
			}
			const sellLoreObj = {
				rawtext: [
					{ translate: allEnough ? "shopkeeper.ui.ingredient.enough_short" : "shopkeeper.ui.ingredient.notenough_short" },
					{ text: "\n" },
					...stockDisplay(name, root, child).rawtext
				]
			};
			if (childPath === dailyNamespace) sellLoreObj.rawtext.push({ text: "\n" }, { translate: "shopkeeper.daily.special.label" });
			// ActionForm edition: bo "UI: /scriptevent" — nut bam da mo Craft / Chi tiet.
			form.button(
				slot,
				getItemDisplayName(sellItem),
				sellLoreObj,
				sellItem.typeId,
				sellItem.amount ?? 1,
				getDisplayDurability(sellItem),
				hasGlint(sellItem)
			);
		}
	}
	if (link.length > 0) {
		form.button(
			47,
			{ translate: "shopkeeper.back" },
			{ rawtext: [{ translate: "shopkeeper.back.hint" }] },
			"textures/ui/arrow_left",
			1
		);
	}
if (page > 0) form.button(45, { translate: "shopkeeper.page.previous" }, { rawtext: [{ translate: "shopkeeper.ui.page", with: [String(page + 1), String(pageWindow.maxPage + 1)] }] }, "textures/ui/arrow_left", 1);
	if (page < pageWindow.maxPage) form.button(53, { translate: "shopkeeper.page.next" }, { rawtext: [{ translate: "shopkeeper.ui.page", with: [String(page + 1), String(pageWindow.maxPage + 1)] }] }, "textures/ui/arrow_right", 1);
	if (player.hasTag("admin")) {
		form.button(48, { translate: "shopkeeper.create.folder" }, { rawtext: [{ translate: "shopkeeper.create.folder.hint" }] }, "textures/ui/color_plus", 1);
		form.button(49, { translate: "shopkeeper.create.item" }, { rawtext: [{ translate: "shopkeeper.create.item.hint" }] }, "minecraft:chest", 1, 0, true);
		form.button(50, { translate: "shopkeeper.delete" }, { rawtext: [{ translate: "shopkeeper.delete.hint" }] }, "textures/ui/trash", 1);
		form.button(51, { translate: "shopkeeper.properties" }, { rawtext: [{ translate: "shopkeeper.properties.hint" }] }, "textures/ui/book_edit_default", 1);
	}
	form.button(52, { translate: "shopkeeper.daily.order.button" }, { rawtext: [{ translate: "shopkeeper.daily.order.title" }] }, "minecraft:chest", 1, 0, true);
	form.button(46, { translate: "shopkeeper.mailbox.open" }, undefined, "minecraft:ender_chest", 1);
	mc.system.run(() => {
		_guardForm(form.show(player).then(res => {
			if (!isPlayerValid(player)) return;
			if (res.canceled) return;
			const slot = res.selection;
			if (slot === 52) { openDailyOrderBoard(player, name); return; }
			if (slot === 46) { openMailboxUi(player, { back: () => folderUi(player, name, link, page, parentPage) }); return; }
			if (slot === 45 && page > 0) { folderUi(player, name, link, page - 1, parentPage); return; }
			if (slot === 53 && page < pageWindow.maxPage) { folderUi(player, name, link, page + 1, parentPage); return; }
			if (slot === 47 && link.length > 0) {
				const parts = link.split("/");
				parts.pop();
				const parentLink = parts.join("/");
				folderUi(player, name, parentLink, parentPage);
				return;
			}
			if (player.hasTag("admin")) {
				if (slot === 48) {
					// Folder Set da bi loai bo: tao thang thu muc thuong.
					createCategory(player, name, link, "category");
					return;
				}
				if (slot === 49) {
					createNewTradeItem(player, name, link);
					return;
				}
				if (slot === 50) {
					deleteNodeUI(player, name, link);
					return;
				}
				if (slot === 51) {
					editFolderProperties(player, name, link);
					return;
				}
			}
			const row = Math.floor(slot / 9);
			const col = slot % 9;
			if (row < 1 || row > 4 || col < 1 || col > 7) return;
			const index = pageWindow.start + (row - 1) * 7 + (col - 1);
			const child = children[index];
			if (!child) return;
			if (child.type === "category" || child.type === "folderSet") {
				// Data cu "folderSet" van mo duoc, nhu mot thu muc binh thuong.
				const nextLink = link.length > 0 ? link + "/" + child.namespace : child.namespace;
				folderUi(player, name, nextLink, 0, page);
				return;
			}
			if (child.type === "item") {
				openCraft(player, name, child, link, () => folderUi(player, name, link, page, parentPage));
				return;
			}
		}), "folderUi");
	});  // close mc.system.run for the form.show
}

function folderUi_Chest(player, name, link, requestedPage, parentPage) {
	link = typeof link === "string" ? link : "";
	folderTradeBacks.delete(player);
	log.open("folderUi", { player: player.name, name, link });
	const root = loadTradeRoot(name);
	if (!root) {
		log.w("ui", "folderUi: no trade root", { name });
		return;
	}
	const node = getNode(root, link);
	if (!node) {
		log.w("ui", "folderUi: node not found", { name, link });
		return;
	}
	log.d("ui", "folderUi node", { type: node.type, children: (node.children || []).length });

	if (node.type === "item") {
		const backLink = getParentLink(link);
		enhancedTradeUi(player, name, node, backLink);
		return;
	}

	// Strict separation: for "Vật phẩm" (item) shop root (even with 0 children after remove), 
	// always avoid folder/list UI. Redirect to craft or (for admin) to item selection.
	// This ensures item type never shows thư mục interface.
	if (link === "" && isItemShopRoot(root)) {
		const ch = (root.children || [])[0];
		if (ch && ch.type === "item") {
			enhancedTradeUi(player, name, ch, "");
			return;
		} else if (player.hasTag("admin")) {
			// Admin on empty item shop: show selection UI instead of empty folder list
			selectItemUi(player, name);
			return;
		}
		// Non-admin on empty: fall through to empty list (shouldn't normally happen due to interact logic)
	}

	let shopTitle = node.display_name ?? name;
	// Note: for pure "Vật phẩm" roots we redirect before reaching here (see isItemShopRoot guard above).
	// No need for special [Vật phẩm] prefix in this path.
	const form = new ChestFormData("54").title(shopTitle);
	applyFolderPattern(form);
	const children = node.children || [];
	const requested = resolveFolderUiPage(player, name, link, requestedPage, parentPage);
	const pageWindow = folderPageWindow(children, requested.page);
	const page = pageWindow.page;
	parentPage = requested.parentPage;
	rememberFolderUiPage(player, name, link, page, parentPage);
	const dailyNamespace = getDailySpecialNamespace(name, root);
	// Cache Storage.getAll per storageName — tránh đọc entity 28 lần khi render 1 page
	const _storageCache = new Map();
	const _getStorage = (sn) => {
		if (!_storageCache.has(sn)) _storageCache.set(sn, Storage.getDisplayData(sn));
		return _storageCache.get(sn);
	};
	const _wrapCache = new Map();
	const _getWrapped = (sn, offset) => {
		const key = sn + "@" + offset;
		const cached = _wrapCache.get(key);
		if (cached !== undefined) return cached;
		const all = _getStorage(sn);
		const data = all[String(offset)];
		const result = data ? _wrapDisplay(data) : null;
		_wrapCache.set(key, result);
		return result;
	};
	// Batch inventory scan — 1 lần cho toàn bộ page, thay vì 28 lần
	const playerInv = player.getComponent("minecraft:inventory").container;
	const _invMap = new Map();
	const _ingKey = new Map();
	const _getKey = (it) => {
		if (!it) return null;
		const n = normalizeItem(it);
		return JSON.stringify(n);
	};
	for (let s = 0; s < (playerInv.size ?? 36); s++) {
		const invItem = playerInv.getItem(s);
		if (!invItem) continue;
		const key = _getKey(invItem);
		_invMap.set(key, (_invMap.get(key) || 0) + (invItem.amount ?? 0));
	}
	for (let i = 0; i < pageWindow.items.length; i++) {
		const row = Math.floor(i / 7) + 1;
		const col = (i % 7) + 1;
		const slot = row * 9 + col;
		const child = pageWindow.items[i];
		if (child.type === "category" || child.type === "folderSet") {
			const defTex = child.type === "folderSet" ? "minecraft:ender_chest" : "minecraft:chest";
			let loreArr = [];
			if (typeof child.sub_name === "string" && child.sub_name.length > 0) {
				loreArr = child.sub_name
					.split("\n")
					.map(v => v.trim())
					.filter(v => v.length > 0);
			}
			if (player.hasTag("admin")) {
				const nextLink = link.length > 0 ? link + "/" + child.namespace : child.namespace;
				const loreObj = { rawtext: [] };
				for (let li = 0; li < loreArr.length; li++) {
					loreObj.rawtext.push({ text: loreArr[li] });
					if (li < loreArr.length - 1) loreObj.rawtext.push({ text: "\n" });
				}
				// ActionForm mode uses buttons, not scriptevent links in lore.
				if (!isActionFormMode(mc.world)) {
					const uiLine = `UI: /scriptevent namespace:${name} ${nextLink}`;
					if (loreArr.length > 0) loreObj.rawtext.push({ text: "\n" });
					loreObj.rawtext.push({ text: uiLine });
				}
				form.button(
					slot,
					child.display_name ?? child.namespace,
					loreObj,
					child.texture ?? defTex,
					1,
					0,
					child.glint ?? false
				);
			} else {
				const loreObj = { rawtext: [] };
				for (let li = 0; li < loreArr.length; li++) {
					loreObj.rawtext.push({ text: loreArr[li] });
					if (li < loreArr.length - 1) loreObj.rawtext.push({ text: "\n" });
				}
				form.button(
					slot,
					child.display_name ?? child.namespace,
					loreObj,
					child.texture ?? defTex,
					1,
					0,
					child.glint ?? false
				);
			}
			continue;
		}
		if (child.type === "item") {
			if (!player.hasTag("admin") && !isTradeOpen(root, child, player)) continue;
			const storageName = child.storage ?? name;
			const offset = child.storageOffset || 0;
			const sellItem = _getWrapped(storageName, offset + 0);
			if (!sellItem) {
				if (player.hasTag("admin")) {
					// For admin, render a placeholder button; clicking it will trigger selection in enhancedTradeUi
					form.button(
						slot,
						{ translate: "shopkeeper.sellitem.missing" },
						{ rawtext: [{ translate: "shopkeeper.item.notfound" }, { text: "\n" }, { translate: "shopkeeper.admin.choose.sellitem" }] },
						"minecraft:barrier",
						1
					);
					continue;
				}
				continue;
			}
			const ingredients = [];
			for (let j = 1; j <= 9; j++) {
				ingredients.push(_getWrapped(storageName, offset + j));
			}
			const sellLoreObj = getDisplayLore(sellItem, storageName, offset + 0);
			sellLoreObj.rawtext.push({ text: "\n" }, ...stockDisplay(name, root, child).rawtext);
			const childPath = link ? `${link}/${child.namespace}` : child.namespace;
			if (childPath === dailyNamespace) sellLoreObj.rawtext.push({ text: "\n" }, { translate: "shopkeeper.daily.special.label" });
			const reduction = effectiveReduction(player, name, root, child, childPath, dailyNamespace);
			// Dung _invMap da scan san (1 lan cho toan page thay vi 28 lan)
			const _localAvail = new Map(_invMap);
			for (let k = 0; k < 9; k++) {
				const mat = ingredients[k];
				if (!mat) continue;
				const key = _getKey(mat);
				const required = discountedAmount(mat.amount ?? 1, reduction);
				const available = _localAvail.get(key) || 0;
				const missing = Math.max(0, required - available);
				_localAvail.set(key, Math.max(0, available - required));
				const status = getStatusRaw({ ...mat, amount: required }, missing);
				sellLoreObj.rawtext.push(...status.rawtext);
			}
			if (player.hasTag("admin") && !isActionFormMode(mc.world)) {
				const itemLink = link.length > 0 ? link + "/" + child.namespace : child.namespace;
				const uiLine = `UI: /scriptevent namespace:${name} ${itemLink}`;
				sellLoreObj.rawtext.push({ text: "\n" }, { text: uiLine });
			}
			form.button(
				slot,
				getItemDisplayName(sellItem),
				sellLoreObj,
				sellItem.typeId,
				sellItem.amount ?? 1,
				getDisplayDurability(sellItem),
				hasGlint(sellItem)
			);
		}
	}
	if (link.length > 0) {
		form.button(
			47,
			{ translate: "shopkeeper.back" },
			{ rawtext: [{ translate: "shopkeeper.back.hint" }] },
			"textures/ui/arrow_left",
			1
		);
	}
if (page > 0) form.button(45, { translate: "shopkeeper.page.previous" }, { rawtext: [{ translate: "shopkeeper.ui.page", with: [String(page + 1), String(pageWindow.maxPage + 1)] }] }, "textures/ui/arrow_left", 1);
	if (page < pageWindow.maxPage) form.button(53, { translate: "shopkeeper.page.next" }, { rawtext: [{ translate: "shopkeeper.ui.page", with: [String(page + 1), String(pageWindow.maxPage + 1)] }] }, "textures/ui/arrow_right", 1);
	if (player.hasTag("admin")) {
		form.button(48, { translate: "shopkeeper.create.folder" }, { rawtext: [{ translate: "shopkeeper.create.folder.hint" }] }, "textures/ui/color_plus", 1);
		form.button(49, { translate: "shopkeeper.create.item" }, { rawtext: [{ translate: "shopkeeper.create.item.hint" }] }, "minecraft:chest", 1, 0, true);
		form.button(50, { translate: "shopkeeper.delete" }, { rawtext: [{ translate: "shopkeeper.delete.hint" }] }, "textures/ui/trash", 1);
		form.button(51, { translate: "shopkeeper.properties" }, { rawtext: [{ translate: "shopkeeper.properties.hint" }] }, "textures/ui/book_edit_default", 1);
	}
	form.button(52, { translate: "shopkeeper.daily.order.button" }, { rawtext: [{ translate: "shopkeeper.daily.order.title" }] }, "minecraft:chest", 1, 0, true);
	form.button(46, { translate: "shopkeeper.mailbox.open" }, undefined, "minecraft:ender_chest", 1);
	mc.system.run(() => {
		_guardForm(form.show(player).then(res => {
			if (!isPlayerValid(player)) return;
			if (res.canceled) return;
			const slot = res.selection;
			if (slot === 52) { openDailyOrderBoard(player, name); return; }
			if (slot === 46) { openMailboxUi(player, { back: () => folderUi(player, name, link, page, parentPage) }); return; }
			if (slot === 45 && page > 0) { folderUi(player, name, link, page - 1, parentPage); return; }
			if (slot === 53 && page < pageWindow.maxPage) { folderUi(player, name, link, page + 1, parentPage); return; }
			if (slot === 47 && link.length > 0) {
				const parts = link.split("/");
				parts.pop();
				const parentLink = parts.join("/");
				folderUi(player, name, parentLink, parentPage);
				return;
			}
			if (player.hasTag("admin")) {
				if (slot === 48) {
					// Bước chọn loại: Thư mục hay Thư mục Set (ActionForm)
					chooseFolderKindUi(player, name, link);
					return;
				}
				if (slot === 49) {
					createNewTradeItem(player, name, link);
					return;
				}
				if (slot === 50) {
					deleteNodeUI(player, name, link);
					return;
				}
				if (slot === 51) {
					editFolderProperties(player, name, link);
					return;
				}
			}
			const row = Math.floor(slot / 9);
			const col = slot % 9;
			if (row < 1 || row > 4 || col < 1 || col > 7) return;
			const index = pageWindow.start + (row - 1) * 7 + (col - 1);
			const child = children[index];
			if (!child) return;
			if (child.type === "category") {
				const nextLink = link.length > 0 ? link + "/" + child.namespace : child.namespace;
				folderUi(player, name, nextLink, 0, page);
				return;
			}
			if (child.type === "folderSet") {
				const nextLink = link.length > 0 ? link + "/" + child.namespace : child.namespace;
				folderSetUi(player, name, nextLink, 0);
				return;
			}
			if (child.type === "item") {
				folderTradeBacks.set(player, {
					rootName: name,
					link,
					namespace: child.namespace,
					back: () => folderUi(player, name, link, page, parentPage)
				});
				enhancedTradeUi(player, name, child, link);
				return;
			}
		}), "folderUi");
	});  // close mc.system.run for the form.show
}

const activeAdminReturns = new Set();
async function removeSellItemAsAdmin(player, rootName, tradeNode, link, sellItem, storageName) { return isActionFormMode(mc.world) ? removeSellItemAsAdmin_AF(player, rootName, tradeNode, link, sellItem, storageName) : removeSellItemAsAdmin_Chest(player, rootName, tradeNode, link, sellItem, storageName); }

async function removeSellItemAsAdmin_AF(player, rootName, tradeNode, link, sellItem, storageName) {
	if (!isPlayerValid(player) || !player.hasTag("admin")) return;
	const offset = tradeNode.storageOffset || 0;
	const key = `${storageName}:${offset}`;
	if (activeAdminReturns.has(key)) return;
	activeAdminReturns.add(key);
	const receipts = [];
	let clearing = -1;
	try {
		const current = activeTrade(rootName, tradeNode, link);
		if (!current) return;
		if ((current.node.storage ?? rootName) !== storageName || (current.node.storageOffset || 0) !== offset) throw new Error("Shop source changed");
		const display = Storage.getDisplayData(storageName) || {};
		// Never return a stale UI snapshot or a reconstructed JSON item.
		for (let s = 0; s < tradeBlockSize(tradeNode); s++) {
			const item = Storage.getLive(player, storageName, offset + s);
			if (!item && (s === 0 || display[offset + s])) throw new Error("Shop source unavailable");
			if (!item) continue;
			const saved = Mailbox.reserve(player, item, `admin-return:${storageName}:${offset + s}`);
			if (!saved.ok) throw new Error(`Cannot reserve admin return: ${saved.error}`);
			receipts.push({ id: saved.id, slot: offset + s, cleared: false });
		}
		for (let i = 0; i < receipts.length; i++) {
			clearing = i;
			const entry = receipts[i];
			const cleared = await new Promise(resolve => Storage.set(player, storageName, entry.slot, undefined, resolve));
			if (!cleared) throw new Error("Cannot clear shop source; receipt held for inspection");
			entry.cleared = true;
			clearing = -1;
		}

	// Remove this trade item from the shop tree
	const root = loadTradeRoot(rootName);
	if (root) {
		const parent = getNode(root, link);
		if (parent && parent.children) {
			const idx = parent.children.findIndex(c => c && c.namespace === tradeNode.namespace);
			if (idx !== -1) {
				parent.children.splice(idx, 1);
				if (!saveTradeRoot(rootName, root)) throw new Error("Cannot save deleted trade");
			}
		}
	}

	} catch (error) {
		log.err("flow", error, { action: "removeSellItemAsAdmin", storageName, offset });
		if (isPlayerValid(player)) sendTitle(player, "shopkeeper.mailbox.write_error");
		return;
	} finally {
		for (let i = 0; i < receipts.length; i++) {
			const entry = receipts[i];
			try {
				if (entry.cleared) {
					if (!Mailbox.activate(player, entry.id)) throw new Error("Return activation failed");
					const claimed = Mailbox.claim(player, entry.id);
					if (!claimed.ok && claimed.error === "full") {
						const dropped = Mailbox.dropAdminReward(player, entry.id);
						if (!dropped.ok) throw new Error(`Return drop failed: ${dropped.error}`);
					} else if (!claimed.ok) throw new Error(`Return claim failed: ${claimed.error}`);
				} else if (i !== clearing && !Mailbox.cancel(player, entry.id)) throw new Error("Return cancellation failed");
			} catch (error) {
				log.err("flow", error, { action: "removeSellItemAsAdmin.receipt", id: entry.id });
				if (isPlayerValid(player)) sendTitle(player, "shopkeeper.mailbox.write_error");
			}
		}
		// An ambiguous clear must not be retried automatically in this session.
		if (clearing === -1) activeAdminReturns.delete(key);
	}
	if (!isPlayerValid(player)) return;

	// Trước đây: sendTitle(..., [sellItem.nameTag || sellItem.typeId]) → khi item
	// không có nameTag thì in ra typeId THÔ ("item.red_bundle") vì `with` chỉ nhận
	// string, không nhận {translate: ...}. Dùng sendItemTitle() để client tự
	// resolve tên item theo ngôn ngữ người chơi.
	sendItemTitle(player, "shopkeeper.deleted", sellItem);

	// For item-type (Vật phẩm) shops, after deleting the item, do not open folder UI to keep types separated.
	// ActionForm edition: moi shop con lai deu ve danh sach thu muc cha.
	const rootAfterDel = loadTradeRoot(rootName);
	if (!isItemShopRoot(rootAfterDel)) {
		folderUi(player, rootName, getParentLink(link));
	}
}

async function removeSellItemAsAdmin_Chest(player, rootName, tradeNode, link, sellItem, storageName) {
	if (!isPlayerValid(player) || !player.hasTag("admin")) return;
	const offset = tradeNode.storageOffset || 0;
	const key = `${storageName}:${offset}`;
	if (activeAdminReturns.has(key)) return;
	activeAdminReturns.add(key);
	const receipts = [];
	let clearing = -1;
	try {
		const current = activeTrade(rootName, tradeNode, link);
		if (!current) return;
		if ((current.node.storage ?? rootName) !== storageName || (current.node.storageOffset || 0) !== offset) throw new Error("Shop source changed");
		const display = Storage.getDisplayData(storageName) || {};
		// Never return a stale UI snapshot or a reconstructed JSON item.
		for (let s = 0; s < 10; s++) {
			const item = Storage.getLive(player, storageName, offset + s);
			if (!item && (s === 0 || display[offset + s])) throw new Error("Shop source unavailable");
			if (!item) continue;
			const saved = Mailbox.reserve(player, item, `admin-return:${storageName}:${offset + s}`);
			if (!saved.ok) throw new Error(`Cannot reserve admin return: ${saved.error}`);
			receipts.push({ id: saved.id, slot: offset + s, cleared: false });
		}
		for (let i = 0; i < receipts.length; i++) {
			clearing = i;
			const entry = receipts[i];
			const cleared = await new Promise(resolve => Storage.set(player, storageName, entry.slot, undefined, resolve));
			if (!cleared) throw new Error("Cannot clear shop source; receipt held for inspection");
			entry.cleared = true;
			clearing = -1;
		}

	// Remove this trade item from the shop tree
	const root = loadTradeRoot(rootName);
	if (root) {
		const parent = getNode(root, link);
		if (parent && parent.children) {
			const idx = parent.children.findIndex(c => c && c.namespace === tradeNode.namespace);
			if (idx !== -1) {
				parent.children.splice(idx, 1);
				if (!saveTradeRoot(rootName, root)) throw new Error("Cannot save deleted trade");
			}
		}
	}

	} catch (error) {
		log.err("flow", error, { action: "removeSellItemAsAdmin", storageName, offset });
		if (isPlayerValid(player)) sendTitle(player, "shopkeeper.mailbox.write_error");
		return;
	} finally {
		for (let i = 0; i < receipts.length; i++) {
			const entry = receipts[i];
			try {
				if (entry.cleared) {
					if (!Mailbox.activate(player, entry.id)) throw new Error("Return activation failed");
					const claimed = Mailbox.claim(player, entry.id);
					if (!claimed.ok && claimed.error === "full") {
						const dropped = Mailbox.dropAdminReward(player, entry.id);
						if (!dropped.ok) throw new Error(`Return drop failed: ${dropped.error}`);
					} else if (!claimed.ok) throw new Error(`Return claim failed: ${claimed.error}`);
				} else if (i !== clearing && !Mailbox.cancel(player, entry.id)) throw new Error("Return cancellation failed");
			} catch (error) {
				log.err("flow", error, { action: "removeSellItemAsAdmin.receipt", id: entry.id });
				if (isPlayerValid(player)) sendTitle(player, "shopkeeper.mailbox.write_error");
			}
		}
		// An ambiguous clear must not be retried automatically in this session.
		if (clearing === -1) activeAdminReturns.delete(key);
	}
	if (!isPlayerValid(player)) return;

	// Trước đây: sendTitle(..., [sellItem.nameTag || sellItem.typeId]) → khi item
	// không có nameTag thì in ra typeId THÔ ("item.red_bundle") vì `with` chỉ nhận
	// string, không nhận {translate: ...}. Dùng sendItemTitle() để client tự
	// resolve tên item theo ngôn ngữ người chơi.
	sendItemTitle(player, "shopkeeper.deleted", sellItem);

	// For item-type (Vật phẩm) shops, after deleting the item, do not open folder UI to keep types separated.
	// For folder shops, open list as usual.
	// Shop "Thư mục Set": node cha có thể là chính gốc hoặc 1 folder set lồng nhau
	// ở bất kỳ độ sâu nào → dùng fsetOpenParent() để về đúng UI + đúng trang.
	const rootAfterDel = loadTradeRoot(rootName);
	const stillItemShop = isItemShopRoot(rootAfterDel);
	if (!stillItemShop) {
		if (link === "" && rootAfterDel && rootAfterDel.shop_type === "folderSet") {
			// Vật phẩm nằm trực tiếp trong gốc folder set → về đúng trang chứa nó
			const absSlot = (typeof tradeNode.slot === "number") ? tradeNode.slot : 0;
			folderSetUi(player, rootName, "", fsetSlotToPage(absSlot));
		} else {
			fsetOpenParent(player, rootName, link);
		}
	}
}

function enhancedTradeUi(player, rootName, tradeNode, link) { return isActionFormMode(mc.world) ? enhancedTradeUi_AF(player, rootName, tradeNode, link) : enhancedTradeUi_Chest(player, rootName, tradeNode, link); }

function enhancedTradeUi_AF(player, rootName, tradeNode, link) {
	log.open("enhancedTradeUi", { player: player.name, rootName, link, slots: tradeIngredientCount(tradeNode) });
	const storageName = tradeNode.storage ?? rootName;
	const offset = tradeNode.storageOffset || 0;
	const nSlots = tradeIngredientCount(tradeNode);
	// Đọc đúng 1 block qua live cache thay vì quét cả 2.550 slot bằng getAll().
	const allItems = Storage.getBlock(player, storageName, offset, nSlots + 1);

	if (!allItems || !allItems[0]) {
		if (player.hasTag("admin")) {
			beginItemPick(player, {
				target: "sell",
				onDone: (item) => {
					Storage.set(player, storageName, offset + 0, item);
					const r = loadTradeRoot(rootName);
					if (r) {
						const holder = getNode(r, link);
						const ch = holder && holder.children
							? holder.children.find(c => c && c.namespace === tradeNode.namespace)
							: null;
						if (ch) ch.display_name = getItemDisplayName(item);
						saveTradeRoot(rootName, r);
					}
					tradeNode.display_name = getItemDisplayName(item);
					mc.system.run(() => enhancedTradeUi(player, rootName, tradeNode, link));
				}
			});
		} else sendTitle(player, "shopkeeper.sellitem.missing");
		return;
	}

	const sellItem = allItems[0];
	const trade = activeTrade(rootName, tradeNode, link);
	if (!trade) return;
	if (!player.hasTag("admin") && !checkTradeAccess(player, trade)) {
		// Khong co Back thi an nut Back (tranh nut "che do" khong lam gi).
		const blockedBack = craftBackOf(player);
		const blockedActions = navActions({ back: blockedBack ? () => runCraftBack(player) : null });
		blockedActions.push({
			label: { translate: "shopkeeper.mailbox.open" }, icon: "minecraft:ender_chest",
			run: () => openMailboxUi(player, { back: () => enhancedTradeUi(player, rootName, tradeNode, link) })
		});
		showActionList(
			player,
			{ translate: "shopkeeper.mailbox.open" },
			{ translate: "shopkeeper.policy.blocked" },
			blockedActions,
			"mailbox.blockedTrade"
		);
		return;
	}

	const progress = playerShopProgress(player, rootName);
	const shopPolicy = effectiveShopPolicy(trade.root);
	const { level } = shopLevel(progress.purchases, shopPolicy);
	const tradePath = link ? `${link}/${trade.node.namespace}` : trade.node.namespace;
	const isDailySpecial = shopPolicy.dailySpecialEnabled && getDailySpecialNamespace(rootName, trade.root) === tradePath;
	const totalDiscount = effectiveReduction(player, rootName, trade.root, trade.node, tradePath);

	const baseIngredients = [];
	// getBlock đã dùng getLive (có fallback cache miss) nên không cần fallback getAll nữa.
	for (let i = 1; i <= nSlots; i++) {
		baseIngredients.push(allItems[i] ?? null);
	}
	const ingredients = discountedIngredients(baseIngredients, totalDiscount);
	const playerInv = player.getComponent("minecraft:inventory").container;
	const rate = Number(trade.policy.successRate ?? TRADE_SUCCESS_RATE);

	const inventoryAvailable = {};
	for (let i = 0; i < (playerInv.size ?? 36); i++) {
		const it = playerInv.getItem(i);
		if (!it) continue;
		const k = itemKeyOf(it);
		inventoryAvailable[k] = (inventoryAvailable[k] || 0) + (it.amount ?? 0);
	}
	const statuses = [];
	let enough = 0, lacking = 0;
	for (let idx = 0; idx < nSlots; idx++) {
		const mat = ingredients[idx];
		if (!mat) { statuses.push({ idx, empty: true }); continue; }
		const k = itemKeyOf(mat);
		const required = ingredientAmount(mat);
		const available = inventoryAvailable[k] || 0;
		const missing = Math.max(0, required - available);
		inventoryAvailable[k] = Math.max(0, available - required);
		if (missing === 0) enough++; else lacking++;
		statuses.push({ idx, mat, required, missing, ok: missing === 0 });
	}

	const bodyRaw = [];
	bodyRaw.push({ translate: "shopkeeper.level.info", with: [String(shopLevel(trade.root.totalSales, shopPolicy).level), String(level), String(totalDiscount)] });
	bodyRaw.push({ text: "\n" }, ...stockDisplay(rootName, trade.root, trade.node).rawtext);
	if (isDailySpecial) bodyRaw.push({ text: "\n" }, { translate: "shopkeeper.daily.special.label" });
	if (trade.policy.questTarget > 0) {
		const quest = questStatus(progress, trade.node, trade.policy);
		bodyRaw.push({ text: "\n" }, { translate: "shopkeeper.quest.info", with: [String(quest.progress), String(quest.target)] });
	}
	if (trade.policy.season && trade.policy.season !== "all") {
		bodyRaw.push({ text: "\n" }, { translate: `shopkeeper.season.${trade.policy.season}` });
	}
	bodyRaw.push({ text: "\n────────────────" });
	bodyRaw.push({ text: "\n" }, { translate: "shopkeeper.ui.ingredient.summary", with: [String(enough + lacking), String(enough), String(lacking)] });
	// Quy tac 4.5: an slot trong khoi hien thi; chi danh so lien tuc cac slot co
	// nguyen lieu. Mang baseIngredients/ingredients truyen vao craft giu nguyen
	// day du (samePurchaseTerms so ca length) — chi loc o tang hien thi nay.
	let shownIdx = 0;
	for (const st of statuses) {
		if (st.empty) continue;
		shownIdx++;
		bodyRaw.push({ text: `\n${shownIdx}. ` });
		bodyRaw.push(...getItemNameRawtext(st.mat), { text: " — " });
		if (st.ok) bodyRaw.push({ translate: "shopkeeper.ui.ingredient.enough" });
		else bodyRaw.push({ translate: "shopkeeper.ui.ingredient.missing", with: [String(st.missing)] });
	}

	// Hien chi tiet sell item ngay tren man hinh Craft (khong can bam nut xem chi tiet).
	bodyRaw.push({ text: "\n\n────────────────" });
	bodyRaw.push(...buildItemDetailRaw(_wrapDisplay(sellItem)));

	const back = craftBackOf(player);
	const backToCraft = () => enhancedTradeUi(player, rootName, tradeNode, link);
	const actions = navActions({ back: back ? () => runCraftBack(player) : null });
	actions.push({
		label: { translate: "shopkeeper.ui.ingredient.list" },
		icon: "minecraft:book",
		run: () => ingredientListUi(player, rootName, tradeNode, link, 0)
	});
	actions.push({
		label: { translate: "shopkeeper.craft" }, icon: "minecraft:crafting_table",
		run: () => craftOnce(player, storageName, sellItem, ingredients, playerInv, rootName, tradeNode, link, rate, JSON.stringify(trade.policy))
	});
	actions.push({
		label: { translate: "shopkeeper.craft.multiple" }, icon: "minecraft:crafting_table",
		run: () => craftMultiple(player, storageName, sellItem, ingredients, playerInv, rootName, tradeNode, link, rate, JSON.stringify(trade.policy))
	});
	actions.push({
		label: { translate: "shopkeeper.mailbox.open" }, icon: "minecraft:ender_chest",
		run: () => openMailboxUi(player, { back: backToCraft })
	});
	actions.push({
		label: { translate: "shopkeeper.daily.order.button" }, icon: "minecraft:chest",
		run: () => openDailyOrderBoard(player, rootName)
	});
	if (player.hasTag("admin")) {
		actions.push({
			label: { translate: "shopkeeper.ui.sellitem.change" }, icon: "textures/ui/editIcon",
			run: () => beginItemPick(player, {
				target: "sell",
				onDone: (item) => {
					Storage.set(player, storageName, offset + 0, item);
					const r = loadTradeRoot(rootName);
					if (r) {
						const holder = getNode(r, link);
						const ch = holder && holder.children
							? holder.children.find(c => c && c.namespace === tradeNode.namespace)
							: null;
						if (ch) ch.display_name = getItemDisplayName(item);
						saveTradeRoot(rootName, r);
					}
					mc.system.run(backToCraft);
				}
			})
		});
		actions.push({
			label: { translate: "shopkeeper.settings" }, icon: "textures/ui/settings_glyph_color_2x",
			run: () => setting(player, tradeNode, rootName, link)
		});
		actions.push({
			label: { translate: "shopkeeper.delete" }, icon: "textures/ui/trash",
			run: () => deleteTradeFromCraft(player, rootName, tradeNode, link, sellItem, storageName)
		});
	}
	showActionList(player, getItemDisplayName(sellItem), { rawtext: bodyRaw }, actions, "enhancedTradeUi");
}

function enhancedTradeUi_Chest(player, rootName, tradeNode, link) {
	const storageName = tradeNode.storage ?? rootName;
	const offset = tradeNode.storageOffset || 0;
	log.open("enhancedTradeUi", { player: player.name, rootName, storageName, offset, link });
	// UNAVAILABLE/CONFLICT phải dừng ở đây. Không được rơi vào nhánh
	// "admin chọn item mới" vì sẽ ghi đè vào entity thay thế.
	const allItems = storageReadForUi(player, storageName);
	if (!allItems) return;
	log.ram("enhancedTradeUi getAll", { storageName, slots: allItems.length });
	if (!allItems || !allItems[offset + 0]) {
		if (player.hasTag("admin")) {
			// For admin on item shop with no sell item set yet, show selection instead of error
			selectItemFromInventory(player, null, (invIndex) => {
				if (invIndex === null) {
					return;
				}
				const inv = player.getComponent("minecraft:inventory").container;
				const item = inv.getItem(invIndex);
				if (!item) {
					sendTitle(player, "shopkeeper.item.invalid");
					return;
				}
				if (!storageWriteForUi(player, storageName, offset + 0, item.clone()).ok) return;
				// update display name on the node
				// LƯU Ý: node có thể nằm SÂU trong cây (Thư mục Set lồng trong
				// folder → link != ""). Tìm thẳng trong r.children chỉ đúng khi
				// node nằm ở gốc; phải đi qua link mới thấy node thật.
				const r = loadTradeRoot(rootName);
				if (r) {
					const holder = getNode(r, link);
					const ch = holder && holder.children
						? holder.children.find(c => c && c.namespace === tradeNode.namespace)
						: null;
					if (ch) {
						ch.display_name = getItemDisplayName(item);
					}
					saveTradeRoot(rootName, r);
				}
				tradeNode.display_name = getItemDisplayName(item);
				// Delay to ensure Storage.set (which may have queued spawn/write) completes before re-entering enhancedTradeUi (which does getAll check).
				mc.system.run(() => {
					enhancedTradeUi(player, rootName, tradeNode, link);
				});
			});
			return;
		} else {
			sendTitle(player, "shopkeeper.sellitem.missing");
			return;
		}
	}
	const sellItem = allItems[offset + 0];
	const trade = activeTrade(rootName, tradeNode, link);
	if (!trade) return;
	if (!player.hasTag("admin") && !checkTradeAccess(player, trade)) {
		mc.system.run(() => _guardForm(new ActionFormData()
			.title({ translate: "shopkeeper.mailbox.open" })
			.body({ translate: "shopkeeper.policy.blocked" })
			.button({ translate: "shopkeeper.mailbox.open" })
			.button({ translate: "shopkeeper.back" })
			.show(player).then(response => {
				if (!response.canceled && response.selection === 0) openMailboxUi(player, { back: () => enhancedTradeUi(player, rootName, tradeNode, link) });
			}), "mailbox.blockedTrade"));
		return;
	}
	const progress = playerShopProgress(player, rootName);
	const shopPolicy = effectiveShopPolicy(trade.root);
	const { level } = shopLevel(progress.purchases, shopPolicy);
	const tradePath = link ? `${link}/${trade.node.namespace}` : trade.node.namespace;
	const isDailySpecial = shopPolicy.dailySpecialEnabled && getDailySpecialNamespace(rootName, trade.root) === tradePath;
	const totalDiscount = effectiveReduction(player, rootName, trade.root, trade.node, tradePath);
	/**
	 * Ingredient: ưu tiên ItemStack THẬT từ live cache để khoá so khớp có đủ NBT.
	 * Nếu live cache không có (entity chưa spawn / item invalid), rơi về plain
	 * record từ DP — hành vi y như trước.
	 */
	const baseIngredients = [];
	for (let i = 1; i <= 9; i++) {
		let mat = null;
		try {
			if (typeof Storage.getLive === "function") {
				mat = Storage.getLive(player, storageName, offset + i);
			}
		} catch (_) {}
		if (!mat) mat = allItems[offset + i] ?? null;
		baseIngredients.push(mat);
	}
	const ingredients = discountedIngredients(baseIngredients, totalDiscount);
	const playerInv = player.getComponent("minecraft:inventory").container;
	const rate = Number(trade.policy.successRate ?? TRADE_SUCCESS_RATE);
	/**
	 * Key so khớp ingredient. Ưu tiên NBT đầy đủ khi có ItemStack sống
	 * (inventory luôn là item sống). Fallback plain khi chỉ có record từ DP.
	 * Dùng itemKeyOf() để bảo đảm cùng một chuẩn giữa hai vế so sánh.
	 */
	function getItemKeyForCompare(it) {
		return itemKeyOf(it);
	}
	const inventoryAvailable = {};
	for (let i = 0; i < (playerInv.size ?? 36); i++) {
		const it = playerInv.getItem(i);
		if (!it) continue;
		const key = getItemKeyForCompare(it);
		inventoryAvailable[key] = (inventoryAvailable[key] || 0) + (it.amount ?? 0);
	}
	const patternItems = {
		"x": { texture: "textures/blocks/glass_black", itemName: "", stackAmount: 1 },
		"i": {
			texture: sellItem.typeId,
			itemName: getItemDisplayName(sellItem),
			itemDesc: (() => {
				const base = getDisplayLore(sellItem, storageName, offset + 0);
				if (player.hasTag("admin")) {
					const desc = base.rawtext ? { rawtext: [...base.rawtext] } : { rawtext: [] };
					desc.rawtext.push({ text: "\n" }, { translate: "shopkeeper.admin.remove.sellitem" });
					return desc;
				}
				return base;
			})(),
			stackAmount: sellItem.amount ?? 1,
			durability: getDisplayDurability(sellItem),
			enchanted: hasGlint(sellItem)
		},
		"z": {
			texture: "minecraft:crafting_table",
			itemName: { translate: "shopkeeper.craft" },
			itemDesc: { rawtext: [{ translate: "shopkeeper.craft.hint", with: [String(rate)] }] },
			stackAmount: 1,
			enchanted: true
		},
		"y": {
			texture: "minecraft:crafting_table",
			itemName: { translate: "shopkeeper.craft.multiple" },
			itemDesc: { rawtext: [{ translate: "shopkeeper.craft.multiple.hint", with: [String(rate)] }] },
			stackAmount: 64
		},
		"r": { texture: "textures/blocks/glass_brown", itemName: "", stackAmount: 1 },
		"q": { texture: "textures/items/chain", itemName: "", stackAmount: 1 },
		"_": { texture: "textures/blocks/iron_bars", itemName: "", stackAmount: 1 }
	};
	const tradeInfo = [
		{ text: "\n" },
		{ translate: "shopkeeper.level.info", with: [String(shopLevel(trade.root.totalSales, shopPolicy).level), String(level), String(totalDiscount)] },
		{ text: "\n" },
		...stockDisplay(rootName, trade.root, trade.node).rawtext
	];
	if (isDailySpecial) tradeInfo.push({ text: "\n" }, { translate: "shopkeeper.daily.special.label" });
	if (trade.policy.questTarget > 0) {
		tradeInfo.push(
			{ text: "\n" },
			{ translate: "shopkeeper.quest.info", with: [String(questStatus(progress, trade.node, trade.policy).progress), String(questStatus(progress, trade.node, trade.policy).target)] }
		);
	}
	if (trade.policy.season && trade.policy.season !== "all") {
		tradeInfo.push({ text: "\n" }, { translate: `shopkeeper.season.${trade.policy.season}` });
	}
	patternItems.i.itemDesc.rawtext.push(...tradeInfo);
	const craftSummary = [];
	const slotLetters = ['a', 'b', 'c', 'd', 'f', 'g', 'h', 'j', 'k'];
	for (let idx = 0; idx < 9; idx++) {
		const mat = ingredients[idx];
		const letter = slotLetters[idx];
		if (mat) {
			const key = getItemKeyForCompare(mat);
			const required = ingredientAmount(mat);
			const available = inventoryAvailable[key] || 0;
			const missing = Math.max(0, required - available);

			// Trức đi số lượng đã tính cho slot này để slot sau (nếu trùng item) phải tính phần còn lại
			inventoryAvailable[key] = Math.max(0, available - required);

			const enchantInfo = getEnchantmentInfo(mat);
			let lore = getDisplayLore(mat, storageName, offset + idx + 1);
			lore.rawtext.push({ text: "\n§l§e--------------------" });
			lore.rawtext.push({ text: "\n" }, { translate: "shopkeeper.craft.require" }, { text: "§l§6" + required });
			lore.rawtext.push({ text: "\n§l§e--------------------" });
			if (player.hasTag("admin")) {
				lore.rawtext.push({ text: "\n\n" }, { translate: "shopkeeper.ingredient.change.hint" });
			}
			// Short per-ingredient status indicator (the button itself represents the item)
			const ok = (missing === 0);
			lore.rawtext.push({ text: "\n" }, { translate: ok ? "shopkeeper.craft.enough" : "shopkeeper.craft.notenough" });
			// Full "Cần xN Name |: Đứ/Không đứ" lines go only to summary (shown on craft buttons)
			// so that the "phần item đứ và thiếu" presentation is consistent with folder list view.
			const status = getStatusRaw(mat, missing, required);
			craftSummary.push(...status.rawtext);
			patternItems[letter] = {
				texture: mat.typeId,
				itemName: getItemDisplayName(mat),
				itemDesc: lore,
				stackAmount: Math.min(required, 64),
				durability: getDisplayDurability(mat),
				enchanted: enchantInfo.hasEnchants
			};
		} else {
			if (player.hasTag("admin")) {
				patternItems[letter] = {
					texture: "textures/ui/color_plus",
					itemName: "",
					stackAmount: 1
				};
			} else {
				patternItems[letter] = {
					texture: "textures/blocks/glass_black",
					itemName: { translate: "shopkeeper.empty" },
					itemDesc: { rawtext: [{ translate: "shopkeeper.ingredient.set.hint" }] },
					stackAmount: 1
				};
			}
		}
	}
	const formPattern = [
		'rrr___rrr',
		'rzr_i_ryr',
		'rrr___rrr',
		'qqqqqqqqq',
		'abcdfghjk',
		'rM.pemrro'
	];
	if (player.hasTag("admin")) {
		patternItems["p"] = {
			texture: "textures/ui/settings_glyph_color_2x",
			itemName: { translate: "shopkeeper.settings" },
			itemDesc: { rawtext: [{ translate: "shopkeeper.settings.hint" }] },
			stackAmount: 1
		};
		patternItems["e"] = {
			texture: "textures/ui/editIcon",
			itemName: { translate: "shopkeeper.sellitem.change" },
			itemDesc: { rawtext: [{ translate: "shopkeeper.sellitem.change.hint" }] },
			stackAmount: 1
		};
		patternItems["m"] = {
			texture: "textures/ui/cancel",
			itemName: { translate: "shopkeeper.ingredient.remove" },
			itemDesc: { rawtext: [{ translate: "shopkeeper.ingredient.remove.hint" }] },
			stackAmount: 1
		};
		patternItems["."] = {
			texture: "textures/ui/arrow_left",
			itemName: { translate: "shopkeeper.back" },
			itemDesc: { rawtext: [{ translate: "shopkeeper.back.hint" }] },
			stackAmount: 1
		};
	} else {
		formPattern[5] = 'rMrx1xrro';
		patternItems["1"] = {
			texture: "textures/ui/arrow_left",
			itemName: { translate: "shopkeeper.back" },
			itemDesc: { rawtext: [{ translate: "shopkeeper.back.hint" }] },
			stackAmount: 1
		};
	}
	patternItems.o = {
		texture: "minecraft:chest",
		itemName: { translate: "shopkeeper.daily.order.button" },
		itemDesc: { rawtext: [{ translate: "shopkeeper.daily.order.title" }] },
		stackAmount: 1,
		enchanted: true
	};
	patternItems.M = {
		texture: "minecraft:ender_chest",
		itemName: { translate: "shopkeeper.mailbox.open" },
		stackAmount: 1
	};
	if (craftSummary.length > 0) {
		for (const btnKey of ["z", "y"]) {
			if (!patternItems[btnKey]) continue;
			const base = patternItems[btnKey].itemDesc || { rawtext: [] };
			const raw = { rawtext: [] };
			if (base.rawtext) raw.rawtext.push(...base.rawtext);
			else if (typeof base === "string") raw.rawtext.push({ text: base });
			raw.rawtext.push({ text: "\n" });
			raw.rawtext.push(...craftSummary);
			patternItems[btnKey].itemDesc = raw;
		}
	}

	let formSize = "large";
	if (sellItem && sellItem.typeId.includes("shulker_box") && storageName !== undefined) {
		formSize = "81";
		const cached = loadShulkerCache(storageName, offset + 0);
		const shulkerChars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0";
		let row1 = "", row2 = "", row3 = "";
		for (let i = 0; i < 27; i++) {
			const char = shulkerChars[i];
			if (i < 9) row1 += char;
			else if (i < 18) row2 += char;
			else row3 += char;

			if (cached && cached.items && cached.items[i]) {
				const cItem = cached.items[i];
				const itemName = getItemDisplayName(cItem);
				
				const itemRawtext = [];
				if (cItem.enchantments && cItem.enchantments.length > 0) {
					for (let j = 0; j < cItem.enchantments.length; j++) {
						const ench = cItem.enchantments[j];
						const enchName = ENCHANT_MAP[ench.id] || ench.id;
						const lvlName = ENCHANT_MAP[String(ench.level)] || String(ench.level);
						
						itemRawtext.push({ text: "§9" }, { translate: enchName }, { text: " " });
						if (ENCHANT_MAP[String(ench.level)]) {
							itemRawtext.push({ translate: lvlName });
						} else {
							itemRawtext.push({ text: lvlName });
						}
						
						if (j < cItem.enchantments.length - 1) {
							itemRawtext.push({ text: "\n" });
						}
					}
				}
				
				if (cItem.lore && cItem.lore.length > 0) {
					if (cItem.enchantments && cItem.enchantments.length > 0) {
						itemRawtext.push({ text: "\n" });
					}
					for (let j = 0; j < cItem.lore.length; j++) {
						itemRawtext.push({ text: cItem.lore[j] });
						if (j < cItem.lore.length - 1) {
							itemRawtext.push({ text: "\n" });
						}
					}
				}

					if (cItem.contents && cItem.contents.length > 0) {
						if (itemRawtext.length > 0) itemRawtext.push({ text: "\n" });
						for (let k = 0; k < cItem.contents.length; k++) {
							const sub = cItem.contents[k];
							const subLine = [];
							subLine.push({ text: "§i" });
							subLine.push(...getItemNameRawtext(sub));
							if (sub.amount && sub.amount > 1) subLine.push({ text: ` x${sub.amount}` });
							itemRawtext.push(...subLine);
							if (k < cItem.contents.length - 1) itemRawtext.push({ text: ", " });
						}
					}
				patternItems[char] = {
					texture: cItem.typeId,
					itemName: itemName,
					stackAmount: cItem.amount || 1,
					durability: cItem.damage != null ? cItem.damage : undefined
				};
				if (itemRawtext.length > 0) {
					patternItems[char].itemDesc = { rawtext: itemRawtext };
				}
				if (cItem.enchantments && cItem.enchantments.length > 0) {
					patternItems[char].enchanted = true;
				}
			} else {
				patternItems[char] = {
					texture: "textures/blocks/glass_black",
					itemName: { translate: "shopkeeper.empty" },
					stackAmount: 1
				};
			}
		}
		formPattern.push(row1, row2, row3);
	} else if (sellItem && sellItem.typeId.includes("bundle") && storageName !== undefined) {
		const invComp = sellItem.getComponent("minecraft:inventory");
		const bundleItems = [];
		if (invComp && invComp.container) {
			for (let j = 0; j < invComp.container.size; j++) {
				const it = invComp.container.getItem(j);
				if (it) bundleItems.push(it);
			}
		}
		if (bundleItems.length > 0) {
				formSize = "81";
				const bundleChars = "lnostuvw23456789!@$%^&*()-=+";
				let row1 = "", row2 = "", row3 = "";
				const maxSlots = Math.min(27, bundleItems.length);
				for (let i = 0; i < 27; i++) {
					const char = bundleChars[i];
					if (i < 9) row1 += char;
					else if (i < 18) row2 += char;
					else row3 += char;
					if (i < maxSlots && bundleItems[i]) {
						const bItem = bundleItems[i];
						let itemName = bItem.typeId;
						if (bItem.nameTag && bItem.nameTag.trim() !== "") {
							itemName = bItem.nameTag;
						} else {
							// localizationKey có thể throw EngineError -> đọc qua helper an toàn.
							const lk = plainLocalizationKey(bItem);
							if (lk) itemName = { translate: lk };
						}
						const itemRawtext = [];
						const enchComp = bItem.getComponent && bItem.getComponent("minecraft:enchantable");
						if (enchComp) {
							const enchList = enchComp.getEnchantments();
							if (enchList && enchList.length > 0) {
								for (let j = 0; j < enchList.length; j++) {
									const ench = enchList[j];
									const enchName = ENCHANT_MAP[ench.type.id] || ench.type.id;
									const lvlName = ENCHANT_MAP[String(ench.level)] || String(ench.level);
									itemRawtext.push({ text: "§9" }, { translate: enchName }, { text: " " });
									if (ENCHANT_MAP[String(ench.level)]) {
										itemRawtext.push({ translate: lvlName });
									} else {
										itemRawtext.push({ text: lvlName });
									}
									if (j < enchList.length - 1) {
										itemRawtext.push({ text: "\n" });
									}
								}
							}
						}
						const bLore = bItem.getLore && bItem.getLore();
						if (bLore && bLore.length > 0) {
							if (itemRawtext.length > 0) {
								itemRawtext.push({ text: "\n" });
							}
							for (let j = 0; j < bLore.length; j++) {
								itemRawtext.push({ text: bLore[j] });
								if (j < bLore.length - 1) {
									itemRawtext.push({ text: "\n" });
								}
							}
						}
						patternItems[char] = {
							texture: bItem.typeId,
							itemName: itemName,
							stackAmount: bItem.amount || 1,
						};
						const durComp = bItem.getComponent && bItem.getComponent("minecraft:durability");
						if (durComp) {
							patternItems[char].durability = durComp.damage;
						}
						if (itemRawtext.length > 0) {
							patternItems[char].itemDesc = { rawtext: itemRawtext };
						}
						if (enchComp && enchComp.getEnchantments && enchComp.getEnchantments().length > 0) {
							patternItems[char].enchanted = true;
						}
					} else {
						patternItems[char] = {
							texture: "textures/blocks/glass_black",
							itemName: { translate: "shopkeeper.empty" },
							stackAmount: 1
						};
					}
				}
				formPattern.push(row1, row2, row3);
			}
		}

	_guardForm(new ChestFormData(formSize)
		.title(getItemDisplayName(sellItem))
		.pattern(formPattern, patternItems)
		.show(player)
		.then(res => {
			if (res.canceled) return;
			const sel = res.selection;
			if (sel === 46) { openMailboxUi(player, { back: () => enhancedTradeUi(player, rootName, tradeNode, link) }); return; }
			if (sel === 53) { openDailyOrderBoard(player, rootName); return; }

			// Admin special: click the sell item preview (slot 13 in the pattern, row 1 col 4)
			// to delete this trade item from the shop and return the item (and ingredients) to inventory
			if (sel === 13 && player.hasTag("admin")) {
				const refs = [];
				const off = tradeNode.storageOffset || 0;
				for (let k = 0; k < 10; k++) refs.push({ storage: storageName, offset: off + k });
				deleteChoiceForm(player, {
					refs,
					bodyKey: "shopkeeper.folderset.delete.choice.item.body",
					bodyParams: [getItemDisplayName(sellItem)],
					// Đặt slot cũ để sau khi xóa quay về đúng trang của Thư mục Set
					onConfirmed: () => {
						const r0 = loadTradeRoot(rootName);
						const p0 = r0 ? getNode(r0, link) : null;
						const c0 = p0 && p0.children ? p0.children.find(c => c && c.namespace === tradeNode.namespace) : null;
						tradeNode.oldSlot = c0 && typeof c0.slot === "number" ? c0.slot : undefined;
						return removeSellItemAsAdmin(player, rootName, tradeNode, link, sellItem, storageName);
					},
					onCancel: () => mc.system.run(() => enhancedTradeUi(player, rootName, tradeNode, link))
				});
				return;
			}

			if (sel === 10) {
				craftOnce(player, storageName, sellItem, ingredients, playerInv, rootName, tradeNode, link, rate, JSON.stringify(trade.policy));
				return;
			}
			if (sel === 16) {
				craftMultiple(player, storageName, sellItem, ingredients, playerInv, rootName, tradeNode, link, rate, JSON.stringify(trade.policy));
				return;
			}
			if (sel === 47) {
				if (takeFolderTradeBack(player, rootName, tradeNode, link)) return;
				// For item-type (Vật phẩm) shops, back from craft should NOT open folder/list UI.
				// Only open folder for thư mục (folder / folder set) type shops to keep types separated.
				const root = loadTradeRoot(rootName);
				const isItemShop = isItemShopRoot(root);
				if (!isItemShop) {
					// FIX: trước đây chỉ xử lý khi `link === ""`. Với Thư mục Set lồng
					// trong folder (link != ""), nút Back lại mở folderUi — sai loại UI.
					// Nay luôn leo lên cha thật để chọn đúng UI + đúng trang.
					if (link === "" && root && root.shop_type === "folderSet") {
						// Đang ở gốc folder set: về lại chính nó, đúng trang của item
						const absSlot = (typeof tradeNode.slot === "number") ? tradeNode.slot : 0;
						folderSetUi(player, rootName, "", fsetSlotToPage(absSlot));
					} else {
						fsetOpenParent(player, rootName, link);
					}
				}
				return;
			}
			if (player.hasTag("admin")) {
				if (sel === 48) {
					setting(player, tradeNode, rootName, link);
					return;
				}
				if (sel === 49) {
					changeSellItem(player, storageName, playerInv, rootName, tradeNode, link);
					return;
				}
				if (sel === 50) {
					removeIngredient(player, storageName, sellItem, playerInv, rootName, tradeNode, link);
					return;
				}
			}
			if (!player.hasTag("admin")) {
				if (sel === 49) {
					const root = loadTradeRoot(rootName);
					const isItemShop = isItemShopRoot(root);
					if (!isItemShop) {
						// Cùng fix như sel 47: leo lên cha thật thay vì đoán theo link rỗng.
						if (link === "" && root && root.shop_type === "folderSet") {
							const absSlot = (typeof tradeNode.slot === "number") ? tradeNode.slot : 0;
							folderSetUi(player, rootName, "", fsetSlotToPage(absSlot));
						} else {
							fsetOpenParent(player, rootName, link);
						}
					}
					return;
				}
			}
			if (player.hasTag("admin")) {
				if (sel >= 36 && sel <= 44) {
					const storageSlot = (sel - 36) + 1;
					selectItemFromInventory(player, ingredients[storageSlot - 1], (invIndex) => {
						if (invIndex === null) {
							enhancedTradeUi(player, rootName, tradeNode, link);
							return;
						}
						const invItem = playerInv.getItem(invIndex);
						if (!invItem) {
							enhancedTradeUi(player, rootName, tradeNode, link);
							return;
						}
						if (!storageWriteForUi(player, storageName, offset + storageSlot, invItem).ok) return;
						enhancedTradeUi(player, rootName, tradeNode, link);
					});
					return;
				}
			}
		}), "enhancedTradeUi");
}

function setting(player, tradeNode, rootName, link) { return isActionFormMode(mc.world) ? setting_AF(player, tradeNode, rootName, link) : setting_Chest(player, tradeNode, rootName, link); }

function setting_AF(player, tradeNode, rootName, link) {
	if (!player.hasTag("admin")) return;
	const back = () => enhancedTradeUi(player, rootName, tradeNode, link);
	const root = loadTradeRoot(rootName);
	const node = (getNode(root, link)?.children || []).find(child => child?.namespace === tradeNode.namespace);
	if (!node) return back();

	const assignPolicy = () => policySelectUi(player, policyStore, "offer", node.offerPolicyId || "default", id => {
		const latestRoot = loadTradeRoot(rootName);
		if (!latestRoot) return back();
		const copy = JSON.parse(JSON.stringify(latestRoot));
		const latest = (getNode(copy, link)?.children || []).find(child => child?.namespace === tradeNode.namespace);
		if (!latest || !policyStore.get("offer", id)) return back();
		latest.offerPolicyId = id;
		if (!saveTradeRoot(rootName, copy)) sendTitle(player, "shopkeeper.policy.save.failed");
		back();
	}, back);

	const refillNow = () => {
		const policy = effectiveOfferPolicy(node);
		const confirm = new ActionFormData().title({ translate: "shopkeeper.policy.refill.now" })
			.body({ translate: "shopkeeper.policy.refill.confirm", with: [String(policy?.stockMax || 0)] })
			.button({ translate: "shopkeeper.policy.apply.now" }).button({ translate: "shopkeeper.ui.back" });
		return _guardForm(confirm.show(player).then(answer => {
			if (!player.hasTag("admin")) return;
			// ActionForm edition: X/cancel = dong im lang, khong quay lai man cha.
			if (answer.canceled) return;
			if (answer.selection === 1 || answer.selection !== 0 || !policy) return back();
			const latest = loadTradeRoot(rootName);
			if (!latest) return back();
			const copy = JSON.parse(JSON.stringify(latest));
			const target = (getNode(copy, link)?.children || []).find(child => child?.namespace === tradeNode.namespace);
			if (target) {
				target.stockRemaining = policy.stockMax;
				target.restockAt = Date.now() + policy.restockMinutes * 60000;
				if (!saveTradeRoot(rootName, copy)) sendTitle(player, "shopkeeper.policy.save.failed");
			}
			back();
		}).catch(e => log.err("ui", e, { action: "policy.refill", rootName })), "policyRefill");
	};

	const chooseDailyIngredient = () => {
		const storageName = node.storage ?? rootName;
		const offset = node.storageOffset || 0;
		const block = Storage.getBlock(player, storageName, offset, tradeIngredientCount(node) + 1);
		const ingredients = [];
		for (let slot = 1; slot <= tradeIngredientCount(node); slot++) if (block[slot]) ingredients.push({ slot, item: block[slot] });
		if (!ingredients.length) { sendTitle(player, "shopkeeper.value.invalid"); return back(); }
		_guardForm(new ModalFormData().title({ translate: "shopkeeper.daily.order.admin.ingredient" })
			.dropdown({ translate: "shopkeeper.daily.order.admin.ingredient" }, ingredients.map(entry => ({ rawtext: [{ text: `#${entry.slot} ` }, ...getItemNameRawtext(entry.item)] })),
				{ defaultValueIndex: Math.max(0, ingredients.findIndex(entry => entry.slot === node.dailyOrderIngredientSlot)) })
			.show(player).then(pick => {
				if (!player.hasTag("admin")) return;
				if (pick.canceled) return;   // ActionForm edition: cancel = dong im lang
				const latestRoot = loadTradeRoot(rootName);
				const latest = (getNode(latestRoot, link)?.children || []).find(child => child?.namespace === tradeNode.namespace);
				if (latest && ingredients[pick.formValues[0]]) {
					latest.dailyOrderIngredientSlot = ingredients[pick.formValues[0]].slot;
					if (!saveTradeRoot(rootName, latestRoot)) sendTitle(player, "shopkeeper.policy.save.failed");
				}
				back();
			}).catch(e => log.err("ui", e, { action: "policy.order.ingredient", rootName })), "policyOrderIngredient");
	};

	// Back luon o dau; cancel (X) do showActionList xu ly = dong im lang.
	const actions = navActions({ back });
	actions.push(
		{ label: { translate: "shopkeeper.policy.assign" }, run: assignPolicy },
		{ label: { translate: "shopkeeper.policy.library" }, run: () => policyLibraryUi(player, policyStore, back) },
		{ label: { translate: "shopkeeper.settings.successrate.label" }, run: () => editAssignedSuccessRateUi(player, policyStore, node.offerPolicyId || "default", back) },
		{ label: { translate: "shopkeeper.policy.edit.current" }, run: () => editAssignedPolicyUi(player, policyStore, "offer", node.offerPolicyId || "default", back) },
		{ label: { translate: "shopkeeper.daily.order.admin.ingredient" }, run: chooseDailyIngredient },
		{ label: { translate: "shopkeeper.policy.refill.now" }, run: refillNow }
	);
	showActionList(player,
		{ translate: "shopkeeper.settings.title" },
		{ rawtext: [{ translate: "shopkeeper.policy.current" }, { text: ` ${node.offerPolicyId || "default"}` }, { text: "\n" }, { translate: "shopkeeper.policy.shared.warning" }] },
		actions, "setting");
}

function setting_Chest(player, tradeNode, rootName, link) {
	if (!player.hasTag("admin")) return;
	const back = () => enhancedTradeUi(player, rootName, tradeNode, link);
	const root = loadTradeRoot(rootName);
	const node = (getNode(root, link)?.children || []).find(child => child?.namespace === tradeNode.namespace);
	if (!node) return back();
	const form = new ActionFormData().title({ translate: "shopkeeper.settings.title" })
		.body({ rawtext: [{ translate: "shopkeeper.policy.current" }, { text: ` ${node.offerPolicyId || "default"}` },
			{ text: "\n" }, { translate: "shopkeeper.policy.shared.warning" }] });
	form.button({ translate: "shopkeeper.policy.assign" });
	form.button({ translate: "shopkeeper.policy.library" });
	form.button({ translate: "shopkeeper.settings.successrate.label" });
	form.button({ translate: "shopkeeper.policy.edit.current" });
	form.button({ translate: "shopkeeper.daily.order.admin.ingredient" });
	form.button({ translate: "shopkeeper.policy.refill.now" });
	form.button({ translate: "shopkeeper.ui.mode.button" }); // 6 — no-cheat UI switch
	form.button({ translate: "shopkeeper.back" }); // 7
	_guardForm(form.show(player).then(result => {
		if (!player.hasTag("admin")) return;
	if (result.canceled || result.selection === 7) return back();
	if (result.selection === 6) {
			const next = isActionFormMode(mc.world) ? "chest" : "actionform";
			const outcome = setUiMode(mc.world, next, player);
			player.sendMessage(outcome.message);
			return back();
		}
		if (result.selection === 1) return policyLibraryUi(player, policyStore, back);
	if (result.selection === 2) return editAssignedSuccessRateUi(player, policyStore, node.offerPolicyId || "default", back);
	if (result.selection === 3) return editAssignedPolicyUi(player, policyStore, "offer", node.offerPolicyId || "default", back);
		if (result.selection === 0) return policySelectUi(player, policyStore, "offer", node.offerPolicyId || "default", id => {
			const latestRoot = loadTradeRoot(rootName);
			if (!latestRoot) return back();
			const copy = JSON.parse(JSON.stringify(latestRoot));
			const latest = (getNode(copy, link)?.children || []).find(child => child?.namespace === tradeNode.namespace);
			if (!latest || !policyStore.get("offer", id)) return back();
			latest.offerPolicyId = id;
			if (!saveTradeRoot(rootName, copy)) sendTitle(player, "shopkeeper.policy.save.failed");
			back();
		}, back);
	if (result.selection === 5) {
			const policy = effectiveOfferPolicy(node);
			const confirm = new ActionFormData().title({ translate: "shopkeeper.policy.refill.now" })
				.body({ translate: "shopkeeper.policy.refill.confirm", with: [String(policy?.stockMax || 0)] })
				.button({ translate: "shopkeeper.policy.apply.now" }).button({ translate: "shopkeeper.back" });
			return _guardForm(confirm.show(player).then(answer => {
				if (!player.hasTag("admin")) return;
				if (answer.selection !== 0 || !policy) return back();
				const latest = loadTradeRoot(rootName);
				if (!latest) return back();
				const copy = JSON.parse(JSON.stringify(latest));
				const target = (getNode(copy, link)?.children || []).find(child => child?.namespace === tradeNode.namespace);
				if (target) {
					target.stockRemaining = policy.stockMax;
					target.restockAt = Date.now() + policy.restockMinutes * 60000;
					if (!saveTradeRoot(rootName, copy)) sendTitle(player, "shopkeeper.policy.save.failed");
				}
				back();
			}).catch(e => log.err("ui", e, { action: "policy.refill", rootName })), "policyRefill");
		}
		const storageName = node.storage ?? rootName;
		const offset = node.storageOffset || 0;
		const all = storageReadForUi(player, storageName);
		if (!all) return back();
		const ingredients = [];
		for (let slot = 1; slot <= 9; slot++) if (all[offset + slot]) ingredients.push({ slot, item: all[offset + slot] });
		if (!ingredients.length) { sendTitle(player, "shopkeeper.value.invalid"); return back(); }
		_guardForm(new ModalFormData().title({ translate: "shopkeeper.daily.order.admin.ingredient" })
			.dropdown({ translate: "shopkeeper.daily.order.admin.ingredient" }, ingredients.map(entry => ({ rawtext: [{ text: `#${entry.slot} ` }, ...getItemNameRawtext(entry.item)] })),
				{ defaultValueIndex: Math.max(0, ingredients.findIndex(entry => entry.slot === node.dailyOrderIngredientSlot)) })
			.show(player).then(pick => {
				if (!player.hasTag("admin")) return;
				if (pick.canceled) return back();
				const latestRoot = loadTradeRoot(rootName);
				const latest = (getNode(latestRoot, link)?.children || []).find(child => child?.namespace === tradeNode.namespace);
				if (latest && ingredients[pick.formValues[0]]) {
					latest.dailyOrderIngredientSlot = ingredients[pick.formValues[0]].slot;
					if (!saveTradeRoot(rootName, latestRoot)) sendTitle(player, "shopkeeper.policy.save.failed");
				}
				back();
			}).catch(e => log.err("ui", e, { action: "policy.order.ingredient", rootName })), "policyOrderIngredient");
	}).catch(e => log.err("ui", e, { action: "policy.setting", rootName })), "policySetting");
}

/**
 * Cộng `count` bản của `item` vào `inventory` một cách AN TOÀN.
 *
 * VÌ SAO KHÔNG dùng `inventory.addItem(bigStack)`:
 *  - `ItemStack.amount` bị giới hạn bởi `maxAmount` của item đó.
 *    Gán vượt biên ném `PropertyOutOfBoundsError`:
 *      "Unsupported or out of bounds value set on Property: amount,
 *       Value: 2111, Property bounds: [1, 255]"
 *  - Item KHÔNG xếp chồng (kiếm, giáp, shulker...) có `maxAmount = 1`
 *    → gán amount = số lần craft là lỗi NGAY, và vì lỗi ném SAU khi
 *      removeIngredients() đã chạy, nguyên liệu mất mà không nhận được gì.
 *
 * Cách đúng: chia thành các stack hợp lệ (tối đa `maxAmount` mỗi stack) và
 * addItem từng stack. `addItem` trả về ItemStack còn dư khi túi đầy.
 *
 * @param {Container} inventory
 * @param {ItemStack} item mẫu (chỉ dùng làm khuôn, không bị sửa)
 * @param {number} count số bản cần cộng
 * @returns {{ added: number, leftovers: ItemStack[] }}
 *   `leftovers` là DANH SÁCH stack hợp lệ (mỗi phần tử amount <= maxAmount).
 *   KHÔNG gộp thành 1 stack: item maxAmount=1 thì không thể gộp 2 cái vào
 *   một ItemStack — gán amount=2 sẽ ném PropertyOutOfBoundsError.
 */
function addItemCountSafe(inventory, item, count) {
	let added = 0;
	let failed = 0;
	let uncertain = 0;
	let remaining = Math.floor(count);
	/** @type {ItemStack[]} */
	const leftovers = [];

	// maxAmount có thể throw trên item lạ → fallback 64 (an toàn cho mọi stack).
	let maxStack = 64;
	try {
		const m = item.maxAmount;
		if (typeof m === "number" && m >= 1) maxStack = Math.floor(m);
	} catch (_) {}

	/** Cắt `n` bản thành các stack hợp lệ rồi xếp vào danh sách dư. */
	const pushLeftover = (n) => {
		let left = Math.floor(n);
		while (left > 0) {
			const chunk = Math.min(left, maxStack);
			try {
				const s = item.clone();
				s.amount = chunk;
				leftovers.push(s);
			} catch (e) {
				log.err("flow", e, { action: "addItemCountSafe.leftover", item: safeTypeId(item), chunk });
				failed += left;
				break;
			}
			left -= chunk;
		}
	};

	while (remaining > 0) {
		const chunk = Math.min(remaining, maxStack);
		let stack;
		try {
			stack = item.clone();
			stack.amount = chunk;
		} catch (e) {
			// Không tạo được stack (item invalid?) → phần còn lại trả ra ngoài.
			log.err("flow", e, { action: "addItemCountSafe.clone", item: safeTypeId(item), chunk });
			pushLeftover(remaining);
			remaining = 0;
			break;
		}
		let rest = null;
		try {
			rest = inventory.addItem(stack);
		} catch (e) {
			log.err("flow", e, { action: "addItemCountSafe.addItem", item: safeTypeId(item), chunk });
			// A native call can mutate before throwing. Do not emit this chunk again.
			uncertain += chunk;
			pushLeftover(remaining - chunk);
			remaining = 0;
			break;
		}
		// Trừ `chunk` trước để mọi nhánh dưới nhất quán về `remaining`.
		remaining -= chunk;
		if (rest && rest.amount > 0) {
			// Túi đầy: phần không nhét được của chunk này + toàn bộ phần còn lại.
			added += chunk - rest.amount;
			pushLeftover(rest.amount);
			pushLeftover(remaining);
			remaining = 0;
			break;
		}
		added += chunk;
	}
	return { added, leftovers, failed, uncertain };
}

/**
 * Spawn toàn bộ stack dư ra trước mặt người chơi.
 * `spawnItem` chỉ nhận một ItemStack HỢP LỆ, nên phải spawn từng phần tử.
 */
function spawnLeftovers(player, leftovers) {
	if (!Array.isArray(leftovers)) return 0;
	let spawned = 0;
	for (const s of leftovers) {
		if (!s || !(s.amount > 0)) continue;
		try {
			player.dimension.spawnItem(s, player.location);
			spawned += s.amount;
		} catch (e) {
			log.err("flow", e, { action: "spawnLeftovers", item: safeTypeId(s) });
		}
	}
	return spawned;
}

function reportUndeliveredReward(player, source, amount) {
	log.err("flow", new Error("Reward delivery incomplete"), { action: source, amount });
	try { player.sendMessage({ rawtext: [{ translate: "shopkeeper.prefix" }, { translate: "shopkeeper.reward.delivery.failed" }] }); }
	catch (error) { log.err("flow", error, { action: "reportUndeliveredReward.notify", source, amount }); }
}

function stageMailboxReward(player, template, count, source) {
	const ids = [];
	let staged = 0;
	const max = Math.max(1, Math.floor(template.maxAmount || 64));
	for (let remaining = Math.floor(count); remaining > 0;) {
		const amount = Math.min(remaining, max);
		let item;
		try { item = template.clone(); item.amount = amount; }
		catch (error) { log.err("flow", error, { action: "stageMailboxReward.clone", source }); break; }
		const saved = Mailbox.reserve(player, item, source);
		if (!saved.ok) {
			log.err("flow", new Error(saved.error), { action: "stageMailboxReward", source });
			break;
		}
		ids.push(saved.id);
		staged += amount;
		remaining -= amount;
	}
	if (staged !== count) {
		for (const id of ids) {
			if (!Mailbox.cancel(player, id)) log.err("flow", new Error("Pending reward cancellation failed"), { action: "stageMailboxReward.cancel", source, id, player: player.id });
		}
		return { ok: false, ids: [] };
	}
	return { ok: true, ids };
}

function deliverMailboxReward(player, ids) {
	let queued = 0, failed = 0;
	for (const id of ids) {
		if (!Mailbox.activate(player, id)) {
			log.err("flow", new Error("Reward activation failed"), { action: "deliverMailboxReward.activate", id, player: player.id });
			failed++; continue;
		}
		const result = Mailbox.claim(player, id);
		if (!result.ok) {
			if (result.error === "full") queued++;
			else failed++;
		}
	}
	if (failed) reportUndeliveredReward(player, "deliverMailboxReward", failed);
	return { queued, failed };
}

/** Lấy typeId an toàn (item invalid sẽ throw ở mọi property). */
function safeTypeId(item) {
	try { return item && item.typeId; } catch (_) { return "?"; }
}

function freshPurchaseTerms(player, rootName, tradeNode, link) {
	const trade = activeTrade(rootName, tradeNode, link);
	if (!trade || !isTradeOpen(trade.root, trade.node, player)) return null;
	const storageName = trade.node.storage ?? rootName;
	const offset = trade.node.storageOffset || 0;
	// Only this offer's block (10 legacy / 17 new slots) is needed. Display JSON must
	// never authorize payment/rewards when a live ItemStack is unavailable.
	const display = Storage.getDisplayData(storageName) || {};
	let sellItem = null;
	try { sellItem = Storage.getLive(player, storageName, offset); } catch (_) {}
	if (!sellItem) return null;
	const path = link ? `${link}/${trade.node.namespace}` : trade.node.namespace;
	const base = [];
	for (let slot = 1; slot <= tradeIngredientCount(trade.node); slot++) {
		let item = null;
		try { item = Storage.getLive(player, storageName, offset + slot); } catch (_) {}
		if (!item && display[offset + slot]) return null;
		base.push(item || null);
	}
	const reduction = effectiveReduction(player, rootName, trade.root, trade.node, path);
	return { trade, sellItem, baseIngredients: base, path, reduction, ingredients: discountedIngredients(base, reduction), rate: trade.policy.successRate };
}

function samePurchaseTerms(sellItem, ingredients, terms) {
	if (!terms || itemKeyOf(sellItem) !== itemKeyOf(terms.sellItem) || sellItem.amount !== terms.sellItem.amount) return false;
	if (!Array.isArray(ingredients) || !Array.isArray(terms.ingredients) || ingredients.length !== terms.ingredients.length) return false;
	return ingredients.every((item, index) => itemKeyOf(item) === itemKeyOf(terms.ingredients[index]) &&
		ingredientAmount(item) === ingredientAmount(terms.ingredients[index]));
}

function refundIngredients(player, inventory, ingredients, count) {
	for (const item of ingredients) {
		if (!item) continue;
		const result = addItemCountSafe(inventory, item, ingredientAmount(item) * count);
		const spawned = spawnLeftovers(player, result.leftovers);
		const missing = result.failed + result.uncertain + result.leftovers.reduce((n, stack) => n + stack.amount, 0) - spawned;
		if (missing) reportUndeliveredReward(player, "refundIngredients", missing);
	}
}

function craftOnce(player, storageName, sellItem, ingredients, inventory, rootName, tradeNode, link, expectedRate, expectedPolicy) {
	if (!_beginAssetOp(player, "craft")) { sendTitle(player, "shopkeeper.mailbox.stopped"); return; }
	try { return _craftOnceLocked(player, storageName, sellItem, ingredients, inventory, rootName, tradeNode, link, expectedRate, expectedPolicy); }
	finally { _endAssetOp(player, "craft"); }
}

function _craftOnceLocked(player, storageName, sellItem, ingredients, inventory, rootName, tradeNode, link, expectedRate, expectedPolicy) {
	const terms = freshPurchaseTerms(player, rootName, tradeNode, link);
	if (!terms) { sendTitle(player, "shopkeeper.policy.blocked"); return; }
	if (!samePurchaseTerms(sellItem, ingredients, terms) || (expectedRate !== undefined && terms.rate !== expectedRate) ||
		(expectedPolicy !== undefined && JSON.stringify(terms.trade.policy) !== expectedPolicy)) {
		sendTitle(player, "shopkeeper.policy.changed"); enhancedTradeUi(player, rootName, tradeNode, link); return;
	}
	const trade = terms.trade;
	if (trade.stock <= 0) { showOutOfStock(player, trade); return; }
	const successRate = terms.rate;
	if (!hasEnoughIngredients(inventory, ingredients)) {
		sendTitle(player, "shopkeeper.craft.missing.ingredients");
		return;
	}
	const roll = Math.random() * 100;
	const isSuccess = roll < successRate;
	if (isSuccess) {
		const expected = sellItem.amount || 1;
		const reward = stageMailboxReward(player, sellItem, expected, `sale:${rootName}`);
		if (!reward.ok) { sendTitle(player, "shopkeeper.mailbox.stopped"); return; }
		const questReward = prepareQuestReward(player, rootName, trade.node, sellItem, 1);
		if (!questReward.ok) {
			for (const id of reward.ids) if (!Mailbox.cancel(player, id)) log.err("flow", new Error("Reward cancellation failed"), { action: "cancelReward", id, player: player.id });
			sendTitle(player, "shopkeeper.mailbox.stopped"); return;
		}
		const removed = removeIngredients(inventory, ingredients);
		if (!removed.ok) {
			if (removed.rollbackComplete) {
				for (const id of reward.ids) if (!Mailbox.cancel(player, id)) log.err("flow", new Error("Reward cancellation failed"), { action: "cancelReward", id, player: player.id });
				for (const id of questReward.ids) if (!Mailbox.cancel(player, id)) log.err("flow", new Error("Quest reward cancellation failed"), { action: "cancelQuestReward", id, player: player.id });
			}
			sendTitle(player, removed.rollbackComplete ? "shopkeeper.craft.missing.ingredients" : "shopkeeper.mailbox.write_error");
			enhancedTradeUi(player, rootName, tradeNode, link);
			return;
		}
		if (!commitSale(rootName, trade, 1)) {
			for (const id of reward.ids) if (!Mailbox.cancel(player, id)) log.err("flow", new Error("Reward cancellation failed"), { action: "cancelReward", id, player: player.id });
			for (const id of questReward.ids) if (!Mailbox.cancel(player, id)) log.err("flow", new Error("Reward cancellation failed"), { action: "cancelQuestReward", id, player: player.id });
			refundIngredients(player, inventory, ingredients, 1);
			sendTitle(player, "shopkeeper.policy.save.failed"); return;
		}
		const delivery = deliverMailboxReward(player, reward.ids);
		const questDelivery = recordSuccessfulTrades(player, rootName, trade.node, sellItem, 1, inventory, false, questReward);
		if (delivery.failed || questDelivery?.failed) sendTitle(player, "shopkeeper.mailbox.write_error");
		else if (delivery.queued) sendTitle(player, "shopkeeper.mailbox.queued", [String(delivery.queued)]);
		else sendTitle(player, "shopkeeper.craft.success");
		player.playSound("random.levelup", { volume: 0.5 });
	} else {
		const removed = removeIngredients(inventory, ingredients);
		if (!removed.ok) {
			sendTitle(player, removed.rollbackComplete ? "shopkeeper.craft.missing.ingredients" : "shopkeeper.mailbox.write_error");
			enhancedTradeUi(player, rootName, tradeNode, link);
			return;
		}
		sendTitle(player, "shopkeeper.craft.failure");
		player.playSound("random.break", { volume: 0.5 });
	}
	enhancedTradeUi(player, rootName, tradeNode, link);
}

const activeMultiCrafts = new Set();

function craftMultiple(player, storageName, sellItem, ingredients, inventory, rootName, tradeNode, link, expectedRate, expectedPolicy) {
	if (activeMultiCrafts.has(player.id)) { sendTitle(player, "shopkeeper.mailbox.stopped"); return; }
	const terms = freshPurchaseTerms(player, rootName, tradeNode, link);
	if (!terms) { sendTitle(player, "shopkeeper.policy.blocked"); return; }
	if (!samePurchaseTerms(sellItem, ingredients, terms) || (expectedRate !== undefined && terms.rate !== expectedRate) ||
		(expectedPolicy !== undefined && JSON.stringify(terms.trade.policy) !== expectedPolicy)) {
		sendTitle(player, "shopkeeper.policy.changed"); enhancedTradeUi(player, rootName, tradeNode, link); return;
	}
	const trade = terms.trade;
	const policyAtPrompt = JSON.stringify(trade.policy);
	if (trade.stock <= 0) { showOutOfStock(player, trade); return; }
	const successRate = terms.rate;
	let maxByIngredients = Infinity;
	// InventoryIndex: đếm sẵn số lượng theo fingerprint thay vì quét 36 slot
	// bằng itemMatches cho từng requirement (O(R x 36) lần compare sâu).
	const inventoryIndex = buildInventoryIndex(inventory);
	const requirements = aggregateRequirements(ingredients);
	for (const mat of requirements) {
		const total = countMatchingInInventory(inventory, mat.item, inventoryIndex);
		const possible = Math.floor(total / mat.amount);
		if (possible < maxByIngredients) maxByIngredients = possible;
	}
	if (maxByIngredients <= 0) {
		sendTitle(player, "shopkeeper.craft.missing.ingredients");
		return;
	}
	// Free offers have no ingredient count to bound attempts, so limit their
	// amount to what the current inventory can hold. Paid offers may overflow
	// into the mailbox and remain bounded by the ingredients available.
	const inventoryLimit = requirements.length === 0
		? getMaxCraftableByInventory(sellItem, inventory)
		: Number.MAX_SAFE_INTEGER;
	const maxPossible = Math.min(maxByIngredients, inventoryLimit);
	if (maxPossible <= 0) {
		sendTitle(player, requirements.length === 0 ? "shopkeeper.inventory.full" : "shopkeeper.craft.missing.ingredients");
		return;
	}
	_guardForm(new ModalFormData()
		.title({ translate: "shopkeeper.craft.multiple.title" })
		.textField({ translate: "shopkeeper.craft.amount.input.label", with: [String(maxPossible)] }, "", { defaultValue: "1" })
		.show(player)
		.then(res => {
			if (!isPlayerValid(player)) return;
			if (res.canceled) return;  // ActionForm edition: X = dong im lang
			const amount = Number(res.formValues[0]);
			if (!Number.isInteger(amount) || amount <= 0 || amount > maxPossible) {
				sendTitle(player, "shopkeeper.craft.amount.invalid", [String(maxPossible)]);
				enhancedTradeUi(player, rootName, tradeNode, link);
				return;
			}
			const liveTerms = freshPurchaseTerms(player, rootName, tradeNode, link);
			if (!liveTerms) { sendTitle(player, "shopkeeper.policy.blocked"); return; }
			if (!samePurchaseTerms(sellItem, ingredients, liveTerms) || liveTerms.rate !== successRate ||
				JSON.stringify(liveTerms.trade.policy) !== policyAtPrompt) {
				sendTitle(player, "shopkeeper.policy.changed");
				enhancedTradeUi(player, rootName, tradeNode, link);
				return;
			}
			if (liveTerms.trade.stock <= 0) { showOutOfStock(player, liveTerms.trade); return; }
			activeMultiCrafts.add(player.id);
			let attempted = 0, successCount = 0, queued = 0;
			const finish = reason => {
				activeMultiCrafts.delete(player.id);
				if (!isPlayerValid(player)) return;
				if (successCount) {
					sendTitle(player, "shopkeeper.craft.success.multiple", [String(successCount)]);
					if (queued) sendTitle(player, "shopkeeper.mailbox.queued", [String(queued)]);
					player.playSound("random.levelup", { volume: 0.5 });
				} else if (attempted) sendTitle(player, "shopkeeper.craft.all.failed");
				else if (reason !== "shopkeeper.mailbox.stopped") sendTitle(player, "shopkeeper.craft.missing.ingredients");
				if (reason) sendTitle(player, reason);
				enhancedTradeUi(player, rootName, tradeNode, link);
			};
			const step = () => {
				try {
					if (!isPlayerValid(player)) { activeMultiCrafts.delete(player.id); return; }
					const now = freshPurchaseTerms(player, rootName, tradeNode, link);
					if (!now || !samePurchaseTerms(sellItem, ingredients, now) || now.rate !== successRate ||
						JSON.stringify(now.trade.policy) !== policyAtPrompt) return finish("shopkeeper.policy.changed");
					if (now.trade.stock <= 0) return finish(null);

					// Snapshot matching material stacks once, then simulate all attempts in memory.
					// Bucket theo fingerprint trước rồi mới itemMatches kiểm chứng sâu,
					// thay vì findIndex (O(R) itemMatches) cho từng slot trong túi.
					const materials = [];
					const materialByFingerprint = new Map();
					const ingredientMaterial = now.baseIngredients.map(item => {
						if (!item) return -1;
						const fp = itemFingerprintOf(item);
						let bucket = fp !== null ? materialByFingerprint.get(fp) : undefined;
						let index = bucket ? bucket.findIndex(entry => itemMatches(entry.item, item)) : -1;
						if (index < 0) {
							index = bucket ? bucket.length : 0;
							const entry = { item, available: 0, consumed: 0 };
							if (fp !== null) {
								if (!bucket) { bucket = []; materialByFingerprint.set(fp, bucket); }
								bucket.push(entry);
							}
							materials.push(entry);
							return materials.length - 1;
						}
						return materials.indexOf(bucket[index]);
					});
					const stepIndex = buildInventoryIndex(inventory);
					for (const matEntry of materials) {
						matEntry.available = countMatchingInInventory(inventory, matEntry.item, stepIndex);
					}

					const progress = playerShopProgress(player, rootName);
					let purchases = Math.max(0, Number(progress.purchases) || 0);
					let reduction = now.reduction;
					let purchaseIngredients = now.ingredients;
					const shopPolicy = effectiveShopPolicy(now.trade.root);
					const reputationThresholds = new Set((shopPolicy?.reputation || [])
						.map(row => Number(row.purchases)).filter(value => Number.isInteger(value) && value > purchases));
					let rolls = 0, wins = 0;
					// neededPerAttempt đổi khi reduction đổi (mốc reputation), không đổi
					// trong lúc không có mốc mới -> tính lại chỉ khi mốc mới kích hoạt.
					let neededPerAttempt = (() => {
						const needed = new Array(materials.length).fill(0);
						for (let i = 0; i < purchaseIngredients.length; i++) {
							const index = ingredientMaterial[i];
							if (index >= 0) needed[index] += ingredientAmount(purchaseIngredients[i]);
						}
						return needed;
					})();
					while (rolls < amount && wins < now.trade.stock) {
						const needed = neededPerAttempt;
						if (materials.some((entry, i) => entry.available < needed[i])) break;
						for (let i = 0; i < materials.length; i++) {
							materials[i].available -= needed[i];
							materials[i].consumed += needed[i];
						}
						rolls++;
						// Short-circuit biên: rate 0%/100% kết quả xác định, khỏi gọi Math.random.
						if (successRate > 0 && (successRate >= 100 || Math.random() * 100 < successRate)) {
							wins++;
							purchases++;
							if (reputationThresholds.has(purchases)) {
								const nextReduction = effectiveReduction(player, rootName, now.trade.root, now.trade.node, now.path, undefined, purchases);
								if (nextReduction !== reduction) {
									reduction = nextReduction;
									purchaseIngredients = discountedIngredients(now.baseIngredients, reduction);
									neededPerAttempt = (() => {
										const next = new Array(materials.length).fill(0);
										for (let i = 0; i < purchaseIngredients.length; i++) {
											const index = ingredientMaterial[i];
											if (index >= 0) next[index] += ingredientAmount(purchaseIngredients[i]);
										}
										return next;
									})();
								}
							}
						}
					}
				if (!rolls) return finish(null);

				const consumedIngredients = [];
				for (const material of materials) {
					if (!material.consumed) continue;
					const item = material.item.clone();
					ingredientAmounts.set(item, material.consumed);
					consumedIngredients.push(item);
				}
				const reward = wins ? stageMailboxReward(player, sellItem, wins * (sellItem.amount || 1), `sale:${rootName}`) : { ok: true, ids: [] };
				if (!reward.ok) return finish("shopkeeper.mailbox.stopped");
				const questReward = wins ? prepareQuestReward(player, rootName, now.trade.node, sellItem, wins) : { ok: true, ids: [] };
				if (!questReward.ok) {
					for (const id of reward.ids) if (!Mailbox.cancel(player, id)) log.err("flow", new Error("Reward cancellation failed"), { action: "cancelReward", id, player: player.id });
					return finish("shopkeeper.mailbox.stopped");
				}
				const removed = removeIngredients(inventory, consumedIngredients);
				if (!removed.ok) {
					if (removed.rollbackComplete) {
						for (const id of reward.ids) if (!Mailbox.cancel(player, id)) log.err("flow", new Error("Reward cancellation failed"), { action: "cancelReward", id, player: player.id });
						for (const id of questReward.ids) if (!Mailbox.cancel(player, id)) log.err("flow", new Error("Quest reward cancellation failed"), { action: "cancelQuestReward", id, player: player.id });
					}
					return finish(removed.rollbackComplete ? "shopkeeper.craft.missing.ingredients" : "shopkeeper.mailbox.write_error");
				}
				if (wins && !commitSale(rootName, now.trade, wins)) {
					for (const id of reward.ids) if (!Mailbox.cancel(player, id)) log.err("flow", new Error("Reward cancellation failed"), { action: "cancelReward", id, player: player.id });
					for (const id of questReward.ids) if (!Mailbox.cancel(player, id)) log.err("flow", new Error("Reward cancellation failed"), { action: "cancelQuestReward", id, player: player.id });
					refundIngredients(player, inventory, consumedIngredients, 1);
					return finish("shopkeeper.policy.save.failed");
				}
				attempted = rolls;
				if (wins) {
					successCount = wins;
					const delivery = deliverMailboxReward(player, reward.ids);
					const questDelivery = recordSuccessfulTrades(player, rootName, now.trade.node, sellItem, wins, inventory, true, questReward);
					queued += delivery.queued + (questDelivery?.queued || 0);
					if (delivery.failed || questDelivery?.failed) return finish("shopkeeper.mailbox.write_error");
				}
				finish(null);
				} catch (error) {
					log.err("flow", error, { action: "craftMultiple.step", rootName });
					finish("shopkeeper.mailbox.stopped");
				}
			};
			mc.system.run(step);
		}), "craftMultiple");
}

function getMaxCraftableByInventory(item, inventory) {
	const maxStack = item.maxAmount || 64;
	const amountPerCraft = item.amount || 1;
	if (amountPerCraft <= 0) return 0;

	let emptySlots = 0;
	let partialRoom = 0;
	for (let i = 0; i < inventory.size; i++) {
		const invItem = inventory.getItem(i);
		if (!invItem) emptySlots++;
		else if (itemMatches(invItem, item) && invItem.amount < maxStack) {
			partialRoom += maxStack - invItem.amount;
		}
	}
	if (maxStack <= 1) {
		return Math.floor(emptySlots / amountPerCraft);
	}
	// Closed form thay vòng `while` cũ (vòng tăng từ 0 tới khi túi đầy chỉ để
	// kiểm tra (maxCraft+1)*amountPerCraft có vừa emptySlots slot không).
	// n lần craft cần n*amountPerCraft vật phẩm; partialRoom lấp được trước,
	// phần còn lại cần ceil(remaining/maxStack) slot trống:
	//   max(0, n*amountPerCraft - partialRoom) <= emptySlots*maxStack
	// => n <= (partialRoom + emptySlots*maxStack) / amountPerCraft
	return Math.floor((partialRoom + emptySlots * maxStack) / amountPerCraft);
}

function hasEnoughIngredients(inventory, ingredients) {
	// Fingerprint index: mỗi loại nguyên liệu chỉ xét bucket cùng fingerprint
	// (rất ít stack) rồi mới itemMatches kiểm chứng sâu — thay cho việc quét
	// 36 slot × gọi itemMatches cho từng nguyên liệu.
	const index = buildInventoryIndex(inventory);
	// Đếm trực tiếp theo fingerprint của mẫu thay vì aggregateRequirements:
	// cùng typeId/đặc tính rẻ phải qua itemMatches lọc sâu trong bucket.
	const totals = new Map();
	for (const mat of ingredients || []) {
		if (!mat) continue;
		const amount = ingredientAmount(mat);
		if (!Number.isInteger(amount) || amount <= 0) return false;
		const fp = itemFingerprintOf(mat);
		const entry = totals.get(fp) || { item: mat, amount: 0 };
		entry.amount += amount;
		totals.set(fp, entry);
	}
	for (const req of totals.values()) {
		if (countMatchingInInventory(inventory, req.item, index) < req.amount) return false;
	}
	return true;
}

function removeIngredients(inventory, ingredients) {
	const plan = [];
	let remaining;
	try {
		// Gom requirement + dựng bucket nội bộ trong cùng 1 lượt:
		// - material không hợp lệ (amount xấu) → fail-closed như bản gốc.
		// - requirement gộp theo itemMatches (không chỉ fingerprint) để giữ
		//   ngữ nghĩa "cùng loại thật sự mới gộp" như bản gốc.
		// Hàm này PHẢI tự chứa (chỉ dùng ingredientAmount/itemMatches/log):
		// tests trích xuất riêng function removeIngredients để kiểm chứng
		// transaction (craft-inventory-transaction.test.cjs) — gọi helper
		// bên ngoài (buildInventoryIndex/itemFingerprint...) sẽ ReferenceError
		// khi trích xuất. Vì vậy index được dựng TẠI ĐÂY, chỉ theo typeId:
		// cùng typeId mới xét tiếp bằng itemMatches (ngữ nghĩa cuối không đổi,
		// chỉ bớt số lần itemMatches khi túi có nhiều loại khác nhau).
		const required = [];
		for (const material of ingredients || []) {
			if (!material) continue;
			const amount = ingredientAmount(material);
			if (!Number.isInteger(amount) || amount <= 0) return { ok: false, rollbackComplete: true };
			const existing = required.find(entry => itemMatches(entry.item, material));
			if (existing) existing.amount += amount;
			else required.push({ item: material, amount });
		}
		remaining = required.map(entry => entry.amount);
		// Bucket theo typeId dùng chung cho mọi requirement (dựng 1 lần).
		// Slot không có typeId (hỏng) luôn thuộc mọi bucket để itemMatches
		// tự quyết định — đúng ngữ nghĩa "đụng tới rồi lọc" của bản gốc.
		const buckets = new Map();
		for (let slot = 0; slot < inventory.size; slot++) {
			const stack = inventory.getItem(slot);
			if (!stack) continue;
			let typeId = null;
			try { typeId = stack.typeId ?? null; } catch (_) { typeId = null; }
			let bucket = typeId !== null ? buckets.get(typeId) : undefined;
			if (!bucket) { bucket = []; if (typeId !== null) buckets.set(typeId, bucket); }
			bucket.push({ slot, stack });
			if (typeId === null) for (const others of buckets.values()) others.push({ slot, stack });
		}
		const bucketFor = (template) => {
			let typeId = null;
			try { typeId = template?.typeId ?? null; } catch (_) { typeId = null; }
			if (typeId === null) {
				// Mẫu hỏng/typeId rỗng: quét toàn túi như bản gốc.
				const all = [];
				for (let slot = 0; slot < inventory.size; slot++) {
					const stack = inventory.getItem(slot);
					if (stack) all.push({ slot, stack });
				}
				return all;
			}
			return buckets.get(typeId) || [];
		};
		// Chỉ slot thuộc bucket cùng typeId mới xét tới (itemMatches quyết định
		// cuối cùng), giữ đúng slot/item gốc để clone/rollback không lệch.
		for (let r = 0; r < required.length; r++) {
			const req = required[r];
			const candidates = bucketFor(req.item);
			for (const { slot, stack } of candidates) {
				if (remaining[r] <= 0) break;
				if (!itemMatches(stack, req.item)) continue;
				const before = stack.clone();
				const take = Math.min(stack.amount, remaining[r]);
				const after = stack.amount > take ? stack.clone() : undefined;
				if (after) after.amount -= take;
				plan.push({ slot, before, after });
				remaining[r] -= take;
			}
		}
	} catch (error) {
		log.err("flow", error, { action: "removeIngredients.plan" });
		return { ok: false, rollbackComplete: true };
	}
	if (remaining.some(amount => amount > 0)) return { ok: false, rollbackComplete: true };

	const attempted = [];
	for (const change of plan) {
		attempted.push(change);
		try { inventory.setItem(change.slot, change.after); }
		catch (error) {
			log.err("flow", error, { action: "removeIngredients.write", slot: change.slot });
			let rollbackComplete = true;
			for (let i = attempted.length - 1; i >= 0; i--) {
				const prior = attempted[i];
				try { inventory.setItem(prior.slot, prior.before.clone()); }
				catch (rollbackError) {
					rollbackComplete = false;
					log.err("flow", rollbackError, { action: "removeIngredients.rollback", slot: prior.slot });
				}
			}
			return { ok: false, rollbackComplete };
		}
	}
	return { ok: true, rollbackComplete: true };
}

function removeIngredient(player, storageName, sellItem, inventory, rootName, tradeNode, link) {
	const offset = tradeNode.storageOffset || 0;
	const all = storageReadForUi(player, storageName);
	if (!all) return;
	const available = [];
	for (let i = 1; i <= 9; i++) if (all[offset + i]) available.push({ slot: i, item: all[offset + i] });
	if (available.length === 0) {
		sendTitle(player, "shopkeeper.ingredient.none");
		return;
	}
	const form = new ChestFormData("54").title({ translate: "shopkeeper.ingredient.select.title" });
	for (let i = 0; i < 54; i++) form.button(i, "", [], "textures/blocks/glass_black", 1);
	for (let i = 0; i < available.length; i++) {
		const { slot, item } = available[i];
		const loreObj = getDisplayLore(item, storageName, offset + slot);
		const descObj = { rawtext: [...(loreObj.rawtext || []), { text: "\n" }, { translate: "shopkeeper.delete.click" }] };
		form.button(i, getItemDisplayName(item), descObj, item.typeId, item.amount);
	}
	form.button(49, { translate: "shopkeeper.back" }, { rawtext: [{ translate: "shopkeeper.back.hint" }] }, "textures/ui/arrow_left", 1);
	_guardForm(form.show(player).then(res => {
		if (res.selection === 49) {
			enhancedTradeUi(player, rootName, tradeNode, link);
			return;
		}
		const idx = res.selection;
		if (idx >= 0 && idx < available.length) {
			const slot = available[idx].slot;
			if (!storageWriteForUi(player, storageName, offset + slot, undefined).ok) return;
			sendTitle(player, "shopkeeper.ingredient.deleted");
			enhancedTradeUi(player, rootName, tradeNode, link);
		}
	}), "removeIngredient");
}

function changeSellItem(player, storageName, inventory, rootName, tradeNode, link) {
	const offset = tradeNode.storageOffset || 0;
	selectItemFromInventory(player, null, (slot) => {
		if (slot === null || slot === undefined) {
			enhancedTradeUi(player, rootName, tradeNode, link);
			return;
		}
		const item = inventory.getItem(slot);
		if (!item) {
			sendTitle(player, "shopkeeper.slot.empty");
			enhancedTradeUi(player, rootName, tradeNode, link);
			return;
		}
		if (!storageWriteForUi(player, storageName, offset + 0, item.clone()).ok) return;
		sendTitle(player, "shopkeeper.sellitem.changed");
		enhancedTradeUi(player, rootName, tradeNode, link);
	});
}

mc.system.beforeEvents?.startup?.subscribe(init => {
	if (!init.customCommandRegistry?.registerCommand) return;
	init.customCommandRegistry.registerCommand({
		name: "e:ecraft",
		description: "Ecraft",
		permissionLevel: mc.CommandPermissionLevel.Any,
	}, (ctx) => {
		const player = ctx.sourceEntity;
		if (player instanceof mc.Player) {
			mc.system.run(() => {
				const existed = loadTradeRoot("ecraft");
				// Không tạo lại root nếu đã tồn tại — giữ nguyên children, storage
				// offset và mọi field khác (không reset trade cũ).
				const root = existed || {
					namespace: "root",
					shopId: "s_ecraft",
					shopPolicyId: "default",
					display_name: "Ecraft",
					children: []
				};
				// Ecraft LUÔN là folder shop. Backfill root cũ thiếu shop_type,
				// hoặc chuẩn hóa root có shop_type khác — chỉ đụng đúng 1 field,
				// để isItemShopRoot() không rơi vào heuristic 1-item legacy.
				const needSave = !existed || root.shop_type !== "folder";
				if (root.shop_type !== "folder") {
					log.mig("ecraft shop_type → folder", {
						shop: "ecraft",
						was: existed ? (root.shop_type ?? "(missing)") : "(new root)"
					});
					root.shop_type = "folder";
				}
				// Chỉ mở UI sau khi save thành công (tạo mới hoặc migration).
				if (needSave && !saveTradeRoot("ecraft", root)) {
					log.err("trade", new Error("saveTradeRoot failed for ecraft root"), { action: "e:ecraft" });
					return;
				}
				folderUi(player, "ecraft", "");
			});
		}
	});

	init.customCommandRegistry.registerCommand({
		name: "e:manager",
		description: "Shop Manager - xem và quản lý tất cả shop đã tạo",
		permissionLevel: mc.CommandPermissionLevel.Admin,
	}, (ctx) => {
		const player = ctx.sourceEntity;
		if (player instanceof mc.Player) {
			mc.system.run(() => {
				shopManagerUi(player);
			});
		}
	});

	init.customCommandRegistry.registerCommand({
		name: "e:migrate_entities",
		description: "Gộp các entity storage cũ để tối ưu 255 slot",
		permissionLevel: mc.CommandPermissionLevel.Admin,
	}, (ctx) => {
		const player = ctx.sourceEntity;
		if (player instanceof mc.Player) {
			mc.system.run(() => migrateEntitiesCommand(player).catch(error => log.err("mig", error, { action: "migrateEntitiesCommand" })));
		}
	});

	// /e:ui <actionform|chest|status> — thay hẳn scriptevent shopkeeper:ui.
	registerUiModeCommand(init.customCommandRegistry);
});

/**
 * Đăng ký `/e:ui <actionform|chest|status>` — lệnh admin đổi giao diện.
 *
 * Trước đây việc này chạy qua `/scriptevent shopkeeper:ui`, tức là vẫn cần bật
 * cheats mới dùng được. Custom command có `cheatsRequired: false` + quyền Admin
 * nên op vẫn đổi được giao diện trên server tắt cheats.
 *
 * Tham số là enum `shopkeeper:ui_mode` để có autocomplete; nếu registry không
 * nhận Enum (bản @minecraft/server cũ) thì đăng ký lại bằng String — giá trị
 * vẫn được setUiMode() kiểm tra lại nên không nới lỏng validate.
 * @param {object} registry init.customCommandRegistry
 */
function registerUiModeCommand(registry) {
	const enumName = "shopkeeper:ui_mode";
	let modeParam = { name: "mode", type: mc.CustomCommandParamType?.String };
	try {
		registry.registerEnum(enumName, ["actionform", "chest", "status"]);
		// Tên tham số trùng tên enum ⇒ không cần `enumName` (field còn pre-release).
		modeParam = { name: enumName, type: mc.CustomCommandParamType.Enum };
	} catch (error) {
		log.w("ui", "uiMode: registerEnum failed, dùng tham số String", {});
	}
	try {
		registry.registerCommand({
			name: "e:ui",
			description: "Đổi giao diện Shopkeeper: actionform | chest | status (admin)",
			permissionLevel: mc.CommandPermissionLevel.Admin,
			cheatsRequired: false,
			mandatoryParameters: [modeParam]
		}, (origin, args) => {
			const player = origin.sourceEntity;
			if (!(player instanceof mc.Player)) return;
			const raw = String(args?.[0] ?? "").trim().toLowerCase();
			mc.system.run(() => {
				const isStatus = raw === "status";
				// setUiMode/getUiModeStatus tự kiểm tra tag "admin" tại thời điểm gọi.
				const outcome = isStatus ? getUiModeStatus(mc.world, player) : setUiMode(mc.world, raw, player);
				player.sendMessage(outcome.message);
				if (!outcome.ok || isStatus) return;
				for (const admin of mc.world.getAllPlayers()) {
					if (admin === player || !isAdminNow(admin)) continue;
					admin.sendMessage({ rawtext: [
						{ translate: "shopkeeper.prefix" },
						{ translate: "shopkeeper.ui.mode.broadcast", with: [player.name, outcome.mode] }
					] });
				}
			});
		});
	} catch (error) {
		log.err("ui", error, { action: "registerUiModeCommand" });
	}
}

async function migrateEntitiesCommand(player) {
	player.sendMessage({ rawtext: [{ translate: "shopkeeper.prefix" }, { translate: "shopkeeper.migration.start" }] });
	let totalMerged = 0;
	let totalFailed = 0;
	const shops = getAllShops();

	for (const shop of shops) {
		const rootName = shop.name;
		const root = shop.root;
		const plans = [];
		let invalidSource = false;

		const restoreReferences = () => {
			for (const plan of plans) {
				plan.node.storage = plan.oldStorage;
				if (plan.hadOffset) plan.node.storageOffset = plan.oldOffset;
				else delete plan.node.storageOffset;
			}
		};

		const setSlot = (name, slot, item) => new Promise(resolve => {
			let completed = false;
			const finish = result => {
				if (completed) return;
				completed = true;
				resolve(result === true);
			};
			try {
				const accepted = Storage.set(player, name, slot, item, finish);
				if (accepted === false) finish(false);
			} catch (error) {
				log.err("mig", error, { action: "migrateEntitiesCommand.set", shop: name, slot });
				finish(false);
			}
		});

		const rollbackCopies = async () => {
			for (const plan of plans) {
				for (const slot of plan.stagedSlots) {
					if (!(await setSlot(rootName, slot, undefined))) {
						log.err("mig", new Error("Migration rollback could not clear staged slot"), { shop: rootName, slot });
					}
				}
			}
			if (plans.length && !Storage.flushAndVerify(rootName)) {
				log.err("mig", new Error("Migration rollback could not be persisted"), { shop: rootName });
			}
		};

		function collectNode(node) {
			if (!node || typeof node !== "object") return;
			if (node.type === "item" && typeof node.storage === "string" && node.storage.startsWith("trade_")) {
				const oldStorage = node.storage;
				const blockSize = tradeBlockSize(node);
				const items = Storage.getAll(player, oldStorage);
				const preview = Storage.getDisplayData(oldStorage) || {};
				if (!Array.isArray(items)) {
					invalidSource = true;
					return;
				}

				for (let slot = 0; slot < items.length; slot++) {
					if (slot >= blockSize && items[slot]) invalidSource = true;
				}
				for (const key of Object.keys(preview)) {
					if (!/^\d+$/.test(key)) continue;
					const slot = Number(key);
					if (preview[key] && (slot >= blockSize || !items[slot])) invalidSource = true;
				}
				if (invalidSource) return;

				const offset = getFreeOffset(root, blockSize, rootName);
				if (!Number.isInteger(offset) || offset < 0 || offset + blockSize - 1 > STORAGE_MAX_SLOT) {
					invalidSource = true;
					return;
				}
				plans.push({
					node,
					oldStorage,
					hadOffset: Object.prototype.hasOwnProperty.call(node, "storageOffset"),
					oldOffset: node.storageOffset,
					items,
					blockSize,
					offset,
					stagedSlots: []
				});
				node.storage = rootName;
				node.storageOffset = offset;
			}
			if (Array.isArray(node.children)) node.children.forEach(collectNode);
		}

		try {
			(root.children || []).forEach(collectNode);
		} catch (error) {
			invalidSource = true;
			log.err("mig", error, { action: "migrateEntitiesCommand.read", shop: rootName });
		}
		if (invalidSource) {
			restoreReferences();
			totalFailed++;
			log.err("mig", new Error("Legacy storage could not be fully read; source retained"), { shop: rootName });
			continue;
		}
		if (plans.length === 0) continue;

		let copyFailed = false;
		for (const plan of plans) {
			for (let slot = 0; slot < plan.blockSize; slot++) {
				const item = plan.items[slot];
				if (!item) continue;
				// Native storage may mutate the slot before reporting failure.
				plan.stagedSlots.push(plan.offset + slot);
				if (!(await setSlot(rootName, plan.offset + slot, item.clone()))) {
					copyFailed = true;
					break;
				}
			}
			if (copyFailed) break;
		}
		if (copyFailed) {
			restoreReferences();
			await rollbackCopies();
			totalFailed++;
			log.err("mig", new Error("Legacy storage copy failed; source retained"), { shop: rootName });
			continue;
		}

		if (!Storage.flushAndVerify(rootName)) {
			restoreReferences();
			await rollbackCopies();
			totalFailed++;
			log.err("mig", new Error("Consolidated storage did not flush; source retained"), { shop: rootName });
			continue;
		}

		let rootSaved = saveTradeRoot(rootName, root);
		if (!rootSaved) {
			try {
				rootSaved = mc.world.getDynamicProperty("trade:" + rootName) === JSON.stringify(root);
			} catch (_) {
				rootSaved = false;
			}
		}
		if (!rootSaved) {
			restoreReferences();
			await rollbackCopies();
			totalFailed++;
			log.err("mig", new Error("Trade root did not save; source retained"), { shop: rootName });
			continue;
		}

		for (const plan of plans) {
			if (plan.items.some((item, slot) => slot < plan.blockSize && item)) totalMerged++;
			let sourceCleared = true;
			for (let slot = 0; slot < plan.blockSize; slot++) {
				if (!plan.items[slot]) continue;
				if (!(await setSlot(plan.oldStorage, slot, undefined))) {
					sourceCleared = false;
					break;
				}
			}
			if (sourceCleared) {
				try {
					Storage.deleteFor(plan.oldStorage, player);
				} catch (error) {
					sourceCleared = false;
					log.err("mig", error, { action: "migrateEntitiesCommand.delete", shop: plan.oldStorage });
				}
			}
			if (!sourceCleared) {
				totalFailed++;
				log.err("mig", new Error("Old storage cleanup failed after migration; retained for recovery"), { shop: plan.oldStorage });
			}
		}
	}

	player.sendMessage({ rawtext: [{ translate: "shopkeeper.prefix" }, { translate: "shopkeeper.migration.complete", with: [String(totalMerged)] }] });
	if (totalFailed) player.sendMessage({ rawtext: [{ translate: "shopkeeper.prefix" }, { translate: "shopkeeper.migration.partial", with: [String(totalFailed)] }] });
}

/**
 * Cache danh sách shop. Dựng lại chỉ khi _dataVersion đổi (có ghi dữ liệu).
 * Nhờ vậy các UI gọi getAllShops() liên tục cũng không parse lại cây JSON.
 */
let _allShopsCache = null;
let _allShopsCacheVersion = -1;

function getAllShops() {
	if (_allShopsCache && _allShopsCacheVersion === _dataVersion) return _allShopsCache;
	const ids = getCachedDpIds();
	const shops = [];
	// listNames lọc cả shop legacy lẫn segmented, bỏ qua trade-part:* và ecraft.
	for (const name of tradeStore.listNames(ids)) {
		const root = loadTradeRoot(name);
		if (!root) continue;
		const children = root.children || [];
		let shopType = root.shop_type || "folder";
		if (!root.shop_type && children.length === 1 && children[0] && children[0].type === "item") {
			shopType = "item";
		}
		shops.push({
			name,
			displayName: root.display_name || name,
			shopType,
			childCount: countDisplayChildren(children),
			root
		});
	}
	shops.sort((a, b) => (a.displayName || "").localeCompare(b.displayName || ""));
	_allShopsCache = shops;
	_allShopsCacheVersion = _dataVersion;
	return shops;
}

function deleteShop(player, shopName, returnTo = () => shopManagerUi(player)) {
	if (!player.hasTag("admin")) return;
	const root = loadTradeRoot(shopName);
	if (!root) {
		sendTitle(player, "shopkeeper.item.error");
		return;
	}

	// Thu thập tất cả storage name được dùng bởi shop này
	const storagesToClean = new Set();
	storagesToClean.add(shopName);
	function collectStorages(node) {
		if (!node) return;
		if (node.storage) storagesToClean.add(node.storage);
		if (node.type === "item" && !node.storage) {
			storagesToClean.add(shopName);
			if (node.namespace) storagesToClean.add(node.namespace);
		}
		if (Array.isArray(node.children)) {
			node.children.forEach(collectStorages);
		}
	}
	(root.children || []).forEach(collectStorages);

	// Xóa data JSON trước
	mc.world.setDynamicProperty("trade:" + shopName, undefined);
	// Quan trọng: xoá cả RAM cache, nếu không shop đã xoá sẽ "tái xuất"
	// trong getAllShops() vì _tradeRam vẫn giữ cây cũ.
	// discardPending=true vì storage của shop này sắp bị Storage.deleteFor() xoá sạch.
	invalidateShopCache(shopName, { discardPending: true });
	sendTitle(player, "shopkeeper.deleted", [shopName]);

	// XÓA TẤT CẢ entity tương ưng (kế cả sub-item storage trong Thư mục)
	storagesToClean.forEach(sn => Storage.deleteFor(sn, player));

	// Dữn tag "shopkeeper:xxx" hoặc "shopkeeper:xxx:item/folder" trên NPC (nếu NPC vẫn còn tag, click sẽ bị orphan)
	try {
		const dimensions = ["overworld", "nether", "the_end"];
		const prefix = `shopkeeper:${shopName}`;
		for (const dimName of dimensions) {
			const dim = mc.world.getDimension(dimName);
			// Get all NPCs and filter (to support prefixed tags)
			const allNpcs = dim.getEntities({ type: "minecraft:npc" });
			for (const npc of allNpcs) {
				try {
					if (!npc || typeof npc.getTags !== "function") continue;
					const tags = npc.getTags();
					for (const t of tags) {
						if (t === prefix || t.startsWith(prefix + ":")) {
							npc.removeTag(t);
						}
					}
				} catch (e) { }
			}
		}
	} catch (e) { }

	player.sendMessage({
		rawtext: [
			{ translate: "shopkeeper.prefix" },
			{ translate: "shopkeeper.shop.deleted.confirm", with: [shopName] }
		]
	});

	// Refresh list
	mc.system.run(returnTo);
}

function showShopActions(player, shop, returnTo = () => shopManagerUi(player)) { return isActionFormMode(mc.world) ? showShopActions_AF(player, shop, returnTo) : showShopActions_Chest(player, shop, returnTo); }

function showShopActions_AF(player, shop, returnTo = () => shopManagerUi(player)) {
	log.open("showShopActions", { player: player.name, shop: shop && shop.name, type: shop && shop.shopType });
	const isAdmin = !!player.hasTag && player.hasTag("admin");
	const form = new ActionFormData()
		.title({ text: `§l${shop.displayName}` })
		.body({ translate: "shopkeeper.manager.shop.details", with: [shop.name, shop.shopType, String(shop.childCount)] });

	form.button({ translate: "shopkeeper.manager.open" });
	form.button({ translate: "shopkeeper.manager.storage" });
	if (isAdmin) {
		form.button({ translate: "shopkeeper.manager.delete" });
		form.button({ translate: "shopkeeper.policy.assign.shop" });
		form.button({ translate: "shopkeeper.policy.assign.bulk" });
	}
	form.button({ translate: "shopkeeper.manager.back" });

	mc.system.run(() => {
		_guardForm(form.show(player).then(res => {
			if (res.canceled || res.selection === undefined) return;  // X = dong im lang
			const choice = res.selection;
			if (choice === 0) {
				// Open shop UI (respect item vs folder)
				mc.system.run(() => {
					const root = loadTradeRoot(shop.name);
					if (isItemShopRoot(root)) {
						const ch = (root.children || [])[0];
						if (ch) openCraft(player, shop.name, ch, "", returnTo);
						else folderUi(player, shop.name, "");
					} else {
						folderUi(player, shop.name, "");
					}
				});
			} else if (choice === 1) {
				openStoragePage(player, shop.name, 0, "", returnTo);
			} else if (choice === 2 && isAdmin) {
				// Hard delete confirm
				const confirm = new ActionFormData()
					.title({ translate: "shopkeeper.manager.delete.confirm.title" })
					.body({ translate: "shopkeeper.manager.delete.confirm.body", with: [shop.displayName, shop.name] });
				confirm.button({ translate: "shopkeeper.manager.delete.confirm.yes" });
				confirm.button({ translate: "shopkeeper.cancel" });
				mc.system.run(() => {
					_guardForm(confirm.show(player).then(cres => {
						if (cres.selection === 0) {
							deleteShop(player, shop.name, returnTo);
						} else {
							mc.system.run(returnTo);
						}
					}), "deleteShopConfirm");
				});
			} else if (choice === 3 && isAdmin) {
				const root = loadTradeRoot(shop.name);
				policySelectUi(player, policyStore, "shop", root?.shopPolicyId || "default", id => {
					const current = loadTradeRoot(shop.name);
					if (!current) return;
					const copy = JSON.parse(JSON.stringify(current));
					copy.shopPolicyId = id;
					if (!saveTradeRoot(shop.name, copy)) sendTitle(player, "shopkeeper.policy.save.failed");
					showShopActions(player, shop, returnTo);
				}, () => showShopActions(player, shop, returnTo));
			} else if (choice === 4 && isAdmin) {
				const root = loadTradeRoot(shop.name);
				let count = 0;
				function visit(node) { for (const child of node.children || []) { if (child.type === "item") count++; else visit(child); } }
				if (root) visit(root);
				policySelectUi(player, policyStore, "offer", "default", id => {
					const confirm = new ActionFormData().title({ translate: "shopkeeper.policy.assign.bulk" })
						.body({ translate: "shopkeeper.policy.assign.bulk.confirm", with: [String(count), id] })
						.button({ translate: "shopkeeper.policy.apply.now" }).button({ translate: "shopkeeper.back" });
					_guardForm(confirm.show(player).then(answer => {
						if (!player.hasTag("admin")) return;
						if (answer.selection !== 0) return showShopActions(player, shop, returnTo);
						const latest = loadTradeRoot(shop.name);
						if (!latest) return;
						const copy = JSON.parse(JSON.stringify(latest));
						function assign(node) { for (const child of node.children || []) { if (child.type === "item") child.offerPolicyId = id; else assign(child); } }
						assign(copy);
						if (!saveTradeRoot(shop.name, copy)) sendTitle(player, "shopkeeper.policy.save.failed");
						showShopActions(player, shop, returnTo);
					}), "bulkPolicyConfirm");
				}, () => showShopActions(player, shop, returnTo));
			} else {
				mc.system.run(returnTo);
			}
		}), "shopActions");
	});
}

function showShopActions_Chest(player, shop, returnTo = () => shopManagerUi(player)) {
	log.open("showShopActions", { player: player.name, shop: shop && shop.name, type: shop && shop.shopType });
	const isAdmin = !!player.hasTag && player.hasTag("admin");
	const form = new ActionFormData()
		.title({ text: `§l${shop.displayName}` })
		.body({ translate: "shopkeeper.manager.shop.details", with: [shop.name, shop.shopType, String(shop.childCount)] });

	form.button({ translate: "shopkeeper.manager.open" });
	// View Storage trực tiếp lấy item ra khỏi kho → CHỈ admin. Giữ chỗ bằng nút
	// vô hiệu cho player thường để không làm xô lệch chỉ số các nút quản trị.
	if (isAdmin) form.button({ translate: "shopkeeper.manager.storage" });
	else form.button({ rawtext: [{ translate: "shopkeeper.manager.storage" }, { text: " (admin only)" }] });
	if (isAdmin) {
		form.button({ translate: "shopkeeper.manager.delete" });
		form.button({ translate: "shopkeeper.policy.assign.shop" });
		form.button({ translate: "shopkeeper.policy.assign.bulk" });
	}
	form.button({ translate: "shopkeeper.manager.back" });

	mc.system.run(() => {
		_guardForm(form.show(player).then(res => {
			if (res.canceled || res.selection === undefined) {
				mc.system.run(returnTo);
				return;
			}
			const choice = res.selection;
			if (choice === 0) {
				// Open shop UI (respect item vs folder)
				mc.system.run(() => {
					const root = loadTradeRoot(shop.name);
					if (isItemShopRoot(root)) {
						const ch = (root.children || [])[0];
						if (ch) enhancedTradeUi(player, shop.name, ch, "");
						else folderUi(player, shop.name, "");
					} else if (root && root.shop_type === "folderSet") {
						folderSetUi(player, shop.name, "", 0);
					} else {
						folderUi(player, shop.name, "");
					}
				});
			} else if (choice === 1) {
				// Re-check quyền tại thời điểm bấm: không tin biến isAdmin bắt lúc mở form.
				if (!isAdminNow(player)) { sendTitle(player, "shopkeeper.policy.admin.required"); return; }
				openStoragePage(player, shop.name, 0, "", returnTo);
			} else if (choice === 2 && isAdmin) {
				// Hard delete confirm
				const confirm = new ActionFormData()
					.title({ translate: "shopkeeper.manager.delete.confirm.title" })
					.body({ translate: "shopkeeper.manager.delete.confirm.body", with: [shop.displayName, shop.name] });
				confirm.button({ translate: "shopkeeper.manager.delete.confirm.yes" });
				confirm.button({ translate: "shopkeeper.cancel" });
				mc.system.run(() => {
					_guardForm(confirm.show(player).then(cres => {
						if (!isAdminNow(player)) { sendTitle(player, "shopkeeper.policy.admin.required"); return; }
						if (cres.selection === 0) {
							deleteShop(player, shop.name, returnTo);
						} else {
							mc.system.run(returnTo);
						}
					}), "deleteShopConfirm");
				});
			} else if (choice === 3 && isAdmin) {
				const root = loadTradeRoot(shop.name);
				policySelectUi(player, policyStore, "shop", root?.shopPolicyId || "default", id => {
					if (!isAdminNow(player)) { sendTitle(player, "shopkeeper.policy.admin.required"); return; }
					const current = loadTradeRoot(shop.name);
					if (!current) return;
					const copy = JSON.parse(JSON.stringify(current));
					copy.shopPolicyId = id;
					if (!saveTradeRoot(shop.name, copy)) sendTitle(player, "shopkeeper.policy.save.failed");
					showShopActions(player, shop, returnTo);
				}, () => showShopActions(player, shop, returnTo));
			} else if (choice === 4 && isAdmin) {
				const root = loadTradeRoot(shop.name);
				let count = 0;
				function visit(node) { for (const child of node.children || []) { if (child.type === "item") count++; else visit(child); } }
				if (root) visit(root);
				policySelectUi(player, policyStore, "offer", "default", id => {
					const confirm = new ActionFormData().title({ translate: "shopkeeper.policy.assign.bulk" })
						.body({ translate: "shopkeeper.policy.assign.bulk.confirm", with: [String(count), id] })
						.button({ translate: "shopkeeper.policy.apply.now" }).button({ translate: "shopkeeper.back" });
					_guardForm(confirm.show(player).then(answer => {
						if (!player.hasTag("admin")) return;
						if (answer.selection !== 0) return showShopActions(player, shop, returnTo);
						const latest = loadTradeRoot(shop.name);
						if (!latest) return;
						const copy = JSON.parse(JSON.stringify(latest));
						function assign(node) { for (const child of node.children || []) { if (child.type === "item") child.offerPolicyId = id; else assign(child); } }
						assign(copy);
						if (!saveTradeRoot(shop.name, copy)) sendTitle(player, "shopkeeper.policy.save.failed");
						showShopActions(player, shop, returnTo);
					}), "bulkPolicyConfirm");
				}, () => showShopActions(player, shop, returnTo));
			} else {
				mc.system.run(returnTo);
			}
		}), "shopActions");
	});
}

/**
 * Admin diagnostics/recovery cho persistent storage directory.
 * Không tự resolve conflict, không spawn entity thay thế — chỉ thử lại khi
 * player đã đứng gần vị trí đã ghi nhận (chunk gốc load).
 */
function storageDiagnosticsUi(player, onBack = () => shopManagerUi(player)) {
	const report = Storage.getDirectoryReport();
	const problems = report.filter(r => r.status !== "FOUND" || r.conflicts > 0);
	const lines = [{ text: `Tracked boxes: ${report.length} | issues: ${problems.length}\n` }];
	if (!report.length) lines.push({ text: "No directory entry recorded yet.\n" });
	for (const r of report.slice(0, 12)) {
		const loc = r.location ? ` (${Math.floor(r.location.x)},${Math.floor(r.location.y)},${Math.floor(r.location.z)})` : "";
		lines.push({ text: `${r.nameKey}#${r.box}: ${r.status}${r.reason ? " - " + r.reason : ""}${loc}\n` });
	}
	const form = new ActionFormData().title("Storage diagnostics").body({ rawtext: lines });
	const pickable = problems.slice(0, 12);
	for (const p of pickable) form.button(`Recover ${p.nameKey}#${p.box} (${p.status})`);
	form.button("Back");
	_guardForm(form.show(player).then(res => {
		if (!isPlayerValid(player)) return;
		if (res.canceled || res.selection === pickable.length) return onBack();
		const target = pickable[res.selection];
		if (!target) return onBack();
		const result = Storage.recover(target.nameKey, target.box, player);
		const loc = result.location ? ` | go to (${Math.floor(result.location.x)}, ${Math.floor(result.location.y)}, ${Math.floor(result.location.z)})` : "";
		player.sendMessage({ rawtext: [
			{ translate: "shopkeeper.prefix" },
			{ text: result.ok ? " §aStorage recovered." : ` §cRecovery failed: ${result.reason || result.status}${loc}` }
		] });
		mc.system.run(() => storageDiagnosticsUi(player, onBack));
	}), "storageDiagnosticsUi");
}

function shopManagerUi(player, page = 0, query = "", onBack = () => toolMenuUi(player)) { return isActionFormMode(mc.world) ? shopManagerUi_AF(player, page, query, onBack) : shopManagerUi_Chest(player, page, query, onBack); }

function shopManagerUi_AF(player, page = 0, query = "", onBack = () => toolMenuUi(player)) {
	const shops = getAllShops().filter(shop => `${shop.name} ${shop.displayName}`.toLowerCase().includes(query.toLowerCase()));
	page = Math.max(0, Math.min(page, Math.max(0, Math.ceil(shops.length / 28) - 1)));
	log.open("shopManagerUi", { player: player.name, shops: shops.length });
	const form = new ChestFormData("54")
		.title({ translate: "shopkeeper.manager.title" });

	applyFolderPattern(form);

	if (shops.length === 0) {
		form.button(22, { translate: "shopkeeper.manager.empty" }, { translate: "shopkeeper.manager.empty.hint" }, "minecraft:barrier", 1);
	} else {
		for (let i = 0; i < 28 && page * 28 + i < shops.length; i++) {
			const shop = shops[page * 28 + i];
			const row = Math.floor(i / 7) + 1;
			const col = (i % 7) + 1;
			const slot = row * 9 + col;

			const typeKey = shop.shopType === "item" ? "shopkeeper.manager.type.item" : shop.shopType === "folderSet" ? "shopkeeper.manager.type.folderset" : "shopkeeper.manager.type.folder";
			const lore = {
				rawtext: [
					{ translate: "shopkeeper.manager.entry.details", with: [shop.name, shop.shopType, String(shop.childCount)] },
					{ text: "\n" },
					{ translate: player.hasTag("admin") ? "shopkeeper.manager.entry.admin.hint" : "shopkeeper.manager.entry.open.hint" }
				]
			};
			const texture = shop.shopType === "item" ? "minecraft:emerald" : shop.shopType === "folderSet" ? "minecraft:ender_chest" : "minecraft:chest";
			form.button(slot, { rawtext: [{ translate: typeKey }, { text: ` ${shop.displayName}` }] }, lore, texture, 1, 0, false);
		}
	}

	form.button(47, { translate: "shopkeeper.back" }, { rawtext: [{ translate: "shopkeeper.back.hint" }] }, "textures/ui/arrow_left", 1);
	form.button(48, { translate: "shopkeeper.policy.search" }, { text: query || " " }, "minecraft:compass", 1);
	if (page > 0) form.button(50, { translate: "shopkeeper.policy.prev" }, { text: String(page) }, "minecraft:arrow", 1);
	if ((page + 1) * 28 < shops.length) form.button(52, { translate: "shopkeeper.policy.next" }, { text: String(page + 2) }, "minecraft:arrow", 1);
	if (player.hasTag("admin")) {
		form.button(46, { translate: "shopkeeper.mailbox.admin_title" }, undefined, "minecraft:ender_chest", 1);
		form.button(49, { translate: "shopkeeper.policy.library" }, { rawtext: [{ translate: "shopkeeper.policy.library.hint" }] }, "minecraft:book", 1);
		form.button(51, { translate: "shopkeeper.manager.storage.cleanup" }, { translate: "shopkeeper.manager.storage.cleanup.hint" }, "minecraft:hopper", 1);
	}

	mc.system.run(() => {
		_guardForm(form.show(player).then(res => {
			if (!isPlayerValid(player)) return;
			if (res.canceled) return;
			const sel = res.selection;
			if (sel === 47) {
				return onBack();
			}
			if (sel === 48) {
				const returnToPreviousList = () => shopManagerUi(player, page, query, onBack);
				_guardForm(new ModalFormData().title({ translate: "shopkeeper.policy.search" })
					.textField({ translate: "shopkeeper.policy.search" }, "", { defaultValue: query })
					.show(player).then(answer => {
						// Cancel = dong im lang (khong mo lai danh sach).
						if (answer.canceled) return;
						shopManagerUi(player, 0, String(answer.formValues[0] || ""), returnToPreviousList);
					}), "shopManagerSearch");
				return;
			}
			if (sel === 49 && player.hasTag("admin")) return policyLibraryUi(player, policyStore, () => shopManagerUi(player, page, query, onBack));
			if (sel === 46 && player.hasTag("admin")) return openMailboxAdminUi(player, { back: () => shopManagerUi(player, page, query, onBack) });
			if (sel === 50 && page > 0) return shopManagerUi(player, page - 1, query, onBack);
			if (sel === 52 && (page + 1) * 28 < shops.length) return shopManagerUi(player, page + 1, query, onBack);
			if (sel === 51 && player.hasTag("admin")) {
				const validShopKeys = Array.from(getAllActiveStorageNames());
				const removed = Storage.cleanupAndMerge(validShopKeys);
				player.sendMessage({ rawtext: [{ translate: "shopkeeper.prefix" }, { translate: "shopkeeper.storage.cleaned", with: [String(removed)] }] });
				return;
			}
			// Reverse slot -> shop index
			let clickedIndex = -1;
			const r = Math.floor(sel / 9);
			const c = sel % 9;
			if (r >= 1 && r <= 4 && c >= 1 && c <= 7) {
				const idx = (r - 1) * 7 + (c - 1);
				if (idx >= 0 && page * 28 + idx < shops.length) clickedIndex = page * 28 + idx;
			}
			if (clickedIndex === -1) return;

			const shop = shops[clickedIndex];
			showShopActions(player, shop, () => shopManagerUi(player, page, query, onBack));
		}), "shopManagerUi");
	});
}

function shopManagerUi_Chest(player, page = 0, query = "", onBack = () => toolMenuUi(player)) {
	const shops = getAllShops().filter(shop => `${shop.name} ${shop.displayName}`.toLowerCase().includes(query.toLowerCase()));
	page = Math.max(0, Math.min(page, Math.max(0, Math.ceil(shops.length / 28) - 1)));
	log.open("shopManagerUi", { player: player.name, shops: shops.length });
	const form = new ChestFormData("54")
		.title({ translate: "shopkeeper.manager.title" });

	applyFolderPattern(form);

	if (shops.length === 0) {
		form.button(22, { translate: "shopkeeper.manager.empty" }, { translate: "shopkeeper.manager.empty.hint" }, "minecraft:barrier", 1);
	} else {
		for (let i = 0; i < 28 && page * 28 + i < shops.length; i++) {
			const shop = shops[page * 28 + i];
			const row = Math.floor(i / 7) + 1;
			const col = (i % 7) + 1;
			const slot = row * 9 + col;

			const typeKey = shop.shopType === "item" ? "shopkeeper.manager.type.item" : shop.shopType === "folderSet" ? "shopkeeper.manager.type.folderset" : "shopkeeper.manager.type.folder";
			const lore = {
				rawtext: [
					{ translate: "shopkeeper.manager.entry.details", with: [shop.name, shop.shopType, String(shop.childCount)] },
					{ text: "\n" },
					{ translate: player.hasTag("admin") ? "shopkeeper.manager.entry.admin.hint" : "shopkeeper.manager.entry.open.hint" }
				]
			};
			const texture = shop.shopType === "item" ? "minecraft:emerald" : shop.shopType === "folderSet" ? "minecraft:ender_chest" : "minecraft:chest";
			form.button(slot, { rawtext: [{ translate: typeKey }, { text: ` ${shop.displayName}` }] }, lore, texture, 1, 0, false);
		}
	}

	form.button(47, { translate: "shopkeeper.back" }, { rawtext: [{ translate: "shopkeeper.back.hint" }] }, "textures/ui/arrow_left", 1);
	form.button(48, { translate: "shopkeeper.policy.search" }, { text: query || " " }, "minecraft:compass", 1);
	if (page > 0) form.button(50, { translate: "shopkeeper.policy.prev" }, { text: String(page) }, "minecraft:arrow", 1);
	if ((page + 1) * 28 < shops.length) form.button(52, { translate: "shopkeeper.policy.next" }, { text: String(page + 2) }, "minecraft:arrow", 1);
	if (player.hasTag("admin")) {
		form.button(46, { translate: "shopkeeper.mailbox.admin_title" }, undefined, "minecraft:ender_chest", 1);
		form.button(49, { translate: "shopkeeper.policy.library" }, { rawtext: [{ translate: "shopkeeper.policy.library.hint" }] }, "minecraft:book", 1);
		form.button(51, { translate: "shopkeeper.manager.storage.cleanup" }, { translate: "shopkeeper.manager.storage.cleanup.hint" }, "minecraft:hopper", 1);
		form.button(53, { text: "Storage diagnostics" }, { text: "Inspect/recover inaccessible storages (admin)" }, "minecraft:compass", 1);
	}

	mc.system.run(() => {
		_guardForm(form.show(player).then(res => {
			if (!isPlayerValid(player)) return;
			if (res.canceled) return;
			const sel = res.selection;
			if (sel === 47) {
				return onBack();
			}
			if (sel === 48) {
				const returnToPreviousList = () => shopManagerUi(player, page, query, onBack);
				_guardForm(new ModalFormData().title({ translate: "shopkeeper.policy.search" })
					.textField({ translate: "shopkeeper.policy.search" }, "", { defaultValue: query })
					.show(player).then(answer => answer.canceled
						? shopManagerUi(player, page, query, onBack)
						: shopManagerUi(player, 0, String(answer.formValues[0] || ""), returnToPreviousList)), "shopManagerSearch");
				return;
			}
			if (sel === 49 && player.hasTag("admin")) return policyLibraryUi(player, policyStore, () => shopManagerUi(player, page, query, onBack));
			if (sel === 46 && player.hasTag("admin")) return openMailboxAdminUi(player, { back: () => shopManagerUi(player, page, query, onBack) });
			if (sel === 50 && page > 0) return shopManagerUi(player, page - 1, query, onBack);
			if (sel === 52 && (page + 1) * 28 < shops.length) return shopManagerUi(player, page + 1, query, onBack);
			if (sel === 51 && player.hasTag("admin")) {
				const validShopKeys = Array.from(getAllActiveStorageNames());
				const removed = Storage.cleanupAndMerge(validShopKeys);
				player.sendMessage({ rawtext: [{ translate: "shopkeeper.storage.cleaned", with: [String(removed)] }] });
				return;
			}
			if (sel === 53 && player.hasTag("admin")) {
				return storageDiagnosticsUi(player, () => shopManagerUi(player, page, query, onBack));
			}
			// Reverse slot -> shop index
			let clickedIndex = -1;
			const r = Math.floor(sel / 9);
			const c = sel % 9;
			if (r >= 1 && r <= 4 && c >= 1 && c <= 7) {
				const idx = (r - 1) * 7 + (c - 1);
				if (idx >= 0 && page * 28 + idx < shops.length) clickedIndex = page * 28 + idx;
			}
			if (clickedIndex === -1) return;

			const shop = shops[clickedIndex];
			showShopActions(player, shop, () => shopManagerUi(player, page, query, onBack));
		}), "shopManagerUi");
	});
}

function openStoragePage(player, storageName, page, searchKey, onBack = () => shopManagerUi(player)) { return isActionFormMode(mc.world) ? openStoragePage_AF(player, storageName, page, searchKey, onBack) : openStoragePage_Chest(player, storageName, page, searchKey, onBack); }

function openStoragePage_AF(player, storageName, page, searchKey, onBack = () => shopManagerUi(player)) {
	log.open("openStoragePage", { player: player.name, storageName, page, searchKey });
	const all = Storage.getAll(player, storageName);
	const contentSlots = [];
	for (let row = 1; row <= 4; row++) {
		for (let col = 1; col <= 7; col++) {
			contentSlots.push(row * 9 + col);
		}
	}
	const pageSize = contentSlots.length;
	let filtered = [];
	for (let i = 0; i < all.length; i++) {
		const item = all[i];
		if (!item) continue;
		if (!searchKey || searchKey === "") {
			filtered.push({ item, slot: i });
			continue;
		}
		const name = (item.nameTag ?? "").toLowerCase();
		const type = (item.typeId ?? "").toLowerCase();
		const keyLower = searchKey.toLowerCase();
		// Tìm cả localizationKey: người dùng gõ tên đã bản địa hoá (vd "Red Bundle")
		// thì key thô ("item.red_bundle") không khớp — phải dò thêm key.
		let lk = "";
		try { lk = (plainLocalizationKey(item) ?? "").toLowerCase(); } catch (_) {}
		if (name.includes(keyLower) || type.includes(keyLower) || (lk !== "" && lk.includes(keyLower))) {
			filtered.push({ item, slot: i });
		}
	}
	const maxPage = Math.max(0, Math.floor((filtered.length - 1) / pageSize));
	if (page < 0) page = 0;
	if (page > maxPage) page = maxPage;
	const form = new ChestFormData("54")
		.title({ translate: "shopkeeper.storage.title", with: [String(page + 1)] });
	form.pattern(
		[
			"xxxxxxxxx",
			"x_______x",
			"x_______x",
			"x_______x",
			"x_______x",
			"xxxt.sxxx"
		],
		{
			"x": { texture: "textures/blocks/glass_black", itemName: "", stackAmount: 1 },
			"t": { texture: "minecraft:arrow", itemName: { translate: "shopkeeper.page.previous" }, stackAmount: 1 },
			"s": { texture: "minecraft:arrow", itemName: { translate: "shopkeeper.page.next" }, stackAmount: 1, enchanted: true },
			".": { texture: "minecraft:compass", itemName: { translate: "shopkeeper.search" }, itemDesc: searchKey ? { rawtext: [{ translate: "shopkeeper.search.key", with: [searchKey] }] } : { rawtext: [{ translate: "shopkeeper.search.hint" }] }, stackAmount: 1 }
		}
	);
	form.button(47, { translate: "shopkeeper.back" }, { rawtext: [{ translate: "shopkeeper.back.hint" }] }, "textures/ui/arrow_left", 1);
	for (let i = 0; i < pageSize; i++) {
		const data = filtered[page * pageSize + i];
		if (!data) continue;
		const slotIndex = contentSlots[i];
		const item = data.item;
		const enchantInfo = getEnchantmentInfo(item);
		let lore = getDisplayLore(item, storageName, data.slot);
		form.button(
			slotIndex,
			getItemDisplayName(item),
			lore,
			item.typeId,
			item.amount ?? 1,
			getDisplayDurability(item),
			enchantInfo.hasEnchants
		);
	}
	mc.system.run(() => {
		_guardForm(form.show(player).then(res => {
			if (res.canceled) return;
			if (res.selection === undefined) return;
			const selected = res.selection;
			if (selected === 47) return onBack();
			if (selected === 48) {
				openStoragePage(player, storageName, page - 1, searchKey, onBack);
				return;
			}
			if (selected === 50) {
				openStoragePage(player, storageName, page + 1, searchKey, onBack);
				return;
			}
			if (selected === 49) {
				const modal = new ModalFormData()
					.title({ translate: "shopkeeper.search.title" })
					.textField({ translate: "shopkeeper.search.input.label" }, "", { defaultValue: searchKey ?? "" });
				mc.system.run(() => {
					_guardForm(modal.show(player).then(r => {
						// Cancel = dong im lang (khong mo lai trang cu).
						if (r.canceled) return;
						const newKey = r.formValues[0] ?? "";
						openStoragePage(player, storageName, 0, newKey, () => openStoragePage(player, storageName, page, searchKey, onBack));
					}), "storageSearch");
				});
				return;
			}
			const contentIndex = contentSlots.indexOf(selected);
			if (contentIndex === -1) return;
			const data = filtered[page * pageSize + contentIndex];
			if (!data) return;
			const item = Storage.get(player, storageName, data.slot);
			if (!item) return;
			const inv = player.getComponent("minecraft:inventory").container;
			const leftover = inv.addItem(item.clone());
			if (leftover) {
				sendTitle(player, "shopkeeper.inventory.full");
				return;
			}
			Storage.set(player, storageName, data.slot, undefined);
			// For item-type (Vật phẩm) shops, after taking item to inventory, reopen the craft UI instead of storage list
	// to keep separation from thư mục (folder) type.
			const rootCheck = loadTradeRoot(storageName);
			const isItemShopStorage = rootCheck && rootCheck.shop_type === "item";
			if (isItemShopStorage) {
				const ch = (rootCheck.children || []).find(c => c.storage === storageName || c.namespace === storageName);
				if (ch) {
					openCraft(player, storageName, ch, "", () => openStoragePage(player, storageName, page, searchKey, onBack));
					return;
				}
			}
			openStoragePage(player, storageName, page, searchKey, onBack);
		}), "openStoragePage");
	});  // close the system.run for restricted execution (form.show)
}

function openStoragePage_Chest(player, storageName, page, searchKey, onBack = () => shopManagerUi(player)) {
	log.open("openStoragePage", { player: player.name, storageName, page, searchKey });
	// Kho chứa item gốc của mọi giao dịch → CHỈ admin được xem/rút. Kiểm tra
	// cả ở entry lẫn trong callback (quyền có thể bị thu hồi lúc form đang mở).
	if (!isAdminNow(player)) { sendTitle(player, "shopkeeper.policy.admin.required"); return; }
	const all = storageReadForUi(player, storageName);
	if (!all) return;
	const contentSlots = [];
	for (let row = 1; row <= 4; row++) {
		for (let col = 1; col <= 7; col++) {
			contentSlots.push(row * 9 + col);
		}
	}
	const pageSize = contentSlots.length;
	let filtered = [];
	for (let i = 0; i < all.length; i++) {
		const item = all[i];
		if (!item) continue;
		if (!searchKey || searchKey === "") {
			filtered.push({ item, slot: i });
			continue;
		}
		const name = (item.nameTag ?? "").toLowerCase();
		const type = (item.typeId ?? "").toLowerCase();
		const keyLower = searchKey.toLowerCase();
		// Tìm cả localizationKey: người dùng gõ tên đã bản địa hoá (vd "Red Bundle")
		// thì key thô ("item.red_bundle") không khớp — phải dò thêm key.
		let lk = "";
		try { lk = (plainLocalizationKey(item) ?? "").toLowerCase(); } catch (_) {}
		if (name.includes(keyLower) || type.includes(keyLower) || (lk !== "" && lk.includes(keyLower))) {
			filtered.push({ item, slot: i });
		}
	}
	const maxPage = Math.max(0, Math.floor((filtered.length - 1) / pageSize));
	if (page < 0) page = 0;
	if (page > maxPage) page = maxPage;
	const form = new ChestFormData("54")
		.title({ translate: "shopkeeper.storage.title", with: [String(page + 1)] });
	form.pattern(
		[
			"xxxxxxxxx",
			"x_______x",
			"x_______x",
			"x_______x",
			"x_______x",
			"xxxt.sxxx"
		],
		{
			"x": { texture: "textures/blocks/glass_black", itemName: "", stackAmount: 1 },
			"t": { texture: "minecraft:arrow", itemName: { translate: "shopkeeper.page.previous" }, stackAmount: 1 },
			"s": { texture: "minecraft:arrow", itemName: { translate: "shopkeeper.page.next" }, stackAmount: 1, enchanted: true },
			".": { texture: "minecraft:compass", itemName: { translate: "shopkeeper.search" }, itemDesc: searchKey ? { rawtext: [{ translate: "shopkeeper.search.key", with: [searchKey] }] } : { rawtext: [{ translate: "shopkeeper.search.hint" }] }, stackAmount: 1 }
		}
	);
	form.button(47, { translate: "shopkeeper.back" }, { rawtext: [{ translate: "shopkeeper.back.hint" }] }, "textures/ui/arrow_left", 1);
	for (let i = 0; i < pageSize; i++) {
		const data = filtered[page * pageSize + i];
		if (!data) continue;
		const slotIndex = contentSlots[i];
		const item = data.item;
		const enchantInfo = getEnchantmentInfo(item);
		let lore = getDisplayLore(item, storageName, data.slot);
		form.button(
			slotIndex,
			getItemDisplayName(item),
			lore,
			item.typeId,
			item.amount ?? 1,
			getDisplayDurability(item),
			enchantInfo.hasEnchants
		);
	}
	mc.system.run(() => {
		_guardForm(form.show(player).then(res => {
			if (res.canceled) return;
			if (res.selection === undefined) return;
			const selected = res.selection;
			if (selected === 47) return onBack();
			if (selected === 48) {
				openStoragePage(player, storageName, page - 1, searchKey, onBack);
				return;
			}
			if (selected === 50) {
				openStoragePage(player, storageName, page + 1, searchKey, onBack);
				return;
			}
			if (selected === 49) {
				const modal = new ModalFormData()
					.title({ translate: "shopkeeper.search.title" })
					.textField({ translate: "shopkeeper.search.input.label" }, "", { defaultValue: searchKey ?? "" });
				mc.system.run(() => {
					_guardForm(modal.show(player).then(r => {
						if (r.canceled) return openStoragePage(player, storageName, page, searchKey, onBack);
						const newKey = r.formValues[0] ?? "";
						openStoragePage(player, storageName, 0, newKey, () => openStoragePage(player, storageName, page, searchKey, onBack));
					}), "storageSearch");
				});
				return;
			}
			const contentIndex = contentSlots.indexOf(selected);
			if (contentIndex === -1) return;
			const data = filtered[page * pageSize + contentIndex];
			if (!data) return;
			// Re-check quyền ngay trước thao tác rút item (defense in depth).
			if (!isAdminNow(player)) { sendTitle(player, "shopkeeper.policy.admin.required"); return; }
			if (!_beginAssetOp(player, "storage-take")) { sendTitle(player, "shopkeeper.mailbox.stopped"); return; }
			let take;
			try {
				const inv = player.getComponent("minecraft:inventory")?.container;
				// deliver = addItem vào túi; leftover trả về Storage.withdraw để nó settle
				// (trả lại slot cũ nếu túi đầy / thêm một phần). Không còn dupe.
				take = Storage.withdraw(player, storageName, data.slot, (itemToAdd) => {
					if (!inv) return itemToAdd; // không có túi → coi như không nhận được, withdraw rollback
					try { return inv.addItem(itemToAdd); } catch (_) { return itemToAdd; }
				});
			} finally {
				_endAssetOp(player, "storage-take");
			}
			if (!take.ok) {
				if (take.status === "UNAVAILABLE" || take.status === "CONFLICT" || take.status === "BUSY") {
					storageStatusNotice(player, take.status, { shop: storageName, reason: take.reason });
				} else if (take.status === "FULL") {
					sendTitle(player, "shopkeeper.inventory.full");
					openStoragePage(player, storageName, page, searchKey, onBack);
				} else if (take.status === "ERROR") {
					// Rollback/settle thất bại. Không báo ok: true giả. Nếu item đã
					// drop tại chân player thì nói rõ để họ nhặt; ngược lại báo admin.
					const dropped = String(take.reason || "").includes("dropped-at-feet");
					const key = dropped ? "shopkeeper.storage.error.dropped" : "shopkeeper.storage.error.interrupted";
					try { player.sendMessage({ rawtext: [{ translate: "shopkeeper.prefix" }, { text: " §c" }, { translate: key }] }); } catch (_) {}
					log.err("flow", new Error("withdraw settle/rollback failed"), { shop: storageName, reason: take.reason, added: take.added });
					openStoragePage(player, storageName, page, searchKey, onBack);
				}
				return;
			}
			if (take.leftover > 0) sendTitle(player, "shopkeeper.inventory.full");
			// For item-type (Vật phẩm) shops, after taking item to inventory, reopen the craft UI instead of storage list
	// to keep separation from thư mục (folder) type.
			const rootCheck = loadTradeRoot(storageName);
			const isItemShopStorage = rootCheck && rootCheck.shop_type === "item";
			if (isItemShopStorage) {
				const ch = (rootCheck.children || []).find(c => c.storage === storageName || c.namespace === storageName);
				if (ch) {
					enhancedTradeUi(player, storageName, ch, "");
					return;
				}
			}
			openStoragePage(player, storageName, page, searchKey, onBack);
		}), "openStoragePage");
	});  // close the system.run for restricted execution (form.show)
}

function selectItemFromInventory(player, previewItem, callback) {
	const form = new ChestFormData("54").title({ translate: "shopkeeper.inventory.select.title" });
	const preview = previewItem ? getDisplayLore(previewItem, undefined, undefined).rawtext : [];
	form.pattern(
		[
			"####_####",
			"+++++++++",
			"+++++++++",
			"+++++++++",
			"+++++++++",
			"####b####"
		],
		{
			"#": { texture: "textures/blocks/glass_gray", itemName: "", stackAmount: 1 },
			"_": {
				texture: previewItem?.typeId ?? "minecraft:barrier",
				itemName: previewItem ? getItemDisplayName(previewItem) : { translate: "shopkeeper.preview" },
				itemDesc: preview,
				stackAmount: previewItem?.amount ?? 0,
				durability: previewItem ? getDisplayDurability(previewItem) : 0,
				enchanted: previewItem ? hasGlint(previewItem) : false
			},
			"b": { texture: "minecraft:arrow", itemName: { translate: "shopkeeper.back" }, stackAmount: 1 }
		}
	);
	const inv = player.getComponent("minecraft:inventory").container;
	for (let i = 0; i < inv.size; i++) {
		const item = inv.getItem(i);
		if (!item) continue;
		const row = Math.floor(i / 9) + 1;
		const col = i % 9;
		const slot = row * 9 + col;
		if (slot >= 9 && slot <= 44) {
			const lore = getDisplayLore(item, undefined, undefined);
			form.button(
				slot,
				getItemDisplayName(item),
				lore,
				item.typeId,
				item.amount ?? 0,
				getDisplayDurability(item),
				hasGlint(item)
			);
		}
	}
	mc.system.run(() => {
		_guardForm(form.show(player).then(res => {
			if (res.canceled) return;
			if (res.selection === 49) {
				callback(null);
				return;
			}
			if (res.selection >= 9 && res.selection <= 44) {
				const invIndex = res.selection - 9;
				callback(invIndex);
			}
		}), "selectItemFromInventory");
	});
}

function editFolderProperties(player, rootName, link) { return isActionFormMode(mc.world) ? editFolderProperties_AF(player, rootName, link) : editFolderProperties_Chest(player, rootName, link); }

function editFolderProperties_AF(player, rootName, link) {
	const root = loadTradeRoot(rootName);
	if (!root) return;
	const node = getNode(root, link);
	if (!node) return;
	const nameVal = node.display_name ?? "";
	const subVal = node.sub_name ?? "";
	const texVal = node.texture ?? "minecraft:chest";
	const glintVal = node.glint ?? false;
	_guardForm(new ModalFormData()
		.title({ translate: "shopkeeper.folder.properties.title" })
		.textField({ translate: "shopkeeper.folder.properties.name.label" }, "", { defaultValue: nameVal })
		.textField({ translate: "shopkeeper.folder.properties.subname.label" }, "", { defaultValue: subVal })
		.textField({ translate: "shopkeeper.folder.properties.texture.label" }, "", { defaultValue: texVal })
		.toggle({ translate: "shopkeeper.folder.properties.glint.label" }, { defaultValue: glintVal })
		.show(player)
		.then(res => {
			if (res.canceled) return;
			const newName = res.formValues?.[0] ?? "";
			const newSub = res.formValues?.[1] ?? "";
			const newTex = res.formValues?.[2] ?? "minecraft:chest";
			const newGl = !!res.formValues?.[3];
			node.display_name = newName.trim();
			node.sub_name = newSub.trim();
			node.texture = newTex.trim();
			node.glint = newGl;
			saveTradeRoot(rootName, root);
			sendTitle(player, "shopkeeper.folder.properties.updated");
			folderUi(player, rootName, link);
		}), "editFolderProperties");
}

function editFolderProperties_Chest(player, rootName, link) {
	const root = loadTradeRoot(rootName);
	if (!root) return;
	const node = getNode(root, link);
	if (!node) return;
	const nameVal = node.display_name ?? "";
	const subVal = node.sub_name ?? "";
	const texVal = node.texture ?? "minecraft:chest";
	const glintVal = node.glint ?? false;
	_guardForm(new ModalFormData()
		.title({ translate: "shopkeeper.folder.properties.title" })
		.textField({ translate: "shopkeeper.folder.properties.name.label" }, "", { defaultValue: nameVal })
		.textField({ translate: "shopkeeper.folder.properties.subname.label" }, "", { defaultValue: subVal })
		.textField({ translate: "shopkeeper.folder.properties.texture.label" }, "", { defaultValue: texVal })
		.toggle({ translate: "shopkeeper.folder.properties.glint.label" }, { defaultValue: glintVal })
		.show(player)
		.then(res => {
			if (res.canceled) return;
			const newName = res.formValues?.[0] ?? "";
			const newSub = res.formValues?.[1] ?? "";
			const newTex = res.formValues?.[2] ?? "minecraft:chest";
			const newGl = !!res.formValues?.[3];
			node.display_name = newName.trim();
			node.sub_name = newSub.trim();
			node.texture = newTex.trim();
			node.glint = newGl;
			saveTradeRoot(rootName, root);
			sendTitle(player, "shopkeeper.folder.properties.updated");
			folderUi(player, rootName, link);
		}), "editFolderProperties");
}

// Admin đặt thủ công số custom item để chỉnh texture ID (khi auto-detect sai do addon khác).
// Dùng: /scriptevent ecraft:custom_item_offset <count>   (0 = xóa override)
mc.system.afterEvents.scriptEventReceive.subscribe(ev => {
	if (ev.id !== "ecraft:custom_item_offset") return;
	const player = ev.sourceEntity;
	if (!player || player.typeId !== "minecraft:player" || !isAdminNow(player)) return;
	const raw = (ev.message ?? "").trim();
	mc.system.run(() => {
		if (raw === "" || raw === "0" || raw.toLowerCase() === "auto") {
			clearManualOffsetOverride();
			player.sendMessage(`§a[Shopkeeper] Đặt lại offset custom item = auto (${getTotalCustomItemOffset(0)}).`);
			return;
		}
		if (!/^\d+$/.test(raw)) {
			player.sendMessage("§c[Shopkeeper] Dùng: /scriptevent ecraft:custom_item_offset <số hoặc 0>");
			return;
		}
		const n = Number(raw);
		if (setManualOffsetOverride(n)) {
			player.sendMessage(`§a[Shopkeeper] Offset custom item = ${n}. ID >= 850 sẽ được cộng ${n}.`);
		} else {
			player.sendMessage("§c[Shopkeeper] Không thể lưu offset.");
		}
	});
});

// Đổi giao diện: dùng custom command `/e:ui <actionform|chest|status>`
// (registerUiModeCommand ở khối startup) — không còn scriptevent shopkeeper:ui.

// Admin quick-spawn: create an NPC at the admin's feet and open the shared shop setup form.
mc.system.afterEvents.scriptEventReceive.subscribe(ev => {
	if (ev.id !== "shopkeeper:spawn_trade_npc") return;
	const player = ev.sourceEntity;
	if (!player || player.typeId !== "minecraft:player" || !isAdminNow(player)) return;
	mc.system.run(() => {
		if (!isAdminNow(player)) return;
		const loc = player.location;
		const blockX = Math.floor(loc.x);
		const blockZ = Math.floor(loc.z);
		const feetY = Math.floor(loc.y);
		let spawnY = feetY;
		try {
			const feetBlock = player.dimension.getBlock({ x: blockX, y: feetY, z: blockZ });
			if (feetBlock && feetBlock.isAir === false && feetBlock.isLiquid === false && feetBlock.isSolid === true) {
				spawnY = feetY + 1;
			}
		} catch (_) { /* chunk may be unloaded — keep feetY */ }
		const pos = {
			x: blockX + 0.5,
			y: spawnY,
			z: blockZ + 0.5
		};
		let npc;
		try {
			npc = player.dimension.spawnEntity("minecraft:npc", pos);
		} catch (error) {
			log.err("flow", error, { action: "spawnTradeNpc.spawn" });
			player.sendMessage({ rawtext: [
				{ translate: "shopkeeper.prefix" },
				{ translate: "shopkeeper.npc.quick.failed" }
			] });
			return;
		}
		player.sendMessage({ rawtext: [
			{ translate: "shopkeeper.prefix" },
			{ translate: "shopkeeper.npc.quick.created" }
		] });
		setupNpcUi(player, npc, { discardOnAbort: true });
	});
});

mc.system.afterEvents.scriptEventReceive.subscribe(ev => {
	if (!ev.id.startsWith("namespace:")) return;
	const player = ev.sourceEntity;
	if (!player || player.typeId !== "minecraft:player") return;
	const name = ev.id.replace("namespace:", "");
	const link = ev.message ?? "";
	mc.system.run(() => {
		const root = loadTradeRoot(name);
		if (!root) return;
		const targetNode = getNode(root, link);
		if (targetNode && targetNode.type === "item") {
			const backLink = getParentLink(link);
			enhancedTradeUi(player, name, targetNode, backLink);
			return;
		}
		if (targetNode && targetNode.type === "folderSet") {
			folderSetUi(player, name, link, 0);
			return;
		}
		if (root.shop_type === "folderSet") {
			// Link trỏ vào 1 slot set? (message có thể là "fset_1/3" khi admin copy từ lore)
			const tail = link.includes("/") ? link.split("/").pop() : link;
			if (tail && /^\d+$/.test(tail)) {
				folderSetUi(player, name, getParentLink(link), fsetSlotToPage(Number(tail)));
				return;
			}
			folderSetUi(player, name, link, 0);
			return;
		}
		if (isItemShopRoot(root) && (link === "" || !link)) {
			const ch = (root.children || [])[0];
			enhancedTradeUi(player, name, ch, "");
		} else {
			folderUi(player, name, link);
		}
	});
});

/**
 * Lấy tập hợp tất cả storage name đang được sử dụng bởi các shop còn tồn tại.
 * Bao gồm: tên root shop + storage của các item con (kế cả sub-item trong Thư mục).
 * Dùng để bảo vệ entity của shop/item còn active, không bị dọn nhầm.
 * Cache theo _dataVersion: GC chạy mỗi 60s và hàm này cũng bị gọi gián tiếp
 * từ Storage.set(), nên không thể walk cây JSON mỗi lần.
 */
let _activeStorageCache = null;
let _activeStorageCacheVersion = -1;

function getAllActiveStorageNames() {
	if (_activeStorageCache && _activeStorageCacheVersion === _dataVersion) return _activeStorageCache;
	const ids = getCachedDpIds();
	const active = new Set();
	for (const name of tradeStore.listNames(ids)) {
		const root = loadTradeRoot(name);
		if (!root) continue;
		active.add(name);
		function walk(node) {
			if (!node) return;
			if (node.storage) active.add(node.storage);
			if (node.type === "item" && !node.storage) {
				active.add(name);
				if (node.namespace) active.add(node.namespace);
			}
			if (Array.isArray(node.children)) {
				node.children.forEach(walk);
			}
		}
		(root.children || []).forEach(walk);
	}
	_activeStorageCache = active;
	_activeStorageCacheVersion = _dataVersion;
	return active;
}

/**
 * Garbage collector: chỉ chạy khi storage thực sự có thay đổi.
 * Trước đây quét mù mỗi 60s (getEntities cả 3 dimension) dù không có gì đổi.
 * Giờ dùng dirty flag từ Storage: nếu không có set/add/clear/delete nào kể từ
 * lần GC gần nhất thì bỏ qua hoàn toàn.
 */
function cleanupOrphanedStorageEntities(force = false) {
	if (!force) {
		const dirty = (typeof Storage.consumeStorageDirty === "function") ? Storage.consumeStorageDirty() : true;
		if (!dirty) return;
	}
	const activeStorages = getAllActiveStorageNames();
	const validShopKeys = Array.from(activeStorages);

	const removed = Storage.cleanupAndMerge(validShopKeys);
	if (removed > 0) {
		log.gc("cleanupAndMerge", { removed });
	}
}

/**
 * Sweep cache shulker quá hạn (định kỳ, tần suất thấp — ~30 phút).
 * Chặn DP key phình vô hạn do cache shulker cũ tích tụ.
 */
function sweepShulkerCache() {
	try {
		if (typeof sweepExpiredShulkerCache === "function") {
			const n = sweepExpiredShulkerCache();
			if (n > 0) log.gc("shulker cache swept", { cleaned: n });
		}
	} catch (e) {
		log.err("gc", e, { action: "sweepShulkerCache" });
	}
}

// Chạy GC mỗi 60 giây (1200 ticks) — nhưng chỉ thực thi khi storage bẩn.
mc.system.runInterval(() => cleanupOrphanedStorageEntities(false), 1200);

// Sweep shulker cache quá hạn mỗi ~30 phút (36000 ticks).
mc.system.runInterval(sweepShulkerCache, 36000);

// Keep a durable directory of players for the admin mailbox, including players
// whose mailbox is currently empty.
mc.world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
	if (initialSpawn) mc.system.run(() => {
		const newItems = Mailbox.unread(player);
		Mailbox.touch(player);
		if (newItems) player.sendMessage({ rawtext: [
			{ translate: "shopkeeper.prefix" },
			{ translate: "shopkeeper.mailbox.new_items", with: [String(newItems)] }
		] });
		// Admin-only mode notice on join (chat only — no title/actionbar in this event).
		if (isAdminNow(player)) player.sendMessage({ rawtext: [
			{ translate: "shopkeeper.prefix" },
			{ translate: "shopkeeper.ui.mode.join", with: [getUiMode(mc.world)] }
		] });
	});
});

// Chạy một lần sớm sau khi script load để dọn orphan ngay khi vào world (buộc chạy).
mc.system.runTimeout(() => cleanupOrphanedStorageEntities(true), 100);

// world.beforeEvents.worldUnload does not exist; use the last player leaving as
// the writable flush path, with shutdown as a best-effort fallback.
function flushAndStopFlusher(tag) {
	try {
		if (Storage && typeof Storage.flushNow === "function") Storage.flushNow();
	} catch (e) {
		log.err("disk", e, { action: "flushAndStopFlusher", tag });
	} finally {
		try { if (Storage && typeof Storage.stopFlusher === "function") Storage.stopFlusher(); }
		catch (e) { log.err("disk", e, { action: "stopFlusher", tag }); }
		log.disk("flushAndStopFlusher", { tag });
	}
}

try {
	mc.world.afterEvents.playerLeave.subscribe(event => {
		Mailbox.markLeft(event.playerId);
		if (mc.world.getAllPlayers().length === 0) flushAndStopFlusher("playerLeave.last");
	});
} catch (e) { log.err("disk", e, { action: "playerLeave.flush.subscribe" }); }

try {
	mc.system.beforeEvents.shutdown.subscribe(() => flushAndStopFlusher("shutdown"));
} catch (e) { log.err("disk", e, { action: "shutdown.flush.subscribe" }); }
