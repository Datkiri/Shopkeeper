import * as mc from "@minecraft/server";
import { plainDamage, plainEnchantments, plainLocalizationKey } from "./serialize.js";

// Physical containers are the source of truth. DP only indexes them and never
// reconstructs a lost ItemStack from an incomplete JSON preview.
const OWNER = "shopkeeper:mail:owner:";
const BOX = "shopkeeper:mail:box:";
const TYPE = "shopkeeper:mailbox_entity";
const SIZE = 255;
const PAGE = 28;
const OWNER_CACHE_TTL = 2000;
let ownersCache = null;
let ownersCacheAt = 0;
const invalidateOwnersCache = () => { ownersCache = null; ownersCacheAt = 0; };

const ownerKey = id => OWNER + id;
const boxKey = (id, box) => `${BOX}${id}:${box}`;
const partKey = (id, box, part) => `${boxKey(id, box)}:${part}`;
const read = key => {
  const raw = mc.world.getDynamicProperty(key);
  if (raw === undefined) return null;
  const value = JSON.parse(raw);
  if (!value || value.v !== 1) throw new Error("Invalid mailbox index: " + key);
  return value;
};
const write = (key, value) => {
  mc.world.setDynamicProperty(key, JSON.stringify(value));
  if (key.startsWith(OWNER)) invalidateOwnersCache();
};
const identity = player => String(player.id);
const freshOwner = (id, name) => ({ v: 1, id, name, firstSeen: Date.now(), lastSeen: Date.now(), nextId: 1, boxes: 0, count: 0 });
const preview = item => ({
  typeId: item.typeId, amount: item.amount, nameTag: item.nameTag || null,
  localizationKey: plainLocalizationKey(item), damage: plainDamage(item),
  glint: plainEnchantments(item).length > 0
});

function touch(player) {
  try {
    const id = identity(player);
    const owner = read(ownerKey(id)) || freshOwner(id, player.name);
    owner.name = player.name;
    owner.lastSeen = Date.now();
    write(ownerKey(id), owner);
    return owner;
  } catch (_) { return null; }
}

function markLeft(id) {
  try {
    const owner = read(ownerKey(String(id)));
    if (!owner) return;
    owner.lastSeen = Date.now();
    write(ownerKey(String(id)), owner);
  } catch (_) {}
}

function unread(player) {
  try {
    const id = identity(player);
    const owner = read(ownerKey(id));
    if (!owner) return 0;
    const count = allEntries(id).entries.filter(entry => entry.at > (owner.lastNotified || 0)).length;
    owner.lastNotified = Date.now();
    write(ownerKey(id), owner);
    return count;
  } catch (_) { return 0; }
}

function getBox(id, number) {
  const box = read(boxKey(id, number));
  if (!box) return null;
  box.entries = {};
  for (let part = 0; part < Math.ceil(SIZE / PAGE); part++) {
    Object.assign(box.entries, read(partKey(id, number, part))?.entries || {});
  }
  return box;
}

function writeSlot(id, number, box, slot) {
  write(boxKey(id, number), { v: 1, entityId: box.entityId, location: box.location || null });
  const part = Math.floor(slot / PAGE);
  const entries = {};
  for (const [key, value] of Object.entries(box.entries)) {
    if (Math.floor(Number(key) / PAGE) === part) entries[key] = value;
  }
  write(partKey(id, number, part), { v: 1, entries });
}

function findEntity(ownerId, number, box) {
  if (!box) return null;
  try {
    if (box.entityId) {
      const entity = mc.world.getEntity(box.entityId);
      if (entity?.isValid && entity.typeId === TYPE) return entity;
    }
  } catch (_) {}
  const tag = `shopmail:${ownerId}:${number}`;
  for (const dimension of ["overworld", "nether", "the_end"]) {
    try {
      const entities = mc.world.getDimension(dimension).getEntities({ type: TYPE, tags: [tag] });
      if (entities.length) return entities[0];
    } catch (_) {}
  }
  return null;
}

function newEntity(actor, ownerId, number) {
  const p = actor.location;
  const entity = actor.dimension.spawnEntity(TYPE, { x: Math.floor(p.x) + 2, y: Math.floor(p.y) + 8, z: Math.floor(p.z) + 2 });
  entity.addTag(`shopmail:${ownerId}:${number}`);
  return entity;
}

function actorLocation(actor) {
  const p = actor.location;
  return { dimension: actor.dimension.id || "overworld", x: Math.floor(p.x) + 2, y: Math.floor(p.y) + 8, z: Math.floor(p.z) + 2 };
}

function locate(id, entryId) {
  const owner = read(ownerKey(id));
  if (!owner) return null;
  const parts = String(entryId).split("|");
  if (parts.length < 4) return null;
  parts.pop();
  const slot = Number(parts.pop()), number = Number(parts.pop());
  if (parts.join("|") !== id) return null;
  if (!Number.isInteger(number) || number < 1 || number > owner.boxes || !Number.isInteger(slot) || slot < 0 || slot >= SIZE) return null;
  const box = getBox(id, number);
  const entry = box?.entries?.[slot];
  return entry?.id === entryId ? { owner, box, number, slot, entry } : null;
}

function reserveFor(actor, ownerId, item, source, receiptId = null) {
  try {
    if (!item || !item.amount || item.amount > item.maxAmount) return { ok: false, error: "invalid" };
    const owner = read(ownerKey(ownerId)) || freshOwner(ownerId, actor.name);
    const beforeOwner = { ...owner };
    if (receiptId) {
      for (let n = owner.boxes; n >= 1; n--) {
        const box = getBox(ownerId, n);
        for (const entry of Object.values(box?.entries || {})) {
          if (entry.receiptId === receiptId) return { ok: true, id: entry.id, existing: true };
        }
      }
    }
    let number = owner.boxes || 1;
    let box = owner.boxes ? getBox(ownerId, number) : { v: 1, entityId: null, entries: {} };
    if (!box) return { ok: false, error: "read" };
    let slot = -1;
    for (let i = 0; i < SIZE; i++) if (!box.entries[i]) { slot = i; break; }
    if (slot < 0) { number++; box = { v: 1, entityId: null, entries: {} }; slot = 0; }
    let entity = findEntity(ownerId, number, box);
    // Never overwrite an unloaded box; append in a new segment near the actor.
    if (!entity && box.entityId) {
      number++;
      box = { v: 1, entityId: null, entries: {} };
      slot = 0;
    }
    if (!entity) {
      entity = newEntity(actor, ownerId, number);
      box.location = actorLocation(actor);
    }
    let container = entity.getComponent("minecraft:inventory")?.container;
    if (!container) return { ok: false, error: "unavailable" };
    while (slot >= 0 && container.getItem(slot)) {
      console.warn(`[Shopkeeper] mailbox ghost at ${ownerId}|${number}|${slot}; preserving physical item`);
      slot = -1;
      for (let i = 0; i < SIZE; i++) if (!box.entries[i] && !container.getItem(i)) { slot = i; break; }
      if (slot < 0) {
        number++;
        box = { v: 1, entityId: null, entries: {} };
        entity = newEntity(actor, ownerId, number);
        box.location = actorLocation(actor);
        container = entity.getComponent("minecraft:inventory")?.container;
        if (!container) return { ok: false, error: "unavailable" };
        slot = 0;
        break;
      }
    }
    const id = `${ownerId}|${number}|${slot}|${owner.nextId}`;
    const entry = { id, at: Date.now(), source, receiptId, state: "pending", preview: preview(item) };
    container.setItem(slot, item.clone());
    try {
      box.entityId = entity.id;
      box.entries[slot] = entry;
      owner.nextId++;
      owner.boxes = Math.max(owner.boxes, number);
      owner.count++;
      write(ownerKey(ownerId), owner);
      writeSlot(ownerId, number, box, slot);
    } catch (error) {
      try { container.setItem(slot, undefined); } catch (_) {}
      try { write(ownerKey(ownerId), beforeOwner); } catch (_) {}
      throw error;
    }
    return { ok: true, id };
  } catch (error) {
    return { ok: false, error: "write", detail: String(error) };
  }
}

function reserve(player, item, source, receiptId) {
  touch(player);
  return reserveFor(player, identity(player), item, source, receiptId);
}

function activateFor(ownerId, entryId) {
  try {
    const found = locate(ownerId, entryId);
    if (!found) return false;
    if (found.entry.state === "ready") return true;
    // An ambiguous delivery must never be re-armed by a stale transaction.
    if (found.entry.state !== "pending") return false;
    found.entry.state = "ready";
    writeSlot(ownerId, found.number, found.box, found.slot);
    return true;
  } catch (_) { return false; }
}
const activate = (player, entryId) => activateFor(identity(player), entryId);

function removeEntry(ownerId, entryId) {
  try {
    const found = locate(ownerId, entryId);
    if (!found) return { ok: false, error: "missing" };
    const entity = findEntity(ownerId, found.number, found.box);
    const container = entity?.getComponent("minecraft:inventory")?.container;
    if (!container) return { ok: false, error: "unavailable" };
    if (container.getItem(found.slot)) return { ok: false, error: "occupied" };
    delete found.box.entries[found.slot];
    writeSlot(ownerId, found.number, found.box, found.slot);
    found.owner.count = Math.max(0, found.owner.count - 1);
    write(ownerKey(ownerId), found.owner);
    return { ok: true };
  } catch (_) { return { ok: false, error: "write" }; }
}

function cancelFor(id, entryId) {
  try {
    const found = locate(id, entryId);
    if (!found || found.entry.state !== "pending") return false;
    const entity = findEntity(id, found.number, found.box);
    const container = entity?.getComponent("minecraft:inventory")?.container;
    if (!container) return false;
    container.setItem(found.slot, undefined);
    // removeEntry is intentionally attempted after clearing the physical item.
    // If its DP write fails, the next claim/admin read performs eventual cleanup;
    // writing the old box again here could resurrect a ghost entry.
    return removeEntry(id, entryId).ok;
  } catch (_) { return false; }
}
const cancel = (player, entryId) => cancelFor(identity(player), entryId);

function allEntries(ownerId, includePending = false) {
  const owner = read(ownerKey(ownerId));
  if (!owner) return { owner: null, entries: [] };
  const entries = [];
  let indexedCount = 0;
  for (let number = owner.boxes; number >= 1; number--) {
    const box = getBox(ownerId, number);
    if (!box) throw new Error("Missing mailbox index segment");
    for (const [slot, entry] of Object.entries(box.entries || {})) {
      indexedCount++;
      if (entry.state !== "ready" && !includePending) continue;
      entries.push({ ...entry, box: number, slot: Number(slot), location: box.location || null });
    }
  }
  entries.sort((a, b) => Number(b.id.split("|").pop()) - Number(a.id.split("|").pop()));
  if (owner.count !== indexedCount) {
    owner.count = indexedCount;
    try { write(ownerKey(ownerId), owner); } catch (error) {
      console.warn(`[Shopkeeper] mailbox count repair failed for ${ownerId}: ${String(error)}`);
    }
  }
  return { owner, entries };
}

function listOwner(ownerId, page = 0, includePending = false) {
  try {
    const { owner, entries } = allEntries(ownerId, includePending);
    if (!owner) return { entries: [], total: 0, pages: 1, owner: null };
    const p = Math.max(0, Math.min(Math.floor(page) || 0, Math.max(0, Math.ceil(entries.length / PAGE) - 1)));
    return { entries: entries.slice(p * PAGE, (p + 1) * PAGE), total: entries.length, pages: Math.max(1, Math.ceil(entries.length / PAGE)), page: p, owner };
  } catch (_) { return { entries: [], total: 0, pages: 1, error: "read" }; }
}

function readItem(ownerId, entryId) {
  try {
    const found = locate(ownerId, entryId);
    const entity = found && findEntity(ownerId, found.number, found.box);
    return entity?.getComponent("minecraft:inventory")?.container?.getItem(found.slot) || null;
  } catch (_) { return null; }
}

function list(player, page = 0) {
  touch(player);
  return listOwner(identity(player), page);
}

function fits(inventory, item) {
  let room = 0;
  for (let slot = 0; slot < inventory.size; slot++) {
    const current = inventory.getItem(slot);
    if (!current) room += item.maxAmount;
    else {
      try { if (current.isStackableWith(item)) room += Math.max(0, current.maxAmount - current.amount); } catch (_) {}
    }
    if (room >= item.amount) return true;
  }
  return false;
}

function inventoryHasOpenCapacity(inventory) {
  if (!inventory) return false;
  for (let slot = 0; slot < inventory.size; slot++) {
    const current = inventory.getItem(slot);
    if (!current) return true;
    if (current.amount < current.maxAmount) return true;
  }
  return false;
}

/**
 * Persist a state transition for an entry. `claiming` is a transaction lock,
 * never a terminal state: every exit path must settle it back to a stable
 * state (previous state / "ready") or remove the entry after the physical
 * item has actually left the mailbox entity.
 */
function settleState(ownerId, entryId, state, previewAmount) {
  try {
    const found = locate(ownerId, entryId);
    if (!found || found.entry.state === "claiming" && state === undefined) return false;
    if (state === undefined) {
      delete found.box.entries[found.slot];
      writeSlot(ownerId, found.number, found.box, found.slot);
      found.owner.count = Math.max(0, found.owner.count - 1);
      write(ownerKey(ownerId), found.owner);
      return true;
    }
    found.entry.state = state;
    if (typeof previewAmount === "number" && found.entry.preview) found.entry.preview.amount = previewAmount;
    writeSlot(ownerId, found.number, found.box, found.slot);
    return true;
  } catch (_) { return false; }
}

function deliverToInventory(recipient, ownerId, entryId, readyOnly) {
  const release = (state, previewAmount) => settleState(ownerId, entryId, state, previewAmount);
  try {
    const found = locate(ownerId, entryId);
    if (!found) return { ok: false, error: "missing" };
    if (readyOnly && found.entry.state !== "ready") return { ok: false, error: "locked" };
    const entity = findEntity(ownerId, found.number, found.box);
    const source = entity?.getComponent("minecraft:inventory")?.container;
    if (!source) return { ok: false, error: "unavailable", location: found.box.location };
    const item = source.getItem(found.slot);
    // Physical item missing = nothing to deliver; drop the stale index entry.
    if (!item) {
      removeEntry(ownerId, entryId);
      return { ok: false, error: "missing" };
    }
    const inventory = recipient.getComponent("minecraft:inventory")?.container;
    if (!inventory) return { ok: false, error: "unavailable" };
    if (!fits(inventory, item)) return { ok: false, error: "full" };

    // Claiming = transaction lock. Remember the stable state to restore on
    // every non-success path (partial / full / error).
    const previousState = found.entry.state;
    found.entry.state = "claiming";
    writeSlot(ownerId, found.number, found.box, found.slot);

    let rest;
    try {
      rest = inventory.addItem(item.clone());
    } catch (error) {
      // addItem threw: physical source slot is untouched, re-arm the entry so
      // the player is not locked out of their own reward.
      release(previousState);
      return { ok: false, error: "write", detail: String(error) };
    }
    if (rest?.amount === item.amount) {
      // Nothing was added: physical item still in source, restore stable state.
      release(previousState);
      return { ok: false, error: "full" };
    }
    if (rest) {
      // Partial: the remainder was written back to the source slot. Restore
      // the state as well, otherwise this entry is stuck in `claiming`
      // forever (claim/adminRemove/dropAdminReward all require `ready`).
      source.setItem(found.slot, rest);
      release(previousState, rest.amount); // persist remainder amount with the unlocked state
      return { ok: false, error: "partial" };
    }
    // Full delivery: physical item has left the source slot, so it is safe
    // to remove the index entry. If cleanup fails, leave `claiming` and let
    // the boot-time recovery reconcile it against the empty physical slot.
    source.setItem(found.slot, undefined);
    const cleaned = removeEntry(ownerId, entryId);
    return cleaned.ok ? { ok: true, item } : { ok: false, error: "index" };
  } catch (_) {
    // Unknown failure: re-arm to `ready` (physical item still in source in all
    // paths above except after the final setItem, which removeEntry handles).
    release("ready");
    return { ok: false, error: "write" };
  }
}

/**
 * Reconcile entries left in `claiming` by an interrupted transaction (script
 * reload / crash between the lock write and delivery). The physical mailbox
 * slot is the source of truth:
 *   - item still present -> re-arm to `ready` (delivery never completed);
 *   - slot empty         -> treat as delivered and drop the stale index.
 * Runs once on world boot; safe to call at any time.
 */
function recoverClaiming() {
  let rearmed = 0, removed = 0, failed = 0;
  try {
    const owners = listOwners();
    for (const owner of owners) {
      const ownerId = owner.id;
      let entries;
      try { entries = allEntries(ownerId, true).entries; } catch (_) { continue; }
      for (const entry of entries) {
        if (entry.state !== "claiming") continue;
        try {
          const found = locate(ownerId, entry.id);
          const entity = found && findEntity(ownerId, found.number, found.box);
          const container = entity?.getComponent("minecraft:inventory")?.container;
          if (!found || !container) { failed++; continue; } // unloaded box: retry next boot
          const item = container.getItem(found.slot);
          if (item) {
            found.entry.preview = preview(item);
            found.entry.state = "ready";
            writeSlot(ownerId, found.number, found.box, found.slot);
            rearmed++;
          } else {
            removeEntry(ownerId, entry.id);
            removed++;
          }
        } catch (_) { failed++; }
      }
    }
    if (rearmed || removed || failed) {
      console.warn(`[Shopkeeper] mailbox claim recovery: rearmed=${rearmed} removed=${removed} failed=${failed}`);
    }
  } catch (_) {}
  return { rearmed, removed, failed };
}

function claim(player, entryId) {
  return deliverToInventory(player, identity(player), entryId, true);
}

async function claimMany(player) {
  let ids;
  try { ids = allEntries(identity(player)).entries.map(entry => entry.id); }
  catch (_) { return { claimed: 0, skipped: 0, error: "read" }; }
  let claimed = 0, skipped = 0;
  for (let i = 0; i < ids.length; i++) {
    if (player.isValid === false) break;
    const result = claim(player, ids[i]);
    if (result.ok) claimed++; else skipped++;
    if (!result.ok && result.error === "full") {
      const inventory = player.getComponent("minecraft:inventory")?.container;
      // A completely occupied inventory has no compatible slot for any item.
      // Otherwise keep the single forward pass: an older, smaller stack may fit.
      if (!inventoryHasOpenCapacity(inventory)) {
        skipped += ids.length - i - 1;
        break;
      }
    }
    if ((i + 1) % 16 === 0) await new Promise(resolve => mc.system.run(resolve));
  }
  return { claimed, skipped };
}

function listOwners() {
  const now = Date.now();
  if (ownersCache && now - ownersCacheAt < OWNER_CACHE_TTL) return ownersCache;
  const owners = [];
  for (const key of mc.world.getDynamicPropertyIds().filter(key => key.startsWith(OWNER))) {
    try {
      const owner = read(key);
      if (!owner || owner.id !== key.slice(OWNER.length) || typeof owner.name !== "string" || !Number.isFinite(owner.lastSeen)) throw new Error("Invalid mailbox owner");
      owners.push(owner);
    }
    catch (error) { console.warn(`[Shopkeeper] skipping malformed mailbox owner ${key}: ${String(error)}`); }
  }
  owners.sort((a, b) => b.lastSeen - a.lastSeen);
  ownersCache = owners;
  ownersCacheAt = now;
  return owners;
}

function adminRemove(admin, ownerId, entryId) {
  if (!admin?.hasTag("admin")) return { ok: false, error: "denied" };
  const result = deliverToInventory(admin, ownerId, entryId, true);
  if (result.ok) console.warn(`[Shopkeeper] admin ${admin.name} reclaimed mailbox item ${entryId} from ${ownerId}`);
  return result;
}

function dropAdminReward(admin, entryId) {
  if (!admin?.hasTag("admin")) return { ok: false, error: "denied" };
  const ownerId = identity(admin);
  try {
    const found = locate(ownerId, entryId);
    if (!found) return { ok: false, error: "missing" };
    if (found.entry.state !== "ready") return { ok: false, error: "locked" };
    const entity = findEntity(ownerId, found.number, found.box);
    const source = entity?.getComponent("minecraft:inventory")?.container;
    if (!source) return { ok: false, error: "unavailable", location: found.box.location };
    const item = source.getItem(found.slot);
    if (!item) return { ok: false, error: "missing" };
    const previousState = found.entry.state;
    found.entry.state = "claiming";
    writeSlot(ownerId, found.number, found.box, found.slot);
    try {
      admin.dimension.spawnItem(item.clone(), admin.location);
    } catch (_) {
      settleState(ownerId, entryId, previousState);
      return { ok: false, error: "spawn-failed" };
    }
    source.setItem(found.slot, undefined);
    const removed = removeEntry(ownerId, entryId);
    return removed.ok ? { ok: true, item } : removed;
  } catch (_) {
    settleState(ownerId, entryId, "ready");
    return { ok: false, error: "write" };
  }
}

export const Mailbox = { touch, markLeft, unread, reserve, reserveFor, activate, activateFor, cancel, cancelFor, list, listOwner, listOwners, readItem, claim, claimMany, adminRemove, dropAdminReward, recoverClaiming };
