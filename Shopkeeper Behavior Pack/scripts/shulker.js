import * as mc from "@minecraft/server";
import { serializeItem, serializeBundleContents } from "./serialize.js";
import { log } from "./logger.js";

const TEMP_Y = -60;
const RANGE = 2000;
const PREFIX = "shk_job_";
const CACHE_PREFIX = "shk_data_";
// Giới hạn theo UTF-16, nhưng giữ dư địa lớn cho UTF-8 đa byte của Bedrock.
// Không cắt giữa surrogate pair để JSON luôn hợp lệ.
const CHUNK_SIZE = 8000;

function splitCacheString(str) {
	const chunks = [];
	let chunk = '';
	let units = 0;
	for (const char of str) {
		if (units + char.length > CHUNK_SIZE) {
			chunks.push(chunk);
			chunk = '';
			units = 0;
		}
		chunk += char;
		units += char.length;
	}
	if (chunk) chunks.push(chunk);
	return chunks;
}
const MAX_PREVIEW_DEPTH = 3;
/**
 * Index key: lưu danh sách slot đang có cache cho từng storage, kèm timestamp.
 * Nhờ vậy deleteShulkerCache / deleteAllForStorage biết chính xác key cần xoá
 * thay vì "dò" bằng vòng lặp 2550 lần getDynamicProperty (rất tốn).
 */
const INDEX_KEY = "shk_index";
/** Cache quá hạn này sẽ bị dọn trong lần sweep định kỳ (7 ngày). */
const MAX_CACHE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function readIndex() {
	try {
		const raw = mc.world.getDynamicProperty(INDEX_KEY);
		if (!raw) return {};
		const obj = JSON.parse(raw);
		return (obj && typeof obj === "object") ? obj : {};
	} catch (_) {
		return {};
	}
}

function writeIndex(idx) {
	try {
		mc.world.setDynamicProperty(INDEX_KEY, JSON.stringify(idx));
		return true;
	} catch (_) { return false; }
}

function hasClearShulkerWorkspace(dim, positions) {
	try { return positions.every(position => dim.getBlock(position)?.isAir === true); }
	catch (_) { return false; }
}

function getSafeHighPos(player) {
    const dim = player.dimension;
    let y = 319;
    if (dim.id === "minecraft:nether") y = 127;
    if (dim.id === "minecraft:the_end") y = 255;
    const dx = Math.floor(Math.random() * 10) - 5;
    const dz = Math.floor(Math.random() * 10) - 5;
    return {
        x: Math.floor(player.location.x) + dx,
        y: y - 2,
        z: Math.floor(player.location.z) + dz
    };
}

function makeId() {
    return Math.floor(Math.random() * 99999999).toString();
}

/**
 * Giữ export cũ (serializePreviewItem, getBundleContents) nhưng delegate sang
 * module serialize dùng chung — tránh lệch logic giữa shulker và storage.
 */
export function serializePreviewItem(item, depth = 0) {
    return serializeItem(item, depth);
}

export function getBundleContents(item, depth = 0) {
    return serializeBundleContents(item, depth);
}

export function saveShulkerCache(storageName, slot, data) {
    const keyPrefix = `${CACHE_PREFIX}${storageName}_${slot}_`;
    const str = JSON.stringify(data);
    let chunkIndex = 0;
    deleteShulkerCache(storageName, slot);
	for (const chunk of splitCacheString(str)) {
        mc.world.setDynamicProperty(keyPrefix + chunkIndex, chunk);
        chunkIndex++;
    }
    // Ghi index: biết slot này có cache và bao nhiêu chunk → xoá chính xác.
    try {
        const idx = readIndex();
        if (!idx[storageName]) idx[storageName] = {};
        idx[storageName][String(slot)] = { chunks: chunkIndex, ts: Date.now() };
		if (!writeIndex(idx)) {
			for (let i = 0; i < chunkIndex; i++) mc.world.setDynamicProperty(keyPrefix + i, undefined);
			log.err("cache", new Error("Shulker cache index write failed"), { action: "shulker saveIndex", storage: storageName, slot });
			return false;
		}
        log.cache("shulker save", { storage: storageName, slot, chunks: chunkIndex, bytes: str.length });
		return true;
    } catch (e) {
        log.err("cache", e, { action: "shulker saveIndex", storage: storageName, slot });
		return false;
    }
}

export function loadShulkerCache(storageName, slot) {
    const keyPrefix = `${CACHE_PREFIX}${storageName}_${slot}_`;
    let str = "";
    let chunkIndex = 0;
    while (true) {
        const chunk = mc.world.getDynamicProperty(keyPrefix + chunkIndex);
        if (typeof chunk === "string") {
            str += chunk;
            chunkIndex++;
        } else {
            break;
        }
    }
    if (str.length === 0) {
        log.cache("shulker load miss", { storage: storageName, slot });
        return null;
    }
    try {
        const parsed = JSON.parse(str);
        log.cache("shulker load hit", { storage: storageName, slot, chunks: chunkIndex, bytes: str.length });
        return parsed;
    } catch (e) {
        log.err("cache", e, { action: "shulker parse", storage: storageName, slot });
        return null;
    }
}

export function deleteShulkerCache(storageName, slot) {
    const keyPrefix = `${CACHE_PREFIX}${storageName}_${slot}_`;
    // Dùng index nếu có để tránh while-loop dò từng chunk.
    try {
        const idx = readIndex();
        const entry = idx[storageName] && idx[storageName][String(slot)];
        if (entry && typeof entry.chunks === "number") {
            for (let i = 0; i < entry.chunks; i++) {
                mc.world.setDynamicProperty(keyPrefix + i, undefined);
            }
            delete idx[storageName][String(slot)];
            if (Object.keys(idx[storageName]).length === 0) delete idx[storageName];
            writeIndex(idx);
            return;
        }
    } catch (_) {}
    // Cache cũ/ghi dở có thể có gap; tìm đúng prefix thay vì dừng ở gap đầu tiên.
    for (const key of mc.world.getDynamicPropertyIds()) {
        if (key.startsWith(keyPrefix) && /^\d+$/.test(key.slice(keyPrefix.length))) {
            mc.world.setDynamicProperty(key, undefined);
        }
    }
}

export function deleteAllForStorage(storageName) {
    // Dùng index: chỉ xoá đúng những slot thực sự có cache (thay vì quét 2550 key).
    let slots = [];
    try {
        const idx = readIndex();
        if (idx[storageName]) slots = Object.keys(idx[storageName]);
        if (slots.length > 0) {
            for (const slotStr of slots) {
                deleteShulkerCache(storageName, Number(slotStr));
            }
        }
    } catch (_) {}

    // Legacy chunks can coexist with indexed slots or have a missing first chunk.
    // Match exactly <storage>_<slot>_<chunk>, preserving similarly named storage.
    const prefix = `${CACHE_PREFIX}${storageName}_`;
    for (const key of mc.world.getDynamicPropertyIds()) {
        if (key.startsWith(prefix) && /^\d+_\d+$/.test(key.slice(prefix.length))) {
            mc.world.setDynamicProperty(key, undefined);
        }
    }
}

/**
 * Dọn cache shulker quá hạn (mặc định 7 ngày). Gọi định kỳ để chặn phình DP.
 * Trả về số storage đã dọn.
 */
export function sweepExpiredShulkerCache(maxAgeMs = MAX_CACHE_AGE_MS) {
    let cleaned = 0;
    try {
        const idx = readIndex();
        const now = Date.now();
        for (const storageName of Object.keys(idx)) {
            const slots = idx[storageName] || {};
            for (const slotStr of Object.keys(slots)) {
                const entry = slots[slotStr];
                if (!entry || typeof entry.ts !== "number") continue;
                if (now - entry.ts > maxAgeMs) {
                    deleteShulkerCache(storageName, Number(slotStr));
                    cleaned++;
                }
            }
        }
    } catch (e) {
        log.err("gc", e, { action: "sweepExpiredShulkerCache" });
    }
    return cleaned;
}

export function saveBundleCache() {}
export function loadBundleCache() { return null; }
export function deleteBundleCache() {}

export function readShulker(item, player, storageName, slot) {
    return new Promise((resolve) => {
        if (!item || !item.typeId || !item.typeId.includes("shulker_box")) {
            resolve([]);
            return;
        }

        saveShulkerCache(storageName, slot, { loading: true });

        const dim = player.dimension;
        const id = makeId();

        mc.system.run(() => {
            const pos = getSafeHighPos(player);
            const dispenserPos = pos;
            const redstonePos = { x: pos.x + 1, y: pos.y, z: pos.z };
            const shulkerPos = { x: pos.x, y: pos.y + 1, z: pos.z };
            const workspace = [dispenserPos, redstonePos, shulkerPos];
            if (!hasClearShulkerWorkspace(dim, workspace)) {
                log.w("cache", "shulker inspection skipped: temporary blocks are occupied", { storage: storageName, slot });
                deleteShulkerCache(storageName, slot);
                resolve([]);
                return;
            }

            const placed = [];
            const cleanup = () => {
                for (const entry of placed) {
                    try {
                        const block = dim.getBlock(entry.position);
                        const matches = entry.type === "shulker"
                            ? typeof block?.typeId === "string" && block.typeId.includes("shulker_box")
                            : block?.typeId === entry.type;
                        if (matches) dim.runCommand(`setblock ${entry.position.x} ${entry.position.y} ${entry.position.z} air`);
                    } catch (error) {
                        log.err("cache", error, { action: "shulker cleanup", storage: storageName, slot });
                    }
                }
            };
            const place = (position, command, type) => {
                const result = dim.runCommand(command);
                if ((result?.successCount ?? 0) <= 0) return false;
                placed.push({ position, type });
                return true;
            };

            try {
                if (!place(dispenserPos, `setblock ${pos.x} ${pos.y} ${pos.z} dispenser ["facing_direction"=1] keep`, "minecraft:dispenser")) {
                    deleteShulkerCache(storageName, slot);
                    resolve([]);
                    return;
                }
                const dispenser = dim.getBlock(pos);
                const inv = dispenser?.getComponent("minecraft:inventory");

                if (!inv?.container) {
                    cleanup();
                    deleteShulkerCache(storageName, slot);
                    resolve([]);
                    return;
                }

                inv.container.setItem(0, item.clone());
                if (!place(redstonePos, `setblock ${redstonePos.x} ${redstonePos.y} ${redstonePos.z} redstone_block keep`, "minecraft:redstone_block")) {
                    cleanup();
                    deleteShulkerCache(storageName, slot);
                    resolve([]);
                    return;
                }
                placed.push({ position: shulkerPos, type: "shulker" });

                mc.system.runTimeout(() => {
                    try {
                        const results = [];
                        const shulker = dim.getBlock(shulkerPos);
                        const inv2 = shulker?.getComponent("minecraft:inventory");

                        if (inv2?.container) {
                            const container = inv2.container;
                            for (let i = 0; i < container.size; i++) {
                                const it = container.getItem(i);
                                if (!it) continue;
                                const data = serializePreviewItem(it, 0);
                                if (data) results.push(data);
                            }
                        }
                        cleanup();
                        saveShulkerCache(storageName, slot, { items: results });
                        resolve(results);
                    } catch (e) {
                        log.err("cache", e, { action: "readShulker" });
                        cleanup();
                        deleteShulkerCache(storageName, slot);
                        resolve([]);
                    }
                }, 10);
            } catch (e) {
                log.err("cache", e, { action: "setupDispenser" });
                cleanup();
                deleteShulkerCache(storageName, slot);
                resolve([]);
            }
        });
    });
}
