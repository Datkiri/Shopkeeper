import * as mc from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { ChestFormData } from "./forms";
import { openMailboxUi } from "./mailboxUi.js";
import Storage from "../storage.js";
import { log } from "../logger.js";
import {
	FSET_PAGE_SIZE, FSET_MAX_PAGES, DECO_LORE_MAX, DECO_CMD_MAX, STORAGE_MAX_SLOT,
	fsetSlotToPage, fsetIsSetNode, fsetNextContentPage, fsetPrevContentPage, composeDecoPage,
	collectSubtreeStorageRefs, nextChildNamespace, parseDecoFormValues
} from "./fsetCore.js";


/** Gửi thông báo dạng translate key kèm tham số. */
function fsetMsg(player, key, params = []) {
	try {
		player.sendMessage({ rawtext: [
			{ translate: "shopkeeper.prefix" },
			{ translate: key, with: { rawtext: params.map(value => {
				if (value && typeof value === "object" && (value.rawtext || value.text || value.translate)) return value;
				return { text: String(value ?? "") };
			}) } }
		] });
	} catch (_) { }
}

/** ctx được main.js inject qua setFolderSetContext() — tránh circular import. */
let ctx = null;
export function setFolderSetContext(c) { ctx = c; }

/**
 * Trước khi xoá/mất reference, đảm bảo mọi storage liên quan đang truy cập được.
 * Nếu UNAVAILABLE/CONFLICT thì dừng — item thật vẫn nằm trong entity cũ, không
 * được xoá node rồi để mất đường quay lại.
 */
function fsetRefsReady(player, refs) {
	if (!Array.isArray(refs) || refs.length === 0) return true;
	if (typeof ctx?.storageStatusForUi !== "function") return true;
	const names = new Set();
	for (const r of refs) if (r && typeof r.storage === "string") names.add(r.storage);
	for (const name of names) if (!ctx.storageStatusForUi(player, name)) return false;
	return true;
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers nội bộ
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Admin = có tag "admin". Kiểm tra `hasTag` là function trước khi gọi —
 * `hasTag` là method thật trong @minecraft/server, nhưng player giả/mock
 * (hoặc entity đã invalid) có thể thiếu, và gọi bừa sẽ ném TypeError
 * làm chết cả hàm dựng UI (bài học từ lỗi isValid).
 */
function isAdmin(player) {
	if (!player || typeof player.hasTag !== "function") return false;
	try {
		return player.hasTag("admin");
	} catch (_) {
		return false;
	}
}

/** Danh sách con của node (mảng rỗng nếu thiếu). */
function childrenOf(node) {
	if (!node) return [];
	if (!Array.isArray(node.children)) node.children = [];
	return node.children;
}

/** Tìm con đã set tại slot tuyệt đối. */
function findChildAtSlot(children, absSlot) {
	if (!Array.isArray(children)) return null;
	return children.find(c => c && c.slot === absSlot) || null;
}

// ─────────────────────────────────────────────────────────────────────────────
// UI chính
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @param {Player} player
 * @param {string} rootName tên shop
 * @param {string} link link tới node folderSet ("" = root shop)
 * @param {number} page trang hiện tại (0-based)
 */
export function folderSetUi(player, rootName, link, page = 0, importContext = null) {
	link = typeof link === "string" ? link : "";
	// ActionForm mode has no slot grid; the import context is the one exception
	// because placing a chest's contents into a specific slot needs the grid.
	if (!importContext && ctx?.isActionFormMode?.(mc.world) && typeof ctx.openActionFormFolder === "function") {
		return ctx.openActionFormFolder(player, rootName, link, 0);
	}
	log.open("folderSetUi", { player: player.name, rootName, link, page });

	const root = ctx.loadTradeRoot(rootName);
	if (!root) { log.w("ui", "folderSetUi: no root", { rootName }); return; }
	const node = ctx.getNode(root, link);
	if (!node || !fsetIsSetNode(node)) {
		log.w("ui", "folderSetUi: bad node", { rootName, link });
		return;
	}

	let curPage = Number.isFinite(page) ? Math.floor(page) : 0;
	if (curPage < 0) curPage = 0;
	if (curPage > FSET_MAX_PAGES - 1) curPage = FSET_MAX_PAGES - 1;

	const admin = isAdmin(player);
	const children = childrenOf(node);
	const isNested = link.length > 0;

	let title = node.display_name ?? rootName;
	if (FSET_MAX_PAGES > 1) title = `${title} (${curPage + 1}/${FSET_MAX_PAGES})`;

	const form = new ChestFormData("54").title(title);

	// ── Nền cho 45 slot nội dung ─────────────────────────────────────────────
	// Admin: nút "+" để biết ô nào bấm được.
	// Player: ô TRỐNG hẳn (không render kính xám) — chỉ hiện vật phẩm/nút thật.
	//   ChestFormData khởi tạo mọi ô đã là ['', undefined] nên ô không set
	//   trong pattern sẽ tự trống; ta set itemName rỗng + texture undefined.
	const emptyDef = admin
		? {
			texture: "textures/ui/color_plus",
			itemName: { translate: "shopkeeper.folderset.slot.empty" },
			itemDesc: { rawtext: [{ translate: "shopkeeper.folderset.slot.empty.hint" }] },
			stackAmount: 1
		}
		: { texture: undefined, itemName: " ", stackAmount: 1 };

	form.pattern(
		[
			"_________",
			"_________",
			"_________",
			"_________",
			"_________",
			"#########"
		],
		{
			"_": emptyDef,
			"#": { texture: "textures/blocks/glass_black", itemName: "", stackAmount: 1 }
		}
	);

	// ── Vẽ các con đã set của trang hiện tại ─────────────────────────────────
	const pageStart = curPage * FSET_PAGE_SIZE;
	const pageEnd = pageStart + FSET_PAGE_SIZE - 1;
	const pageLayouts = !importContext && node.decoLayouts && typeof node.decoLayouts === "object" ? node.decoLayouts : {};
	const pageLayoutState = pageLayouts[String(curPage)] || null;
	let layoutRecord = null;
	if (pageLayoutState?.configId && typeof ctx.getDecoLayout === "function") {
		try { layoutRecord = ctx.getDecoLayout(pageLayoutState.configId); }
		catch (e) { log.err("ui", e, { action: "getDecoLayout", rootName, link, page: curPage }); }
	}
	const pageDecorations = composeDecoPage(layoutRecord?.data, pageLayoutState);
	const layoutBySlot = new Map(pageDecorations.map(entry => [entry.slot, entry]));
	const layoutConflicts = pageDecorations.filter(entry => findChildAtSlot(children, pageStart + entry.slot));
	const missingLayout = !!pageLayoutState?.configId && !layoutRecord;

	// Memoize Storage.getDisplayData + wrap để tránh đọc entity 45 lần/trang
	const storageCache = new Map();
	const wrapCache = new Map();
	const wrapStorage = (storageName, absOffset) => {
		const key = storageName + "@" + absOffset;
		if (wrapCache.has(key)) return wrapCache.get(key);
		let all = storageCache.get(storageName);
		if (all === undefined) {
			all = Storage.getDisplayData(storageName) || [];
			storageCache.set(storageName, all);
		}
		const data = all[String(absOffset)];
		const wrapped = data ? ctx.wrapDisplay(data) : null;
		wrapCache.set(key, wrapped);
		return wrapped;
	};

	const playerInv = player.getComponent("minecraft:inventory")?.container;
	const invCounts = new Map();
	if (playerInv) {
		for (let s = 0; s < (playerInv.size ?? 36); s++) {
			const it = playerInv.getItem(s);
			if (!it) continue;
			const k = ctx.itemKey(it);
			if (!k) continue;
			invCounts.set(k, (invCounts.get(k) || 0) + (it.amount ?? 0));
		}
	}
	const dailyNamespace = ctx.getDailySpecialNamespace(rootName, root);

	for (const child of children) {
		if (!child || typeof child.slot !== "number") continue;
		if (child.slot < pageStart || child.slot > pageEnd) continue;
		if (layoutBySlot.has(child.slot - pageStart)) continue;
		if (!admin && child.type === "item" && !ctx.isTradeOpen(root, child, player)) continue;
		const uiSlot = child.slot - pageStart;

		if (child.type === "deco") {
			fsetRenderDecoButton(form, uiSlot, child);
			continue;
		}

		if (child.type === "category" || child.type === "folderSet") {
			fsetRenderFolderButton(form, uiSlot, child, admin, rootName, link);
			continue;
		}

		// item: hiện preview y như folder thường (kèm tình trạng nguyên liệu)
		const storageName = child.storage ?? rootName;
		const offset = child.storageOffset || 0;
		const sellItem = wrapStorage(storageName, offset + 0);
		if (!sellItem) {
			form.button(
				uiSlot,
				{ translate: "shopkeeper.item.error" },
				{ rawtext: [{ translate: "shopkeeper.item.notfound" }] },
				"minecraft:barrier",
				1
			);
			continue;
		}
		const loreObj = ctx.getDisplayLore(sellItem, storageName, offset + 0);
		loreObj.rawtext.push({ text: "\n" }, ...ctx.stockDisplay(rootName, root, child).rawtext);
		const childPath = link ? `${link}/${child.namespace}` : child.namespace;
		if (childPath === dailyNamespace) loreObj.rawtext.push({ text: "\n" }, { translate: "shopkeeper.daily.special.label" });
		const reduction = ctx.effectiveReduction(player, rootName, root, child, childPath, dailyNamespace);
		const avail = new Map(invCounts);
		for (let j = 1; j <= 9; j++) {
			const ing = wrapStorage(storageName, offset + j);
			if (!ing) continue;
			const k = ctx.itemKey(ing);
			const need = ctx.discountedAmount(ing.amount ?? 1, reduction);
			const have = avail.get(k) || 0;
			const missing = Math.max(0, need - have);
			avail.set(k, Math.max(0, have - need));
			loreObj.rawtext.push(...ctx.getStatusRaw({ ...ing, amount: need }, missing).rawtext);
		}
		form.button(
			uiSlot,
			ctx.getItemDisplayName(sellItem),
			loreObj,
			sellItem.typeId,
			sellItem.amount ?? 1,
			ctx.getDisplayDurability(sellItem),
			ctx.hasGlint(sellItem)
		);
	}
	for (const entry of pageDecorations) fsetRenderDecoButton(form, entry.slot, entry);

	// ── Hàng cuối (45..53) ───────────────────────────────────────────────────
	if (!importContext) form.button(46, { translate: "shopkeeper.mailbox.open" }, undefined, "minecraft:ender_chest", 1);
	const prevPage = admin ? curPage - 1 : fsetPrevContentPage(children, curPage);
	if (prevPage >= 0) {
		form.button(45, { translate: "shopkeeper.prevpage" }, { rawtext: [{ translate: "shopkeeper.prevpage.hint" }] }, "textures/ui/arrow_left", 1);
	}

	if (isNested) {
		form.button(47, { translate: "shopkeeper.back" }, { rawtext: [{ translate: "shopkeeper.back.hint" }] }, "textures/ui/arrow_left", 1);
	}

	if (admin && !importContext) {
		form.button(48, { translate: "shopkeeper.properties" }, { rawtext: [{ translate: "shopkeeper.folderset.props.hint" }] }, "textures/ui/book_edit_default", 1);
		form.button(49, { translate: "shopkeeper.decolayout.page" }, {
			rawtext: [
				{ text: pageLayoutState?.configId ? (layoutRecord?.name || pageLayoutState.configId) : "" },
				...(missingLayout ? [{ text: "\n" }, { translate: "shopkeeper.decolayout.missing" }] : []),
				...(!missingLayout && layoutConflicts.length ? [{ text: "\n" }, { translate: "shopkeeper.decolayout.conflict" }] : [])
			]
		}, "minecraft:book", 1);
		form.button(50, { translate: "shopkeeper.delete" }, { rawtext: [{ translate: "shopkeeper.delete.hint" }] }, "textures/ui/trash", 1);
	}
	if (importContext) form.button(51, { translate: "shopkeeper.tool.import.cancel" }, { translate: "shopkeeper.tool.import.cancel" }, "textures/ui/cancel", 1);
	form.button(52, { translate: "shopkeeper.daily.order.button" }, { rawtext: [{ translate: "shopkeeper.daily.order.title" }] }, "minecraft:chest", 1, 0, true);

	const nextPage = admin ? curPage + 1 : fsetNextContentPage(children, curPage);
	if (nextPage >= 0 && nextPage <= FSET_MAX_PAGES - 1) {
		form.button(53, { translate: "shopkeeper.nextpage" }, { rawtext: [{ translate: "shopkeeper.nextpage.hint" }] }, "textures/ui/arrow_right", 1);
	}

	mc.system.run(() => {
		form.show(player).then(res => {
			if (res.canceled) return;
			const sel = res.selection;
			if (sel === undefined || sel === null) return;
			if (sel === 46 && !importContext) return openMailboxUi(player, { back: () => folderSetUi(player, rootName, link, curPage) });
			if (sel === 51 && importContext) return;
			if (sel === 52) { ctx.openDailyOrderBoard(player, rootName); return; }

			if (sel === 45 && prevPage >= 0) { folderSetUi(player, rootName, link, prevPage, importContext); return; }
			if (sel === 47 && isNested) { if (importContext) importContext.back?.(); else fsetGoBack(player, rootName, link); return; }
			if (sel === 48 && admin && !importContext) { folderSetPropertiesUi(player, rootName, link); return; }
			if (sel === 50 && admin && !importContext) { fsetDeleteNodeUI(player, rootName, link, curPage); return; }
			if (sel === 49 && admin && !importContext) {
				return ctx.decoLayoutPageUi(player, pageLayoutState?.configId || null,
					selectedId => fsetApplyDecoLayout(player, rootName, link, curPage, selectedId),
					() => fsetUnassignDecoLayout(player, rootName, link, curPage),
					() => folderSetUi(player, rootName, link, curPage));
			}
			if (sel === 53 && nextPage >= 0 && nextPage <= FSET_MAX_PAGES - 1) { folderSetUi(player, rootName, link, nextPage, importContext); return; }

			if (sel < 0 || sel > FSET_PAGE_SIZE - 1) return;
			const absSlot = pageStart + sel;
			if (importContext) {
				const child = findChildAtSlot(children, absSlot);
				if (!child) importContext.addSet?.(link, absSlot);
				else if (child.type === "category") importContext.openFolder?.(link ? `${link}/${child.namespace}` : child.namespace);
				else if (child.type === "folderSet") importContext.openSet?.(link ? `${link}/${child.namespace}` : child.namespace, curPage);
				return;
			}
			const layoutEntry = layoutBySlot.get(sel);
			if (layoutEntry) {
				if (admin) fsetLayoutDecoSlotMenu(player, rootName, link, layoutEntry, curPage);
				else fsetRunDecoCommands(player, layoutEntry);
				return;
			}
			fsetSlotClick(player, rootName, link, absSlot, curPage);
		}).catch(e => log.err("ui", e, { action: "folderSetUi.show", rootName, link }));
	});
}

/** Nút cho con type folder/folderSet. */
function fsetRenderFolderButton(form, uiSlot, child, admin, rootName, link) {
	const isSet = child.type === "folderSet";
	const defTex = isSet ? "minecraft:ender_chest" : "minecraft:chest";
	const loreObj = { rawtext: [] };
	const sub = typeof child.sub_name === "string" && child.sub_name.length > 0
		? child.sub_name.split("\n").map(v => v.trim()).filter(v => v.length > 0)
		: [];
	for (let i = 0; i < sub.length; i++) {
		loreObj.rawtext.push({ text: sub[i] });
		if (i < sub.length - 1) loreObj.rawtext.push({ text: "\n" });
	}
	const count = (child.children || []).length;
	if (loreObj.rawtext.length > 0) loreObj.rawtext.push({ text: "\n" });
	loreObj.rawtext.push({ translate: "shopkeeper.folderset.child.count", with: [String(count)] });
	if (admin) {
		loreObj.rawtext.push(
			{ text: "\n" },
			{ text: "UI: " },
			{ text: `/scriptevent namespace:${rootName} ${link ? link + "/" + child.namespace : child.namespace}` }
		);
	}
	form.button(
		uiSlot,
		child.display_name ?? child.namespace,
		loreObj,
		child.texture ?? defTex,
		1,
		0,
		child.glint ?? false
	);
}

/** Nút trang trí (deco). */
function fsetRenderDecoButton(form, uiSlot, child) {
	const loreObj = { rawtext: [] };
	const lore = Array.isArray(child.lore) ? child.lore : [];
	for (let i = 0; i < lore.length; i++) {
		loreObj.rawtext.push({ text: lore[i] });
		if (i < lore.length - 1) loreObj.rawtext.push({ text: "\n" });
	}
	const cmds = Array.isArray(child.commands) ? child.commands.filter(c => c && c.length) : [];
	if (cmds.length > 0) {
		if (loreObj.rawtext.length > 0) loreObj.rawtext.push({ text: "\n" });
		loreObj.rawtext.push({ translate: "shopkeeper.deco.hascommand" });
	}
	form.button(
		uiSlot,
		child.display_name || { translate: "shopkeeper.deco.default" },
		loreObj,
		child.texture || "minecraft:item_frame",
		1,
		Number(child.durability) || 0,
		!!child.glint
	);
}

/**
 * Slot của node trong Thư mục Set chứa nó (dùng để tính trang cần mở).
 *
 * Vì chỉ node nằm TRỰC TIẾP trong một set mới có `slot`, còn node lồng sâu hơn
 * (vd folder thường nằm trong set, rồi bên trong mới tới item) thì không.
 * Ta leo ngược lên cho tới khi gặp node có `slot` — đó chính là "vật chứa"
 * đang chiếm 1 ô trong set, và trang phải mở là trang chứa ô đó.
 */
function fsetOwningSlot(root, link) {
	let cur = typeof link === "string" ? link : "";
	while (cur.length > 0) {
		const n = ctx.getNode(root, cur);
		if (n && typeof n.slot === "number") return n.slot;
		cur = ctx.getParentLink(cur);
	}
	return 0;
}

/**
 * Tính điểm quay về đúng cho 1 node bất kỳ trong cây.
 *
 * Vì Thư mục Set có thể nằm lồng ở BẤT KỲ độ sâu nào (root shop, trong folder
 * thường, hoặc trong 1 folder set khác), không thể đoán theo `link === ""`.
 * Phải leo lên node cha thật rồi xem cha đó là loại gì.
 *
 * Quy tắc: node cha trực tiếp quyết định UI quay về.
 *  - Cha là folderSet (kể cả khi "cha" chính là gốc shop kiểu folderSet)
 *      → mở folderSetUi tại đúng TRANG chứa node hiện tại.
 *  - Cha là folder/category thường
 *      → mở folderUi của cha (đúng như hành vi cũ).
 *
 * LƯU Ý: chỉ nhìn `parent.type` là chưa đủ. Một Thư mục Set nằm trong folder
 * thường có cha type === "category" — nhưng UI phải là folderSetUi, vì chính
 * NODE ĐANG XEM mới là folderSet. Vì vậy kiểm tra thêm type của node hiện tại.
 *
 * @returns {{ui:"set"|"folder", link:string, page:number}}
 */
export function fsetBackTarget(root, link) {
	const meLink = typeof link === "string" ? link : "";
	const rootIsSet = !!(root && root.shop_type === "folderSet");

	if (meLink === "") {
		// Đang ở chính node gốc: không có cha để quay về.
		return { ui: rootIsSet ? "set" : "folder", link: "", page: 0 };
	}

	const parentLink = ctx.getParentLink(meLink);
	const parent = ctx.getNode(root, parentLink);
	const me = ctx.getNode(root, meLink);

	// "Cha" thực chất là gốc shop → dùng shop_type của root để phán đoán.
	// Ngược lại dùng type của node cha.
	const parentIsSet = (parentLink === "")
		? rootIsSet
		: !!(parent && parent.type === "folderSet");

	// Node đang xem là folderSet → UI của nó là folderSetUi, nên quay về cũng
	// phải là folderSetUi (dù cha là folder thường hay folderSet).
	const meIsSet = !!(me && me.type === "folderSet");

	if (parentIsSet || meIsSet) {
		return { ui: "set", link: parentLink, page: fsetSlotToPage(fsetOwningSlot(root, meLink)) };
	}

	// Còn lại: quay về UI thư mục thường
	return { ui: "folder", link: parentLink, page: 0 };
}

/**
 * Mở UI cha đúng loại cho `link`. Dùng chung cho nút Back ở mọi nơi
 * (enhancedTradeUi, removeSellItemAsAdmin, scriptevent...) để không lệch nhau.
 */
export function fsetOpenParent(player, rootName, link) {
	const root = ctx.loadTradeRoot(rootName);
	if (!root) return;
	const t = fsetBackTarget(root, link);
	if (t.ui === "set") folderSetUi(player, rootName, t.link, t.page);
	else ctx.folderUi(player, rootName, t.link);
}

/** Quay lại UI cha (folder thường hoặc folder set). */
export function fsetGoBack(player, rootName, link) {
	const root = ctx.loadTradeRoot(rootName);
	if (!root) return;
	const target = fsetBackTarget(root, link);
	const targetNode = ctx.getNode(root, target.link);
	const targetIsSet = target.link === ""
		? root.shop_type === "folderSet"
		: !!(targetNode && targetNode.type === "folderSet");
	if (target.ui === "set" && targetIsSet) folderSetUi(player, rootName, target.link, target.page);
	else ctx.folderUi(player, rootName, target.link);
}

// ─────────────────────────────────────────────────────────────────────────────
// Click 1 slot
// ─────────────────────────────────────────────────────────────────────────────

function fsetSlotClick(player, rootName, link, absSlot, page) {
	const root = ctx.loadTradeRoot(rootName);
	if (!root) return;
	const node = ctx.getNode(root, link);
	if (!node) return;
	const children = childrenOf(node);
	const child = findChildAtSlot(children, absSlot);
	const admin = isAdmin(player);

	if (!child) {
		if (!admin) return;
		fsetEmptySlotMenu(player, rootName, link, absSlot, page);
		return;
	}

	if (child.type === "item") {
		// Q2: slot item của folder set cũng dùng enhancedTradeUi cho MỌI người
		ctx.enhancedTradeUi(player, rootName, child, link);
		return;
	}

	if (child.type === "category") {
		if (!admin) {
			ctx.folderUi(player, rootName, link ? link + "/" + child.namespace : child.namespace);
			return;
		}
		fsetFolderSlotMenu(player, rootName, link, child, page, false);
		return;
	}

	if (child.type === "folderSet") {
		if (!admin) {
			folderSetUi(player, rootName, link ? link + "/" + child.namespace : child.namespace, 0);
			return;
		}
		fsetFolderSlotMenu(player, rootName, link, child, page, true);
		return;
	}

	if (child.type === "deco") {
		if (!admin) {
			fsetRunDecoCommands(player, child);
			return;
		}
		fsetDecoSlotMenu(player, rootName, link, child, page);
		return;
	}
}

/** ActionForm cho slot trống (chỉ admin). */
function fsetEmptySlotMenu(player, rootName, link, absSlot, page) {
	const form = new ActionFormData()
		.title({ translate: "shopkeeper.folderset.set.title" })
		.body({ rawtext: [{ translate: "shopkeeper.folderset.set.body" }, { text: "\n" }, { translate: "shopkeeper.folderset.set.slot", with: [String(absSlot)] }] });
	form.button({ translate: "shopkeeper.folderset.opt.item" }, "textures/ui/icon_recipe_item");
	form.button({ translate: "shopkeeper.folderset.opt.folder" }, "textures/ui/icon_recipe_equipment");
	form.button({ translate: "shopkeeper.folderset.opt.folderSet" }, "textures/ui/icon_recipe_nature");
	form.button({ translate: "shopkeeper.folderset.opt.deco" }, "textures/ui/icon_painting");
	form.button({ translate: "shopkeeper.back" }, "textures/ui/arrow_left");

	mc.system.run(() => {
		form.show(player).then(res => {
			if (res.canceled || res.selection === undefined) {
				folderSetUi(player, rootName, link, page);
				return;
			}
			switch (res.selection) {
				case 0: fsetCreateItemAtSlot(player, rootName, link, absSlot, page); break;
				case 1: fsetCreateFolderAtSlot(player, rootName, link, absSlot, page, false); break;
				case 2: fsetCreateFolderAtSlot(player, rootName, link, absSlot, page, true); break;
				case 3: fsetDecoForm(player, rootName, link, absSlot, page, null); break;
				default: folderSetUi(player, rootName, link, page); break;
			}
		}).catch(e => log.err("ui", e, { action: "fsetEmptySlotMenu.show", rootName, link, absSlot }));
	});
}

/** ActionForm cho slot chứa folder/folderSet (admin). */
function fsetFolderSlotMenu(player, rootName, link, child, page, isSet) {
	const form = new ActionFormData()
		.title({ translate: isSet ? "shopkeeper.folderset.menu.folderset" : "shopkeeper.folderset.menu.folder" })
		.body(child.display_name ?? child.namespace);
	form.button({ translate: "shopkeeper.folderset.opt.open" }, "minecraft:chest");
	form.button({ translate: "shopkeeper.folderset.opt.replace" }, "textures/ui/refresh");
	form.button({ translate: "shopkeeper.folderset.opt.props" }, "textures/ui/book_edit_default");
	form.button({ translate: "shopkeeper.folderset.opt.deco" }, "textures/ui/icon_painting");
	form.button({ translate: "shopkeeper.delete" }, "textures/ui/trash");
	form.button({ translate: "shopkeeper.back" }, "textures/ui/arrow_left");

	mc.system.run(() => {
		form.show(player).then(res => {
			if (res.canceled || res.selection === undefined) {
				folderSetUi(player, rootName, link, page);
				return;
			}
			switch (res.selection) {
				case 0:
					if (isSet) folderSetUi(player, rootName, link ? link + "/" + child.namespace : child.namespace, 0);
					else ctx.folderUi(player, rootName, link ? link + "/" + child.namespace : child.namespace);
					break;
				case 1:
					fsetCreateFolderAtSlot(player, rootName, link, child.slot, page, isSet);
					break;
				case 2:
					fsetChildPropsUi(player, rootName, link, child, page);
					break;
				case 3:
					fsetDecoForm(player, rootName, link, child.slot, page, null, { replaceNamespace: child.namespace });
					break;
				case 4:
					fsetDeleteChild(player, rootName, link, child, page);
					break;
				default:
					folderSetUi(player, rootName, link, page);
					break;
			}
		}).catch(e => log.err("ui", e, { action: "fsetFolderSlotMenu.show", rootName, link }));
	});
}

/** ActionForm cho slot chứa nút trang trí (admin). */
function fsetDecoSlotMenu(player, rootName, link, child, page) {
	const form = new ActionFormData()
		.title({ translate: "shopkeeper.folderset.menu.deco" })
		.body(child.display_name || { translate: "shopkeeper.deco.default" });
	form.button({ translate: "shopkeeper.folderset.opt.props" }, "textures/ui/book_edit_default");
	form.button({ translate: "shopkeeper.folderset.opt.replace" }, "textures/ui/refresh");
	form.button({ translate: "shopkeeper.delete" }, "textures/ui/trash");
	form.button({ translate: "shopkeeper.back" }, "textures/ui/arrow_left");

	mc.system.run(() => {
		form.show(player).then(res => {
			if (res.canceled || res.selection === undefined) {
				folderSetUi(player, rootName, link, page);
				return;
			}
			switch (res.selection) {
				case 0: fsetDecoForm(player, rootName, link, child.slot, page, child); break;
				case 1: fsetDecoForm(player, rootName, link, child.slot, page, null, { replaceNamespace: child.namespace }); break;
				case 2: fsetDeleteChild(player, rootName, link, child, page); break;
				default: folderSetUi(player, rootName, link, page); break;
			}
		}).catch(e => log.err("ui", e, { action: "fsetDecoSlotMenu.show", rootName, link }));
	});
}

function fsetLayoutDecoSlotMenu(player, rootName, link, entry, page) {
	const form = new ActionFormData().title({ translate: "shopkeeper.folderset.menu.deco" })
		.body(entry.display_name || { translate: "shopkeeper.deco.default" });
	form.button({ translate: "shopkeeper.policy.edit" }, "textures/ui/book_edit_default");
	form.button({ translate: "shopkeeper.delete" }, "textures/ui/trash");
	form.button({ translate: "shopkeeper.back" }, "textures/ui/arrow_left");
	mc.system.run(() => form.show(player).then(res => {
		if (res.canceled || res.selection === undefined || res.selection === 2) return folderSetUi(player, rootName, link, page);
		if (res.selection === 0) return fsetDecoForm(player, rootName, link, page * FSET_PAGE_SIZE + entry.slot, page, entry, {
			onSave: parsed => fsetSaveLayoutOverride(player, rootName, link, page, entry, parsed)
		});
		if (res.selection === 1) return fsetRemoveLayoutEntry(player, rootName, link, page, entry.entryId);
	}).catch(e => log.err("ui", e, { action: "fsetLayoutDecoSlotMenu.show", rootName, link, page })));
}

function fsetSaveLayoutOverride(player, rootName, link, page, entry, parsed) {
	const root = ctx.loadTradeRoot(rootName);
	const node = root && ctx.getNode(root, link);
	if (!node) return;
	if (!node.decoLayouts || typeof node.decoLayouts !== "object") node.decoLayouts = {};
	const state = node.decoLayouts[String(page)];
	if (!state) return folderSetUi(player, rootName, link, page);
	if (!state.detached || typeof state.detached !== "object") state.detached = {};
	state.detached[entry.entryId] = {
		slot: entry.slot, display_name: parsed.name.trim(), texture: parsed.texture || "minecraft:item_frame",
		glint: parsed.glint, durability: Math.min(100, Math.max(0, Math.floor(parsed.durability))),
		lore: parsed.lore.map(line => line.trim()).filter(Boolean), commands: parsed.cmds.map(command => command.trim()).filter(Boolean)
	};
	ctx.saveTradeRoot(rootName, root);
	fsetMsg(player, "shopkeeper.deco.saved");
	folderSetUi(player, rootName, link, page);
}

function fsetRemoveLayoutEntry(player, rootName, link, page, entryId) {
	const root = ctx.loadTradeRoot(rootName);
	const node = root && ctx.getNode(root, link);
	const state = node?.decoLayouts?.[String(page)];
	if (!state) return folderSetUi(player, rootName, link, page);
	state.hiddenEntryIds = Array.isArray(state.hiddenEntryIds) ? state.hiddenEntryIds : [];
	if (!state.hiddenEntryIds.includes(entryId)) state.hiddenEntryIds.push(entryId);
	if (state.detached) delete state.detached[entryId];
	ctx.saveTradeRoot(rootName, root);
	folderSetUi(player, rootName, link, page);
}

function fsetApplyDecoLayout(player, rootName, link, page, configId, expected = null) {
	const root = ctx.loadTradeRoot(rootName);
	const node = root && ctx.getNode(root, link);
	const record = ctx.getDecoLayout(configId);
	if (!node || !record) {
		fsetMsg(player, "shopkeeper.decolayout.missing");
		return folderSetUi(player, rootName, link, page);
	}
	const state = node.decoLayouts?.[String(page)] || {};
	// Re-selecting the same live config is not a destructive re-apply. In
	// particular, keep content hidden by a newer config revision underneath it.
	if (state.configId === configId) return folderSetUi(player, rootName, link, page);
	const targetSlots = new Set(record.data.decorations.map(entry => page * FSET_PAGE_SIZE + entry.slot));
	const collisions = childrenOf(node).filter(child => targetSlots.has(child.slot));
	const detachedCollisions = Object.entries(state.detached || {}).filter(([, entry]) => targetSlots.has(page * FSET_PAGE_SIZE + entry.slot));
	const fingerprint = JSON.stringify({ revision: record.revision, children: collisions.map(child => child.namespace).sort(), detached: detachedCollisions.map(([id]) => id).sort() });
	if (expected && expected !== fingerprint) return fsetApplyDecoLayout(player, rootName, link, page, configId);
	if (!expected && (collisions.length || detachedCollisions.length)) {
		const confirm = new ActionFormData().title({ translate: "shopkeeper.decolayout.apply.title" })
			.body({ translate: "shopkeeper.decolayout.apply.confirm", with: [String(collisions.length + detachedCollisions.length)] })
			.button({ translate: "shopkeeper.policy.apply.now" }).button({ translate: "shopkeeper.back" });
		return mc.system.run(() => confirm.show(player).then(result => {
			if (result.canceled || result.selection !== 0) return folderSetUi(player, rootName, link, page);
			fsetApplyDecoLayout(player, rootName, link, page, configId, fingerprint);
		}).catch(e => log.err("ui", e, { action: "fsetApplyDecoLayout.confirm", rootName, link, page })));
	}
	const refs = collisions.flatMap(child => collectSubtreeStorageRefs(child));
	if (refs.length && !fsetRefsReady(player, refs)) return folderSetUi(player, rootName, link, page);
	if (refs.length) ctx.returnRefsToPlayer(player, refs);
	if (refs.length) ctx.clearStorageRefs(player, refs);
	const children = childrenOf(node);
	for (let i = children.length - 1; i >= 0; i--) if (targetSlots.has(children[i]?.slot)) children.splice(i, 1);
	const detached = { ...(state.detached || {}) };
	for (const [entryId, entry] of Object.entries(detached)) if (targetSlots.has(page * FSET_PAGE_SIZE + entry.slot)) delete detached[entryId];
	if (!node.decoLayouts || typeof node.decoLayouts !== "object") node.decoLayouts = {};
	node.decoLayouts[String(page)] = { configId, hiddenEntryIds: [], detached };
	ctx.saveTradeRoot(rootName, root);
	fsetMsg(player, "shopkeeper.decolayout.applied");
	folderSetUi(player, rootName, link, page);
}

function fsetUnassignDecoLayout(player, rootName, link, page) {
	const root = ctx.loadTradeRoot(rootName);
	const node = root && ctx.getNode(root, link);
	if (!node?.decoLayouts?.[String(page)]) return folderSetUi(player, rootName, link, page);
	const state = node.decoLayouts[String(page)];
	if (Object.keys(state.detached || {}).length) node.decoLayouts[String(page)] = { configId: null, detached: state.detached };
	else delete node.decoLayouts[String(page)];
	ctx.saveTradeRoot(rootName, root);
	fsetMsg(player, "shopkeeper.decolayout.applied");
	folderSetUi(player, rootName, link, page);
}

/** Lưới chọn thành phần cần xóa của trang Folder Set hiện tại. */
function fsetDeleteNodeUI(player, rootName, link, page) {
	const root = ctx.loadTradeRoot(rootName);
	const node = root && ctx.getNode(root, link);
	if (!node) return folderSetUi(player, rootName, link, page);
	const pageStart = page * FSET_PAGE_SIZE;
	const state = node.decoLayouts?.[String(page)];
	const record = state?.configId && typeof ctx.getDecoLayout === "function" ? ctx.getDecoLayout(state.configId) : null;
	const decorations = composeDecoPage(record?.data, state);
	const decoratedSlots = new Set(decorations.map(entry => entry.slot));
	const entries = childrenOf(node)
		.filter(child => child && child.slot >= pageStart && child.slot < pageStart + FSET_PAGE_SIZE && !decoratedSlots.has(child.slot - pageStart))
		.map(child => ({ slot: child.slot - pageStart, child }));
	for (const entry of decorations) entries.push({ slot: entry.slot, layoutEntry: entry });
	entries.sort((a, b) => a.slot - b.slot);
	if (entries.length === 0) {
		fsetMsg(player, "shopkeeper.delete.noitems");
		return folderSetUi(player, rootName, link, page);
	}

	const form = new ChestFormData("54").title({ translate: "shopkeeper.delete.title" });
	form.pattern(
		[
			"_________",
			"_________",
			"_________",
			"_________",
			"_________",
			"#########"
		],
		{ "#": { texture: "textures/blocks/glass_black", itemName: "", stackAmount: 1 } },
		{ "_": { texture: "textures/ui/color_plus", itemName: " ", stackAmount: 1 } }
	);
	for (let i = 0; i < entries.length; i++) {
		const { child, layoutEntry } = entries[i];
		const uiSlot = entries[i].slot;
		if (layoutEntry) {
			const lore = { rawtext: [] };
			for (const line of layoutEntry.lore || []) {
				if (lore.rawtext.length) lore.rawtext.push({ text: "\n" });
				lore.rawtext.push({ text: line });
			}
			if (lore.rawtext.length) lore.rawtext.push({ text: "\n" });
			lore.rawtext.push({ translate: "shopkeeper.delete.click" });
			form.button(uiSlot, layoutEntry.display_name || { translate: "shopkeeper.deco.default" }, lore,
				layoutEntry.texture || "minecraft:item_frame", 1, Number(layoutEntry.durability) || 0, !!layoutEntry.glint);
			continue;
		}
		if (!child) continue;
		const clickLore = { rawtext: [{ translate: "shopkeeper.delete.click" }] };
		if (child.type === "item") {
			const storageName = child.storage ?? rootName;
			const offset = child.storageOffset || 0;
			const item = Storage.get(player, storageName, offset);
			if (!item) {
				form.button(uiSlot, { translate: "shopkeeper.item.error" }, clickLore, "minecraft:barrier", 1);
				continue;
			}
			const lore = ctx.getDisplayLore(item, storageName, offset);
			if (lore.rawtext.length) lore.rawtext.push({ text: "\n" });
			lore.rawtext.push({ translate: "shopkeeper.delete.click" });
			form.button(uiSlot, ctx.getItemDisplayName(item), lore, item.typeId, item.amount ?? 1,
				ctx.getDisplayDurability(item), ctx.hasGlint(item));
			continue;
		}
		if (child.type === "deco") {
			const lore = { rawtext: [] };
			for (const line of child.lore || []) {
				if (lore.rawtext.length) lore.rawtext.push({ text: "\n" });
				lore.rawtext.push({ text: line });
			}
			if (lore.rawtext.length) lore.rawtext.push({ text: "\n" });
			lore.rawtext.push({ translate: "shopkeeper.delete.click" });
			form.button(uiSlot, child.display_name || { translate: "shopkeeper.deco.default" }, lore,
				child.texture || "minecraft:item_frame", 1, Number(child.durability) || 0, !!child.glint);
			continue;
		}
		const isSet = child.type === "folderSet";
		const subName = typeof child.sub_name === "string" ? child.sub_name.trim() : "";
		const lore = { rawtext: [] };
		if (subName) lore.rawtext.push({ text: subName }, { text: "\n" });
		lore.rawtext.push({ translate: "shopkeeper.delete.click" });
		form.button(uiSlot, child.display_name ?? child.namespace, lore,
			child.texture ?? (isSet ? "minecraft:ender_chest" : "minecraft:chest"), 1, 0, !!child.glint);
	}
	form.button(47, { translate: "shopkeeper.back" }, { rawtext: [{ translate: "shopkeeper.back.hint" }] }, "textures/ui/arrow_left", 1);

	mc.system.run(() => form.show(player).then(res => {
		if (res.canceled) return;
		if (res.selection === 47) return folderSetUi(player, rootName, link, page);
		if (res.selection < 0 || res.selection >= FSET_PAGE_SIZE) return;
		const entry = entries.find(item => item.slot === res.selection);
		if (entry?.layoutEntry) fsetRemoveLayoutEntry(player, rootName, link, page, entry.layoutEntry.entryId);
		else if (entry?.child) fsetDeleteChild(player, rootName, link, entry.child, page, () => fsetDeleteNodeUI(player, rootName, link, page));
	}).catch(e => log.err("ui", e, { action: "fsetDeleteNodeUI.show", rootName, link, page })));
}

/** ActionForm chọn [Xóa luôn | Lấy về túi] rồi gọi callback tương ứng. */
function fsetDeleteChild(player, rootName, link, child, page, onCancel = () => folderSetUi(player, rootName, link, page)) {
	const refs = collectSubtreeStorageRefs(child);
	const name = child.display_name ?? child.namespace;
	if (!fsetRefsReady(player, refs)) return onCancel();

	const doDelete = (returnItems) => {
		const root = ctx.loadTradeRoot(rootName);
		if (!root) return;
		const parent = ctx.getNode(root, link);
		if (!parent) return;
		const idx = childrenOf(parent).findIndex(c => c && c.namespace === child.namespace);
		if (idx === -1) return;

		if (returnItems && refs.length > 0) {
			ctx.returnRefsToPlayer(player, refs);
		}
		if (refs.length > 0) {
			ctx.clearStorageRefs(player, refs);
		}
		childrenOf(parent).splice(idx, 1);
		ctx.saveTradeRoot(rootName, root);
		fsetMsg(player, "shopkeeper.deleted", [name]);
		folderSetUi(player, rootName, link, page);
	};

	if (refs.length === 0) {
		doDelete(false);
		return;
	}

	ctx.deleteChoiceForm(player, {
		refs,
		bodyKey: "shopkeeper.folderset.delete.choice.node.body",
		bodyParams: [name, String(refs.length)],
		onConfirmed: () => doDelete(false),
		onReturn: () => doDelete(true),
		onCancel
	});
}

/** Tạo item trade tại slot chỉ định. */
function fsetCreateItemAtSlot(player, rootName, link, absSlot, page) {
	const root = ctx.loadTradeRoot(rootName);
	if (!root) return;
	const node = ctx.getNode(root, link);
	if (!node) return;
	// Chặn ghi đè: slot đã có con thì hỏi lại (đã bị gọi từ menu replace nên splice trước)
	const existing = findChildAtSlot(childrenOf(node), absSlot);
	if (existing) {
		const idx = childrenOf(node).findIndex(c => c && c.namespace === existing.namespace);
		if (idx !== -1) {
			// Đặt lại: không trả item cũ mà dọn hẳn (đã xác nhận từ menu "Đặt lại")
			const refs = collectSubtreeStorageRefs(existing);
			if (refs.length > 0 && !fsetRefsReady(player, refs)) return;
			if (refs.length > 0) ctx.clearStorageRefs(player, refs);
			childrenOf(node).splice(idx, 1);
			ctx.saveTradeRoot(rootName, root);
		}
	}

	ctx.selectItemFromInventory(player, null, (invIndex) => {
		if (invIndex === null || invIndex === undefined) {
			folderSetUi(player, rootName, link, page);
			return;
		}
		const inv = player.getComponent("minecraft:inventory")?.container;
		const item = inv ? inv.getItem(invIndex) : null;
		if (!item) { fsetMsg(player, "shopkeeper.slot.empty"); folderSetUi(player, rootName, link, page); return; }

		const curRoot = ctx.loadTradeRoot(rootName) || root;
		const curNode = ctx.getNode(curRoot, link) || node;
		const offset = ctx.getFreeOffset(curRoot, rootName);
		if (offset + 9 > STORAGE_MAX_SLOT) {
			fsetMsg(player, "shopkeeper.storage.full");
			folderSetUi(player, rootName, link, page);
			return;
		}
		const namespace = "trade_" + Date.now() + "_" + Math.floor(Math.random() * 10000);
		childrenOf(curNode).push({
			type: "item",
			namespace,
			tradeId: `t_${Date.now().toString(36)}_${Math.floor(Math.random() * 0x100000000).toString(36)}`,
			offerPolicyId: "default",
			slot: absSlot,
			display_name: ctx.getItemDisplayName(item),
			storage: rootName,
			storageOffset: offset
		});
		ctx.saveTradeRoot(rootName, curRoot);
		if (typeof ctx.storageWriteForUi === "function") {
			if (!ctx.storageWriteForUi(player, rootName, offset + 0, item.clone()).ok) return;
		} else if (!Storage.set(player, rootName, offset + 0, item.clone())) return;
		fsetMsg(player, "shopkeeper.trade.item.created");
		mc.system.run(() => folderSetUi(player, rootName, link, page));
	});
}

/** Tạo folder / folderSet tại slot chỉ định. */
function fsetCreateFolderAtSlot(player, rootName, link, absSlot, page, isSet) {
	const root = ctx.loadTradeRoot(rootName);
	if (!root) return;
	const node = ctx.getNode(root, link);
	if (!node) return;

	// Đặt lại: dọn con cũ trước (đã xác nhận từ menu)
	const existing = findChildAtSlot(childrenOf(node), absSlot);
	if (existing) {
		const idx = childrenOf(node).findIndex(c => c && c.namespace === existing.namespace);
		if (idx !== -1) {
			const refs = collectSubtreeStorageRefs(existing);
			if (refs.length > 0 && !fsetRefsReady(player, refs)) return;
			if (refs.length > 0) ctx.clearStorageRefs(player, refs);
			childrenOf(node).splice(idx, 1);
			ctx.saveTradeRoot(rootName, root);
		}
	}

	const defName = isSet ? "Thư mục Set" : "Thư mục";
	const defTex = isSet ? "minecraft:ender_chest" : "minecraft:chest";
	new ModalFormData()
		.title({ translate: isSet ? "shopkeeper.folderset.create.folderset.title" : "shopkeeper.folderset.create.folder.title" })
		.textField({ translate: "shopkeeper.folder.create.name.label" }, "", { defaultValue: defName })
		.textField({ translate: "shopkeeper.folder.create.subname.label" }, "", { defaultValue: "" })
		.textField({ translate: "shopkeeper.folder.create.texture.label" }, "", { defaultValue: defTex })
		.toggle({ translate: "shopkeeper.folder.create.glint.label" }, { defaultValue: false })
		.show(player)
		.then(res => {
			if (res.canceled) { folderSetUi(player, rootName, link, page); return; }
			const curRoot = ctx.loadTradeRoot(rootName);
			if (!curRoot) return;
			const curNode = ctx.getNode(curRoot, link);
			if (!curNode) return;
			const namespace = nextChildNamespace(childrenOf(curNode), isSet ? "fset" : "cat");
			childrenOf(curNode).push({
				namespace,
				type: isSet ? "folderSet" : "category",
				slot: absSlot,
				display_name: String(res.formValues[0] ?? defName),
				sub_name: String(res.formValues[1] ?? ""),
				texture: String(res.formValues[2] ?? defTex),
				glint: !!res.formValues[3],
				children: []
			});
			ctx.saveTradeRoot(rootName, curRoot);
			fsetMsg(player, "shopkeeper.folder.created");
			folderSetUi(player, rootName, link, page);
		})
		.catch(e => log.err("ui", e, { action: "fsetCreateFolderAtSlot.show", rootName, link }));
}

// ─────────────────────────────────────────────────────────────────────────────
// Chỉnh sửa thuộc tính
// ─────────────────────────────────────────────────────────────────────────────

/** Thuộc tính của chính node folderSet (nút 48 hàng cuối). */
export function folderSetPropertiesUi(player, rootName, link) {
	const root = ctx.loadTradeRoot(rootName);
	if (!root) return;
	const node = ctx.getNode(root, link);
	if (!node) return;
	new ModalFormData()
		.title({ translate: "shopkeeper.folder.properties.title" })
		.textField({ translate: "shopkeeper.folder.properties.name.label" }, "", { defaultValue: node.display_name ?? "" })
		.textField({ translate: "shopkeeper.folder.properties.subname.label" }, "", { defaultValue: node.sub_name ?? "" })
		.textField({ translate: "shopkeeper.folder.properties.texture.label" }, "", { defaultValue: node.texture ?? "minecraft:ender_chest" })
		.toggle({ translate: "shopkeeper.folder.properties.glint.label" }, { defaultValue: !!node.glint })
		.show(player)
		.then(res => {
			if (res.canceled) { folderSetUi(player, rootName, link, 0); return; }
			const curRoot = ctx.loadTradeRoot(rootName);
			const curNode = curRoot ? ctx.getNode(curRoot, link) : null;
			if (!curNode) return;
			curNode.display_name = String(res.formValues[0] ?? "").trim() || curNode.display_name;
			curNode.sub_name = String(res.formValues[1] ?? "").trim();
			curNode.texture = String(res.formValues[2] ?? "").trim() || "minecraft:ender_chest";
			curNode.glint = !!res.formValues[3];
			ctx.saveTradeRoot(rootName, curRoot);
			fsetMsg(player, "shopkeeper.folder.properties.updated");
			folderSetUi(player, rootName, link, 0);
		})
		.catch(e => log.err("ui", e, { action: "folderSetPropertiesUi.show", rootName, link }));
}

/** Thuộc tính của 1 con folder/folderSet trong slot. */
function fsetChildPropsUi(player, rootName, link, child, page) {
	new ModalFormData()
		.title({ translate: "shopkeeper.folder.properties.title" })
		.textField({ translate: "shopkeeper.folder.properties.name.label" }, "", { defaultValue: child.display_name ?? "" })
		.textField({ translate: "shopkeeper.folder.properties.subname.label" }, "", { defaultValue: child.sub_name ?? "" })
		.textField({ translate: "shopkeeper.folder.properties.texture.label" }, "", { defaultValue: child.texture ?? (child.type === "folderSet" ? "minecraft:ender_chest" : "minecraft:chest") })
		.toggle({ translate: "shopkeeper.folder.properties.glint.label" }, { defaultValue: !!child.glint })
		.show(player)
		.then(res => {
			if (res.canceled) { folderSetUi(player, rootName, link, page); return; }
			const curRoot = ctx.loadTradeRoot(rootName);
			const curNode = curRoot ? ctx.getNode(curRoot, link) : null;
			if (!curNode) return;
			const target = childrenOf(curNode).find(c => c && c.namespace === child.namespace);
			if (!target) return;
			target.display_name = String(res.formValues[0] ?? "").trim() || target.display_name;
			target.sub_name = String(res.formValues[1] ?? "").trim();
			target.texture = String(res.formValues[2] ?? "").trim() || target.texture;
			target.glint = !!res.formValues[3];
			ctx.saveTradeRoot(rootName, curRoot);
			fsetMsg(player, "shopkeeper.folder.properties.updated");
			folderSetUi(player, rootName, link, page);
		})
		.catch(e => log.err("ui", e, { action: "fsetChildPropsUi.show", rootName, link }));
}

// ─────────────────────────────────────────────────────────────────────────────
// Nút trang trí (ModalForm động: lore / command thêm-xóa dòng)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Form tạo/sửa nút trang trí.
 * `existing` = node deco hiện có (khi sửa); `opts.replaceNamespace` = thay thế node cũ.
 * `opts.loreCount` / `opts.cmdCount` = số ô động đang mở (dùng khi toggle thêm dòng).
 */
export function fsetDecoForm(player, rootName, link, absSlot, page, existing, opts = {}) {
	const loreCount = Math.max(0, Math.min(DECO_LORE_MAX, opts.loreCount ?? (Array.isArray(existing?.lore) ? existing.lore.length : 0)));
	const cmdCount = Math.max(0, Math.min(DECO_CMD_MAX, opts.cmdCount ?? (Array.isArray(existing?.commands) ? existing.commands.length : 0)));
	const isEdit = !!(existing || opts.replaceNamespace);
	const draft = opts.draft || existing || {};

	const form = new ModalFormData().title({
		translate: isEdit ? "shopkeeper.deco.edit.title" : "shopkeeper.deco.create.title"
	});

	form.textField({ translate: "shopkeeper.deco.name.label" }, "", { defaultValue: draft.display_name ?? "" });
	form.textField({ translate: "shopkeeper.deco.texture.label" }, "", { defaultValue: draft.texture ?? "minecraft:item_frame" });
	form.toggle({ translate: "shopkeeper.deco.glint.label" }, { defaultValue: !!draft.glint });
	form.slider({ translate: "shopkeeper.deco.durability.label" }, 0, 100, { defaultValue: Number(draft.durability) || 0 });

	for (let i = 0; i < loreCount; i++) {
		form.textField({ translate: "shopkeeper.deco.lore.index", with: [String(i + 1)] }, "", { defaultValue: (draft.lore && draft.lore[i]) ?? "" });
	}
	form.toggle({ translate: "shopkeeper.deco.lore.add" }, { defaultValue: false });
	if (loreCount >= 1) {
		form.toggle({ translate: "shopkeeper.deco.lore.remove" }, { defaultValue: false });
	}

	for (let i = 0; i < cmdCount; i++) {
		form.textField({ translate: "shopkeeper.deco.command.index", with: [String(i + 1)] }, "", { defaultValue: (draft.commands ?? draft.cmds)?.[i] ?? "" });
	}
	form.toggle({ translate: "shopkeeper.deco.cmd.add" }, { defaultValue: false });
	if (cmdCount >= 1) {
		form.toggle({ translate: "shopkeeper.deco.cmd.remove" }, { defaultValue: false });
	}

	form.show(player).then(res => {
		if (res.canceled) { folderSetUi(player, rootName, link, page); return; }
		const parsed = parseDecoFormValues(loreCount, cmdCount, res.formValues);

		if (parsed.action === "lore-add") {
			fsetDecoForm(player, rootName, link, absSlot, page, existing, {
				...opts, loreCount: loreCount + 1, cmdCount, draft: parsed
			});
			return;
		}
		if (parsed.action === "lore-remove") {
			parsed.lore.pop();
			fsetDecoForm(player, rootName, link, absSlot, page, existing, {
				...opts, loreCount: loreCount - 1, cmdCount, draft: parsed
			});
			return;
		}
		if (parsed.action === "cmd-add") {
			fsetDecoForm(player, rootName, link, absSlot, page, existing, {
				...opts, loreCount, cmdCount: cmdCount + 1, draft: parsed
			});
			return;
		}
		if (parsed.action === "cmd-remove") {
			parsed.cmds.pop();
			fsetDecoForm(player, rootName, link, absSlot, page, existing, {
				...opts, loreCount, cmdCount: cmdCount - 1, draft: parsed
			});
			return;
		}

		if (typeof opts.onSave === "function") opts.onSave(parsed);
		else fsetSaveDeco(player, rootName, link, absSlot, page, parsed, opts.replaceNamespace ?? null);
	}).catch(e => log.err("ui", e, { action: "fsetDecoForm.show", rootName, link, absSlot }));
}

/** Lưu node deco (tạo mới hoặc thay thế). */
function fsetSaveDeco(player, rootName, link, absSlot, page, parsed, replaceNamespace) {
	const root = ctx.loadTradeRoot(rootName);
	if (!root) return;
	const node = ctx.getNode(root, link);
	if (!node) return;
	const children = childrenOf(node);

	// Bỏ node cũ bị thay thế (giữ nguyên loại: deco→deco không cần, nhưng "Đặt lại" deco thì cần)
	if (replaceNamespace) {
		const idx = children.findIndex(c => c && c.namespace === replaceNamespace);
		if (idx !== -1) {
			const old = children[idx];
			if (old && old.type !== "deco") {
				const refs = collectSubtreeStorageRefs(old);
				if (refs.length > 0 && !fsetRefsReady(player, refs)) return;
				if (refs.length > 0) ctx.clearStorageRefs(player, refs);
			}
			children.splice(idx, 1);
		}
	}

	// Slot đang bị con khác chiếm (ngoài replaceNamespace) → dọn luôn
	const occupant = findChildAtSlot(children, absSlot);
	if (occupant) {
		const idx = children.findIndex(c => c && c.namespace === occupant.namespace);
		if (idx !== -1) {
			const refs = collectSubtreeStorageRefs(occupant);
			if (refs.length > 0 && !fsetRefsReady(player, refs)) return;
			if (refs.length > 0) ctx.clearStorageRefs(player, refs);
			children.splice(idx, 1);
		}
	}

	children.push({
		namespace: nextChildNamespace(children, "deco"),
		type: "deco",
		slot: absSlot,
		display_name: parsed.name.trim(),
		texture: parsed.texture || "minecraft:item_frame",
		glint: parsed.glint,
		durability: parsed.durability,
		lore: parsed.lore.map(l => l.trim()).filter(l => l.length > 0),
		commands: parsed.cmds.map(c => c.trim()).filter(c => c.length > 0)
	});
	ctx.saveTradeRoot(rootName, root);
	fsetMsg(player, "shopkeeper.deco.saved");
	folderSetUi(player, rootName, link, page);
}

/**
 * Chạy command của nút trang trí BẰNG người ấn (Q3).
 * Mọi command chạy với quyền của người ấn — không nâng quyền.
 */
export function fsetRunDecoCommands(player, deco) {
	const cmds = Array.isArray(deco && deco.commands) ? deco.commands.filter(c => c && c.trim().length) : [];
	if (cmds.length === 0) {
		fsetMsg(player, "shopkeeper.deco.nocommand");
		return;
	}
	for (const raw of cmds) {
		let cmd = String(raw).trim();
		if (cmd.startsWith("/")) cmd = cmd.substring(1);
		if (!cmd) continue;
		try {
			player.runCommand(cmd);
		} catch (e) {
			log.w("flow", "deco command failed", { player: player.name, cmd });
		}
	}
}
