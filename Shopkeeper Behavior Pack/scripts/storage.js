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
		// 8,000 UTF-16 units stay below Bedrock's 32,767-byte UTF-8 string limit.
		this.DP_CHUNK_CHARS = 8000;
		this._dpGeneration = 0;
		this._flushFailures = new Map();
		/** @type {Map<string,{dimId:string,entityId:string}>} Cache entity reference: key="nameKey#box" -> {dimId, entityId}. Tránh getEntities 3 dimension. */
		this._entityCache = new Map();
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

	_readStoredDp(nameKey) {
		const raw = mc.world.getDynamicProperty(this._dpKey(nameKey));
		if (!raw) return null;
		const header = JSON.parse(raw);
		if (header?.v !== 3) return header;
		if (!Number.isInteger(header.parts) || header.parts <= 0 || typeof header.generation !== "string") {
			throw new Error("Invalid segmented storage index");
		}
		const prefix = this._dpPartPrefix(nameKey) + header.generation + ":";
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
		const key = this._dpKey(nameKey);
		const oldRaw = mc.world.getDynamicProperty(key);
		const old = oldRaw ? JSON.parse(oldRaw) : null;
		const json = JSON.stringify(obj);
		const written = [];
		try {
			if (json.length <= this.DP_CHUNK_CHARS) mc.world.setDynamicProperty(key, json);
			else {
				const generation = Date.now().toString(36) + "_" + (++this._dpGeneration);
				const prefix = this._dpPartPrefix(nameKey) + generation + ":";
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
			const prefix = this._dpPartPrefix(nameKey) + old.generation + ":";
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

	_getOrCreateEntity(nameKey, boxIndex = 1, player = null) {
		const cacheKey = nameKey + "#" + boxIndex;
		const cached = this._entityCache.get(cacheKey);
		if (cached) {
			try {
				const d = mc.world.getDimension(cached.dimId);
				if (d) {
					const entity = this._getEntityById(d, cached.entityId, cached.dimId);
					if (entity) {
						return entity;
					}
				}
			} catch (e) {}
			this._entityCache.delete(cacheKey);
		}

		const tag = this.baseNamespace + ":" + nameKey + "#" + boxIndex;
		let dim = (player && player.dimension) ? player.dimension : mc.world.getDimension("overworld");

		let existing = [];
		const dimensions = this._getDimensions();
		for (const dName of dimensions) {
			try {
				const d = mc.world.getDimension(dName);
				if (!d) continue;
				existing = d.getEntities({ type: this.ENTITY_TYPE, tags: [tag] });
				if (existing && existing.length > 0) { dim = d; break; }
			} catch (e) {}
		}

		if (existing.length > 0) {
			const e = existing[0];
			if (e && typeof e.id === "string") {
				this._entityCache.set(cacheKey, { dimId: dim.id, entityId: e.id });
				this._boundEntityCache();
			}
			log.entity("getOrCreate: reused", { shop: nameKey, box: boxIndex, dim: dim.id, entityId: e && e.id });
			return e;
		}

		let loc;
		if (player && player.location) {
			const p = player.location;
			loc = { x: Math.floor(p.x) + 2, y: Math.floor(p.y) + 8, z: Math.floor(p.z) + 2 };
			log.entity("getOrCreate: loc near player", { shop: nameKey, box: boxIndex, loc });
		} else {
			loc = this._getHiddenLocation(nameKey, boxIndex);
			log.entity("getOrCreate: loc hidden", { shop: nameKey, box: boxIndex, loc });
		}

		const entity = dim.spawnEntity(this.ENTITY_TYPE, loc);
		entity.addTag(tag);
		entity.addTag("shopstorage");
		this._clearEntityCache(nameKey, boxIndex);
		entity.nameTag = `§8[Shop §7${nameKey}#${boxIndex}§8]`;
		log.entity("getOrCreate: SPAWNED", { shop: nameKey, box: boxIndex, dim: dim.id, entityId: entity.id, loc });
		return entity;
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
	_getEntityById(dim, entityId, dimId) {
		if (!entityId) return null;
		try {
			const e = mc.world.getEntity(entityId);
			if (e && e.isValid) return e;
			return null;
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
					if (e && e.id === entityId) return e;
				} catch (_) {}
			}
		} catch (_) {}
		return null;
	}

	_findExistingEntity(nameKey, boxIndex = 1) {
		const cacheKey = nameKey + "#" + boxIndex;
		const cached = this._entityCache.get(cacheKey);
		if (cached) {
			try {
				const dim = mc.world.getDimension(cached.dimId);
				if (dim) {
					const entity = this._getEntityById(dim, cached.entityId, cached.dimId);
					if (entity) {
						log.entity("find: cached id OK", { shop: nameKey, box: boxIndex, entityId: cached.entityId, dim: cached.dimId });
						return entity;
					}
					log.entity("find: cached id gone", { shop: nameKey, box: boxIndex, entityId: cached.entityId, dim: cached.dimId });
				}
			} catch (e) {
				log.err("entity", e, { action: "find: _getEntityById", shop: nameKey, box: boxIndex });
			}
			this._entityCache.delete(cacheKey);
		}

		const tag = this.baseNamespace + ":" + nameKey + "#" + boxIndex;
		const dimensions = this._getDimensions();
		for (const dName of dimensions) {
			try {
				const d = mc.world.getDimension(dName);
				if (!d) continue;
				const existing = d.getEntities({ type: this.ENTITY_TYPE, tags: [tag] });
				if (existing && existing.length > 0) {
					const e = existing[0];
					if (e && typeof e.id === "string") {
						this._entityCache.set(cacheKey, { dimId: d.id, entityId: e.id });
						this._boundEntityCache();
					}
					log.entity("find: scanned hit", { shop: nameKey, box: boxIndex, dim: dName, entityId: e && e.id, found: existing.length });
					return e;
				}
			} catch (e) {
				log.err("entity", e, { action: "find: getEntities", shop: nameKey, box: boxIndex, dim: dName });
			}
		}
		log.entity("find: NOT FOUND", { shop: nameKey, box: boxIndex, tag });
		return null;
	}

	_getContainer(entity) {
		if (!entity) return null;
		const invComp = entity.getComponent("minecraft:inventory");
		return invComp?.container ?? null;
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

	set(player, nameKey, slot, item, callback) {
		const { box, local } = this._compute(slot);
		log.flow("set", {
			shop: nameKey, slot, box, local,
			item: item ? (item.typeId ?? "?") : null,
			amount: item ? item.amount : 0,
		});
		let entity = this._getOrCreateEntity(nameKey, box, player);
		let container = this._getContainer(entity);

		const doSet = (ent, cont) => {
			if (!cont) return false;
			try {
				const isClear = !item;
				cont.setItem(local, item ? item.clone() : undefined);
				// RAM-first: UI đọc được ngay, DP ghi gộp theo interval.
				this._ramSetSlot(nameKey, slot, isClear ? null : item);
				// Live cache: ItemStack thật, dùng cho so khớp NBT chính xác.
				this._setLive(nameKey, slot, isClear ? null : item);
				if (isClear) {
					deleteShulkerCache(nameKey, slot);
					this._clearEntityCache(nameKey, box);
					if (ent) {
						this._pruneBoxIfEmpty(nameKey, box, ent);
					}
				} else {
					if (item && item.typeId.includes("shulker_box")) {
						readShulker(item, player, nameKey, slot);
					}
				}
				return true;
			} catch (e) {
				log.err("disk", e, { action: "set" });
				return false;
			}
		};

		if (container) {
			const result = doSet(entity, container);
			if (typeof callback === 'function') callback(result);
			// KHÔNG gọi cleanupAndMerge ở đây: nó quét entity cả 3 dimension.
			// Việc gộp/dọn đã có GC định kỳ lo, và chỉ chạy khi storage bẩn.
			if (result) {
				this.markStorageDirty();
			}
			return result;
		}

		mc.system.run(() => {
			entity = this._getOrCreateEntity(nameKey, box, player);
			container = this._getContainer(entity);
			if (container) {
				const res = doSet(entity, container);
				if (res) this.markStorageDirty();
				if (typeof callback === 'function') callback(res);
			} else {
				mc.system.run(() => {
					entity = this._getOrCreateEntity(nameKey, box, player);
					container = this._getContainer(entity);
					if (container) {
						const res = doSet(entity, container);
						if (res) this.markStorageDirty();
						if (typeof callback === 'function') callback(res);
					} else {
						log.err("entity", new Error("No container after set retries"), { action: "set", shop: nameKey, slot });
						if (typeof callback === 'function') callback(false);
					}
				});
			}
		});
		return true;
	}

	add(player, nameKey, item) {
		if (!item) return false;
		log.flow("add", { shop: nameKey, item: item.typeId, amount: item.amount });
		// KHÔNG xoá display data ở đây. Bản cũ gọi _dpDelete + _ramDelete khiến
		// mọi UI đang cache bị mất dữ liệu và phải đọc lại entity. add() chỉ nên
		// thêm vào slot trống và ghi RAM tương ứng.

		const MAX_BOX = 10;

		for (let box = 1; box <= MAX_BOX; box++) {
			const entity = this._findExistingEntity(nameKey, box);
			if (!entity) continue;
			const container = this._getContainer(entity);
			if (!container) continue;
			for (let i = 0; i < this.MAX_SLOTS; i++) {
				if (!container.getItem(i)) {
					container.setItem(i, item.clone());
					const logicalSlot = (box - 1) * this.MAX_SLOTS + i;
					this._ramSetSlot(nameKey, logicalSlot, item);
					this._setLive(nameKey, logicalSlot, item);
					this.markStorageDirty();
					log.flow("add → placed", { shop: nameKey, box, local: i, slot: logicalSlot });
					if (item.typeId.includes("shulker_box")) {
						readShulker(item, player, nameKey, logicalSlot);
					}
					return true;
				}
			}
		}

		for (let box = 1; box <= MAX_BOX; box++) {
			if (!this._findExistingEntity(nameKey, box)) {
				const entity = this._getOrCreateEntity(nameKey, box, player);
				const container = this._getContainer(entity);
				if (container) {
					container.setItem(0, item.clone());
					const logicalSlot = (box - 1) * this.MAX_SLOTS;
					this._ramSetSlot(nameKey, logicalSlot, item);
					this._setLive(nameKey, logicalSlot, item);
					this.markStorageDirty();
					log.flow("add → new box", { shop: nameKey, box, slot: logicalSlot });
					if (item.typeId.includes("shulker_box")) {
						readShulker(item, player, nameKey, logicalSlot);
					}
					return true;
				}
				break;
			}
		}

		log.w("entity", "no space: too many boxes", { shop: nameKey, maxBoxes: 10 });
		return false;
	}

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

	getAll(player, nameKey) {
		const result = [];
		const t0 = Date.now();
		let boxes = 0;

		for (let box = 1; box <= 10; box++) {
			const entity = this._findExistingEntity(nameKey, box);
			if (!entity) continue;
			boxes++;

			const container = this._getContainer(entity);
			if (!container) continue;

			let hasAny = false;
			for (let i = 0; i < this.MAX_SLOTS; i++) {
				const item = container.getItem(i);
				if (item) hasAny = true;
				result[(box - 1) * this.MAX_SLOTS + i] = item ? item.clone() : undefined;
			}

			if (!hasAny) {
				this._pruneBoxIfEmpty(nameKey, box, entity);
			}
		}
		let filled = 0;
		for (let i = 0; i < result.length; i++) if (result[i]) filled++;
		log.ram("getAll", { shop: nameKey, boxes, slots: result.length, filled, ms: Date.now() - t0 });
		return result;
	}

	clear(player, nameKey) {
		if (!nameKey) return;
		log.flow("clear", { shop: nameKey, player: player && player.name });

		// Dọn DP/RAM/live cache đúng một lần, không phụ thuộc entity/dimension.
		this._dirty.delete(nameKey);
		this._dpDelete(nameKey);
		this._ramDelete(nameKey);
		this._clearLiveFor(nameKey);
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

		// Xoá DP/RAM/entity cache/live cache đúng một lần.
		this._dirty.delete(nameKey);
		this._dpDelete(nameKey);
		this._ramDelete(nameKey);
		this._clearEntityCacheFor(nameKey);
		this._clearLiveFor(nameKey);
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

		// Dọn cache entity/live lần cuối: forceRemoveEntity có thể đã đụng vào entity
		// ở dimension khác trong lúc retry next tick.
		this._clearEntityCacheFor(nameKey);
		this._clearLiveFor(nameKey);
		log.entity("deleteFor: done", { shop: nameKey, found: totalFound, removed: totalRemoved });
	}

	cleanupAndMerge(validShopKeys) {
		const dimensions = this._getDimensions();
		let removedCount = 0;
		try {
			for (const dimName of dimensions) {
				let dim;
				try { dim = mc.world.getDimension(dimName); } catch(e) { continue; }
				if (!dim) continue;

				let all = [];
				try {
					all = dim.getEntities({ type: this.ENTITY_TYPE });
				} catch(e) { continue; }

				const groups = {};
				const orphans = [];

				for (const e of all) {
					const tags = (typeof e.getTags === "function") ? e.getTags() : [];
					const boxTag = tags.find(t => t.startsWith(this.baseNamespace + ":"));

					if (!boxTag) {
						orphans.push(e);
						continue;
					}

					const match = boxTag.match(new RegExp("^" + this.baseNamespace + ":(.+)#\\d+$"));
					if (match) {
						const nameKey = match[1];
						if (validShopKeys && !validShopKeys.includes(nameKey)) {
							continue;
						}
					}

					if (!groups[boxTag]) groups[boxTag] = [];
					groups[boxTag].push(e);
				}

				this._clearEntityCacheAll();
				for (const e of orphans) {
					this.forceRemoveEntity(e);
					removedCount++;
				}

				let duplicateCount = 0;
				for (const tag in groups) {
					const ents = groups[tag];
					if (ents.length <= 1) continue;

					duplicateCount += (ents.length - 1);
					ents.sort((a, b) => this._countItems(b) - this._countItems(a));

					const primary = ents[0];
					const primaryCont = this._getContainer(primary);

					for (let i = 1; i < ents.length; i++) {
						const duplicate = ents[i];
						const duplicateCont = this._getContainer(duplicate);

						if (primaryCont && duplicateCont) {
							for (let slot = 0; slot < this.MAX_SLOTS; slot++) {
								const dupItem = duplicateCont.getItem(slot);
								if (dupItem) {
									const primItem = primaryCont.getItem(slot);
									if (!primItem) {
										primaryCont.setItem(slot, dupItem);
										duplicateCont.setItem(slot, undefined);
									} else {
										for (let emptySlot = 0; emptySlot < this.MAX_SLOTS; emptySlot++) {
											if (!primaryCont.getItem(emptySlot)) {
												primaryCont.setItem(emptySlot, dupItem);
												duplicateCont.setItem(slot, undefined);
												break;
											}
										}
									}
								}
							}
						}

						// Unloaded containers and overflow duplicates must retain their physical items.
						if (primaryCont && duplicateCont && this._countItems(duplicate) === 0) {
							this.forceRemoveEntity(duplicate);
							removedCount++;
						} else {
							log.gc("duplicate retained: container unavailable or items remain", { tag, entityId: duplicate.id });
						}
					}

			}
			}
		} catch (err) {
			log.err("gc", err, { action: "cleanupAndMerge" });
		}

		return removedCount;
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
