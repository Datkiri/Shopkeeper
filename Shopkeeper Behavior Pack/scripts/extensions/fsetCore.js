/**
 * fsetCore.js — Pure helpers cho tính năng "Thư mục Set" (Folder Set).
 *
 * Module KHÔNG import bất kỳ module Minecraft nào để test độc lập bằng Node
 * (tests/fset-core.test.cjs). main.js import từ đây.
 *
 * Mô hình dữ liệu Folder Set:
 *  - Root shop: { namespace:"root", shop_type:"folderSet", children:[...] }
 *  - Node container: { type:"folderSet", children:[...] }
 *  - Con của 1 folder set mang thuộc tính `slot` (0..FSET_MAX_PAGES*45-1),
 *    loại: "item" (trade) | "category" (folder) | "folderSet" | "deco".
 *  - Khác folder thường (con theo thứ tự mảng), folder set định vị theo slot
 *    tuyệt đối: page = floor(slot / 45), vị trí trong UI = slot % 45.
 */

export const FSET_PAGE_SIZE = 45;   // 5 hàng đầu của chest 54 slot
export const FSET_MAX_PAGES = 10;   // tối đa 450 slot set
export const DECO_LORE_MAX = 15;    // giới hạn số dòng lore của nút trang trí
export const DECO_CMD_MAX = 10;    // giới hạn số command của nút trang trí

/**
 * Tổng slot storage mà shop hỗ trợ: 10 box x 255 slot.
 * Storage.getAll/getDisplayData chỉ đọc box 1..10 (MAX_BOX=10 trong storage.js)
 * nên offset + 9 > 2549 nghĩa là item sẽ rơi vào box 11+ — KHÔNG bao giờ đọc lại được.
 * getFreeOffset() cũ không có guard này → bug tiềm ẩn mất item.
 */
export const STORAGE_MAX_SLOT = 2549;

/** Slot tuyệt đối → số trang (0-based). Sai số/âm → 0. */
export function fsetSlotToPage(absSlot) {
	const n = Number(absSlot);
	if (!Number.isFinite(n) || n < 0) return 0;
	return Math.floor(n / FSET_PAGE_SIZE);
}

/** Resolve a live layout and page-local detached/hidden entries for one page. */
export function composeDecoPage(layoutData, pageState) {
	const hidden = new Set(Array.isArray(pageState?.hiddenEntryIds) ? pageState.hiddenEntryIds : []);
	const detached = pageState?.detached && typeof pageState.detached === "object" ? pageState.detached : {};
	const result = [];
	const seen = new Set();
	for (const entry of Array.isArray(layoutData?.decorations) ? layoutData.decorations : []) {
		if (!entry || hidden.has(entry.entryId)) continue;
		const local = detached[entry.entryId];
		result.push({ ...entry, ...(local || {}), entryId: entry.entryId, isPageLayout: true, isDetached: !!local });
		seen.add(entry.entryId);
	}
	for (const [entryId, local] of Object.entries(detached)) {
		if (!seen.has(entryId) && local && !hidden.has(entryId)) result.push({ ...local, entryId, isPageLayout: true, isDetached: true });
	}
	return result.filter(entry => Number.isInteger(entry.slot) && entry.slot >= 0 && entry.slot < FSET_PAGE_SIZE);
}

/** Trang → khoảng slot tuyệt đối [{start..end}] của trang đó. */
export function fsetPageSlotRange(page) {
	const p = (Number.isFinite(page) && page > 0) ? Math.floor(page) : 0;
	const start = p * FSET_PAGE_SIZE;
	return { page: p, start, end: start + FSET_PAGE_SIZE - 1 };
}

/**
 * Node có phải container "Thư mục Set"?
 * True với: node type folderSet (lồng trong shop) hoặc root shop có
 * shop_type === "folderSet" (root không có field `type`).
 */
export function fsetIsSetNode(node) {
	if (!node) return false;
	if (node.type === "folderSet") return true;
	return node.namespace === "root" && node.shop_type === "folderSet";
}

function fsetPageHasContent(children, page) {
	const { start, end } = fsetPageSlotRange(page);
	return (children || []).some(
		(c) => c && typeof c.slot === "number" && c.slot >= start && c.slot <= end
	);
}

/**
 * Trang kế tiếp (p >= page+1) GẦN NHẤT có ít nhất 1 nút đã set; -1 nếu không có.
 * Người chơi chỉ được chuyển đến trang có nội dung (Q1); admin thì tự do.
 */
export function fsetNextContentPage(children, page) {
	const from = (Number.isFinite(page) ? page : 0) + 1;
	for (let p = from; p < FSET_MAX_PAGES; p++) {
		if (fsetPageHasContent(children, p)) return p;
	}
	return -1;
}

/** Trang trước đó (p <= page-1) gần nhất có nội dung; -1 nếu không có. */
export function fsetPrevContentPage(children, page) {
	const from = (Number.isFinite(page) ? page : 0) - 1;
	for (let p = from; p >= 0; p--) {
		if (fsetPageHasContent(children, p)) return p;
	}
	return -1;
}

/**
 * Thu thập mọi storage ref {storage, offset} của các node item trong subtree.
 * Dùng khi xóa/đặt lại 1 folder/folder set: cần biết subtree chứa bao nhiêu
 * item để hỏi admin "Xóa luôn | Lấy về túi" (Q4) và dọn/trao đúng số slot.
 *
 * @param {object} node node bất kỳ trong trade tree
 * @param {Array} out accumulator (không bắt buộc)
 * @returns {Array<{storage:string, offset:number}>}
 */
export function collectSubtreeStorageRefs(node, out = []) {
	if (!node) return out;
	if (
		node.type === "item" &&
		typeof node.storage === "string" &&
		typeof node.storageOffset === "number"
	) {
		out.push({ storage: node.storage, offset: node.storageOffset });
	}
	if (Array.isArray(node.children)) {
		for (const c of node.children) collectSubtreeStorageRefs(c, out);
	}
	return out;
}

/**
 * Namespace con kế tiếp dạng prefix_N ("cat_1", "fset_2", "deco_3"...).
 * Quét max N hiện có trong danh sách con của CÙNG node cha rồi +1 —
 * đảm bảo namespace duy nhất trong phạm vi cha (getNode match theo namespace).
 */
export function nextChildNamespace(children, prefix) {
	let maxId = 0;
	const re = new RegExp("^" + prefix + "_(\\d+)$");
	for (const c of children || []) {
		if (!c || typeof c.namespace !== "string") continue;
		const m = c.namespace.match(re);
		if (!m) continue;
		const id = Number(m[1]);
		if (Number.isFinite(id) && id > maxId) maxId = id;
	}
	return prefix + "_" + (maxId + 1);
}

/**
 * Slot trống đầu tiên cho con của một container folderSet.
 * Quét các `slot` đã dùng rồi trả về số nguyên nhỏ nhất còn trống; -1 nếu đầy.
 */
export function nextFreeSlot(children, maxSlots = FSET_MAX_PAGES * FSET_PAGE_SIZE) {
	const used = new Set();
	for (const c of children || []) if (c && Number.isInteger(c.slot)) used.add(c.slot);
	for (let i = 0; i < maxSlots; i++) if (!used.has(i)) return i;
	return -1;
}

/**
 * Parse formValues của decorationForm theo đúng layout đã build:
 *
 * Thứ tự field (index tăng dần):
 *   [0] name (text)   [1] texture (text)   [2] glint (toggle)
 *   [3] durability (slider 0..100)
 *   [4 .. 4+L-1] lore line 1..L (text)
 *   [4+L] loreAdd (toggle)
	 *   [4+L+1] loreRemove (toggle, CHỈ có khi L >= 1)
 *   [.. + M-1] command 1..M (text)
 *   [.. +1] cmdAdd (toggle)
	 *   [.. +1] cmdRemove (toggle, CHỈ có khi M >= 1)
 *
 * Toggle thêm/xóa được xử lý theo ưu tiên:
 *   lore-add > lore-remove > cmd-add > cmd-remove > submit.
 * Thêm ở mức đã đạt cap (DECO_LORE_MAX / DECO_CMD_MAX) bị coi như submit
 * để không tạo form vượt quá số field hợp lý.
 *
 * @returns {{ name:string, texture:string, glint:boolean, durability:number,
 *             lore:string[], cmds:string[], action:string }}
 *   action ∈ "submit" | "lore-add" | "lore-remove" | "cmd-add" | "cmd-remove"
 */
export function parseDecoFormValues(loreCount, cmdCount, formValues) {
	const v = Array.isArray(formValues) ? formValues : [];
	let idx = 0;

	const name = String(v[idx++] ?? "");
	const texture = String(v[idx++] ?? "").trim();
	const glint = !!v[idx++];
	let durability = Number(v[idx++]);
	if (!Number.isFinite(durability) || durability < 0) durability = 0;

	const lore = [];
	for (let i = 0; i < loreCount; i++) lore.push(String(v[idx++] ?? ""));
	const loreAdd = !!v[idx++];
	let loreRemove = false;
	if (loreCount >= 1) loreRemove = !!v[idx++];

	const cmds = [];
	for (let i = 0; i < cmdCount; i++) cmds.push(String(v[idx++] ?? "").trim());
	const cmdAdd = !!v[idx++];
	let cmdRemove = false;
	if (cmdCount >= 1) cmdRemove = !!v[idx++];

	let action = "submit";
	if (loreAdd && loreCount < DECO_LORE_MAX) action = "lore-add";
	else if (loreRemove && loreCount >= 1) action = "lore-remove";
	else if (cmdAdd && cmdCount < DECO_CMD_MAX) action = "cmd-add";
	else if (cmdRemove && cmdCount >= 1) action = "cmd-remove";

	return { name, texture, glint, durability, lore, cmds, action };
}
