import * as mc from "@minecraft/server";

/**
 * Kho lưu cây trade (trade:<name>) với khả năng tự động phân đoạn khi vượt
 * ngưỡng DP của Bedrock (32,767 byte). Trước đây mỗi shop là MỘT DP đơn;
 * shop lớn có thể vượt ngưỡng và mất toàn bộ cây khi ghi.
 *
 * Thiết kế (giống storage.js::_writeStoredDpByKey, đã chạy ổn định):
 *  - Key chính `trade:<name>`:
 *      + shop nhỏ  → JSON đầy đủ (legacy, tương thích 100% world cũ).
 *      + shop lớn  → header { v: 4, generation, parts, length }.
 *  - Phần nội dung nằm ở `trade-part:<encoded name>:<generation>:<i>`.
 *    Prefix `trade-part:` KHÔNG khớp `startsWith("trade:")`, nên mọi chỗ
 *    quét danh sách shop (getAllShops, getAllActiveStorageNames,
 *    policyStore.deletePolicy) vẫn chỉ thấy 1 key = 1 shop.
 *  - Ghi parts MỚI trước → publish header → dọn parts CŨ. Nếu ghi giữa chừng
 *    lỗi, header cũ (và parts cũ) vẫn nguyên → không mất shop.
 *  - Đọc: nếu key chính là header v:4 thì ghép parts, kiểm tra length rồi
 *    trả chuỗi JSON; nếu không thì trả nguyên chuỗi legacy.
 *
 * Không cần cờ migration: shop cũ đọc được nguyên dạng; lần ghi tiếp theo
 * nếu đủ lớn sẽ tự phân đoạn. Dữ liệu cũ không bị sửa vô cớ.
 */

export const TRADE_KEY_PREFIX = "trade:";
export const TRADE_PART_PREFIX = "trade-part:";
const HEADER_VERSION = 4;
// 8,000 UTF-16 units — dưới ngưỡng 32,767 byte của Bedrock ngay cả với
// ký tự đa byte, và cắt ở ranh giới surrogate pair để JSON luôn hợp lệ.
const DP_CHUNK_CHARS = 8000;

export function createTradeStore(world = mc.world) {
	let generationCounter = 0;

	function keyOf(name) { return TRADE_KEY_PREFIX + name; }
	function partPrefixOf(name, generation) {
		return TRADE_PART_PREFIX + encodeURIComponent(name) + ":" + generation + ":";
	}

	function parseHeader(raw) {
		if (typeof raw !== "string" || raw.length === 0) return null;
		let header;
		try { header = JSON.parse(raw); } catch (_) { return null; }
		if (!header || header.v !== HEADER_VERSION) return null;
		if (!Number.isInteger(header.parts) || header.parts <= 0) return null;
		if (typeof header.generation !== "string" || !Number.isInteger(header.length)) return null;
		return header;
	}

	/** Đọc chuỗi JSON thô của 1 shop. Trả null nếu shop không tồn tại. */
	function readRaw(name) {
		let raw;
		try { raw = world.getDynamicProperty(keyOf(name)); }
		catch (_) { return null; }
		if (typeof raw !== "string" || raw.length === 0) return null;
		const header = parseHeader(raw);
		if (!header) return raw; // legacy: chính là JSON đầy đủ

		const prefix = partPrefixOf(name, header.generation);
		const parts = [];
		for (let i = 0; i < header.parts; i++) {
			const part = world.getDynamicProperty(prefix + i);
			if (typeof part !== "string") {
				throw new Error("Missing trade part: " + name + "#" + i);
			}
			parts.push(part);
		}
		const json = parts.join("");
		if (json.length !== header.length) {
			throw new Error("Incomplete trade data: " + name);
		}
		return json;
	}

	/** Ghi chuỗi JSON của 1 shop. Trả true nếu xác minh đọc lại thành công. */
	function writeRaw(name, json) {
		if (typeof json !== "string") throw new Error("Trade JSON must be a string");
		const key = keyOf(name);
		let oldHeader = null;
		try { oldHeader = parseHeader(world.getDynamicProperty(key)); } catch (_) {}

		const written = [];
		try {
			if (json.length <= DP_CHUNK_CHARS) {
				world.setDynamicProperty(key, json);
				if (world.getDynamicProperty(key) !== json) {
					throw new Error("Trade root write verification failed: " + name);
				}
			} else {
				const generation = Date.now().toString(36) + "_" + (++generationCounter);
				const prefix = partPrefixOf(name, generation);
				for (let start = 0; start < json.length;) {
					let end = Math.min(start + DP_CHUNK_CHARS, json.length);
					const last = json.charCodeAt(end - 1);
					if (end < json.length && last >= 0xd800 && last <= 0xdbff) end--; // surrogate pair
					const partKey = prefix + written.length;
					const slice = json.slice(start, end);
					world.setDynamicProperty(partKey, slice);
					if (world.getDynamicProperty(partKey) !== slice) {
						throw new Error("Trade part write verification failed: " + name + "#" + written.length);
					}
					written.push(partKey);
					start = end;
				}
				// Publish header chỉ sau khi mọi part mới đã có mặt.
				const header = JSON.stringify({ v: HEADER_VERSION, generation, parts: written.length, length: json.length });
				world.setDynamicProperty(key, header);
				if (world.getDynamicProperty(key) !== header) {
					throw new Error("Trade header write verification failed: " + name);
				}
			}
		} catch (error) {
			// Dọn parts vừa ghi dở; header/parts CŨ vẫn còn nguyên.
			for (const partKey of written) {
				try { world.setDynamicProperty(partKey, undefined); } catch (_) {}
			}
			throw error;
		}

		// Dọn generation cũ (nếu có). Chạy sau khi header mới đã publish.
		if (oldHeader) {
			const oldPrefix = partPrefixOf(name, oldHeader.generation);
			for (let i = 0; i < oldHeader.parts; i++) {
				try { world.setDynamicProperty(oldPrefix + i, undefined); } catch (_) {}
			}
		}
		return true;
	}

	/** Kiểm tra nội dung hiện tại khớp JSON mong đợi (dùng trong migration). */
	function verifyRaw(name, json) {
		try { return readRaw(name) === json; } catch (_) { return false; }
	}

	/** Xoá shop kể cả các part segmented của nó. */
	function remove(name) {
		let header = null;
		try { header = parseHeader(world.getDynamicProperty(keyOf(name))); } catch (_) {}
		if (header) {
			const prefix = partPrefixOf(name, header.generation);
			for (let i = 0; i < header.parts; i++) {
				try { world.setDynamicProperty(prefix + i, undefined); } catch (_) {}
			}
		}
		try { world.setDynamicProperty(keyOf(name), undefined); } catch (_) {}
	}

	/**
	 * Lấy danh sách tên shop từ danh sách DP id. Bỏ qua `trade-part:*` (không
	 * khớp prefix) và shop đặc biệt `ecraft`.
	 */
	function listNames(ids) {
		const names = [];
		for (const id of ids || []) {
			if (typeof id !== "string" || !id.startsWith(TRADE_KEY_PREFIX)) continue;
			const name = id.slice(TRADE_KEY_PREFIX.length);
			if (!name || name === "ecraft") continue;
			names.push(name);
		}
		return names;
	}

	return { readRaw, writeRaw, verifyRaw, remove, listNames, CHUNK: DP_CHUNK_CHARS };
}
