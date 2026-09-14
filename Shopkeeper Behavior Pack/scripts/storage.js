import * as mc from "@minecraft/server";
import { readShulker, deleteShulkerCache, deleteAllForStorage } from "./shulker.js";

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
		this.MAX_SLOTS = 255;
		this.HIDDEN_BASE_X = 2000000;
		this.HIDDEN_BASE_Z = 2000000;
		this.HIDDEN_Y = 50;
		this.DP_PREFIX = "db:shop:";
		/** @type {Map<string,{dimId:string,entityId:string}>} Cache entity reference: key="nameKey#box" -> {dimId, entityId}. Tránh getEntities 3 dimension. */
		this._entityCache = new Map();
		/** @type {Map<string,object>} RAM cache: key="db:shop:<nameKey>" -> JSON.parse(DP). UI đọc từ đây, 0 entity lookup. */
		this._ramCache = new Map();
	}

	/** Đồng bộ RAM cache với DP (gọi khi worldLoad hoặc sau migrate). Đọc DP → RAM. */
	_syncRamFromDp(nameKey) {
		const raw = mc.world.getDynamicProperty(this._dpKey(nameKey));
		if (raw) {
			try { this._ramCache.set(this._dpKey(nameKey), JSON.parse(raw)); } catch (_) {}
		}
	}

	/** Load toàn bộ shop DP vào RAM. Gọi 1 lần ở worldLoad. */
	loadAllToRam() {
		const ids = typeof mc.world.getDynamicPropertyIds === "function" ? mc.world.getDynamicPropertyIds() : [];
		const prefix = this.DP_PREFIX;
		for (let i = 0; i < ids.length; i++) {
			const id = ids[i];
			if (typeof id === "string" && id.startsWith(prefix)) {
				this._syncRamFromDp(id.slice(prefix.length));
			}
		}
		console.warn("[Shopkeeper DB] Loaded", this._ramCache.size, "shops into RAM cache");
	}

	// ====================== DP CACHE LAYER ======================
	_dpKey(nameKey) { return this.DP_PREFIX + nameKey; }

	_itemToPlain(item) {
		if (!item) return null;
		const lore = item.getLore ? item.getLore() ?? [] : [];
		let enchantments = [];
		const ench = item.getComponent ? item.getComponent("minecraft:enchantable") : null;
		if (ench) {
			const list = ench.getEnchantments() || [];
			enchantments = list.map(e => ({ id: e.type.id, level: e.level }));
		}
		let damage = 0;
		const dur = item.getComponent ? item.getComponent("minecraft:durability") : null;
		if (dur) damage = dur.damage || 0;
		return {
			typeId: item.typeId,
			amount: item.amount,
			nameTag: item.nameTag ?? null,
			localizationKey: item.localizationKey ?? null,
			lore,
			enchantments,
			damage,
		};
	}

	_dpSave(nameKey, items) {
		try {
			const obj = { v: 1, items: {}, ts: Date.now() };
			for (let i = 0; i < items.length; i++) {
				if (items[i]) obj.items[String(i)] = this._itemToPlain(items[i]);
			}
			mc.world.setDynamicProperty(this._dpKey(nameKey), JSON.stringify(obj));
		} catch (e) {
			console.warn("[Shopkeeper DB] _dpSave failed:", nameKey, e);
		}
	}

	_dpLoad(nameKey) {
		try {
			const raw = mc.world.getDynamicProperty(this._dpKey(nameKey));
			if (!raw) return null;
			const obj = JSON.parse(raw);
			if (!obj || obj.v !== 1) return null;
			return obj.items;
		} catch (e) {
			return null;
		}
	}

	_dpDelete(nameKey) {
		try {
			mc.world.setDynamicProperty(this._dpKey(nameKey), undefined);
		} catch (_) {}
	}

	_dpRebuildFromEntity(player, nameKey) {
		const items = [];
		for (let box = 1; box <= 10; box++) {
			const entity = this._findExistingEntity(nameKey, box);
			if (!entity) break;
			const container = this._getContainer(entity);
			if (!container) break;
			let hasAny = false;
			for (let i = 0; i < this.MAX_SLOTS; i++) {
				const item = container.getItem(i);
				if (item) hasAny = true;
				items.push(item ? item.clone() : undefined);
			}
			if (!hasAny) break;
		}
		if (items.length > 0) this._dpSave(nameKey, items);
		return items;
	}

	_dpSetSlot(nameKey, slot, item) {
		try {
			let raw = mc.world.getDynamicProperty(this._dpKey(nameKey));
			let obj;
			if (raw) obj = JSON.parse(raw);
			if (!obj || obj.v !== 1) obj = { v: 1, items: {}, ts: Date.now() };
			if (item) obj.items[String(slot)] = this._itemToPlain(item);
			else delete obj.items[String(slot)];
			obj.ts = Date.now();
			mc.world.setDynamicProperty(this._dpKey(nameKey), JSON.stringify(obj));
		} catch (_) {}
	}

	/** Đọc display data từ RAM cache (0 entity lookup, ~1ms). Dùng cho UI render. */
	getDisplayData(nameKey) {
		const cached = this._ramCache.get(this._dpKey(nameKey));
		if (cached && cached.items) return cached.items;
		const dp = this._dpLoad(nameKey);
		if (dp) this._ramCache.set(this._dpKey(nameKey), { v: 1, items: dp });
		return dp || {};
	}

	/** Cập nhật RAM cache sau set/add — đồng bộ với DP write */
	_ramUpdate(nameKey, slot, item) {
		const key = this._dpKey(nameKey);
		let cached = this._ramCache.get(key);
		if (!cached) {
			const dp = this._dpLoad(nameKey);
			cached = dp ? { v: 1, items: dp, ts: Date.now() } : { v: 1, items: {}, ts: Date.now() };
			this._ramCache.set(key, cached);
		}
		if (item) cached.items[String(slot)] = this._itemToPlain(item);
		else delete cached.items[String(slot)];
		cached.ts = Date.now();
	}

	/** Xóa RAM cache của shop */
	_ramDelete(nameKey) {
		this._ramCache.delete(this._dpKey(nameKey));
	}
	// ====================== END DP CACHE LAYER ======================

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

	_getOrCreateEntity(nameKey, boxIndex = 1, player = null) {
		const cacheKey = nameKey + "#" + boxIndex;
		const cached = this._entityCache.get(cacheKey);
		if (cached) {
			try {
				const d = mc.world.getDimension(cached.dimId);
				if (d) {
					const entity = d.getEntity(cached.entityId);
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
		const dimensions = ["overworld", "nether", "the_end"];
		for (const dName of dimensions) {
			try {
				const d = mc.world.getDimension(dName);
				if (!d) continue;
				existing = d.getEntities({ type: "shopkeeper:storage_entity", tags: [tag] });
				if (existing && existing.length > 0) { dim = d; break; }
			} catch (e) {}
		}

		if (existing.length > 0) {
			const e = existing[0];
			if (e && typeof e.id === "string") {
				this._entityCache.set(cacheKey, { dimId: dim.id, entityId: e.id });
			}
			return e;
		}

		let loc;
		if (player && player.location) {
			const p = player.location;
			loc = { x: Math.floor(p.x) + 2, y: Math.floor(p.y) + 8, z: Math.floor(p.z) + 2 };
		} else {
			loc = this._getHiddenLocation(nameKey, boxIndex);
		}

		const entity = dim.spawnEntity("shopkeeper:storage_entity", loc);
		entity.addTag(tag);
		entity.addTag("shopstorage");
		this._clearEntityCache(nameKey, boxIndex);
		entity.nameTag = `§8[Shop §7${nameKey}#${boxIndex}§8]`;
		return entity;
	}

	_findExistingEntity(nameKey, boxIndex = 1) {
		const cacheKey = nameKey + "#" + boxIndex;
		const cached = this._entityCache.get(cacheKey);
		if (cached) {
			try {
				const dim = mc.world.getDimension(cached.dimId);
				if (dim) {
					const entity = dim.getEntity(cached.entityId);
					if (entity) {
						return entity;
					}
				}
			} catch (e) {}
			this._entityCache.delete(cacheKey);
		}

		const tag = this.baseNamespace + ":" + nameKey + "#" + boxIndex;
		const dimensions = ["overworld", "nether", "the_end"];
		for (const dName of dimensions) {
			try {
				const d = mc.world.getDimension(dName);
				if (!d) continue;
				const existing = d.getEntities({ type: "shopkeeper:storage_entity", tags: [tag] });
				if (existing && existing.length > 0) {
					const e = existing[0];
					if (e && typeof e.id === "string") {
						this._entityCache.set(cacheKey, { dimId: d.id, entityId: e.id });
					}
					return e;
				}
			} catch (e) {}
		}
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
		if (!hasAny && box > 1) {
			this._clearEntityCache(nameKey, box);
			this.forceRemoveEntity(entity);
		}
	}

	forceRemoveEntity(entity) {
		if (!entity) return;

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
						console.warn("[Shopkeeper Storage] health set error:", e);
					}
				}

				try {
					if (typeof ent.kill === "function") ent.kill();
				} catch (e) {
					if (!String(e).includes("InvalidEntityError")) {
						console.warn("[Shopkeeper Storage] kill error:", e);
					}
				}
				try {
					if (typeof ent.remove === "function") ent.remove();
				} catch (e) {
					if (!String(e).includes("InvalidEntityError")) {
						console.warn("[Shopkeeper Storage] remove error:", e);
					}
				}
			} catch (e) {
				if (!String(e).includes("InvalidEntityError")) {
					console.warn("[Shopkeeper Storage] forceRemoveEntity error:", e);
				}
			}
		};

		safeRemove(entity);

		try {
			mc.system.run(() => safeRemove(entity));
		} catch (e) {}
	}

	get(player, nameKey, slot) {
		const { box, local } = this._compute(slot);
		const entity = this._findExistingEntity(nameKey, box);
		const container = this._getContainer(entity);
		if (!container) return undefined;

		const item = container.getItem(local);
		return item ? item.clone() : undefined;
	}

	set(player, nameKey, slot, item) {
		const { box, local } = this._compute(slot);
		let entity = this._getOrCreateEntity(nameKey, box, player);
		let container = this._getContainer(entity);

		const doSet = (ent, cont) => {
			if (!cont) return false;
			try {
				const isClear = !item;
				cont.setItem(local, item ? item.clone() : undefined);
				if (isClear) {
					this._dpSetSlot(nameKey, slot, null);
					this._ramUpdate(nameKey, slot, null);
				} else {
					this._dpSetSlot(nameKey, slot, item);
					this._ramUpdate(nameKey, slot, item);
				}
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
				console.warn("[Shopkeeper Storage] set failed:", e);
				return false;
			}
		};

		if (container) {
			const result = doSet(entity, container);
			if (result) {
				this.cleanupAndMerge([nameKey]);
			}
			return result;
		}

		mc.system.run(() => {
			entity = this._getOrCreateEntity(nameKey, box, player);
			container = this._getContainer(entity);
			if (container) {
				doSet(entity, container);
			} else {
				mc.system.run(() => {
					entity = this._getOrCreateEntity(nameKey, box, player);
					container = this._getContainer(entity);
					if (container) {
						doSet(entity, container);
					}
				});
			}
		});
		return true;
	}

	add(player, nameKey, item) {
		if (!item) return false;
		this._dpDelete(nameKey);
		this._ramDelete(nameKey);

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
					if (item.typeId.includes("shulker_box")) {
						readShulker(item, player, nameKey, logicalSlot);
					}
					return true;
				}
				break;
			}
		}

		console.warn("[Shopkeeper Storage] No space in storage for", nameKey, "(too many boxes)");
		return false;
	}

	adds(player, nameKey, items) {
		if (!items || items.length === 0) return false;
		let success = true;
		for (let i = 0; i < items.length; i++) {
			if (!this.add(player, nameKey, items[i])) success = false;
		}
		return success;
	}

	getAll(player, nameKey) {
		const result = [];

		for (let box = 1; box <= 10; box++) {
			const entity = this._findExistingEntity(nameKey, box);
			if (!entity) break;

			const container = this._getContainer(entity);
			if (!container) break;

			let hasAny = false;
			for (let i = 0; i < this.MAX_SLOTS; i++) {
				const item = container.getItem(i);
				if (item) hasAny = true;
				result.push(item ? item.clone() : undefined);
			}

			if (!hasAny) {
				this._pruneBoxIfEmpty(nameKey, box, entity);
				break;
			}
		}
		return result;
	}

	clear(player, nameKey) {
		if (!nameKey) return;
		this._dpDelete(nameKey);
		this._ramDelete(nameKey);
		const dim = (player && player.dimension) ? player.dimension : mc.world.getDimension("overworld");
		for (let box = 1; box <= 10; box++) {
			const tag = this.baseNamespace + ":" + nameKey + "#" + box;
			try {
				const ents = dim.getEntities({
					type: "shopkeeper:storage_entity",
					tags: [tag]
				});
				for (const entity of ents) {
					const container = this._getContainer(entity);
					if (container) {
						for (let i = 0; i < this.MAX_SLOTS; i++) {
							container.setItem(i, undefined);
						}
						deleteAllForStorage(nameKey);
						this._pruneBoxIfEmpty(nameKey, box, entity);
					}
				}
			} catch (err) {
				console.warn("[Shopkeeper Storage] clear error for", nameKey, box, err);
			}
		}
	}

	deleteFor(nameKey, player = null) {
		if (!nameKey) return;
		this._dpDelete(nameKey);
		this._ramDelete(nameKey);
		this._clearEntityCacheFor(nameKey);
		const dim = (player && player.dimension) ? player.dimension : mc.world.getDimension("overworld");

		deleteAllForStorage(nameKey);
		for (let box = 1; box <= 10; box++) {
			const tag = this.baseNamespace + ":" + nameKey + "#" + box;
			try {
				const ents = dim.getEntities({
					type: "shopkeeper:storage_entity",
					tags: [tag]
				});
				for (const e of ents) {
					this.forceRemoveEntity(e);
				}
			} catch (err) {
				console.warn("[Shopkeeper Storage] deleteFor (box) error for", nameKey, box, err);
			}
		}

		try {
			const all = dim.getEntities({
				type: "shopkeeper:storage_entity",
				tags: ["shopstorage"]
			});
			for (const e of all) {
				try {
					const tags = (typeof e.getTags === "function") ? e.getTags() : [];
					if (tags.some(t => t.includes(nameKey))) {
						this.forceRemoveEntity(e);
					}
				} catch (_) {}
			}
		} catch (err) {
			console.warn("[Shopkeeper Storage] deleteFor (broad) error for", nameKey, err);
		}
	}

	cleanupAndMerge(validShopKeys) {
		const dimensions = ["overworld", "nether", "the_end"];
		let removedCount = 0;
		try {
			for (const dimName of dimensions) {
				let dim;
				try { dim = mc.world.getDimension(dimName); } catch(e) { continue; }
				if (!dim) continue;

				let all = [];
				try {
					all = dim.getEntities({ type: "shopkeeper:storage_entity" });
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

						this.forceRemoveEntity(duplicate);
						removedCount++;
					}

			}
			}
		} catch (err) {
			console.warn("[Shopkeeper Storage] cleanupAndMerge error:", err);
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
