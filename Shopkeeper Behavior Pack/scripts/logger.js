/**
 * Module log tập trung phục vụ DEBUG addon Shopkeeper.
 *
 * Vì sao cần module riêng:
 *  - Trước đây log rải rác khắp nơi với tiền tố không thống nhất
 *    ("[Shopkeeper]", "[Shopkeeper DB]", "[Shopkeeper Storage]"...) → khó lọc.
 *  - Không có công tắc tổng: muốn tắt log khi phát hành phải đi xoá từng dòng.
 *  - Không có timestamp → không biết sự kiện nào xảy ra trước/sau.
 *
 * Module này là LEAF MODULE (không import gì của project) để mọi file khác đều
 * dùng được mà không tạo vòng lặp import.
 *
 * CÁCH DÙNG
 *   import { log, LOG } from "./logger.js";
 *   log.open("folderUi", { name, link });      // mở giao diện
 *   log.disk("setDynamicProperty", { key });   // ghi disk
 *   log.ram("loadAllToRam", { shops: 12 });    // nạp RAM
 *   log.err("folderUi", e);                    // lỗi
 *   log.raw("chuỗi tuỳ ý");                     // log thô
 *
 * BẬT/TẮT
 *   Đổi LOG.ENABLED bên dưới, hoặc gọi setLogEnabled(false) lúc runtime.
 *   Có thể bật riêng từng nhóm qua LOG.GROUP (xem LOG_DEFAULTS).
 *
 * LƯU Ý VỀ HIỆU NĂNG
 *   Mọi hàm đều `return` sớm khi tắt cờ, nên chi phí gần bằng 0. Nhưng ĐỐI SỐ
 *   vẫn được đánh giá trước khi vào hàm — tránh truyền biểu thức nặng kiểu
 *   log.raw(JSON.stringify(bigObject)) tại chỗ gọi; hãy truyền object thô để
 *   logger tự stringify (và chỉ stringify khi bật log).
 */

import { world } from "@minecraft/server";

/**
 * CÔNG TẮC TỔNG. `false` = tắt toàn bộ log của addon (không tốn gì).
 * Đặt `true` khi cần debug.
 */
export const LOG_ENABLED = false;

/** Ngưỡng log: "debug" | "info" | "warn" | "error". */
export const LOG_LEVEL = "debug";

const LEVEL_ORDER = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * Bật/tắt theo NHÓM chức năng để debug có trọng tâm.
 *  - ui      : mở/đóng giao diện, các form
 *  - ram     : nạp/đọc RAM cache
 *  - disk    : ghi/đọc Dynamic Property, entity container
 *  - entity  : spawn/kill/find storage entity
 *  - trade   : load/save trade JSON
 *  - cache   : live cache, shulker cache, invalidate
 *  - gc      : dọn dẹp định kỳ
 *  - mig     : migration một lần
 *  - flow    : luồng nghiệp vụ (thêm item, craft, xoá...)
 */
export const LOG_GROUPS = {
	ui: true,
	ram: true,
	disk: true,
	entity: true,
	trade: true,
	cache: true,
	gc: true,
	mig: true,
	flow: true,
};

/** Độ dài tối đa của một payload khi stringify (tránh spam log). */
const MAX_PAYLOAD_CHARS = 800;

/** Số tick đã trôi qua, gắn kèm log để đối chiếu timeline trong game. */

/** Cờ phụ cho setLogEnabled() lúc runtime; mặc định bám theo LOG_ENABLED. */
let _runtimeEnabled = true;

function currentTick() {
	try {
		return world.getTime();
	} catch (_) {
		return null;
	}
}

/**
 * Tạo timestamp dạng "HH:MM:SS.mmm" theo giờ hệ thống.
 * Dùng Date.now() theo yêu cầu.
 */
function stamp() {
	const now = Date.now();
	const d = new Date(now);
	const pad = (n, w = 2) => String(n).padStart(w, "0");
	const hhmmss = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
	const ms = pad(d.getMilliseconds(), 3);
	return `${hhmmss}.${ms}`;
}

/** Serialize payload an toàn, cắt bớt nếu quá dài, không bao giờ throw. */
function fmtPayload(payload) {
	if (payload === undefined) return "";
	try {
		if (payload instanceof Error) {
			return ` ${payload.name}: ${payload.message}`;
		}
		if (typeof payload === "string") {
			return ` ${payload.length > MAX_PAYLOAD_CHARS ? payload.slice(0, MAX_PAYLOAD_CHARS) + "…" : payload}`;
		}
		let s = JSON.stringify(payload, (k, v) => {
			// ItemStack và các native object không serialize được → thay bằng mô tả ngắn.
			if (v && typeof v === "object" && typeof v.typeId === "string" && typeof v.clone === "function") {
				let amount = "?";
				try { amount = v.amount; } catch (_) {}
				return `<ItemStack ${v.typeId} x${amount}>`;
			}
			if (typeof v === "function") return "<fn>";
			if (typeof v === "bigint") return String(v);
			return v;
		});
		if (s === undefined) s = String(payload);
		if (s.length > MAX_PAYLOAD_CHARS) s = s.slice(0, MAX_PAYLOAD_CHARS) + "…";
		return ` ${s}`;
	} catch (_) {
		try { return ` ${String(payload)}`; } catch (_) { return " <unserializable>"; }
	}
}

/** Kiểm tra cờ tổng + cờ runtime + nhóm + ngưỡng level. */
function shouldLog(group, level) {
	if (!LOG_ENABLED || !_runtimeEnabled) return false;
	if (group && LOG_GROUPS[group] === false) return false;
	const min = LEVEL_ORDER[LOG_LEVEL] ?? LEVEL_ORDER.debug;
	const cur = LEVEL_ORDER[level] ?? LEVEL_ORDER.debug;
	return cur >= min;
}

/** Hàm in lõi. Luôn dùng console.warn theo yêu cầu. */
function emit(level, group, action, payload) {
	if (!shouldLog(group, level)) return;
	const tag = group ? `[SK/${group}]` : "[SK]";
	const tick = currentTick();
	const tickStr = (tick === null) ? "" : ` t=${tick}`;
	// console.warn để log nổi bật trong Content Log, không bị lọc như console.log.
	console.warn(`${stamp()}${tickStr} ${tag} ${action}${fmtPayload(payload)}`);
}

/**
 * API công khai.
 * Tất cả hàm đều no-op tức thì khi LOG_ENABLED = false.
 */
export const log = {
	/** Log mức debug, có nhóm. */
	d(group, action, payload) { emit("debug", group, action, payload); },
	/** Log thông tin thường. */
	i(group, action, payload) { emit("info", group, action, payload); },
	/** Log cảnh báo (dùng cho trạng thái bất thường nhưng không lỗi). */
	w(group, action, payload) { emit("warn", group, action, payload); },

	/** Lỗi — in kèm stack khi có. Tôn trọng cả cờ tổng lẫn cờ runtime. */
	err(group, err, extra) {
		const base = (err instanceof Error)
			? `${err.name}: ${err.message}`
			: String(err);
		emit("error", group, "✖ " + base, extra);
		// Stack chỉ in khi log THỰC SỰ đang bật, tránh lọt log khi đã tắt.
		if (err instanceof Error && err.stack && shouldLog(group, "error")) {
			try {
				const tick = currentTick();
				const tickStr = (tick === null) ? "" : ` t=${tick}`;
				console.warn(`${stamp()}${tickStr} [SK/${group || "-"}] stack: ${err.stack}`);
			} catch (_) {}
		}
	},

	/** Tiện ích chuyên biệt — tên ngữ nghĩa cho dễ đọc log. */
	open(screen, payload) { emit("info", "ui", `▸ OPEN ${screen}`, payload); },
	close(screen, payload) { emit("debug", "ui", `◂ CLOSE ${screen}`, payload); },
	ram(action, payload) { emit("debug", "ram", `RAM ${action}`, payload); },
	disk(action, payload) { emit("debug", "disk", `DISK ${action}`, payload); },
	entity(action, payload) { emit("debug", "entity", `ENT ${action}`, payload); },
	trade(action, payload) { emit("debug", "trade", `TRADE ${action}`, payload); },
	cache(action, payload) { emit("debug", "cache", `CACHE ${action}`, payload); },
	gc(action, payload) { emit("debug", "gc", `GC ${action}`, payload); },
	mig(action, payload) { emit("info", "mig", `MIG ${action}`, payload); },
	flow(action, payload) { emit("info", "flow", `FLOW ${action}`, payload); },

	/** Log thô, không nhóm — dùng khi cần in nhanh một chuỗi. */
	raw(msg) { emit("info", null, msg, undefined); },
};

/** Bật/tắt log lúc runtime (ví dụ qua lệnh admin). */
export function setLogEnabled(on) {
	_runtimeEnabled = !!on;
	emit("info", null, `log ${on ? "BẬT" : "TẮT"} (runtime)`, undefined);
}

/** Bật/tắt một nhóm cụ thể lúc runtime. */
export function setLogGroup(group, on) {
	if (Object.prototype.hasOwnProperty.call(LOG_GROUPS, group)) {
		LOG_GROUPS[group] = !!on;
	}
}

export function isLogEnabled() { return LOG_ENABLED && _runtimeEnabled; }
