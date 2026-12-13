import * as mc from "@minecraft/server";
import { readShulker, deleteShulkerCache, deleteAllForStorage } from "./shulker.js";
import { serializeItem, serializeBundleContents, plainEnchantments, plainLocalizationKey } from "./serialize.js";
import { log } from "./logger.js";

/**
 * Entity-based storage for Shopkeeper.
 *
 * Rules (per user spec):
 * - Mỗi shop (nameKey) có entity riêng (thường chỉ 1).
 * - 1 entity = 255 slots dùng chung: 0=sell, 1-9=ingredients, 10+=overflow/extra.
 * - Khi add item mới (overflow): quét từ box thấp nhất, slot trống thấp nhất để tái sử dụng slot đã trống (do take, gỡ, craft full...).
 * - Chỉ khi tất cả entity hiện tại của shop full (hết slot trống) mới tạo entity mới (#2, #3...).
 * - Sau khi clear slot (set undefined), nếu entity đó không còn item nào → xóa entity (kill).
 * - get/set vẫn dùng logical slot (0..) → box/local để giữ vị trí ổn định cho recipe (0-9 luôn ở box 1).
 * - Khi xóa shop: xóa sạch (kill) tất cả entity của shop đó.
 *
 * Tags:
 *   "shopstorage"
 *   `shopstorage:${nameKey}#${box}`
 *
 * Spawn ở hidden hoặc gần player, bảo vệ bởi beforeEvents.entityHurt.
 */
class ItemStorage {
	constructor() {
		this.baseNamespace = "shopstorage";
		/** TypeId của entity chứa container. Khai báo một chỗ, dùng chung mọi truy vấn. */
		this.ENTITY_TYPE = "shopkeeper:storage_entity";
		this.MAX_SLOTS = 255;
		this.HIDDEN_BASE_X = 2000000;
		this.HIDDEN_BASE_Z = 2000000;
		this.HIDDEN_Y = 50;
		this.DP_PREFIX = "db:shop:";
		this.DP_PART_PREFIX = "db:shop-part:";
		// Persistent entity directory. Tách prefix riêng để sweep của DP shop
		// (db:shop-part:*) KHÔNG bao giờ đụng vào metadata này.
		this.DP_DIR_PREFIX = "db:storage-dir:";
		this.DIR_VERSION = 1;
		// Trạng thái kho được phân biệt rõ, không gộp hết thành mảng rỗng.
		this.STATUS = Object.freeze({
			FOUND: "FOUND",
			EMPTY: "EMPTY",
			UNAVAILABLE: "UNAVAILABLE",
			CONFLICT: "CONFLICT",
		});
		// Bán kính cho phép admin thử recovery: cần player ở gần vị trí đã ghi nhận.
		this.RECOVERY_RADIUS = 160;
		// 8,000 UTF-16 units stay below Bedrock's 32,767-byte UTF-8 string limit.
		this.DP_CHUNK_CHARS = 8000;
		this._dpGeneration = 0;
		this._flushFailures = new Map();
		/**
		 * Khóa thao tác rút item theo "player|nameKey|slot". Chặn double-submit
		 * (click 2 lần) và callback form cũ vẫn chạy sau khi form mới đã mở.
		 * Mỗi khóa chỉ tồn tại trong một tick đồng bộ rồi được remove ở finally.
		 */
		this._withdrawLocks = new Set();
		/** @type {Map<string,{dimId:string,entityId:string}>} Cache entity reference: key="nameKey#box" -> {dimId, entityId}. Tránh getEntities 3 dimension. */
		this._entityCache = new Map();
		/**
		 * @type {Map<string,object>} RAM mirror của persistent directory.
		 * Chỉ là cache đọc; nguồn sự thật vẫn là DP `db:storage-dir:<nameKey>`.
		 * Khác _entityCache: cache này sống sót qua chunk unload/world restart
		 * vì được重建 từ DP, không phải từ entity handle.
		 */
		this._directoryCache = new Map();
		/** Log conflict bounded — phục vụ cảnh báo admin, không tự resolve. */
		this._conflictLog = [];
		/** @type {Map<string,object>} RAM cache: key="db:shop:<nameKey>" -> JSON.parse(DP). UI đọc từ đây, 0 entity lookup. */
		this._ramCache = new Map();
		/**
		 * @type {Map<string,ItemStack|undefined>} LIVE item cache giữ ItemStack THẬT.
		 * key = "nameKey#slot". Khác _ramCache (plain record để ghi DP), Map này
		 * giữ nguyên mọi thuộc tính NBT mà plain làm mất: trim, dyed leather, map,
		 * potion, firework, banner, sách, addon component...
		 *
		 * Dùng cho: so khớp ingredient chính xác (normalizeItem hiện bỏ qua NBT),
		 *          đọc component trực tiếp không cần _wrapDisplay.
		 *
		 * RỦI RO: ItemStack gắn với entity nguồn. Nếu entity bị kill/despawn,
		 * ItemStack trở thành invalid và getComponent() sẽ throw. Vì vậy:
		 *  - luôn kiểm tra `_isStackAlive()` trước khi dùng,
		 *  - mọi truy cập đi qua `getLive()` có try/catch + tự rebuild từ entity,
		 *  - ghi invalid → xoá khỏi cache và đọc lại từ container.
		 */
		this._liveCache = new Map();
		/** Thống kê nhẹ để debug hiệu quả cache (hit/miss/invalid). */
		this._liveStats = { hit: 0, miss: 0, invalid: 0, rebuild: 0 };
		/**
		 * @type {Set<string>} Shop đang "bẩn" — RAM đã đổi nhưng DP chưa ghi.
		 * Thay vì JSON.stringify cả object mỗi lần set 1 slot, ta gom lại và
		 * flush 1 lần theo interval. Giảm mạnh I/O khi set nhiều slot liên tiếp
		 * (craft, lấy item, migrate...).
		 */
		this._dirty = new Set();
		this.MAX_RAM_CACHE = 256;
		this.MAX_LIVE_CACHE = 4096;
		this.MAX_ENTITY_CACHE = 512;
		/** Interval id của write-behind flusher (tạo lười, chỉ khi có ghi đầu tiên). */
		this._flushHandle = null;
		this._orphanSweepHandle = null;
		this._orphanSweepCursor = 0;
		this.FLUSH_INTERVAL_TICKS = 40; // ~2s
		/** Cờ bẩn cho GC: true khi có set/add/clear/delete kể từ lần GC gần nhất. */
		this._storageDirty = false;
	}

	/** Đồng bộ RAM cache với DP (gọi khi worldLoad hoặc sau migrate). Đọc DP → RAM. */
	_syncRamFromDp(nameKey) {
		try {
			const parsed = this._readStoredDp(nameKey);
			if (parsed) {
				this._ramCache.set(this._dpKey(nameKey), parsed);
			}
		} catch (e) {
			log.err("disk", e, { action: "syncRamFromDp parse", shop: nameKey });
		}
	}

	/** Load toàn bộ shop DP vào RAM. Gọi 1 lần ở worldLoad. */
	loadAllToRam() {
		const t0 = Date.now();
		const ids = typeof mc.world.getDynamicPropertyIds === "function" ? mc.world.getDynamicPropertyIds() : [];
		const prefix = this.DP_PREFIX;
		for (let i = 0; i < ids.length; i++) {
			const id = ids[i];
			if (typeof id === "string" && id.startsWith(prefix)) {
				this._syncRamFromDp(id.slice(prefix.length));
			}
		}
		log.ram("loadAllToRam", {
			shops: this._ramCache.size,
			dpIds: ids.length,
			ms: Date.now() - t0,
		});
		this._dpSweepOrphansFromIds(ids, 16);
		// Migration world cũ: ghi nhận entity storage vào directory bền vững.
		// Directory prefix khác với DP_PREFIX nên không bị sweep ở trên đụng tới.
		this._scheduleDirectoryMigration([...this._ramCache.keys()].map(k => k.slice(this.DP_PREFIX.length)));
		if (this._orphanSweepHandle === null && typeof mc.system?.runInterval === "function") {
			this._orphanSweepHandle = mc.system.runInterval(() => {
				try {
					const currentIds = typeof mc.world.getDynamicPropertyIds === "function" ? mc.world.getDynamicPropertyIds() : [];
					this._dpSweepOrphansFromIds(currentIds, 16);
				} catch (error) { log.err("disk", error, { action: "orphanSweep" }); }
			}, 20 * 60);
		}
		this._boundRamCache();
	}

	/**
	 * Ghi ngay mọi thay đổi đang chờ xuống DP. Gọi trước các thời điểm quan trọng
	 * (world unload, trước khi tắt/kill entity) để không mất dữ liệu.
	 */
	flushAndVerify(nameKey) {
		this.flushDirty(true);
		return !this._dirty.has(nameKey);
	}

	flushNow() {
		return this.flushDirty(true);
	}

	// ====================== DP CACHE LAYER ======================
	_dpKey(nameKey) { return this.DP_PREFIX + nameKey; }
	_dpPartPrefix(nameKey) { return this.DP_PART_PREFIX + encodeURIComponent(nameKey) + ":"; }
	_dirKey(nameKey) { return this.DP_DIR_PREFIX + encodeURIComponent(nameKey); }
	_dirPartPrefix(nameKey) { return this.DP_DIR_PREFIX + "part:" + encodeURIComponent(nameKey) + ":"; }

	_readStoredDp(nameKey) {
		return this._readStoredDpByKey(this._dpKey(nameKey), this._dpPartPrefix(nameKey));
	}

	/** Đọc DP theo key/prefix tuỳ ý — dùng chung cho storage DP và directory DP. */
	_readStoredDpByKey(key, partPrefix) {
		const raw = mc.world.getDynamicProperty(key);
		if (!raw) return null;
		const header = JSON.parse(raw);
		if (header?.v !== 3) return header;
		if (!Number.isInteger(header.parts) || header.parts <= 0 || typeof header.generation !== "string") {
			throw new Error("Invalid segmented storage index");
		}
		const prefix = partPrefix + header.generation + ":";
		const parts = [];
		for (let i = 0; i < header.parts; i++) {
			const part = mc.world.getDynamicProperty(prefix + i);
			if (typeof part !== "string") throw new Error("Missing storage index part: " + i);
			parts.push(part);
		}
		const json = parts.join("");
		if (json.length !== header.length) throw new Error("Incomplete segmented storage index");
		return JSON.parse(json);
	}

	_writeStoredDp(nameKey, obj) {
		this._writeStoredDpByKey(this._dpKey(nameKey), this._dpPartPrefix(nameKey), obj);
	}

	/** Ghi DP theo key/prefix tuỳ ý (segmented khi vượt ngưỡng UTF-16). */
	_writeStoredDpByKey(key, partPrefix, obj) {
		const oldRaw = mc.world.getDynamicProperty(key);
		let old = null;
		try { old = oldRaw ? JSON.parse(oldRaw) : null; } catch (_) {}
		const json = JSON.stringify(obj);
		const written = [];
		try {
			if (json.length <= this.DP_CHUNK_CHARS) mc.world.setDynamicProperty(key, json);
			else {
				const generation = Date.now().toString(36) + "_" + (++this._dpGeneration);
				const prefix = partPrefix + generation + ":";
				for (let start = 0; start < json.length;) {
					let end = Math.min(start + this.DP_CHUNK_CHARS, json.length);
					const last = json.charCodeAt(end - 1);
					if (end < json.length && last >= 0xd800 && last <= 0xdbff) end--;
					const partKey = prefix + written.length;
					written.push(partKey);
					mc.world.setDynamicProperty(partKey, json.slice(start, end));
					start = end;
				}
				// Publish only after all new parts exist; a failed write keeps the old generation.
				mc.world.setDynamicProperty(key, JSON.stringify({ v: 3, generation, parts: written.length, length: json.length }));
			}
		} catch (error) {
			for (const partKey of written) { try { mc.world.setDynamicProperty(partKey, undefined); } catch (_) {} }
			throw error;
		}
		if (old?.v === 3 && Number.isInteger(old.parts) && typeof old.generation === "string") {
			const prefix = partPrefix + old.generation + ":";
			for (let i = 0; i < old.parts; i++) {
				try { mc.world.setDynamicProperty(prefix + i, undefined); } catch (_) {}
			}
		}
	}

	/**
	 * Serialize một bundle's contents thành plain record.
	 * Delegate sang module serialize dùng chung (trước đây là bản sao riêng,
	 * dễ lệch field so với shulker.js).
	 */
	_serializeBundleContents(item, depth = 0) {
		return serializeBundleContents(item, depth);
	}

	_plainEnchantments(item) {
		return plainEnchantments(item);
	}

	_itemToPlain(item) {
		if (!item) return null;
		try {
			return serializeItem(item);
		} catch (e) {
			// Fallback tối thiểu nếu serialize lỗi bất ngờ — không để mất record.
			// Lưu ý: chính nhánh fallback cũng phải bọc try/catch, vì
			// `item.localizationKey` có thể throw EngineError (và khi đó
			// `item.typeId` cũng có thể throw nếu handle invalid).
			let typeId = "unknown", amount = 1, nameTag = null, lk = null;
			try { typeId = item.typeId ?? "unknown"; } catch (_) {}
			try { amount = item.amount ?? 1; } catch (_) {}
			try { nameTag = item.nameTag ?? null; } catch (_) {}
			try { lk = plainLocalizationKey(item); } catch (_) {}
			return {
				typeId,
				amount,
				nameTag,
				localizationKey: lk,
				lore: [],
				enchantments: [],
				damage: 0,
			};
		}
	}

	_dpSave(nameKey, items) {
		try {
			const t0 = Date.now();
			const obj = { v: 2, items: {}, ts: Date.now() };
			for (let i = 0; i < items.length; i++) {
				if (items[i]) obj.items[String(i)] = this._itemToPlain(items[i]);
			}
			this._ramCache.set(this._dpKey(nameKey), obj);
			this._markDirty(nameKey);
			this._writeStoredDp(nameKey, obj);
			// DP vừa được ghi đè toàn bộ → mọi thay đổi chưa flush của shop này
			// coi như đã nằm trong DP.
			this._dirty.delete(nameKey);
			this._flushFailures.delete(nameKey);
			log.disk("DP write", {
				shop: nameKey,
				slots: Object.keys(obj.items).length,
				bytes: JSON.stringify(obj).length,
				ms: Date.now() - t0,
			});
		} catch (e) {
			log.err("disk", e, { action: "_dpSave", shop: nameKey });
		}
	}

	_dpLoad(nameKey) {
		try {
			const obj = this._readStoredDp(nameKey);
			if (!obj) {
				log.disk("DP read miss", { shop: nameKey });
				return null;
			}
			if (!obj || !obj.items) return null;
			if (obj.v !== 1 && obj.v !== 2) {
				log.disk("DP read schema reject", { shop: nameKey, v: obj.v });
				return null;
			}
			log.disk("DP read", { shop: nameKey, v: obj.v, slots: Object.keys(obj.items).length });
			return obj.items;
		} catch (e) {
			log.err("disk", e, { action: "_dpLoad", shop: nameKey });
			return null;
		}
	}

	_dpDelete(nameKey) {
		try {
			const rootKey = this._dpKey(nameKey);
			const raw = mc.world.getDynamicProperty(rootKey);
			let header = null;
			try { header = raw ? JSON.parse(raw) : null; } catch (_) {}
			// V3 có catalog đầy đủ: xóa đúng generation đang publish, O(parts).
			if (header?.v === 3 && Number.isInteger(header.parts) && typeof header.generation === "string") {
				const prefix = this._dpPartPrefix(nameKey) + header.generation + ":";
				for (let i = 0; i < header.parts; i++) {
					try { mc.world.setDynamicProperty(prefix + i, undefined); } catch (_) {}
				}
				mc.world.setDynamicProperty(rootKey, undefined);
			} else {
				// Legacy v1/v2 không có catalog parts; chỉ fallback scan prefix của shop.
				mc.world.setDynamicProperty(rootKey, undefined);
				this._dpSweepOrphans(nameKey, { includeLegacy: true });
			}
			this._flushFailures.delete(nameKey);
			log.disk("DP delete", { shop: nameKey });
		} catch (e) {
			log.err("disk", e, { action: "_dpDelete", shop: nameKey });
		}
	}

	// ====================== PERSISTENT ENTITY DIRECTORY ======================
	/**
	 * Directory là nguồn bằng chứng bền vững: "có kho tại box này" không phụ
	 * thuộc vào việc entity đang nằm trong chunk load hay không. Đọc/writer dùng
	 * chung cơ chế segmented DP với shop DP nhưng prefix RIÊNG, nên không làm
	 * hỏng _dpGeneration / _dpSweepOrphans của dữ liệu cũ.
	 *
	 * Shape: { v:1, entries:{ "<box>": { box, dimensionId, entityId,
	 *          location:{x,y,z}, primary, legacyUnresolved?, ts } },
	 *          conflicts:{ "<box>": [ { entityId, typeId, ... } ] } }
	 */
	_readDirectory(nameKey) {
		if (!nameKey) return null;
		if (this._directoryCache.has(nameKey)) return this._directoryCache.get(nameKey);
		let dir = null;
		try {
			const obj = this._readStoredDpByKey(this._dirKey(nameKey), this._dirPartPrefix(nameKey));
			if (obj && typeof obj === "object" && obj.entries && typeof obj.entries === "object") {
				dir = {
					v: this.DIR_VERSION,
					entries: obj.entries,
					conflicts: (obj.conflicts && typeof obj.conflicts === "object") ? obj.conflicts : {},
					ts: obj.ts || Date.now(),
				};
				this._directoryCache.set(nameKey, dir);
			}
		} catch (e) {
			log.err("disk", e, { action: "_readDirectory", shop: nameKey });
		}
		return dir;
	}

	_writeDirectory(nameKey, dir) {
		if (!nameKey || !dir) return false;
		const clean = {
			v: this.DIR_VERSION,
			entries: (dir.entries && typeof dir.entries === "object") ? dir.entries : {},
			conflicts: (dir.conflicts && typeof dir.conflicts === "object") ? dir.conflicts : {},
			ts: Date.now(),
		};
		try {
			this._writeStoredDpByKey(this._dirKey(nameKey), this._dirPartPrefix(nameKey), clean);
			this._directoryCache.set(nameKey, clean);
			log.disk("directory write", { shop: nameKey, boxes: Object.keys(clean.entries).length });
			return true;
		} catch (e) {
			log.err("disk", e, { action: "_writeDirectory", shop: nameKey });
			return false;
		}
	}

	_deleteDirectory(nameKey) {
		if (!nameKey) return;
		this._directoryCache.delete(nameKey);
		try {
			const rootKey = this._dirKey(nameKey);
			const raw = mc.world.getDynamicProperty(rootKey);
			let header = null;
			try { header = raw ? JSON.parse(raw) : null; } catch (_) {}
			if (header?.v === 3 && Number.isInteger(header.parts) && typeof header.generation === "string") {
				const prefix = this._dirPartPrefix(nameKey) + header.generation + ":";
				for (let i = 0; i < header.parts; i++) {
					try { mc.world.setDynamicProperty(prefix + i, undefined); } catch (_) {}
				}
			}
			mc.world.setDynamicProperty(rootKey, undefined);
			log.disk("directory delete", { shop: nameKey });
		} catch (e) {
			log.err("disk", e, { action: "_deleteDirectory", shop: nameKey });
		}
	}

	/** Đảm bảo có directory object để sửa (không ghi DP cho đến khi _writeDirectory). */
	_getOrInitDirectory(nameKey) {
		return this._readDirectory(nameKey) || { v: this.DIR_VERSION, entries: {}, conflicts: {} };
	}

	/** Cập nhật entry cho một entity đã truy cập được. Chỉ ghi DP khi có thay đổi thật. */
	_syncDirectoryFromEntity(nameKey, box, entity, dimId, { primary = false } = {}) {
		if (!nameKey || !entity) return;
		const dir = this._getOrInitDirectory(nameKey);
		const key = String(box);
		let loc = null;
		try {
			if (entity.location) loc = { x: entity.location.x, y: entity.location.y, z: entity.location.z };
		} catch (_) {}
		const old = dir.entries[key] || {};
		const entityId = (typeof entity.id === "string") ? entity.id : null;
		const sameLoc = !!old.location && !!loc &&
			Math.floor(old.location.x) === Math.floor(loc.x) &&
			Math.floor(old.location.y) === Math.floor(loc.y) &&
			Math.floor(old.location.z) === Math.floor(loc.z);
		const changed = old.entityId !== entityId || old.dimensionId !== dimId ||
			(!sameLoc && !!loc) || old.legacyUnresolved === true || (primary && old.primary !== true);
		const entry = {
			box,
			dimensionId: dimId || old.dimensionId || null,
			entityId: entityId || old.entityId || null,
			location: loc || old.location || null,
			primary: old.primary === true || primary === true,
			ts: Date.now(),
		};
		// Dữ liệu xung đột đã được ghi nhận thì giữ lại cho admin, không tự xoá.
		if (dir.conflicts && dir.conflicts[key]) entry.conflictCount = dir.conflicts[key].length;
		dir.entries[key] = entry;
		if (changed) this._writeDirectory(nameKey, dir);
	}

	/** Ghi cờ "legacy unresolved": DP có item nhưng không tìm thấy entity. */
	_markLegacyUnresolved(nameKey, box, detail = {}) {
		const dir = this._getOrInitDirectory(nameKey);
		const key = String(box);
		if (!dir.entries[key]) {
			dir.entries[key] = {
				box,
				dimensionId: detail.dimensionId || null,
				entityId: detail.entityId || null,
				location: detail.location || null,
				primary: true,
				legacyUnresolved: true,
				reason: detail.reason || "legacy-no-entity",
				ts: Date.now(),
			};
			this._writeDirectory(nameKey, dir);
		}
	}

	/** Ghi log conflict có cấu trúc (giới hạn để không phình RAM). */
	_logConflict(nameKey, box, detail) {
		const entry = { ts: Date.now(), shop: nameKey, box, ...detail };
		this._conflictLog.push(entry);
		if (this._conflictLog.length > 200) this._conflictLog.shift();
		const dir = this._getOrInitDirectory(nameKey);
		const key = String(box);
		if (!Array.isArray(dir.conflicts[key])) dir.conflicts[key] = [];
		if (!dir.conflicts[key].some(c => c.entityId === detail.entityId && c.typeId === detail.typeId)) {
			dir.conflicts[key].push({ entityId: detail.entityId, typeId: detail.typeId, slot: detail.slot, ts: entry.ts });
			if (dir.conflicts[key].length > 32) dir.conflicts[key].shift();
			this._writeDirectory(nameKey, dir);
		}
		log.w("entity", "storage conflict", entry);
	}

	/** Bỏ entry/conflict trỏ tới entity vừa bị xoá. Không đụng entry của shop khác. */
	_removeDirectoryEntryForEntity(entity) {
		if (!entity) return;
		let tags = [];
		try { tags = (typeof entity.getTags === "function") ? entity.getTags() : []; } catch (_) {}
		let id = null;
		try { id = entity.id; } catch (_) {}
		for (const t of tags) {
			const m = (typeof t === "string") ? t.match(new RegExp("^" + this.baseNamespace + ":(.+)#(\\d+)$")) : null;
			if (!m) continue;
			const nameKey = m[1], box = m[2];
			const dir = this._readDirectory(nameKey);
			if (!dir || !dir.entries[box]) continue;
			let changed = false;
			if (dir.entries[box].entityId && dir.entries[box].entityId === id) {
				delete dir.entries[box];
				changed = true;
			}
			if (Array.isArray(dir.conflicts[box])) {
				const before = dir.conflicts[box].length;
				dir.conflicts[box] = dir.conflicts[box].filter(c => c.entityId !== id);
				if (dir.conflicts[box].length === 0) delete dir.conflicts[box];
				if (dir.conflicts[box]?.length !== before) changed = true;
			}
			if (changed) this._writeDirectory(nameKey, dir);
		}
	}

	/** DP display data có bằng chứng item thuộc box này không? (legacy migration) */
	_boxHasDpData(nameKey, box) {
		try {
			const data = this.getDisplayData(nameKey) || {};
			const start = (box - 1) * this.MAX_SLOTS;
			const end = start + this.MAX_SLOTS;
			for (const k of Object.keys(data)) {
				if (!/^\d+$/.test(k)) continue;
				const slot = Number(k);
				if (slot >= start && slot < end && data[k]) return true;
			}
		} catch (_) {}
		return false;
	}

	/** Migration world cũ: ghi nhận entity/legacy-unresolved theo từng shop. */
	_migrateDirectoryForShop(nameKey) {
		if (!nameKey) return;
		const boxes = new Set([1]);
		try {
			const data = this.getDisplayData(nameKey) || {};
			for (const k of Object.keys(data)) {
				if (!/^\d+$/.test(k) || !data[k]) continue;
				const slot = Number(k);
				if (slot >= 0 && slot < this.MAX_SLOTS * 10) boxes.add(Math.floor(slot / this.MAX_SLOTS) + 1);
			}
		} catch (_) {}
		for (const box of boxes) {
			try { this.resolve(nameKey, box, null); } catch (e) {
				log.err("entity", e, { action: "_migrateDirectoryForShop", shop: nameKey, box });
			}
		}
	}

	/** Chạy migration directory theo lô nhỏ để không nghẽn tick khi vào world. */
	_scheduleDirectoryMigration(nameKeys = []) {
		const list = [...new Set(nameKeys.filter(k => typeof k === "string" && k.length > 0))];
		if (!list.length || typeof mc.system?.run !== "function") return;
		let cursor = 0;
		const step = () => {
			for (let n = 0; n < 4 && cursor < list.length; n++, cursor++) {
				this._migrateDirectoryForShop(list[cursor]);
			}
			if (cursor < list.length) mc.system.run(step);
			else log.i("mig", "storage directory migration done", { shops: list.length });
		};
		mc.system.run(step);
	}

	/**
	 * Dọn parts không còn được header v3 tham chiếu. Đây là sweep riêng, không
	 * chạy trong purchase/set. Chỉ đụng key của đúng shop; không scan toàn world
	 * để quyết định dữ liệu của shop khác.
	 */
	_dpSweepOrphans(nameKey, { includeLegacy = false, ids = null } = {}) {
		const rootKey = this._dpKey(nameKey);
		const raw = mc.world.getDynamicProperty(rootKey);
		let header = null;
		try { header = raw === undefined ? null : JSON.parse(raw); } catch (_) { return 0; }
		// A damaged pointer is not proof that all its parts are abandoned.
		if (raw !== undefined && (!header || ![1, 2, 3].includes(header.v))) return 0;
		if (header?.v === 3 && (!Number.isSafeInteger(header.parts) || header.parts < 0 || typeof header.generation !== "string")) return 0;
		const keep = new Set();
		if (header?.v === 3 && Number.isInteger(header.parts) && typeof header.generation === "string") {
			const prefix = this._dpPartPrefix(nameKey) + header.generation + ":";
			for (let i = 0; i < header.parts; i++) keep.add(prefix + i);
		}
		const prefix = this._dpPartPrefix(nameKey);
		let removed = 0;
		for (const key of (ids || mc.world.getDynamicPropertyIds())) {
			if (!key.startsWith(prefix) || keep.has(key)) continue;
			// Metadata-only sweep: stale generations and interrupted parts, never root.
			try { mc.world.setDynamicProperty(key, undefined); removed++; } catch (_) {}
		}
		if (includeLegacy) log.disk("DP legacy/orphan sweep", { shop: nameKey, removed });
		return removed;
	}

	/** Batch entry point for boot/maintenance sweep; callers should pass a bounded list. */
	_dpSweepOrphansBatch(nameKeys = [], limit = 16, ids = null) {
		let removed = 0;
		if (!nameKeys.length) return 0;
		const count = Math.min(Math.max(0, limit), nameKeys.length);
		const start = this._orphanSweepCursor % nameKeys.length;
		for (let i = 0; i < count; i++) {
			removed += this._dpSweepOrphans(nameKeys[(start + i) % nameKeys.length], { ids });
		}
		this._orphanSweepCursor = (start + count) % nameKeys.length;
		return removed;
	}

	_dpSweepOrphansFromIds(ids = [], limit = 16) {
		const names = new Set();
		for (const id of ids) {
			if (id.startsWith(this.DP_PREFIX)) names.add(id.slice(this.DP_PREFIX.length));
			else if (id.startsWith(this.DP_PART_PREFIX)) {
				const encoded = id.slice(this.DP_PART_PREFIX.length).split(":", 1)[0];
				try { names.add(decodeURIComponent(encoded)); } catch (_) {}
			}
		}
		return this._dpSweepOrphansBatch([...names], limit, ids);
	}

	_dpRebuildFromEntity(player, nameKey) {
		const items = [];
		const plainItems = { ...this.getDisplayData(nameKey) };
		let found = false;
		for (let box = 1; box <= 10; box++) {
			const entity = this._findExistingEntity(nameKey, box);
			if (!entity) continue;
			const container = this._getContainer(entity);
			if (!container) continue;
			found = true;
			for (let i = 0; i < this.MAX_SLOTS; i++) {
				const item = container.getItem(i);
				const slot = (box - 1) * this.MAX_SLOTS + i;
				items[slot] = item ? item.clone() : undefined;
				if (item) plainItems[String(slot)] = this._itemToPlain(item);
				else delete plainItems[String(slot)];
			}
		}
		if (found) {
			// Keep display records of unloaded boxes; never reconstruct physical rewards from them.
			this._ramCache.set(this._dpKey(nameKey), { v: 2, items: plainItems, ts: Date.now() });
			this._markDirty(nameKey);
			this._boundRamCache();
		}
		return items;
	}

	/**
	 * Ghi 1 slot vào DP. ĐÃ BỊ BỎ KHỎI ĐƯỜNG NÓNG:
	 * đường nóng giờ đi qua _ramSetSlot + _markDirty (ghi RAM, hoãn ghi DP).
	 * Giữ lại làm phương án ghi tức thời (dùng cho flush / migrate).
	 */
	_dpSetSlot(nameKey, slot, item) {
		try {
			const obj = this._readDpObject(nameKey);
			if (item) obj.items[String(slot)] = this._itemToPlain(item);
			else delete obj.items[String(slot)];
			obj.ts = Date.now();
			this._writeStoredDp(nameKey, obj);
		} catch (_) {}
	}

	/** Đọc DP của shop thành object {v, items, ts}. Không ghi, không cache. */
	_readDpObject(nameKey) {
		try {
			const obj = this._readStoredDp(nameKey);
			if (obj) {
				if (obj && obj.v === 2 && obj.items) return obj;
				// v1 (chưa có schema version chi tiết) vẫn đọc được
				if (obj && obj.v === 1 && obj.items) return { v: 2, items: obj.items, ts: obj.ts || Date.now() };
			}
		} catch (_) {}
		return { v: 2, items: {}, ts: Date.now() };
	}

	/** Ghi RAM ngay (UI đọc được tức thì) và đánh dấu shop cần flush DP sau. */
	_ramSetSlot(nameKey, slot, item) {
		this._ramUpdate(nameKey, slot, item);
		this._markDirty(nameKey);
		this._boundRamCache();
		log.ram("setSlot", { shop: nameKey, slot, item: item ? (item.typeId ?? "?") : null });
	}

	_markDirty(nameKey) {
		const isNew = !this._dirty.has(nameKey);
		this._dirty.add(nameKey);
		log.cache("markDirty", { shop: nameKey, pending: this._dirty.size, first: isNew });
		if (this._flushHandle === null) {
			try {
				this._flushHandle = mc.system.runInterval(() => this.flushDirty(), this.FLUSH_INTERVAL_TICKS);
				log.cache("flusher start", { everyTicks: this.FLUSH_INTERVAL_TICKS });
			} catch (e) {
				this._flushHandle = null;
				log.err("cache", e, { action: "start flusher" });
			}
		}
	}

	/**
	 * Ghi mọi shop đang bẩn xuống DP. Mỗi shop chỉ stringify 1 lần cho toàn bộ
	 * thay đổi tích luỹ, thay vì 1 lần/slot.
	 */
	flushDirty(force = false) {
		if (this._dirty.size === 0) {
			if (force) log.disk("flushNow (no pending)");
			return 0;
		}
		const t0 = Date.now();
		const pending = Array.from(this._dirty);
		let written = 0;
		for (const nameKey of pending) {
			const failure = this._flushFailures.get(nameKey);
			if (!force && failure && Date.now() < failure.retryAt) continue;
			try {
				const cached = this._ramCache.get(this._dpKey(nameKey));
				if (!cached) throw new Error("Dirty shop missing from RAM cache");
				this._writeRamToDp(nameKey, cached);
				this._dirty.delete(nameKey);
				this._flushFailures.delete(nameKey);
				written++;
			} catch (e) {
				const attempts = (failure?.attempts || 0) + 1;
				this._flushFailures.set(nameKey, { attempts, retryAt: Date.now() + Math.min(60000, 2000 * 2 ** Math.min(attempts - 1, 5)) });
				if (attempts === 1 || attempts % 10 === 0) log.err("disk", e, { action: "flushDirty", shop: nameKey, attempts });
			}
		}
		this._boundRamCache();
		log.disk("flushDirty", { shops: written, pending, ms: Date.now() - t0 });
		return written;
	}

	/** Serialize RAM cache của 1 shop → DP. */
	_writeRamToDp(nameKey, cached) {
		const obj = { v: 2, items: cached.items || {}, ts: cached.ts || Date.now() };
		this._writeStoredDp(nameKey, obj);
		log.disk("RAM→DP", { shop: nameKey, slots: Object.keys(obj.items).length });
	}

	/** Dừng flusher (gọi khi cần, vd world unload — hiện chưa dùng nhưng an toàn). */
	stopFlusher() {
		if (this._flushHandle !== null) {
			try { mc.system.clearRun(this._flushHandle); } catch (_) {}
			this._flushHandle = null;
			log.cache("flusher stop");
		}
	}

	_boundRamCache() {
		let removed = 0;
		for (const key of this._ramCache.keys()) {
			if (this._ramCache.size <= this.MAX_RAM_CACHE) break;
			if (this._dirty.has(key) || this._dirty.has(key.slice(this.DP_PREFIX.length))) continue;
			this._ramCache.delete(key);
			removed++;
		}
		return removed;
	}

	_boundLiveCache() {
		let removed = 0;
		for (const key of this._liveCache.keys()) {
			if (this._liveCache.size <= this.MAX_LIVE_CACHE) break;
			this._liveCache.delete(key);
			removed++;
		}
		return removed;
	}

	_boundEntityCache() {
		let removed = 0;
		for (const key of this._entityCache.keys()) {
			if (this._entityCache.size <= this.MAX_ENTITY_CACHE) break;
			this._entityCache.delete(key);
			removed++;
		}
		return removed;
	}

	_boundCaches() {
		return this._boundRamCache() + this._boundLiveCache() + this._boundEntityCache();
	}

	getCacheStats() {
		return { ram: this._ramCache.size, live: this._liveCache.size, entity: this._entityCache.size,
			dirty: this._dirty.size, ramCap: this.MAX_RAM_CACHE, liveCap: this.MAX_LIVE_CACHE, entityCap: this.MAX_ENTITY_CACHE };
	}

	/**
	 * Cờ "storage có thay đổi" cho GC. GC chỉ cần quét entity khi thực sự có
	 * ghi (set/add/clear/delete), thay vì chạy mù theo 60s.
	 */
	markStorageDirty() {
		this._storageDirty = true;
		log.gc("markStorageDirty");
	}
	consumeStorageDirty() {
		const d = this._storageDirty === true;
		this._storageDirty = false;
		log.gc("consumeStorageDirty", { wasDirty: d });
		return d;
	}

	/** Đọc display data từ RAM cache (0 entity lookup, ~1ms). Dùng cho UI render. */
	getDisplayData(nameKey) {
		const cached = this._ramCache.get(this._dpKey(nameKey));
		if (cached && cached.items) {
			log.ram("getDisplayData hit", { shop: nameKey, slots: Object.keys(cached.items).length });
			return cached.items;
		}
		log.ram("getDisplayData miss → DP", { shop: nameKey });
		const dp = this._dpLoad(nameKey);
		if (dp) {
			this._ramCache.set(this._dpKey(nameKey), { v: 2, items: dp, ts: Date.now() });
			this._boundRamCache();
		}
		return dp || {};
	}

	/** Cập nhật RAM cache sau set/add — RAM là nguồn đọc chính cho UI. */
	_ramUpdate(nameKey, slot, item) {
		const key = this._dpKey(nameKey);
		let cached = this._ramCache.get(key);
		if (!cached) {
			const dp = this._dpLoad(nameKey);
			cached = dp ? { v: 2, items: dp, ts: Date.now() } : { v: 2, items: {}, ts: Date.now() };
			this._ramCache.set(key, cached);
		}
		if (item) cached.items[String(slot)] = this._itemToPlain(item);
		else delete cached.items[String(slot)];
		cached.ts = Date.now();
	}

	/** Xóa RAM cache của shop. Cũng bỏ mọi thay đổi chưa flush của shop đó. */
	_ramDelete(nameKey) {
		this._ramCache.delete(this._dpKey(nameKey));
		this._dirty.delete(nameKey);
		this._flushFailures.delete(nameKey);
	}
	// ====================== END DP CACHE LAYER ======================

	// ====================== LIVE ITEMSTACK CACHE ======================
	/**
	 * Kiểm tra một ItemStack còn "sống" không.
	 * ItemStack Bedrock có thể trở nên invalid khi entity nguồn bị kill/despawn.
	 * Cách kiểm tra an toàn nhất là thử truy cập một thuộc tính rẻ (typeId) —
	 * nếu entity chết, truy cập sẽ throw.
	 */
	_isStackAlive(item) {
		if (!item) return false;
		try {
			// typeId là thuộc tính rẻ nhất; invalid handle sẽ throw ở đây.
			const t = item.typeId;
			return typeof t === "string" && t.length > 0;
		} catch (_) {
			return false;
		}
	}

	_liveKey(nameKey, slot) { return nameKey + "#" + slot; }

	/**
	 * Lấy ItemStack THẬT cho một slot.
	 * Ưu tiên cache; nếu cache miss hoặc item đã invalid thì đọc lại từ container
	 * của storage entity (nguồn sự thật) và cập nhật cache.
	 *
	 * Quy ước sentinel: `null` = "biết chắc slot trống"; KHÔNG dùng `undefined`
	 * vì Map.get trả undefined cho cả key không tồn tại lẫn key có giá trị undefined.
	 *
	 * @returns {ItemStack|undefined} bản CLONE (an toàn để caller mutate)
	 */
	getLive(player, nameKey, slot) {
		const key = this._liveKey(nameKey, slot);

		// 1) Cache hit? (chỉ khi key THỰC SỰ tồn tại)
		if (this._liveCache.has(key)) {
			const cached = this._liveCache.get(key);
			if (cached === null) {
				this._liveStats.hit++;
				return undefined; // đã biết là slot trống
			}
			if (this._isStackAlive(cached)) {
				this._liveStats.hit++;
				return cached.clone();
			}
			// Item đã chết (entity bị kill) → bỏ và rebuild.
			this._liveStats.invalid++;
			this._liveCache.delete(key);
			log.cache("getLive INVALID → rebuild", { key, invalid: this._liveStats.invalid });
		}

		// 2) Miss hoặc invalid → đọc từ entity container (nguồn thật).
		this._liveStats.miss++;
		try {
			const live = this._readLiveFromEntity(player, nameKey, slot);
			if (live) {
				this._liveCache.set(key, live);
				this._boundLiveCache();
				log.cache("getLive miss→entity", { key, item: live.typeId, amount: live.amount, miss: this._liveStats.miss });
				return live.clone();
			}
			// Slot trống → cache null để lần sau khỏi đọc lại entity.
			this._liveCache.set(key, null);
			this._boundLiveCache();
			log.cache("getLive miss→empty", { key, miss: this._liveStats.miss });
			return undefined;
		} catch (e) {
			log.err("cache", e, { action: "getLive", key });
			return undefined;
		}
	}

	/** Đọc ItemStack trực tiếp từ container entity, không qua cache. */
	_readLiveFromEntity(player, nameKey, slot) {
		const { box, local } = this._compute(slot);
		const entity = this._findExistingEntity(nameKey, box);
		if (!entity) {
			log.entity("readLive: no entity", { shop: nameKey, box });
			return undefined;
		}
		const container = this._getContainer(entity);
		if (!container) {
			log.entity("readLive: no container", { shop: nameKey, box, entityId: entity.id });
			return undefined;
		}
		try {
			const item = container.getItem(local);
			log.entity("readLive ok", { shop: nameKey, box, local, item: item ? item.typeId : null });
			return item ? item.clone() : undefined;
		} catch (e) {
			log.err("entity", e, { action: "readLive getItem", shop: nameKey, box, local });
			return undefined;
		}
	}

	/**
	 * Ghi/ghi đè live cache cho một slot (gọi khi set/add/clear).
	 * item falsy → lưu sentinel null ("biết chắc trống").
	 */
	_setLive(nameKey, slot, item) {
		const key = this._liveKey(nameKey, slot);
		if (item) {
			try {
				// clone() trên handle invalid cũng throw → phải bọc.
				const copy = item.clone();
				// Xác nhận bản clone còn sống trước khi nhận vào cache.
				if (this._isStackAlive(copy)) {
					this._liveCache.set(key, copy);
					this._liveStats.rebuild++;
				} else {
					this._liveCache.delete(key);
				}
			} catch (_) {
				this._liveCache.delete(key);
			}
		} else {
			this._liveCache.set(key, null);
		}
		this._boundLiveCache();
	}

	/** Xoá live cache của một slot. */
	_clearLive(nameKey, slot) {
		this._liveCache.delete(this._liveKey(nameKey, slot));
	}

	/** Xoá toàn bộ live cache của một shop (gọi khi delete/clear/drop entity). */
	_clearLiveFor(nameKey) {
		const prefix = nameKey + "#";
		for (const k of this._liveCache.keys()) {
			if (k.startsWith(prefix)) this._liveCache.delete(k);
		}
	}

	/** Xoá sạch live cache toàn bộ (dùng khi entity bị kill hàng loạt). */
	_clearLiveAll() {
		this._liveCache.clear();
	}

	/**
	 * Lấy toàn bộ ItemStack thật của một shop (mảng theo logical slot).
	 * Dùng cho so khớp ingredient / craft — chính xác theo NBT.
	 * Có cache nên gọi lặp lại rẻ.
	 */
	getAllLive(player, nameKey) {
		const out = [];
		for (let box = 1; box <= 10; box++) {
			const entity = this._findExistingEntity(nameKey, box);
			if (!entity) continue;
			const container = this._getContainer(entity);
			if (!container) continue;
			for (let i = 0; i < this.MAX_SLOTS; i++) {
				const logicalSlot = (box - 1) * this.MAX_SLOTS + i;
				const item = this.getLive(player, nameKey, logicalSlot);
				out[logicalSlot] = item;
			}
		}
		return out;
	}

	/** Thống kê live cache (debug). */
	getLiveStats() { return { size: this._liveCache.size, ...this._liveStats }; }
	// ====================== END LIVE ITEMSTACK CACHE ======================

	_clearEntityCache(nameKey, box) {
		this._entityCache.delete(nameKey + "#" + box);
	}

	_clearEntityCacheFor(nameKey) {
		for (const key of this._entityCache.keys()) {
			if (key.startsWith(nameKey + "#")) this._entityCache.delete(key);
		}
	}

	_clearEntityCacheAll() {
		this._entityCache.clear();
	}

	_getHiddenLocation(nameKey, boxIndex = 1) {
		let h = 2166136261 >>> 0;
		const key = `${nameKey}#${boxIndex}`;
		for (let i = 0; i < key.length; i++) {
			h ^= key.charCodeAt(i);
			h = Math.imul(h, 16777619) >>> 0;
		}
		const x = this.HIDDEN_BASE_X + (h % 100000);
		const z = this.HIDDEN_BASE_Z + ((h >>> 16) % 100000);
		return { x, y: this.HIDDEN_Y, z };
	}

	/** Danh sách dimension dùng chung cho MỌI truy vấn storage (tránh hardcode rời rạc). */
	_getDimensions() {
		return ["overworld", "nether", "the_end"];
	}

	/**
	 * Set các tag HỢP LỆ của một shop, box 1–10.
	 * Dùng Set.has() để nhận diện chính xác — KHÔNG dùng substring
	 * (substring khiến xoá "alpha" xoá nhầm entity của "alphabet").
	 */
	_shopTagSet(nameKey) {
		const set = new Set();
		for (let box = 1; box <= 10; box++) {
			set.add(this.baseNamespace + ":" + nameKey + "#" + box);
		}
		return set;
	}

	/**
	 * Tìm toàn bộ entity storage của một shop trong MỘT dimension.
	 * Query rộng theo tag chung rồi lọc chính xác bằng Set.has().
	 * @returns {Array<{entity:object, box:number}>}
	 */
	_findShopEntitiesInDimension(dim, tagSet) {
		const out = [];
		if (!dim || typeof dim.getEntities !== "function") return out;
		let all = [];
		try {
			// Chỉ lọc theo type rồi dùng Set.has() ở dưới — KHÔNG dựa vào tag chung
			// "shopstorage" (có thể thiếu trên entity dữ liệu cũ) và KHÔNG substring
			// (substring khiến "alpha" khớp nhầm tag của "alphabet").
			all = dim.getEntities({ type: this.ENTITY_TYPE });
		} catch (e) {
			log.err("entity", e, { action: "findShopEntities.getEntities", dim: dim.id });
			return out;
		}
		for (const entity of all) {
			try {
				const tags = (typeof entity.getTags === "function") ? entity.getTags() : [];
				for (const t of tags) {
					if (!tagSet.has(t)) continue;
					const box = Number(t.slice(t.lastIndexOf("#") + 1));
					out.push({ entity, box });
					break; // mỗi entity chỉ tính 1 lần dù có nhiều tag trùng shop
				}
			} catch (_) {}
		}
		return out;
	}

	/**
	 * Tạo entity MỚI. CHỈ được gọi khi resolve() xác nhận status === EMPTY
	 * (hoặc admin recovery có chủ đích qua recover()).
	 * Directory được ghi NGAY SAU KHI spawn thành công — không phải trước.
	 */
	_spawnEntity(nameKey, boxIndex = 1, player = null) {
		const tag = this.baseNamespace + ":" + nameKey + "#" + boxIndex;
		let dim = (player && player.dimension) ? player.dimension : mc.world.getDimension("overworld");
		let loc;
		if (player && player.location) {
			const p = player.location;
			loc = { x: Math.floor(p.x) + 2, y: Math.floor(p.y) + 8, z: Math.floor(p.z) + 2 };
			log.entity("spawn: loc near player", { shop: nameKey, box: boxIndex, loc });
		} else {
			loc = this._getHiddenLocation(nameKey, boxIndex);
			log.entity("spawn: loc hidden", { shop: nameKey, box: boxIndex, loc });
		}

		let entity = null;
		try { entity = dim.spawnEntity(this.ENTITY_TYPE, loc); } catch (e) {
			log.err("entity", e, { action: "spawnEntity", shop: nameKey, box: boxIndex });
			return null;
		}
		if (!entity || typeof entity.id !== "string") return null;
		try {
			entity.addTag(tag);
			entity.addTag("shopstorage");
			entity.nameTag = `§8[Shop §7${nameKey}#${boxIndex}§8]`;
		} catch (e) {
			log.err("entity", e, { action: "spawnEntity.tagging", shop: nameKey, box: boxIndex });
		}
		this._clearEntityCache(nameKey, boxIndex);
		this._entityCache.set(nameKey + "#" + boxIndex, { dimId: dim.id, entityId: entity.id });
		this._boundEntityCache();
		// Ghi directory SAU khi entity tồn tại thật. Nếu ghi trước rồi spawn fail,
		// world sẽ bị kẹt UNAVAILABLE vĩnh viễn.
		this._syncDirectoryFromEntity(nameKey, boxIndex, entity, dim.id, { primary: true });
		log.entity("spawn: SPAWNED + directory", { shop: nameKey, box: boxIndex, dim: dim.id, entityId: entity.id, loc });
		return entity;
	}

	/** Wrapper tương thích: trả entity hoặc null. KHÔNG còn spawn ngầm. */
	_getOrCreateEntity(nameKey, boxIndex = 1, player = null) {
		const r = this.resolve(nameKey, boxIndex, player);
		if (r.status === this.STATUS.FOUND) return r.entity;
		// UNAVAILABLE / CONFLICT: tuyệt đối không spawn thay thế.
		if (r.status !== this.STATUS.EMPTY) return null;
		return this._spawnEntity(nameKey, boxIndex, player);
	}

	/**
	 * Lấy entity theo id một cách AN TOÀN.
	 *
	 * Vì sao cần: `Dimension.getEntity(id)` **KHÔNG tồn tại** trong @minecraft/server.
	 * Class Dimension chỉ có: getEntities / getEntitiesAtBlockLocation /
	 * getEntitiesFromRay. Còn `getEntity(id)` nằm ở **World**.
	 *
	 * Code cũ gọi `dim.getEntity(cached.entityId)` → ném `TypeError: not a function`
	 * → catch nuốt lỗi → xoá cache → quét lại 3 dimension bằng getEntities.
	 * UI gọi getLive cho từng slot nên hậu quả là hàng chục lần scan mỗi tick.
	 *
	 * `World.getEntity(id)` là tra cứu O(1) theo id → đúng thứ cần cho cache.
	 * Vẫn bọc try/catch vì API ghi rõ "can throw if the id is invalid".
	 *
	 * LƯU Ý về dimension: `World.getEntity` tìm trên toàn world, nên KHÔNG cần
	 * kiểm tra `dim` khớp — nhưng nếu entity đã đổi dimension thì cache cũ vẫn
	 * trả đúng entity (an toàn hơn so với tra theo dimension cũ).
	 *
	 * @returns {Entity|null}
	 */
	_getEntityById(dim, entityId, dimId, requiredTag = null) {
		if (!entityId) return null;
		const accepts = (e) => {
			if (!e || e.isValid === false) return false;
			if (!requiredTag) return true;
			try {
				if (typeof e.getTags === "function") return e.getTags().includes(requiredTag);
				if (typeof e.hasTag === "function") return e.hasTag(requiredTag);
			} catch (_) { return false; }
			return false;
		};
		try {
			const e = mc.world.getEntity(entityId);
			if (accepts(e)) return e;
		} catch (_) {
			// id không hợp lệ hoặc entity không tồn tại → rơi xuống fallback quét.
		}
		// Fallback: một số bản runtime cũ không có World.getEntity.
		if (!dim || typeof dim.getEntities !== "function") return null;
		try {
			const list = dim.getEntities({ type: this.ENTITY_TYPE });
			if (!list || list.length === 0) return null;
			for (const e of list) {
				try {
					if (e && e.id === entityId && accepts(e)) return e;
				} catch (_) {}
			}
		} catch (_) {}
		return null;
	}

	/** Quét cả 3 dimension theo tag chính xác. entityId KHÔNG phải là cơ chế duy nhất. */
	_scanTag(nameKey, boxIndex) {
		const tag = this.baseNamespace + ":" + nameKey + "#" + boxIndex;
		const found = [];
		for (const dName of this._getDimensions()) {
			let d = null;
			try { d = mc.world.getDimension(dName); } catch (e) {
				log.err("entity", e, { action: "scanTag.getDimension", dim: dName });
				continue;
			}
			if (!d || typeof d.getEntities !== "function") continue;
			let list = [];
			try { list = d.getEntities({ type: this.ENTITY_TYPE, tags: [tag] }) || []; } catch (e) {
				log.err("entity", e, { action: "scanTag.getEntities", dim: dName });
				continue;
			}
			for (const e of list) {
				try {
					const tags = (typeof e.getTags === "function") ? e.getTags() : [];
					if (!tags.includes(tag)) continue; // tránh khớp substring/nhầm shop khác
					found.push({ entity: e, dimId: d.id || dName });
				} catch (_) {}
			}
		}
		return found;
	}

	/**
	 * Phân biệt trạng thái kho. Đây là API mới, call site UI phải dùng thay vì
	 * coi "không tìm thấy entity" = "kho rỗng".
	 *
	 * @returns {{status:string,entity:object|null,entities:Array,
	 *            reason:string|null,dimensionId:string|null,
	 *            entityId:string|null,location:object|null,box:number,
	 *            dirEntry:object|null}}
	 */
	resolve(nameKey, boxIndex = 1, player = null) {
		const S = this.STATUS;
		const box = Number(boxIndex);
		const tag = this.baseNamespace + ":" + nameKey + "#" + box;
		const cacheKey = nameKey + "#" + box;
		const mk = (status, extra = {}) => ({
			status, entity: null, entities: [], reason: null,
			dimensionId: null, entityId: null, location: null,
			box, tag, dirEntry: null, ...extra,
		});
		const fromEntry = (entry) => ({
			dimensionId: entry?.dimensionId || null,
			entityId: entry?.entityId || null,
			location: entry?.location || null,
			dirEntry: entry || null,
		});
		const dir = this._readDirectory(nameKey);
		const entry = dir?.entries?.[String(box)] || null;

		const accept = (e, dimId) => {
			if (!e) return mk(S.UNAVAILABLE, { ...fromEntry(entry), reason: "entity-invalid" });
			const container = this._getContainer(e);
			if (!container) {
				return mk(S.UNAVAILABLE, { ...fromEntry(entry), reason: "container-unavailable", entityId: e.id, dimensionId: dimId });
			}
			this._entityCache.set(cacheKey, { dimId, entityId: e.id });
			this._boundEntityCache();
			this._syncDirectoryFromEntity(nameKey, box, e, dimId);
			let location = null;
			try { if (e.location) location = { x: e.location.x, y: e.location.y, z: e.location.z }; } catch (_) {}
			return mk(S.FOUND, { entity: e, entities: [e], entityId: e.id, dimensionId: dimId, location, dirEntry: this._readDirectory(nameKey)?.entries?.[String(box)] || entry });
		};

		// 1) RAM cache — nhanh nhất, nhưng vẫn phải verify tag (tránh id reuse).
		const cached = this._entityCache.get(cacheKey);
		if (cached) {
			let d = null;
			try { d = mc.world.getDimension(cached.dimId); } catch (_) {}
			const e = this._getEntityById(d, cached.entityId, cached.dimId, tag);
			if (e) { log.entity("resolve: cache hit", { shop: nameKey, box, entityId: e.id }); return accept(e, cached.dimId); }
			this._entityCache.delete(cacheKey);
		}

		// 2) Directory có entry ⇒ kho ĐÃ tồn tại. Không tìm được entity chỉ là
		//    UNAVAILABLE, KHÔNG phải EMPTY. Không xoá entry, không prune, không spawn.
		if (entry) {
			let d = null;
			try { d = mc.world.getDimension(entry.dimensionId); } catch (_) {}
			const e = this._getEntityById(d, entry.entityId, entry.dimensionId, tag);
			if (e) { log.entity("resolve: directory id hit", { shop: nameKey, box, entityId: e.id }); return accept(e, entry.dimensionId); }

			const found = this._scanTag(nameKey, box);
			if (found.length === 1) {
				// entityId có thể thay đổi sau save/restart; tag + box là định danh ổn định.
				// Nếu entity tìm được khác xa vị trí đã lưu, có thể entity CŨ đang
				// unloaded và đây là entity khác cùng tag — cảnh báo để admin để ý
				// (không tự resolve: vẫn rebind như trước, tránh chặn recovery hợp lệ).
				try {
					const savedLoc = entry.location;
					let currentLoc = null;
					try {
						if (found[0].entity.location) {
							const l = found[0].entity.location;
							currentLoc = { x: l.x, y: l.y, z: l.z };
						}
					} catch (_) {}
					if (savedLoc && currentLoc) {
						const dx = currentLoc.x - savedLoc.x;
						const dz = currentLoc.z - savedLoc.z;
						const dist = Math.sqrt(dx * dx + dz * dz);
						if (dist > 3) {
							log.w("entity", "resolve: rebind by tag with location mismatch", {
								shop: nameKey, box, oldId: entry.entityId, newId: found[0].entity.id, distance: Math.round(dist),
							});
						}
					}
				} catch (_) {}
				log.entity("resolve: directory rebind by tag", { shop: nameKey, box, oldId: entry.entityId, newId: found[0].entity.id });
				return accept(found[0].entity, found[0].dimId);
			}
			if (found.length > 1) {
				this._logConflict(nameKey, box, { reason: "multiple-entities", entityIds: found.map(f => f.entity.id) });
				for (const f of found) this._syncDirectoryFromEntity(nameKey, box, f.entity, f.dimId);
				return mk(S.CONFLICT, { ...fromEntry(entry), reason: "multiple-entities", entities: found.map(f => f.entity), entityId: found.map(f => f.entity.id).join(",") });
			}
			log.entity("resolve: UNAVAILABLE", { shop: nameKey, box, entityId: entry.entityId, legacy: entry.legacyUnresolved === true });
			return mk(S.UNAVAILABLE, { ...fromEntry(entry), reason: entry.legacyUnresolved ? "legacy-unresolved" : "entity-not-loaded" });
		}

		// 3) Chưa có directory — quét tag để migrate world cũ.
		const found = this._scanTag(nameKey, box);
		if (found.length === 1) {
			log.entity("resolve: legacy entity adopted", { shop: nameKey, box, entityId: found[0].entity.id });
			return accept(found[0].entity, found[0].dimId);
		}
		if (found.length > 1) {
			this._logConflict(nameKey, box, { reason: "multiple-entities-no-dir", entityIds: found.map(f => f.entity.id) });
			for (const f of found) this._syncDirectoryFromEntity(nameKey, box, f.entity, f.dimId);
			return mk(S.CONFLICT, { reason: "multiple-entities", entities: found.map(f => f.entity), entityId: found.map(f => f.entity.id).join(",") });
		}

		// 4) Không có entity. DP display data có item ⇒ legacy unresolved, KHÔNG EMPTY.
		if (this._boxHasDpData(nameKey, box)) {
			this._markLegacyUnresolved(nameKey, box, { reason: "legacy-dp-without-entity" });
			return mk(S.UNAVAILABLE, { reason: "legacy-unresolved", ...fromEntry(this._readDirectory(nameKey)?.entries?.[String(box)]) });
		}
		return mk(S.EMPTY);
	}

	/** Wrapper tương thích cho các nội bộ cũ: trả entity hoặc null, không spawn. */
	_findExistingEntity(nameKey, boxIndex = 1) {
		return this.resolve(nameKey, boxIndex, null).entity;
	}

	/** Status của box chứa một logical slot — dùng cho UI/migration guard. */
	getBoxStatus(nameKey, slot) {
		const { box } = this._compute(slot);
		return this.resolve(nameKey, box, null);
	}

	_getContainer(entity) {
		if (!entity) return null;
		try {
			const invComp = entity.getComponent("minecraft:inventory");
			return invComp?.container ?? null;
		} catch (_) {
			// Entity invalid / nằm ở chunk đã unload → KHÔNG được coi là rỗng.
			return null;
		}
	}

	_compute(idSlot) {
		const box = Math.floor(idSlot / this.MAX_SLOTS) + 1;
		const local = idSlot % this.MAX_SLOTS;
		return { box, local };
	}

	/**
	 * Xoá entity nếu container rỗng.
	 * Box > 1: luôn xoá khi rỗng (không còn slot nào dùng).
	 * Box 1: chỉ xoá khi shop không còn bất kỳ box nào khác — tránh việc
	 * box 1 rỗng tích tụ vĩnh viễn (bug cũ chỉ xoá box > 1 nên rác dần).
	 */
	_pruneBoxIfEmpty(nameKey, box, entity) {
		if (!entity) return;
		const cont = this._getContainer(entity);
		if (!cont) return;
		let hasAny = false;
		for (let i = 0; i < this.MAX_SLOTS; i++) {
			if (cont.getItem(i)) {
				hasAny = true;
				break;
			}
		}
		if (hasAny) return;

		if (box > 1) {
			this._clearEntityCache(nameKey, box);
			this.forceRemoveEntity(entity);
			return;
		}

		// box === 1: chỉ dọn nếu không còn box nào khác của shop còn item.
		try {
			for (let b = 2; b <= 10; b++) {
				const other = this._findExistingEntity(nameKey, b);
				if (!other) continue;
				const oc = this._getContainer(other);
				if (!oc) continue;
				for (let i = 0; i < this.MAX_SLOTS; i++) {
					if (oc.getItem(i)) return; // shop còn dữ liệu -> giữ box 1
				}
			}
		} catch (_) {}
		this._clearEntityCache(nameKey, 1);
		this.forceRemoveEntity(entity);
	}

	forceRemoveEntity(entity) {
		if (!entity) return;

		// Entity bị xoá thật ⇒ bỏ metadata trỏ tới nó. Không đụng entry của
		// entity khác, kể cả trong cùng shop.
		this._removeDirectoryEntryForEntity(entity);

		// Entity sắp chết → MỌI ItemStack lấy từ nó sẽ thành invalid.
		// Bắt buộc dọn live cache của shop tương ứng, nếu không lần đọc sau
		// sẽ nhận handle chết (getComponent throw).
		// Tìm nameKey từ tag `shopstorage:<nameKey>#<box>` của entity.
		try {
			const tags = (typeof entity.getTags === "function") ? entity.getTags() : [];
			for (const t of tags) {
				if (typeof t === "string" && t.startsWith(this.baseNamespace + ":")) {
					const m = t.match(new RegExp("^" + this.baseNamespace + ":(.+)#\\d+$"));
					if (m) this._clearLiveFor(m[1]);
				}
			}
		} catch (_) {}

		for (const key of this._entityCache.keys()) {
			const c = this._entityCache.get(key);
			if (c && typeof entity.id === "string" && c.entityId === entity.id) {
				this._entityCache.delete(key);
			}
		}

		const safeRemove = (ent) => {
			try {
				if (!ent) return;


				try {
					if (ent.location) {
						const loc = ent.location;
						ent.teleport({ x: loc.x, y: -300, z: loc.z });
					}
				} catch (_) {}

				try {
					const health = ent.getComponent("minecraft:health");
					if (health) {
						health.setCurrentValue(0);
					}
				} catch (e) {
					if (!String(e).includes("InvalidEntityError")) {
						log.err("entity", e, { action: "safeRemove health" });
					}
				}

				try {
					if (typeof ent.kill === "function") ent.kill();
				} catch (e) {
					if (!String(e).includes("InvalidEntityError")) {
						log.err("entity", e, { action: "safeRemove kill" });
					}
				}
				try {
					if (typeof ent.remove === "function") ent.remove();
				} catch (e) {
					if (!String(e).includes("InvalidEntityError")) {
						log.err("entity", e, { action: "safeRemove remove" });
					}
				}
			} catch (e) {
				if (!String(e).includes("InvalidEntityError")) {
					log.err("entity", e, { action: "forceRemoveEntity" });
				}
			}
		};

		log.entity("REMOVE entity", {
			entityId: entity && entity.id,
			typeId: entity && entity.typeId,
			tags: (() => { try { return entity.getTags(); } catch (_) { return null; } })(),
		});
		safeRemove(entity);

		// Nếu lần remove đồng bộ không ăn (entity vẫn còn sống), thử lại ở tick sau.
		// Tránh log InvalidEntityError thừa khi entity đã biến mất.
		try {
			mc.system.run(() => {
				try {
					// isValid là thuộc tính boolean trong Bedrock API.
					if (typeof entity.isValid === "boolean" && !entity.isValid) return;
				} catch (_) {
					return; // entity đã invalid -> không cần retry
				}
				log.entity("REMOVE retry next tick", { entityId: entity && entity.id });
				safeRemove(entity);
			});
		} catch (e) {
			log.err("entity", e, { action: "schedule remove retry" });
		}
	}

	get(player, nameKey, slot) {
		// Ưu tiên live cache (đã có ItemStack thật, khỏi đụng entity).
		const key = this._liveKey(nameKey, slot);
		if (this._liveCache.has(key)) {
			const cached = this._liveCache.get(key);
			if (cached === null) return undefined; // biết chắc trống
			if (this._isStackAlive(cached)) {
				this._liveStats.hit++;
				return cached.clone();
			}
			this._liveStats.invalid++;
			this._liveCache.delete(key);
		}

		const { box, local } = this._compute(slot);
		const entity = this._findExistingEntity(nameKey, box);
		const container = this._getContainer(entity);
		if (!container) return undefined;

		try {
			const item = container.getItem(local);
			if (item) {
				const clone = item.clone();
				// Làm ấm live cache để lần sau khỏi đọc entity.
				this._setLive(nameKey, slot, clone);
				return clone.clone();
			}
			this._liveCache.set(key, null);
			this._boundLiveCache();
			return undefined;
		} catch (_) {
			return undefined;
		}
	}

	/**
	 * Giao dịch rút 1 slotstorage → inventory. TOÀN BỘ chạy đồng bộ trong 1 tick
	 * và giữ khóa "player|nameKey|slot" suốt giao dịch (chống double-submit).
	 *
	 * Thứ tự an toàn chống nhân đôi:
	 *  1. resolve phải FOUND + đúng 1 entity + container đọc được. Nếu
	 *     UNAVAILABLE/CONFLICT ⇒ TỪ CHỐI, không đụng inventory/cache/DP.
	 *  2. Đọc ItemStack thật từ container → escrow (clone).
	 *  3. Xoá slot khỏi entity NGAY (chưa prune) → cập nhật RAM/live/DP.
	 *  4. Gọi deliver(itemClone): caller addItem vào inventory và trả về
	 *     leftover (ItemStack phần không thêm được) hoặc undefined.
	 *  5. Tính phần ĐÃ thêm = escrow.amount - leftover.amount:
	 *       - thêm hết (leftover rỗng)      → xong, prune box nếu rỗng.
	 *       - thêm một phần                 → trả phần CÒN LẠI vào đúng slot cũ.
	 *       - không thêm được (full)        → trả TOÀN BỘ escrow vào slot cũ.
	 *     Không bao giờ có trạng thái "item vừa ở túi vừa ở kho".
	 *
	 * @param deliver (itemStack) => ItemStack|undefined  (leftover từ addItem)
	 * @returns {{ok:boolean,status:string,reason:string|null,added:number,leftover:number}}
	 */
	withdraw(player, nameKey, slot, deliver) {
		const lockKey = (player && player.id ? player.id : "?") + "|" + nameKey + "|" + slot;
		if (this._withdrawLocks.has(lockKey)) {
			return { ok: false, status: "BUSY", reason: "operation-in-progress", added: 0, leftover: 0 };
		}
		this._withdrawLocks.add(lockKey);
		try {
			const { box, local } = this._compute(slot);
			const status = this.resolve(nameKey, box, player);
			if (status.status === this.STATUS.UNAVAILABLE || status.status === this.STATUS.CONFLICT || status.entities.length > 1) {
				log.w("entity", "withdraw refused: storage not readable", {
					shop: nameKey, box, slot, status: status.status, reason: status.reason,
				});
				return { ok: false, status: status.status, reason: status.reason || "storage-unavailable", added: 0, leftover: 0 };
			}
			if (status.status !== this.STATUS.FOUND || !status.entity) {
				return { ok: false, status: this.STATUS.EMPTY, reason: "empty", added: 0, leftover: 0 };
			}

			const entity = status.entity;
			const container = this._getContainer(entity);
			if (!container) return { ok: false, status: this.STATUS.UNAVAILABLE, reason: "container-unavailable", added: 0, leftover: 0 };

			let escrow;
			try {
				const source = container.getItem(local);
				if (!source) {
					this._setLive(nameKey, slot, null);
					return { ok: false, status: this.STATUS.EMPTY, reason: "empty", added: 0, leftover: 0 };
				}
				escrow = source.clone();
			} catch (e) {
				log.err("disk", e, { action: "withdraw.read", shop: nameKey, slot });
				return { ok: false, status: this.STATUS.UNAVAILABLE, reason: "read-failed", added: 0, leftover: 0 };
			}

			const expected = escrow.amount > 0 ? escrow.amount : 1;
			// 3) Xoá khỏi entity TRƯỚC khi giao item cho inventory. Chưa prune —
			//    prune chỉ sau khi biết delivery thành công (tránh khoảng trống rollback).
			try {
				container.setItem(local, undefined);
				this._ramSetSlot(nameKey, slot, null);
				this._setLive(nameKey, slot, null);
				deleteShulkerCache(nameKey, slot);
				this.markStorageDirty();
			} catch (e) {
				log.err("disk", e, { action: "withdraw.remove", shop: nameKey, slot });
				return { ok: false, status: "ERROR", reason: "remove-failed", added: 0, leftover: 0 };
			}

			// 4) Giao cho caller (inventory.addItem). Nếu ném lỗi → coi như không thêm được.
			let added = 0;
			let left;
			try {
				left = (typeof deliver === "function") ? deliver(escrow.clone()) : undefined;
				const leftAmount = (left && typeof left.amount === "number" && left.amount > 0) ? left.amount : 0;
				added = Math.max(0, expected - leftAmount);
			} catch (e) {
				log.err("flow", e, { action: "withdraw.deliver", shop: nameKey, slot });
				added = 0;
				left = escrow.clone();
			}

			const settle = (restStack) => {
				try {
					const cont = this._getContainer(entity);
					if (cont && restStack) {
						cont.setItem(local, restStack);
						this._ramSetSlot(nameKey, slot, restStack);
						this._setLive(nameKey, slot, restStack);
						this.markStorageDirty();
					} else if (cont) {
						this._ramSetSlot(nameKey, slot, null);
						this._setLive(nameKey, slot, null);
						this.markStorageDirty();
					} else {
						return false;
					}
					if (added > 0) {
						try { if (this._getContainer(entity)) this._pruneBoxIfEmpty(nameKey, box, entity); } catch (_) {}
					}
					return true;
				} catch (e) {
					log.err("disk", e, { action: "withdraw.settle", shop: nameKey, slot });
					return false;
				}
			};

			/**
			 * Phương án dự phòng khi không ghi lại được phần dư vào entity đã
			 * resolve ở bước 1. Thử ghi lại qua _writeSlot (resolve lại, có thể
			 * spawn entity mới gần player). Nếu vẫn hỏng, drop vật phẩm tại chân
			 * player để KHÔNG bao giờ mất đồ; trả về kênh phục hồi để caller báo.
			 * Trả: "slot" | "dropped" | "lost".
			 */
			const recoverRemainder = (stack) => {
				if (!stack) return "none";
				// Nếu slot vật lý thực sự đã có item (setItem thành công rồi mới lỗi ở
				// bước sau) thì coi như đã khôi phục, tránh nhân đôi khi drop thêm.
				try {
					const cont = this._getContainer(entity);
					if (cont?.getItem(local)) return "slot";
				} catch (_) {}
				try {
					const w = this._writeSlot(player, nameKey, slot, stack);
					if (w?.ok) return "slot";
				} catch (_) {}
				try {
					if (player?.isValid !== false && player?.dimension?.spawnItem && player?.location) {
						player.dimension.spawnItem(stack.clone ? stack.clone() : stack, player.location);
						return "dropped";
					}
				} catch (e) {
					log.err("disk", e, { action: "withdraw.recover.drop", shop: nameKey, slot });
				}
				return "lost";
			};

			if (added <= 0) {
				// Không thêm được gì → trả TOÀN BỘ về slot cũ (fail-closed, không mất đồ).
				if (!settle(escrow)) {
					const via = recoverRemainder(escrow);
					log.err("disk", new Error("withdraw full-rollback settle failed"), {
						action: "withdraw.rollback", shop: nameKey, slot, typeId: escrow.typeId,
						amount: expected, recoveredVia: via,
					});
					return {
						ok: false, status: "ERROR",
						reason: via === "dropped" ? "rollback-dropped-at-feet" : (via === "slot" ? "rollback-retried" : "rollback-failed"),
						added: 0, leftover: expected, recoveredVia: via,
					};
				}
				log.flow("withdraw: full rollback", { shop: nameKey, slot, typeId: escrow.typeId });
				return { ok: false, status: "FULL", reason: "inventory-full", added: 0, leftover: expected };
			}

			if (added < expected) {
				// Thêm một phần → trả phần CÒN LẠI về đúng slot cũ.
				let rest = null;
				try { rest = escrow.clone(); rest.amount = expected - added; } catch (_) { rest = escrow.clone(); }
				if (!settle(rest)) {
					const via = recoverRemainder(rest);
					log.err("disk", new Error("withdraw partial-rollback settle failed"), {
						action: "withdraw.partial-rollback", shop: nameKey, slot, added,
						typeId: rest.typeId, amount: rest.amount, recoveredVia: via,
					});
					// Phần đã thêm vẫn ở túi player (không nhân đôi). Không báo ok: true
					// giả khi phần dư chắc chắn chưa về kho.
					return {
						ok: false, status: "ERROR",
						reason: via === "dropped" ? "partial-dropped-at-feet" : (via === "slot" ? "partial-retried" : "partial-rollback-failed"),
						added, leftover: expected - added, recoveredVia: via,
					};
				}
				log.flow("withdraw: partial", { shop: nameKey, slot, added, leftover: expected - added });
				return { ok: true, status: this.STATUS.FOUND, reason: "partial", added, leftover: expected - added };
			}

			if (!settle(null)) {
				// Item đã vào túi player và slot đã cleared ở bước 3; lỗi ở đây chỉ là
				// cache/prune. Không mất đồ, nhưng không giả vờ mọi thứ sạch sẽ.
				log.w("disk", "withdraw settle(null) failed (cache only)", { action: "withdraw.settle", shop: nameKey, slot });
			}
			log.flow("withdraw: done", { shop: nameKey, slot, typeId: escrow.typeId, added });
			return { ok: true, status: this.STATUS.FOUND, reason: null, added, leftover: 0 };
		} finally {
			this._withdrawLocks.delete(lockKey);
		}
	}

	/**
	 * Ghi 1 slot. Trả {ok, status, reason} để caller UI biết tại sao bị từ chối.
	 * Nguyên tắc: UNAVAILABLE/CONFLICT ⇒ KHÔNG spawn, KHÔNG đụng RAM/live/DP.
	 */
	_writeSlot(player, nameKey, slot, item) {
		const { box, local } = this._compute(slot);
		log.flow("set", {
			shop: nameKey, slot, box, local,
			item: item ? (item.typeId ?? "?") : null,
			amount: item ? item.amount : 0,
		});
		const status = this.resolve(nameKey, box, player);
		if (status.status === this.STATUS.UNAVAILABLE || status.status === this.STATUS.CONFLICT || status.entities.length > 1) {
			log.w("entity", "set refused: storage not writable", {
				shop: nameKey, box, slot, status: status.status, reason: status.reason,
				entityId: status.entityId,
			});
			return { ok: false, status: status.status, reason: status.reason || "storage-unavailable", box };
		}

		let entity = status.status === this.STATUS.FOUND ? status.entity : this._spawnEntity(nameKey, box, player);
		if (!entity) return { ok: false, status: this.STATUS.UNAVAILABLE, reason: "spawn-failed", box };
		const container = this._getContainer(entity);
		if (!container) return { ok: false, status: this.STATUS.UNAVAILABLE, reason: "container-unavailable", box };

		try {
			const isClear = !item;
			container.setItem(local, item ? item.clone() : undefined);
			// RAM-first: UI đọc được ngay, DP ghi gộp theo interval.
			this._ramSetSlot(nameKey, slot, isClear ? null : item);
			// Live cache: ItemStack thật, dùng cho so khớp NBT chính xác.
			this._setLive(nameKey, slot, isClear ? null : item);
			if (isClear) {
				deleteShulkerCache(nameKey, slot);
				this._clearEntityCache(nameKey, box);
				if (this._getContainer(entity)) this._pruneBoxIfEmpty(nameKey, box, entity);
			} else if (item && item.typeId.includes("shulker_box")) {
				readShulker(item, player, nameKey, slot);
			}
			this.markStorageDirty();
			return { ok: true, status: this.STATUS.FOUND, reason: null, box };
		} catch (e) {
			log.err("disk", e, { action: "_writeSlot", shop: nameKey, slot });
			return { ok: false, status: "ERROR", reason: "write-failed", box };
		}
	}

	/** API cũ: boolean. Call site quan trọng nên dùng setWithStatus(). */
	set(player, nameKey, slot, item, callback) {
		const result = this._writeSlot(player, nameKey, slot, item);
		if (typeof callback === "function") callback(result.ok);
		return result.ok;
	}

	/** API mới cho UI/admin: phân biệt rõ unavailable/conflict. */
	setWithStatus(player, nameKey, slot, item) {
		return this._writeSlot(player, nameKey, slot, item);
	}

	/**
	 * Thêm item vào slot trống. KHÔNG spawn entity thay thế khi có bất kỳ box
	 * nào đang UNAVAILABLE/CONFLICT — nếu không, item sẽ bị ghi vào entity mới
	 * trong khi entity cũ (có dữ liệu) vẫn tồn tại → duplicate.
	 */
	_addWithStatus(player, nameKey, item) {
		if (!item) return { ok: false, status: "NO_ITEM", reason: "no-item" };
		log.flow("add", { shop: nameKey, item: item.typeId, amount: item.amount });
		const MAX_BOX = 10;
		const blockers = [];
		const place = (entity, container, box, local) => {
			try {
				container.setItem(local, item.clone());
				const logicalSlot = (box - 1) * this.MAX_SLOTS + local;
				this._ramSetSlot(nameKey, logicalSlot, item);
				this._setLive(nameKey, logicalSlot, item);
				this.markStorageDirty();
				if (item.typeId.includes("shulker_box")) readShulker(item, player, nameKey, logicalSlot);
				log.flow("add → placed", { shop: nameKey, box, local, slot: logicalSlot });
				return { ok: true, status: this.STATUS.FOUND, reason: null, slot: logicalSlot };
			} catch (e) {
				log.err("disk", e, { action: "add.place", shop: nameKey, box, local });
				return { ok: false, status: "ERROR", reason: "write-failed", slot: null };
			}
		};

		for (let box = 1; box <= MAX_BOX; box++) {
			const status = this.resolve(nameKey, box, player);
			if (status.status === this.STATUS.UNAVAILABLE || status.status === this.STATUS.CONFLICT || status.entities.length > 1) {
				blockers.push({ box, status: status.status, reason: status.reason });
				continue;
			}
			if (status.status !== this.STATUS.FOUND) continue;
			const container = this._getContainer(status.entity);
			if (!container) { blockers.push({ box, status: this.STATUS.UNAVAILABLE, reason: "container-unavailable" }); continue; }
			for (let i = 0; i < this.MAX_SLOTS; i++) {
				if (!container.getItem(i)) return place(status.entity, container, box, i);
			}
		}

		if (blockers.length) {
			log.w("entity", "add refused: unresolved storage", { shop: nameKey, blockers });
			const worst = blockers.find(b => b.status === this.STATUS.CONFLICT) || blockers[0];
			return { ok: false, status: worst.status, reason: worst.reason || "storage-unavailable", blockers };
		}

		// Mọi box đều EMPTY — an toàn tạo box đầu tiên.
		for (let box = 1; box <= MAX_BOX; box++) {
			const status = this.resolve(nameKey, box, player);
			if (status.status !== this.STATUS.EMPTY) continue;
			const entity = this._spawnEntity(nameKey, box, player);
			const container = this._getContainer(entity);
			if (container) {
				const res = place(entity, container, box, 0);
				if (res.ok) log.flow("add → new box", { shop: nameKey, box, slot: res.slot });
				return res;
			}
			return { ok: false, status: this.STATUS.UNAVAILABLE, reason: "spawn-no-container", box };
		}
		log.w("entity", "no space: too many boxes", { shop: nameKey, maxBoxes: MAX_BOX });
		return { ok: false, status: "FULL", reason: "too-many-boxes" };
	}

	add(player, nameKey, item) { return this._addWithStatus(player, nameKey, item).ok; }
	addWithStatus(player, nameKey, item) { return this._addWithStatus(player, nameKey, item); }

	adds(player, nameKey, items) {
		if (!items || items.length === 0) return false;
		log.flow("adds", { shop: nameKey, count: items.length });
		let success = true;
		for (let i = 0; i < items.length; i++) {
			if (!this.add(player, nameKey, items[i])) success = false;
		}
		log.flow("adds → done", { shop: nameKey, count: items.length, success });
		return success;
	}

	/**
	 * API mới: trả {status, items, details}. Không bao giờ biến UNAVAILABLE hoặc
	 * CONFLICT thành mảng rỗng. UI phải dùng hàm này để phân biệt.
	 */
	getAllDetailed(player, nameKey) {
		const out = { status: this.STATUS.EMPTY, items: [], details: [] };
		const t0 = Date.now();
		let boxes = 0;
		let hasData = false;

		for (let box = 1; box <= 10; box++) {
			const r = this.resolve(nameKey, box, player);
			const detail = { box, status: r.status, reason: r.reason, entityId: r.entityId, dimensionId: r.dimensionId, location: r.location };
			out.details.push(detail);
			if (r.status === this.STATUS.UNAVAILABLE || r.status === this.STATUS.CONFLICT || r.entities.length > 1) continue;
			if (r.status !== this.STATUS.FOUND) continue;

			const container = this._getContainer(r.entity);
			// Chưa truy cập được container ⇒ KHÔNG prune, KHÔNG ghi cache null.
			if (!container) {
				detail.status = this.STATUS.UNAVAILABLE;
				detail.reason = "container-unavailable";
				continue;
			}
			boxes++;
			let boxHasAny = false;
			for (let i = 0; i < this.MAX_SLOTS; i++) {
				let item = null;
				try { item = container.getItem(i); } catch (e) {
					detail.status = this.STATUS.UNAVAILABLE;
					detail.reason = "container-read-failed";
					break;
				}
				if (item) { boxHasAny = true; hasData = true; }
				out.items[(box - 1) * this.MAX_SLOTS + i] = item ? item.clone() : undefined;
			}
			if (detail.status === this.STATUS.FOUND && !boxHasAny) {
				this._pruneBoxIfEmpty(nameKey, box, r.entity);
			}
		}

		if (out.details.some(d => d.status === this.STATUS.CONFLICT)) out.status = this.STATUS.CONFLICT;
		else if (out.details.some(d => d.status === this.STATUS.UNAVAILABLE)) out.status = this.STATUS.UNAVAILABLE;
		else if (boxes > 0 || hasData) out.status = this.STATUS.FOUND;
		let filled = 0;
		for (let i = 0; i < out.items.length; i++) if (out.items[i]) filled++;
		log.ram("getAllDetailed", { shop: nameKey, status: out.status, boxes, slots: out.items.length, filled, ms: Date.now() - t0 });
		return out;
	}

	/** API cũ — vẫn trả array, nhưng caller phải dùng getAllDetailed khi cần phân biệt. */
	getAll(player, nameKey) { return this.getAllDetailed(player, nameKey).items; }

	clear(player, nameKey) {
		if (!nameKey) return;
		log.flow("clear", { shop: nameKey, player: player && player.name });

		// Dọn DP/RAM/live/directory cache đúng một lần, không phụ thuộc entity/dimension.
		// clear() là ý định xoá kho của admin ⇒ directory cũng phải biến mất,
		// nếu không shop sẽ bị kẹt ở trạng thái UNAVAILABLE sau khi xoá.
		this._dirty.delete(nameKey);
		this._dpDelete(nameKey);
		this._ramDelete(nameKey);
		this._clearLiveFor(nameKey);
		this._deleteDirectory(nameKey);
		this.markStorageDirty();

		// Shulker cache: xoá đúng một lần, bất kể shop có entity trong dimension
		// của player hay không (entity có thể nằm ở nether/end).
		try {
			deleteAllForStorage(nameKey);
		} catch (err) {
			log.err("cache", err, { action: "clear deleteAllForStorage", shop: nameKey });
		}

		const tagSet = this._shopTagSet(nameKey);

		// --- Giai đoạn 1: thu thập entity + xoá item ở MỌI dimension, MỌI box ---
		// Mỗi dimension xử lý độc lập: lỗi ở dimension này không dừng các dimension khác.
		const collected = []; // { entity, box, dimName }
		for (const dimName of this._getDimensions()) {
			let dim = null;
			try {
				dim = mc.world.getDimension(dimName);
			} catch (err) {
				log.err("entity", err, { action: "clear getDimension", shop: nameKey, dim: dimName });
				continue;
			}
			if (!dim) continue;

			let found = [];
			try {
				found = this._findShopEntitiesInDimension(dim, tagSet);
			} catch (err) {
				log.err("entity", err, { action: "clear findEntities", shop: nameKey, dim: dimName });
				continue;
			}
			log.entity("clear: found", { shop: nameKey, dim: dimName, found: found.length, boxes: found.map(f => f.box) });

			let processed = 0;
			for (const { entity, box } of found) {
				try {
					const container = this._getContainer(entity);
					if (!container) continue;
					for (let i = 0; i < this.MAX_SLOTS; i++) {
						container.setItem(i, undefined);
					}
					collected.push({ entity, box, dimName });
					processed++;
				} catch (err) {
					log.err("entity", err, { action: "clear wipe container", shop: nameKey, dim: dimName, box, entityId: entity && entity.id });
				}
			}
			log.entity("clear: processed", { shop: nameKey, dim: dimName, found: found.length, processed });
		}

		// --- Giai đoạn 2: prune entity rỗng, xử lý box 1 SAU CÙNG ---
		// Box 1 chỉ bị xoá khi không còn box nào khác có item. Nếu prune ngay
		// trong giai đoạn 1 (box 1 trước), các box sau mới rỗng → box 1 rỗng bị sót.
		const boxOrder = (a, b) => {
			if (a.box === 1 && b.box !== 1) return 1;
			if (a.box !== 1 && b.box === 1) return -1;
			return a.box - b.box;
		};
		collected.sort(boxOrder);
		let pruned = 0;
		for (const { entity, box, dimName } of collected) {
			try {
				this._pruneBoxIfEmpty(nameKey, box, entity);
				pruned++;
			} catch (err) {
				log.err("entity", err, { action: "clear prune", shop: nameKey, dim: dimName, box });
			}
		}
		log.entity("clear: pruned", { shop: nameKey, entities: collected.length, pruned });
	}

	deleteFor(nameKey, player = null) {
		if (!nameKey) return;
		log.flow("deleteFor", { shop: nameKey, player: player && player.name });

		// Xoá DP/RAM/entity/live/directory cache đúng một lần.
		this._dirty.delete(nameKey);
		this._dpDelete(nameKey);
		this._ramDelete(nameKey);
		this._clearEntityCacheFor(nameKey);
		this._clearLiveFor(nameKey);
		this._deleteDirectory(nameKey);
		this.markStorageDirty();

		// Shulker cache — không phụ thuộc có entity hay player.dimension.
		try {
			deleteAllForStorage(nameKey);
		} catch (err) {
			log.err("cache", err, { action: "deleteFor deleteAllForStorage", shop: nameKey });
		}

		// Nhận diện chính xác bằng Set.has() — không substring.
		// "alpha" sẽ KHÔNG khớp tag của "alphabet".
		const tagSet = this._shopTagSet(nameKey);
		let totalFound = 0;
		let totalRemoved = 0;

		// Duyệt đủ 3 dimension, mỗi dimension độc lập try/catch.
		for (const dimName of this._getDimensions()) {
			let dim = null;
			try {
				dim = mc.world.getDimension(dimName);
			} catch (err) {
				log.err("entity", err, { action: "deleteFor getDimension", shop: nameKey, dim: dimName });
				continue;
			}
			if (!dim) continue;

			let found = [];
			try {
				found = this._findShopEntitiesInDimension(dim, tagSet);
			} catch (err) {
				log.err("entity", err, { action: "deleteFor findEntities", shop: nameKey, dim: dimName });
				continue;
			}
			log.entity("deleteFor: found", { shop: nameKey, dim: dimName, found: found.length, boxes: found.map(f => f.box) });
			totalFound += found.length;

			let removed = 0;
			for (const { entity, box } of found) {
				try {
					this.forceRemoveEntity(entity);
					removed++;
				} catch (err) {
					log.err("entity", err, { action: "deleteFor forceRemove", shop: nameKey, dim: dimName, box, entityId: entity && entity.id });
				}
			}
			totalRemoved += removed;
			log.entity("deleteFor: processed", { shop: nameKey, dim: dimName, found: found.length, removed });
		}

		// Dọn cache entity/live/directory lần cuối: forceRemoveEntity có thể đã đụng
		// vào entity ở dimension khác trong lúc retry next tick.
		this._clearEntityCacheFor(nameKey);
		this._clearLiveFor(nameKey);
		this._deleteDirectory(nameKey);
		log.entity("deleteFor: done", { shop: nameKey, found: totalFound, removed: totalRemoved });
	}

	/**
	 * Dọn duplicate. NGUYÊN TẮC BẢO TOÀN DỮ LIỆU:
	 *  - Chuyển item sang ĐÚNG slot tương ứng trên primary khi slot đó trống.
	 *  - TUYỆT ĐỐI không chuyển sang "slot trống đầu tiên" — slot đó có thể thuộc
	 *    công thức/trade khác (mỗi trade 10 slot, storageOffset xác định vùng).
	 *  - Slot đích đã có item ⇒ giữ nguyên cả hai, log conflict, không ghi đè,
	 *    không tự gộp stack.
	 *  - Container không truy cập được ⇒ giữ entity, giữ metadata.
	 *  - Primary được chọn theo directory (ổn định), không theo thứ tự getEntities().
	 */
	cleanupAndMerge(validShopKeys) {
		const dimensions = this._getDimensions();
		let removedCount = 0;
		try {
			for (const dimName of dimensions) {
				let dim;
				try { dim = mc.world.getDimension(dimName); } catch(e) { continue; }
				if (!dim) continue;

				let all = [];
				try { all = dim.getEntities({ type: this.ENTITY_TYPE }) || []; } catch(e) { continue; }

				const groups = {};
				const orphans = [];
				for (const e of all) {
					let tags = [];
					try { tags = (typeof e.getTags === "function") ? e.getTags() : []; } catch (_) {}
					const boxTag = tags.find(t => (typeof t === "string") && t.startsWith(this.baseNamespace + ":"));
					if (!boxTag) { orphans.push(e); continue; }
					const match = boxTag.match(new RegExp("^" + this.baseNamespace + ":(.+)#(\\d+)$"));
					if (match && validShopKeys && !validShopKeys.includes(match[1])) continue;
					if (!groups[boxTag]) groups[boxTag] = { nameKey: match ? match[1] : null, box: match ? Number(match[2]) : null, entities: [] };
					groups[boxTag].entities.push(e);
				}

				this._clearEntityCacheAll();
				for (const e of orphans) {
					// Entity storage mất tag vẫn có thể chứa ItemStack thật (tag bị
					// xoá nhầm / ghi lỗi). Xoá nó = mất đồ vĩnh viễn. Chỉ dọn
					// entity rỗng; entity có item được giữ lại + cảnh báo admin.
					let orphanItems = 0;
					try { orphanItems = this._countItems(e); } catch (_) { orphanItems = -1; }
					if (orphanItems !== 0) {
						log.w("gc", "orphan storage retained (may hold real items)", {
							entityId: (() => { try { return e.id; } catch (_) { return null; } })(),
							dim: dim.id, items: orphanItems,
						});
						continue;
					}
					this.forceRemoveEntity(e);
					removedCount++;
				}

				for (const tag in groups) {
					const { nameKey, box, entities: ents } = groups[tag];
					if (ents.length <= 1) continue;

					// --- Chọn primary ổn định ---
					const dir = nameKey ? this._readDirectory(nameKey) : null;
					const entry = dir?.entries?.[String(box)] || null;
					const directoryPrimary = entry?.entityId ? ents.find(e => { try { return e.id === entry.entityId; } catch (_) { return false; } }) : null;
					let primary = directoryPrimary && this._getContainer(directoryPrimary) ? directoryPrimary : null;
					if (!primary) {
						const sorted = [...ents].sort((a, b) => {
							const diff = this._countItems(b) - this._countItems(a);
							if (diff !== 0) return diff;
							try { return String(a.id).localeCompare(String(b.id)); } catch (_) { return 0; }
						});
						primary = sorted[0];
					}
					if (nameKey && box) this._syncDirectoryFromEntity(nameKey, box, primary, dim.id, { primary: true });
					const primaryCont = this._getContainer(primary);

					for (const duplicate of ents) {
						if (duplicate === primary) continue;
						const duplicateCont = this._getContainer(duplicate);

						if (!primaryCont || !duplicateCont) {
							log.gc("duplicate retained: container unavailable", { tag, primaryId: primary?.id, duplicateId: duplicate?.id });
							continue;
						}

						let hasConflict = false;
						for (let slot = 0; slot < this.MAX_SLOTS; slot++) {
							let dupItem = null;
							try { dupItem = duplicateCont.getItem(slot); } catch (_) { hasConflict = true; break; }
							if (!dupItem) continue;

							let primItem = null;
							try { primItem = primaryCont.getItem(slot); } catch (_) { hasConflict = true; break; }
							if (!primItem) {
								// ĐÚNG slot tương ứng, không tìm slot trống khác.
								try { primaryCont.setItem(slot, dupItem); } catch (_) { hasConflict = true; continue; }
								let moved = null;
								try { moved = primaryCont.getItem(slot); } catch (_) {}
								if (!moved) { hasConflict = true; continue; }
								// Chỉ xoá nguồn SAU KHI đích đã xác nhận có item.
								try { duplicateCont.setItem(slot, undefined); } catch (_) { hasConflict = true; }
								log.gc("duplicate moved to exact slot", { tag, slot, entityId: duplicate.id, typeId: dupItem.typeId });
							} else {
								hasConflict = true;
								this._logConflict(nameKey, box, {
									reason: "slot-conflict", slot,
									entityId: (() => { try { return duplicate.id; } catch (_) { return null; } })(),
									primaryId: (() => { try { return primary.id; } catch (_) { return null; } })(),
									typeId: (() => { try { return dupItem.typeId; } catch (_) { return "?"; } })(),
									primaryTypeId: (() => { try { return primItem.typeId; } catch (_) { return "?"; } })(),
								});
							}
						}

						// Chỉ remove duplicate khi container đọc được VÀ đã thật sự rỗng.
						let dupEmpty = false;
						try { dupEmpty = this._countItems(duplicate) === 0; } catch (_) {}
						if (!hasConflict && dupEmpty) {
							this.forceRemoveEntity(duplicate);
							removedCount++;
						} else {
							log.gc("duplicate retained", { tag, entityId: duplicate.id, hasConflict, dupEmpty });
						}
					}
				}
			}
		} catch (err) {
			log.err("gc", err, { action: "cleanupAndMerge" });
		}

		return removedCount;
	}

	/**
	 * Báo cáo directory cho admin: status hiện tại của từng box được ghi nhận.
	 * Không tạo entity, không sửa dữ liệu.
	 */
	getDirectoryReport() {
		const report = [];
		let ids = [];
		try { ids = (typeof mc.world.getDynamicPropertyIds === "function") ? mc.world.getDynamicPropertyIds() : []; } catch (_) {}
		const names = new Set();
		for (const id of ids) {
			if (typeof id !== "string" || !id.startsWith(this.DP_DIR_PREFIX)) continue;
			const tail = id.slice(this.DP_DIR_PREFIX.length);
			if (tail.startsWith("part:")) continue; // dấu vết phân đoạn, không phải shop
			try { names.add(decodeURIComponent(tail)); } catch (_) { names.add(tail); }
		}
		for (const nameKey of names) {
			const dir = this._readDirectory(nameKey);
			if (!dir) continue;
			for (const key of Object.keys(dir.entries)) {
				const box = Number(key);
				const r = this.resolve(nameKey, box, null);
				report.push({
					nameKey, box, status: r.status, reason: r.reason,
					entityId: r.entityId, dimensionId: r.dimensionId,
					location: r.location || dir.entries[key]?.location || null,
					legacyUnresolved: dir.entries[key]?.legacyUnresolved === true,
					conflicts: Array.isArray(dir.conflicts?.[key]) ? dir.conflicts[key].length : 0,
				});
			}
		}
		return report;
	}

	/**
	 * Recovery có chủ đích của admin: chỉ thử lại sau khi chunk gốc đã load
	 * (player đứng gần vị trí đã ghi nhận, hoặc runtime có isChunkLoaded = true).
	 * KHÔNG tạo ticking area cho mọi kho, KHÔNG spawn entity thay thế.
	 */
	recover(nameKey, box, player = null) {
		const r = this.resolve(nameKey, box, player);
		if (r.status === this.STATUS.FOUND) return { ok: true, status: r.status, entity: r.entity, reason: null };
		const loc = r.location;
		if (player && loc && Number.isFinite(loc.x) && Number.isFinite(loc.z)) {
			let playerDim = null;
			try { playerDim = player.dimension; } catch (_) {}
			if (playerDim && r.dimensionId && playerDim.id && playerDim.id !== r.dimensionId) {
				return { ok: false, status: r.status, reason: "wrong-dimension", location: loc };
			}
			const pl = player.location || { x: 0, y: 0, z: 0 };
			const dx = pl.x - loc.x, dz = pl.z - loc.z;
			if (Math.sqrt(dx * dx + dz * dz) > this.RECOVERY_RADIUS) {
				return { ok: false, status: r.status, reason: "move-near-stored-location", location: loc };
			}
			if (playerDim && typeof playerDim.isChunkLoaded === "function" && !playerDim.isChunkLoaded(loc)) {
				return { ok: false, status: r.status, reason: "chunk-not-loaded", location: loc };
			}
		}
		const found = this._scanTag(nameKey, box);
		if (found.length === 1) {
			this._syncDirectoryFromEntity(nameKey, box, found[0].entity, found[0].dimId);
			const e = found[0].entity;
			this._entityCache.set(nameKey + "#" + box, { dimId: found[0].dimId, entityId: e.id });
			return { ok: !!this._getContainer(e), status: this.STATUS.FOUND, entity: e, reason: this._getContainer(e) ? null : "container-unavailable" };
		}
		if (found.length > 1) {
			this._logConflict(nameKey, box, { reason: "recovery-multiple", entityIds: found.map(f => f.entity.id) });
			return { ok: false, status: this.STATUS.CONFLICT, reason: "multiple-entities", location: loc };
		}
		return { ok: false, status: r.status, reason: r.reason || "entity-not-found", location: loc };
	}

	_countItems(entity) {
		const cont = this._getContainer(entity);
		if (!cont) return 0;
		let count = 0;
		for (let i = 0; i < this.MAX_SLOTS; i++) {
			if (cont.getItem(i)) count++;
		}
		return count;
	}
}

export default new ItemStorage();
