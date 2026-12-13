import * as mc from "@minecraft/server";
import { log } from "./logger.js";

/**
 * Balo di động: item `shopkeeper:balo` gọi một entity container `shopkeeper:balo`.
 *
 * - Entity có `minecraft:inventory` với `container_type: "container"` nên tap vào
 *   là mở được như chest. `private` phải tắt: vanilla chỉ dùng nó cho ô nội bộ
 *   (giao dịch dân làng, ô đồ của gấu trúc) và nó ẩn luôn thao tác mở container.
 *   `restrict_to_owner` cũng tắt vì engine không gán owner cho entity do script
 *   summon; quyền mở chặn ở `playerInteractWithEntity` (admin được mở).
 * - Khi admin cầm item, entity luôn được kéo về đúng trước mặt theo hướng nhìn
 *   (kiểu `^ ^ ^1.8`, tính cả pitch).
 * - Khi thả item, entity được đưa xuống dưới chân để khuất tầm nhìn và giữ chunk
 *   bằng tickingarea để không bị unload và mất dấu (inventory nằm trong entity,
 *   không có bản sao DP).
 */

const ITEM_ID = "shopkeeper:balo";
const ENTITY_ID = "shopkeeper:balo";
const ENTITY_NAME = "Balo";
const ADMIN_TAG = "admin";
const TAG_PREFIX = "shopbalo:";
const DP_ENTITY_ID = "shopkeeper:balo:entityId";
const DP_ITEM_ENTITY = "shopkeeper:balo:itemEntityId";
const DP_LAST_POS = "shopkeeper:balo:lastPos";
// One small receipt per entity; lookup only IDs referenced by this player/items.
// Keep confirmed receipts: transferred/offline items may return arbitrarily late.
const DP_DELETION_PREFIX = "shopkeeper:balo:deleted:";
const TA_PREFIX = "shopkeeper:balo_ta_";

const FOLLOW_INTERVAL = 0;
const FRONT_DISTANCE = 1.8;
const EYE_HEIGHT = 1.62;
const BUNDLE_HALF_HEIGHT = 0.3;
const MOVE_TOLERANCE = 0.75;
const PARK_Y = -69;
const RECOVERY_WAIT_TICKS = 30;
const RECOVERY_RETRY_BASE_TICKS = 20;
const RECOVERY_RETRY_MAX_TICKS = 1200;
const ITEM_RECORD_STEP = 8;
const TITLE_SWEEP_INTERVAL = 40;
const TITLE_SWEEP_RADIUS = 16;
const KILL_RADIUS = 8;

function recoveryRetryDelay(failures) {
	const exponent = Math.max(0, Math.min(6, Math.floor(failures) - 1));
	return Math.min(RECOVERY_RETRY_BASE_TICKS * (2 ** exponent), RECOVERY_RETRY_MAX_TICKS);
}

const DIMENSIONS = ["minecraft:overworld", "minecraft:nether", "minecraft:the_end"];

/** playerId đang cầm túi ở tick trước (dùng để phát hiện chuyển trạng thái). */
const holding = new Set();
/** playerId đã thử load lại entity từ vị trí đã lưu trong phiên cầm túi này. */
const recoveryAttempts = new Map();
/** playerId đang chờ chunk load lại. */
const recovering = new Set();
/** playerId -> vị trí entity gần nhất (để giữ chunk khi người chơi rời world). */
const lastKnown = new Map();
const cleanupChecked = new Set();
const pendingDeletedIds = new Set();

function saveDeletionReceipt(id) {
	mc.world.setDynamicProperty(DP_DELETION_PREFIX + id, "removed");
	pendingDeletedIds.delete(id);
}

function removeBaloWithReceipt(entity) {
	const id = entity.id;
	const key = DP_DELETION_PREFIX + id;
	const receipt = mc.world.getDynamicProperty(key);
	if (receipt !== undefined && receipt !== "prepared") {
		throw new Error("Unexpected Balo deletion receipt; entity retained");
	}
	// Persist intent BEFORE destruction. A prepared receipt is never proof that
	// an absent entity was deleted: it could still be alive in an unloaded chunk.
	mc.world.setDynamicProperty(key, "prepared");
	// A throw can follow mutation. Retain prepared on any ambiguous outcome.
	entity.remove();
	pendingDeletedIds.add(id);
	try { saveDeletionReceipt(id); }
	catch (error) {
		// Retry only known successful removals in this session. If the server
		// restarts first, prepared stays fail-closed and pointers are preserved.
		log.err("entity", error, { action: "balo.saveDeletion", entityId: id });
	}
}

function cleanupDeletedPointers(player) {
	try {
		const candidates = new Set();
		const id = player.getDynamicProperty(DP_ENTITY_ID);
		if (typeof id === "string" && id) candidates.add(id);
		const record = readRecord(player);
		if (record) candidates.add(record.id);
		const known = lastKnown.get(player.id);
		if (known) candidates.add(known.id);
		const container = player.getComponent("minecraft:inventory")?.container;
		if (container) {
			for (let i = 0; i < container.size; i++) {
				const item = container.getItem(i);
				if (item?.typeId !== ITEM_ID) continue;
				const itemRecord = readItemRecord(item);
				if (itemRecord) candidates.add(itemRecord.id);
			}
		}
		const removed = [];
		for (const candidate of candidates) {
			if (mc.world.getDynamicProperty(DP_DELETION_PREFIX + candidate) === "removed") removed.push(candidate);
		}
		forgetRemoved(player, removed);
	} catch (error) {
		log.err("entity", error, { action: "balo.cleanupDeleted", player: player.name });
	}
}

function isAdmin(player) {
	try {
		return player.hasTag(ADMIN_TAG);
	} catch (_) {
		return false;
	}
}

function heldBalo(player) {
	try {
		const container = player.getComponent("minecraft:inventory")?.container;
		const item = container?.getItem(player.selectedSlotIndex);
		return item?.typeId === ITEM_ID ? item : undefined;
	} catch (_) {
		return undefined;
	}
}

function tagFor(playerId) {
	return TAG_PREFIX + playerId;
}

function tickingAreaName(playerId) {
	return TA_PREFIX + String(playerId).replace(/[^A-Za-z0-9]/g, "").slice(0, 20);
}

/** Vị trí "trước mắt" theo hướng nhìn, cùng nghĩa với `^ ^ ^1.8` trong command. */
function frontLocation(player) {
	const view = player.getViewDirection();
	const y = player.location.y + EYE_HEIGHT + view.y * FRONT_DISTANCE - BUNDLE_HALF_HEIGHT;
	return {
		x: player.location.x + view.x * FRONT_DISTANCE,
		// Nhìn thẳng xuống thì đừng đẩy túi xuống dưới chân người chơi.
		y: Math.max(y, player.location.y - 0.2),
		z: player.location.z + view.z * FRONT_DISTANCE,
	};
}

/** Chỗ cất túi khi không cầm: y = -69, dưới đáy thế giới nên khuất hoàn toàn. */
function parkLocation(player) {
	return {
		x: Math.floor(player.location.x) + 0.5,
		y: PARK_Y,
		z: Math.floor(player.location.z) + 0.5,
	};
}

function parseRecord(raw) {
	if (typeof raw !== "string") return undefined;
	try {
		const record = JSON.parse(raw);
		if (!record || typeof record.id !== "string" || typeof record.dim !== "string"
			|| !Number.isFinite(record.x) || !Number.isFinite(record.y) || !Number.isFinite(record.z)) return undefined;
		return record;
	} catch (_) {
		return undefined;
	}
}

function recordFor(entity) {
	const location = entity.location;
	return {
		id: entity.id,
		dim: entity.dimension.id,
		x: Math.floor(location.x),
		y: Math.floor(location.y),
		z: Math.floor(location.z),
	};
}

function readRecord(player) {
	try {
		return parseRecord(player.getDynamicProperty(DP_LAST_POS));
	} catch (_) {
		return undefined;
	}
}

function writeRecord(player, entity) {
	try {
		const record = recordFor(entity);
		player.setDynamicProperty(DP_ENTITY_ID, entity.id);
		player.setDynamicProperty(DP_LAST_POS, JSON.stringify(record));
		lastKnown.set(player.id, record);
	} catch (error) {
		log.err("entity", error, { action: "balo.writeRecord", player: player.name });
	}
}

function readItemRecord(item) {
	try {
		return parseRecord(item?.getDynamicProperty(DP_ITEM_ENTITY));
	} catch (_) {
		return undefined;
	}
}

function hasStoredRecord(item, player) {
	try {
		return item?.getDynamicProperty(DP_ITEM_ENTITY) !== undefined
			|| player.getDynamicProperty(DP_LAST_POS) !== undefined;
	} catch (error) {
		log.err("entity", error, { action: "balo.recovery.pointer", player: player.name });
		return true;
	}
}

/**
 * Ghi id + vị trí entity vào chính item đang cầm. Nhờ vậy chuyển túi sang
 * người khác vẫn trỏ đúng balo cũ thay vì tạo entity mới và bỏ rơi 243 ô.
 */
function writeItemRecord(player, entity) {
	try {
		const container = player.getComponent("minecraft:inventory")?.container;
		if (!container) return;
		const record = recordFor(entity);
		let slot = player.selectedSlotIndex;
		let item = container.getItem(slot);
		if (item?.typeId !== ITEM_ID) {
			slot = -1;
			for (let i = 0; i < container.size; i++) {
				const candidate = container.getItem(i);
				if (candidate?.typeId === ITEM_ID) { slot = i; item = candidate; break; }
			}
		}
		if (slot < 0 || !item) return;

		// Chỉ ghi lại khi entity đổi hoặc đã rời xa vị trí cũ đủ một chunk,
		// tránh setItem liên tục làm lệch inventory khi người chơi đang mở UI.
		const previous = parseRecord(item.getDynamicProperty(DP_ITEM_ENTITY));
		if (previous && previous.id === record.id && previous.dim === record.dim) {
			const moved = Math.abs(previous.x - record.x) + Math.abs(previous.y - record.y) + Math.abs(previous.z - record.z);
			if (moved < ITEM_RECORD_STEP) return;
		}
		item.setDynamicProperty(DP_ITEM_ENTITY, JSON.stringify(record));
		container.setItem(slot, item);
	} catch (error) {
		log.err("entity", error, { action: "balo.writeItemRecord", player: player.name });
	}
}

function findEntity(player, item) {
	let itemRecord;
	// Distinguish an unlinked item from an unreadable/corrupt explicit pointer.
	// Neither uncertainty permits replacing the item's identity with player cache.
	try {
		const raw = item?.getDynamicProperty(DP_ITEM_ENTITY);
		itemRecord = parseRecord(raw);
		if (raw !== undefined && !itemRecord) return undefined;
	} catch (_) { return undefined; }
	if (itemRecord) {
		try {
			const linked = mc.world.getEntity(itemRecord.id);
			if (linked && linked.isValid) return linked;
		} catch (_) {
			// A missing handle may only mean that this item's chunk is unloaded.
		}
		// Explicit item identity is authoritative, including while unloaded.
		return undefined;
	}

	let cachedId;
	try {
		cachedId = player.getDynamicProperty(DP_ENTITY_ID);
	} catch (_) {
		cachedId = undefined;
	}
	if (typeof cachedId === "string" && cachedId) {
		try {
			const cached = mc.world.getEntity(cachedId);
			if (cached && cached.isValid) return cached;
		} catch (_) {
			// Entity id cũ không còn hợp lệ -> quét theo tag bên dưới.
		}
	}

	const tag = tagFor(player.id);
	for (const dimensionId of DIMENSIONS) {
		try {
			const found = mc.world.getDimension(dimensionId).getEntities({ type: ENTITY_ID, tags: [tag] });
			if (found.length > 0) return found[0];
		} catch (_) {
			// Dimension chưa load hoặc query lỗi -> thử dimension kế tiếp.
		}
	}
	return undefined;
}

/**
 * Giao diện Balo định tuyến theo tiêu đề container (`$container_title` lấy từ
 * nameTag của entity). Entity spawn từ bản cũ có thể chưa có tên nên phải gán
 * lại mỗi lần gặp, nếu không nó sẽ mở giao diện rương 27 ô mặc định.
 */
function ensureTitle(entity) {
	try {
		if (entity.nameTag !== ENTITY_NAME) entity.nameTag = ENTITY_NAME;
	} catch (error) {
		log.err("entity", error, { action: "balo.ensureTitle", entityId: entity.id });
	}
}

function refreshTitlesNear(player) {
	try {
		const entities = player.dimension.getEntities({
			type: ENTITY_ID,
			location: player.location,
			maxDistance: TITLE_SWEEP_RADIUS,
		});
		for (const entity of entities) ensureTitle(entity);
	} catch (error) {
		log.err("entity", error, { action: "balo.refreshTitles", player: player.name });
	}
}

function spawnBalo(player) {
	try {
		const entity = player.dimension.spawnEntity(ENTITY_ID, frontLocation(player));
		entity.addTag(tagFor(player.id));
		entity.nameTag = ENTITY_NAME;

		const tameable = entity.getComponent("minecraft:tameable");
		if (tameable && !tameable.isTamed) tameable.tame(player);

		writeRecord(player, entity);
		writeItemRecord(player, entity);
		log.entity("balo spawned", { player: player.name, entityId: entity.id });
		return entity;
	} catch (error) {
		log.err("entity", error, { action: "balo.spawn", player: player.name });
		return undefined;
	}
}

/**
 * Chủ sở hữu phải là người ĐANG cầm túi: nếu admin khác nhặt túi lên thì
 * tame lại cho họ, nếu không `restrict_to_owner` sẽ chặn họ mở container.
 */
function ensureOwner(player, entity) {
	try {
		const tameable = entity.getComponent("minecraft:tameable");
		if (!tameable) return;
		if (tameable.tamedToPlayerId === player.id) return;
		tameable.tame(player);
	} catch (error) {
		log.err("entity", error, { action: "balo.tame", player: player.name });
	}
}

function moveToPlayer(player, entity) {
	try {
		entity.teleport(frontLocation(player), { dimension: player.dimension, checkForBlocks: false });
		writeRecord(player, entity);
	} catch (error) {
		log.err("entity", error, { action: "balo.teleport", player: player.name });
	}
}

function needsMove(player, entity) {
	if (entity.dimension.id !== player.dimension.id) return true;
	const target = frontLocation(player);
	const dx = entity.location.x - target.x;
	const dy = entity.location.y - target.y;
	const dz = entity.location.z - target.z;
	return dx * dx + dy * dy + dz * dz > MOVE_TOLERANCE * MOVE_TOLERANCE;
}

function addTickingArea(dimensionId, location, playerId) {
	try {
		const manager = mc.world.tickingAreaManager;
		const name = tickingAreaName(playerId);
		if (manager.hasTickingArea(name)) return true;
		const from = {
			x: Math.floor(location.x),
			y: Math.floor(location.y),
			z: Math.floor(location.z)
		};
		// createTickingArea trả Promise; gọi fire-and-forget, log lỗi nếu có.
		Promise.resolve(manager.createTickingArea(name, {
			dimension: mc.world.getDimension(dimensionId),
			from,
			to: from
		})).catch((error) => {
			log.err("entity", error, { action: "balo.tickingarea.add", player: playerId });
		});
		return true;
	} catch (error) {
		log.err("entity", error, { action: "balo.tickingarea.add", player: playerId });
		return false;
	}
}

function removeTickingAreas(playerId) {
	try {
		mc.world.tickingAreaManager.removeTickingArea(tickingAreaName(playerId));
	} catch (_) {
		// Không có tickingarea của player này -> bỏ qua.
	}
}

function pinForLater(player) {
	const entity = findEntity(player);
	if (!entity) return;
	try {
		entity.teleport(parkLocation(player), { dimension: player.dimension, checkForBlocks: false });
	} catch (error) {
		log.err("entity", error, { action: "balo.park", player: player.name });
	}
	writeRecord(player, entity);
	addTickingArea(entity.dimension.id, entity.location, player.id);
}

function tryRecover(player, record) {
	if (!record) return false;
	if (!addTickingArea(record.dim, record, player.id)) return false;

	recovering.add(player.id);
	mc.system.runTimeout(() => {
		if (!recovering.has(player.id)) return;
		recovering.delete(player.id);
		removeTickingAreas(player.id);
	}, RECOVERY_WAIT_TICKS * 3);
	return true;
}

function followPlayer(player, item) {
	let entity = findEntity(player, item);

	if (!entity) {
		if (recovering.has(player.id)) return;
		const retry = recoveryAttempts.get(player.id) ?? { failures: 0, nextTick: 0 };
		if (mc.system.currentTick < retry.nextTick) return;
		const record = readItemRecord(item) ?? readRecord(player);
		if (record) {
			if (!tryRecover(player, record)) {
				const failures = retry.failures + 1;
				recoveryAttempts.set(player.id, {
					failures,
					nextTick: mc.system.currentTick + recoveryRetryDelay(failures)
				});
			}
			return;
		}
		if (hasStoredRecord(item, player)) {
			return;
		}
		entity = spawnBalo(player);
		if (!entity) return;
	} else {
		recoveryAttempts.delete(player.id);
		if (recovering.has(player.id)) {
			recovering.delete(player.id);
			removeTickingAreas(player.id);
		}
	}

	ensureOwner(player, entity);
	ensureTitle(entity);
	writeItemRecord(player, entity);

	if (needsMove(player, entity)) moveToPlayer(player, entity);
	else writeRecord(player, entity);
}

let sweepTicks = 0;

function tick() {
	for (const id of pendingDeletedIds) {
		try { saveDeletionReceipt(id); }
		catch (error) { log.err("entity", error, { action: "balo.retryDeletionReceipt" }); }
	}
	const sweep = ++sweepTicks >= TITLE_SWEEP_INTERVAL;
	if (sweep) sweepTicks = 0;

	for (const player of mc.world.getAllPlayers()) {
		if (!player.isValid) continue;
		if (sweep) refreshTitlesNear(player);

		let item = heldBalo(player);
		if (sweep || !cleanupChecked.has(player.id) || (item && !holding.has(player.id))) {
			cleanupDeletedPointers(player);
			cleanupChecked.add(player.id);
			// Inventory getItem returns a copy; re-read after clearing a receipt.
			item = heldBalo(player);
		}
		const isHolding = !!item && isAdmin(player);
		const wasHolding = holding.has(player.id);

		if (isHolding) {
			if (!wasHolding) {
				holding.add(player.id);
				recoveryAttempts.delete(player.id);
				removeTickingAreas(player.id);
			}
			followPlayer(player, item);
		} else if (wasHolding) {
			holding.delete(player.id);
			recoveryAttempts.delete(player.id);
			pinForLater(player);
		}
	}
}

/**
 * Xoá entity balo. `/kill` không dùng được vì `damage_sensor` chặn mọi sát
 * thương (cố ý, để không ai xoá nhầm túi đang chứa đồ), nên có lệnh riêng:
 *   /scriptevent shopkeeper:balo_kill        -> xoá balo trong 8 block quanh bạn
 *   /scriptevent shopkeeper:balo_kill all    -> xoá mọi balo trong dimension hiện tại
 * Kèm theo là xoá con trỏ entity đã chết khỏi người chơi và item đang cầm.
 */
function clearBalo(player, message) {
	const everything = String(message ?? "").trim().toLowerCase() === "all";
	const query = { type: ENTITY_ID };
	if (!everything) {
		query.location = player.location;
		query.maxDistance = KILL_RADIUS;
	}

	const removed = [];
	for (const entity of player.dimension.getEntities(query)) {
		let entityId;
		try {
			entityId = entity.id;
			removeBaloWithReceipt(entity);
			removed.push(entityId);
		} catch (error) {
			log.err("entity", error, { action: "balo.remove", entityId });
			break;
		}
	}
	let players = [player];
	try {
		players = mc.world.getAllPlayers();
	} catch (error) {
		log.err("entity", error, { action: "balo.listPlayersForCleanup" });
	}
	for (const holder of players) forgetRemoved(holder, removed);
	return removed.length;
}

function forgetRemoved(player, removedIds) {
	if (removedIds.length === 0) return;
	const ids = new Set(removedIds);
	let affected = false;

	try {
		if (ids.has(player.getDynamicProperty(DP_ENTITY_ID))) {
			player.setDynamicProperty(DP_ENTITY_ID, undefined);
			affected = true;
		}
		const record = parseRecord(player.getDynamicProperty(DP_LAST_POS));
		if (record && ids.has(record.id)) {
			player.setDynamicProperty(DP_LAST_POS, undefined);
			affected = true;
		}
	} catch (error) {
		log.err("entity", error, { action: "balo.forgetPlayer", player: player.name });
	}

	try {
		const container = player.getComponent("minecraft:inventory")?.container;
		if (container) {
			for (let i = 0; i < container.size; i++) {
				const item = container.getItem(i);
				if (item?.typeId !== ITEM_ID) continue;
				const record = parseRecord(item.getDynamicProperty(DP_ITEM_ENTITY));
				if (!record || !ids.has(record.id)) continue;
				item.setDynamicProperty(DP_ITEM_ENTITY, undefined);
				container.setItem(i, item);
				affected = true;
			}
		}
	} catch (error) {
		log.err("entity", error, { action: "balo.forgetItem", player: player.name });
	}
	if (affected) {
		const known = lastKnown.get(player.id);
		if (known && ids.has(known.id)) lastKnown.delete(player.id);
		try {
			// Clearing a secondary item must not unpin another Balo owned here.
			const currentId = player.getDynamicProperty(DP_ENTITY_ID);
			const currentRecord = parseRecord(player.getDynamicProperty(DP_LAST_POS));
			if ((currentId && !ids.has(currentId)) || (currentRecord && !ids.has(currentRecord.id))
				|| (known && !ids.has(known.id))) return;
		} catch (_) { return; }
		holding.delete(player.id);
		recoveryAttempts.delete(player.id);
		recovering.delete(player.id);
		lastKnown.delete(player.id);
		removeTickingAreas(player.id);
	}
}

export function initBalo() {
	try {
		mc.system.runInterval(tick, FOLLOW_INTERVAL);
	} catch (error) {
		log.err("entity", error, { action: "balo.init" });
		return;
	}

	try {
		mc.world.beforeEvents.playerInteractWithEntity.subscribe((event) => {
			// Container mở được với mọi người vì `private`/`restrict_to_owner` đều tắt
			// (engine không gán owner cho entity tự summon). Chặn người chơi thường
			// bằng cancel; admin luôn mở được nên không bao giờ khoá nhầm chủ túi.
			try {
				if (event.target?.typeId !== ENTITY_ID) return;
				if (isAdmin(event.player)) return;
				event.cancel = true;
			} catch (_) {
				// Lỗi kiểm tra thì cho mở: thà mở được còn hơn khoá nhầm.
			}
		});
	} catch (error) {
		log.err("entity", error, { action: "balo.interact" });
	}

	try {
		mc.system.afterEvents.scriptEventReceive.subscribe((event) => {
			const player = event.sourceEntity;
			if (player?.typeId !== "minecraft:player") return;
			if (!isAdmin(player)) return;

			if (event.id === "shopkeeper:balo_info") {
				const entities = player.dimension.getEntities({
					type: ENTITY_ID,
					location: player.location,
					maxDistance: TITLE_SWEEP_RADIUS,
				});
				if (entities.length === 0) {
					player.sendMessage({ rawtext: [{ translate: "shopkeeper.balo.noneNearby" }] });
					return;
				}
				for (const entity of entities) {
					player.sendMessage({ rawtext: [{ translate: "shopkeeper.balo.entityInfo", with: [entity.id.slice(0, 8), JSON.stringify(entity.nameTag)] }] });
				}
				return;
			}

			if (event.id !== "shopkeeper:balo_kill") return;
			const count = clearBalo(player, event.message);
			player.sendMessage({ rawtext: [{ translate: "shopkeeper.balo.removed", with: [String(count)] }] });
		});
	} catch (error) {
		log.err("entity", error, { action: "balo.scriptEvent" });
	}

	try {
		mc.world.afterEvents.playerLeave.subscribe((event) => {
			const playerId = event.playerId;
			cleanupChecked.delete(playerId);
			const record = lastKnown.get(playerId);
			holding.delete(playerId);
			recoveryAttempts.delete(playerId);
			recovering.delete(playerId);
			lastKnown.delete(playerId);
			if (record) addTickingArea(record.dim, record, playerId);
		});
	} catch (error) {
		log.err("entity", error, { action: "balo.playerLeave" });
	}
}
