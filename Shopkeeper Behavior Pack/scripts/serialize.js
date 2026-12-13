/**
 * Module serialize dùng chung cho toàn addon.
 *
 * Trước đây logic này bị lặp ở 3 nơi (shulker.js::serializePreviewItem,
 * storage.js::_serializeBundleContents/_plainEnchantments, và các chỗ đọc
 * display data trong main.js). Gộp về một chỗ để:
 *  - mọi nơi cho ra CÙNG một shape dữ liệu (tránh bug lệch field),
 *  - chỉ cần sửa một lần khi Bedrock đổi API item.
 *
 * Shape chuẩn của một "plain item record":
 *   { typeId, amount, nameTag, localizationKey, lore, enchantments, damage,
 *     contents? }   // contents chỉ có ở bundle
 */

/** Độ sâu tối đa khi serialize bundle lồng nhau. */
export const MAX_PREVIEW_DEPTH = 3;

/** Lấy danh sách enchantment ở dạng plain {id, level}. */
export function plainEnchantments(item) {
	if (!item) return [];
	try {
		const comp = item.getComponent ? item.getComponent("minecraft:enchantable") : null;
		if (comp && typeof comp.getEnchantments === "function") {
			const list = comp.getEnchantments() || [];
			return list.map(e => ({
				id: (e && e.type && e.type.id) ? e.type.id : (e && e.id ? e.id : "unknown"),
				level: (e && e.level != null) ? e.level : 1,
			}));
		}
	} catch (_) {}
	return [];
}

/** Lấy lore an toàn (API hoặc plain data). */
export function plainLore(item) {
	if (!item) return [];
	try {
		if (typeof item.getLore === "function") return item.getLore() || [];
	} catch (_) {}
	return item.lore || [];
}

/** Lấy damage an toàn. */
export function plainDamage(item) {
	if (!item) return 0;
	try {
		const dur = item.getComponent ? item.getComponent("minecraft:durability") : null;
		if (dur) return dur.damage || 0;
	} catch (_) {}
	return item.damage || 0;
}

/** Kiểm tra typeId có phải bundle không. */
export function isBundle(item) {
	return !!(item && typeof item.typeId === "string" && item.typeId.includes("bundle"));
}

/** Kiểm tra typeId có phải shulker box không. */
export function isShulker(item) {
	return !!(item && typeof item.typeId === "string" && item.typeId.includes("shulker_box"));
}

/**
 * Serialize nội dung container của một item (bundle HOẶC shulker box) thành
 * mảng plain record. Cả bundle và shulker đều expose nội dung qua component
 * "minecraft:inventory", nên dùng chung 1 helper để không lệch field.
 *
 * Giữ tên export `serializeBundleContents` để tương thích với caller cũ.
 */
export function serializeBundleContents(item, depth = 0) {
	const out = [];
	if (!item || depth >= MAX_PREVIEW_DEPTH) return out;
	try {
		const invComp = item.getComponent ? item.getComponent("minecraft:inventory") : null;
		const container = invComp?.container;
		if (!container) return out;
		for (let i = 0; i < container.size; i++) {
			const child = container.getItem(i);
			if (!child) continue;
			out.push(serializeItem(child, depth + 1));
		}
	} catch (_) {
		// Container lỗi -> coi như rỗng, không làm hỏng luồng gọi.
	}
	return out;
}

/** Alias rõ nghĩa hơn cho caller mới. */
export const serializeContainerContents = serializeBundleContents;

/**
 * Lấy localizationKey AN TOÀN.
 *
 * ItemStack.localizationKey là API thật (có trong index.d.ts) nhưng được đánh
 * dấu `@throws EngineError` — với một số item (item của addon khác chưa có
 * lang entry, hoặc trong một số ngữ cảnh) truy cập sẽ throw. Code cũ đọc trực
 * tiếp `item.localizationKey` không bọc try/catch nên:
 *   - nếu throw  -> hàm serializeItem() ném ra ngoài, caller nuốt lỗi, record
 *     bị mất / rơi về fallback;
 *   - nếu không throw nhưng trả "" -> `!= null` vẫn đúng nên lưu chuỗi rỗng.
 * Cả hai đều dẫn tới UI hiển thị typeId thô ("item.red_bundle").
 *
 * Trả về null (không phải "") khi không lấy được, để getItemDisplayName() biết
 * là "không có key" thay vì "có key rỗng".
 */
export function plainLocalizationKey(item) {
	if (!item) return null;
	try {
		if (typeof item.localizationKey === "string" && item.localizationKey.length > 0) {
			return item.localizationKey;
		}
	} catch (_) {
		// @throws EngineError -> coi như không có key
	}
	// Fallback: ItemType.localizationKey (cùng giá trị, đường truy cập khác).
	try {
		const t = item.type;
		if (t && typeof t.localizationKey === "string" && t.localizationKey.length > 0) {
			return t.localizationKey;
		}
	} catch (_) {}
	return null;
}

/**
 * Serialize một ItemStack (hoặc plain record) thành plain record chuẩn.
 * Tự động đệ quy cho bundle lồng nhau (giới hạn MAX_PREVIEW_DEPTH).
 */
export function serializeItem(item, depth = 0) {
	if (!item) return null;
	const result = {
		typeId: item.typeId || "unknown",
		amount: item.amount || 1,
		nameTag: (item.nameTag != null) ? item.nameTag : null,
		// Đọc an toàn: property này có thể throw EngineError (xem plainLocalizationKey).
		localizationKey: plainLocalizationKey(item),
		lore: plainLore(item),
		enchantments: plainEnchantments(item),
		damage: plainDamage(item),
	};
	// Bundle VÀ shulker box đều có nội dung container cần serialize. Trước đây
	// chỉ xử lý bundle, nên shulker lồng nhau mất `contents` trong display record
	// (ItemStack thật trong entity vẫn đúng — chỉ UI/preview bị thiếu).
	if (isBundle(item) || isShulker(item)) {
		result.contents = serializeBundleContents(item, depth);
	}
	return result;
}
