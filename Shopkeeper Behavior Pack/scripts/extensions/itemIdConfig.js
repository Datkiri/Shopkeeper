/**
 * Item ID Configuration & Management System
 *
 * Chest UI render icon trong Action Form bằng số `itemID * 65536 + aux`.
 * Phần nguyên là numeric texture ID của item, phần dư là data/aux value.
 *
 * Cơ chế dịch ID (đối chiếu issue Herobrine643928/Chest-UI #53/#55 và tool
 * world-class-engineers/mcbe-texture-debug):
 *   - Custom item do add-on thêm được chèn VÀO danh sách texture ID, bắt đầu
 *     từ ngưỡng CUSTOM_ITEM_INSERT_THRESHOLD (Bedrock 1.26.x = 850, trước đây 256).
 *   - Mọi vanilla item có ID >= ngưỡng bị đẩy lên đúng bằng số custom item.
 *   - Block dùng ID âm (ổn định), KHÔNG bị dịch => không được cộng offset.
 *   - Script API không có hàm đọc numeric ID runtime => ước lượng bằng số
 *     custom item detect được, cho phép override thủ công qua Dynamic Property.
 */

import { world } from "@minecraft/server";
import { log } from "../logger.js";

/** Bedrock 1.26.x chèn custom item từ ID 850 (trước đây là 256). */
export const CUSTOM_ITEM_INSERT_THRESHOLD = 850;

/** DP cho phép admin override số custom item nếu auto-detect sai. */
export const CUSTOM_OFFSET_DP = "db:chestui-custom-item-offset";

/**
 * Tracking thủ công (giữ lại để tương thích, ưu tiên thấp nhất).
 * Format: { version: { count: number of custom items } }
 */
export const CUSTOM_ITEM_OFFSET = {
	v1: {
		count: 0, // <-- Cập nhật khi thêm custom item (nếu không dùng auto-detect)
		timestamp: Date.now(),
		description: 'Initial version without custom items',
	},
};

/**
 * Đọc override từ Dynamic Property. Trả null nếu chưa đặt / không hợp lệ.
 * @returns {number|null}
 */
export function getManualOffsetOverride() {
	try {
		const raw = world.getDynamicProperty(CUSTOM_OFFSET_DP);
		if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
		if (typeof raw === "string" && raw.trim() !== "") {
			const n = Number(raw);
			if (Number.isFinite(n) && n >= 0) return Math.floor(n);
		}
	} catch (_) { /* DP chưa sẵn sàng */ }
	return null;
}

/**
 * Ghi override số custom item.
 * @param {number} count
 * @returns {boolean}
 */
export function setManualOffsetOverride(count) {
	if (!Number.isFinite(count) || count < 0) return false;
	try {
		world.setDynamicProperty(CUSTOM_OFFSET_DP, Math.floor(count));
		return true;
	} catch (e) {
		log.err("flow", e, { action: "setManualOffsetOverride" });
		return false;
	}
}

/** Xóa override, quay lại auto-detect. */
export function clearManualOffsetOverride() {
	try { world.setDynamicProperty(CUSTOM_OFFSET_DP, undefined); return true; }
	catch (_) { return false; }
}

/**
 * Tổng offset từ mọi nguồn.
 * Ưu tiên: DP override (admin) > config tĩnh > auto-detect (runtime).
 * @param {number} [detectedCount]
 * @returns {number}
 */
export function getTotalCustomItemOffset(detectedCount = 0) {
	const override = getManualOffsetOverride();
	if (override !== null) return override;
	const configured = Object.values(CUSTOM_ITEM_OFFSET).reduce((sum, v) => sum + (v.count || 0), 0);
	if (configured > 0) return configured;
	return Math.max(0, Math.floor(detectedCount || 0));
}

/** Alias giữ tương thích với caller cũ. */
export function getTotalCustomItemOffsetLegacy() {
	return getTotalCustomItemOffset(0);
}

/**
 * Áp offset đúng cho numeric ID.
 *   ID < 0                        -> giữ nguyên (block, ổn định)
 *   0 <= ID < 850                 -> giữ nguyên (vanilla item cũ)
 *   ID >= 850                     -> + offset (vùng bị custom item đẩy)
 * @param {number|undefined} ID
 * @param {number} [detectedCount]
 * @returns {number|undefined}
 */
export function calculateSafeItemID(ID, detectedCount = 0) {
	if (ID === undefined || !Number.isFinite(ID)) return undefined;
	if (ID < CUSTOM_ITEM_INSERT_THRESHOLD) return ID;
	return ID + getTotalCustomItemOffset(detectedCount);
}

/**
 * Final texture ID cho form button: itemID*65536 + aux + cờ enchant.
 * @param {number|undefined} ID
 * @param {number} [detectedCount]
 * @param {boolean} [enchanted]
 */
export function calculateFinalTextureID(ID, detectedCount = 0, enchanted = false) {
	const safeID = calculateSafeItemID(ID, detectedCount);
	if (safeID === undefined) return undefined;
	return (safeID * 65536) + (enchanted ? 32768 : 0);
}

/** Log trạng thái offset (debug). */
export function logOffsetState(detectedCount = 0) {
	const override = getManualOffsetOverride();
	const total = getTotalCustomItemOffset(detectedCount);
	const source = override !== null ? 'dp-override'
		: (Object.values(CUSTOM_ITEM_OFFSET).some(v => v.count > 0) ? 'static-config' : 'runtime-detect');
	log.i('flow', 'itemIdConfig offset', {
		totalOffset: total, source, detectedCount, threshold: CUSTOM_ITEM_INSERT_THRESHOLD,
		history: CUSTOM_ITEM_OFFSET,
	});
	return total;
}

/*
 * HƯỚNG DẪN:
 * 1. Mặc định addon tự đếm custom item lúc runtime và cộng offset cho ID >= 850.
 * 2. Nếu world có add-on khác làm detect sai (item ẩn/khóa creative), admin đặt
 *    thủ công: /scriptevent ecraft:custom_item_offset <tong_so_custom_item>
 *    (0 = xóa override, quay lại auto-detect).
 * 3. Script API không đọc được numeric texture ID runtime — nếu icon vẫn lệch,
 *    dùng add-on Texture Debug để tra cứu ID thực trong world cụ thể rồi cập
 *    nhật typeIds.js cho đúng bản.
 */
