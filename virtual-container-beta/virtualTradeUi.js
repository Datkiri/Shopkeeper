/**
 * VirtualContainer-based shop grid — BETA UI LAYER ONLY.
 *
 * Requires @minecraft/server 2.13.0-beta (Bedrock 1.26.70 preview) or newer:
 *   world.virtualContainerManager.create({ size, title })
 *   container.open(player) / container.close(player?)
 *   world.afterEvents.virtualContainerItemChange / virtualContainerClose
 *
 * DESIGN CONTRACT (per the v1.3.1 security audit):
 *  - VirtualContainer is a pure UI surface. It is NOT a storage backend.
 *    It vanishes on world shutdown / script reload and raises no close event,
 *    so no economy state may ever live here.
 *  - The display ItemStacks are REAL clones read from StorageEntity caches,
 *    which removes the Chest-UI typeId->texture-ID mapping (and the whole
 *    custom-item icon-offset problem) from this screen entirely.
 *  - A player taking/placing an item in the grid is treated as a *click*:
 *    the slot is restored immediately and the existing, tested enhancedTradeUi
 *    is opened. No withdraw/deposit logic is duplicated here.
 *
 * EXECUTION-MODE CONTRACT (upstream fix for beta permission / read-only errors):
 *  - In @minecraft/server 2.13.0-beta the mutators create/open/close/setItem
 *    are tagged `@privilege no-restricted-execution`. The
 *    virtualContainerItemChange / virtualContainerClose callbacks can run in
 *    restricted (read-only) execution mode, where those calls throw a
 *    permission error. Therefore EVERY mutating call goes through deferVc(),
 *    which schedules it with system.run() (normal execution mode).
 *  - Failures are classified and logged explicitly. They are never swallowed
 *    in a bare catch, because a swallowed restore failure would leave the
 *    grid showing a taken item (a duplicate-item display hazard).
 *
 * WHY THE INVENTORY RECONCILIATION EXISTS (read before changing it):
 *   A VirtualContainer holds real ItemStacks, so the client can pick them up
 *   exactly like a chest slot. Restoring only the display slot leaves the
 *   item in the player's inventory — an unlimited item dupe. Because
 *   `virtualContainerItemChange` is an *after* event, the take cannot be
 *   cancelled; it can only be undone. Every trade-slot change therefore
 *   schedules `reconcile()`, which removes only the newly gained stack
 *   (baseline-guarded), sweeps matching dropped items, and hands back
 *   anything the player placed. This is best effort, not a proof: a player
 *   who takes and drops within the same tick may still leak one stack,
 *   which is why this whole screen is BETA.
 */

import * as mc from "@minecraft/server";

const GRID_SIZE = 54;              // VirtualContainer hard limit is 54 slots.
const ITEMS_PER_PAGE = 45;         // Reserve the last row for nav/footer.
const NAV_PREV = 45;               // pagination row: 45 .. 53
const NAV_BACK = 49;               // "up one folder", only inside a folder
const NAV_NEXT = 53;
const MAX_TITLE_BYTES = 256;       // create() caps the title by UTF-8 bytes
const DROP_SWEEP_RADIUS = 6;       // blocks; the screen blocks movement anyway

const DEFAULT_RECONCILE_DELAY = 1; // ticks — let the cursor stack land first
const DEFAULT_TRADE_OPEN_DELAY = 4; // ticks — let the container screen close

/** @type {null|{loadRoot:Function,getNode:Function,getSellItem:Function,openTrade:Function,log?:object,reconcileDelayTicks?:number,tradeOpenDelayTicks?:number}} */
let deps = null;
let wired = false;
let initQueued = false;

/**
 * player.id -> {
 *   container, rootName, link, page,
 *   entries: Array<{link:string, node:object}>,
 *   slotEntries: Map<number, {link:string, node:object}>,
 *   nav: Map<number, "prev"|"next"|"back">,
 *   busy: number,
 *   closing: boolean,
 * }
 */
const sessions = new Map();

/** `deps.log` is the project logger: log.d(group, action, payload). */
function log(action, payload) {
  try {
    const sink = deps?.log;
    if (sink && typeof sink.d === "function") sink.d("ui", "vc " + action, payload);
  } catch (_) {}
}

function msg(player, text) {
  try { player.sendMessage(text); } catch (_) {}
}

function delayTicks(key, fallback) {
  const v = deps?.[key];
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

const RESTRICTED_RE = /restricted.execution|read.?only|permission|not permitted|privilege/i;

function isRestrictedError(e) {
  return RESTRICTED_RE.test(String(e?.message || e?.name || e || ""));
}

function errText(e) {
  return String(e?.message || e?.name || e || "unknown error");
}

/**
 * Schedule a mutating VirtualContainer operation in NORMAL execution mode.
 * Returns true if the callback was scheduled, false if scheduling itself threw.
 * `session.busy` counts pending mutations so event handlers can ignore clicks
 * while a restore/render is in flight (prevents double-claim of a slot).
 */
function deferVc(session, label, fn, onError) {
  if (session) session.busy = (session.busy || 0) + 1;
  const finish = (err) => {
    if (session) session.busy = Math.max(0, session.busy - 1);
    if (err) {
      log("mutate failed", { label, restricted: isRestrictedError(err), error: errText(err) });
      try { onError?.(err); } catch (e2) { log("mutate onError failed", { label, error: errText(e2) }); }
    }
  };
  try {
    mc.system.run(() => {
      try { fn(); finish(null); }
      catch (e) { finish(e); }
    });
    return true;
  } catch (e) {
    finish(e);
    return false;
  }
}

/** UTF-8 byte length without relying on TextEncoder (not present in the script VM). */
function utf8Length(str) {
  let n = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++; } // surrogate pair
    else n += 3;
  }
  return n;
}

/**
 * Titles are capped at 256 *bytes*, not characters: Vietnamese shop names are
 * multi-byte, so slicing by length could still throw in create().
 */
function truncateTitle(s) {
  const str = String(s ?? "Shopkeeper");
  if (utf8Length(str) <= MAX_TITLE_BYTES) return str;
  const budget = MAX_TITLE_BYTES - 3; // room for the ellipsis
  let out = "";
  let used = 0;
  for (const ch of str) {
    const w = utf8Length(ch);
    if (used + w > budget) break;
    out += ch;
    used += w;
  }
  return out + "...";
}

/* ------------------------------------------------------------------ */
/* Item identity                                                       */
/* ------------------------------------------------------------------ */

/**
 * Flatten an ItemStack into a comparable descriptor. Event stacks are cloned
 * into this shape right away so nothing dangles across ticks.
 */
function describeStack(stack) {
  if (!stack) return null;
  const out = { typeId: "", amount: 1, nameTag: "", loreKey: "", damage: 0 };
  try { out.typeId = String(stack.typeId ?? ""); } catch (_) { return null; }
  if (!out.typeId) return null;
  try { out.amount = Number(stack.amount ?? 1) || 1; } catch (_) {}
  try { out.nameTag = String(stack.nameTag ?? ""); } catch (_) {}
  try {
    const lore = stack.getLore?.();
    if (lore && lore.length) out.loreKey = JSON.stringify(lore);
  } catch (_) {}
  try {
    const dur = stack.getComponent?.("minecraft:durability");
    if (dur) out.damage = Number(dur.damage ?? 0) || 0;
  } catch (_) {}
  return out;
}

function keyOf(desc) {
  if (!desc) return "";
  return `${desc.typeId}|${desc.nameTag}|${desc.damage}|${desc.loreKey}`;
}

function sameStack(a, b) {
  if (!a || !b) return false;
  return a.amount === b.amount && keyOf(a) === keyOf(b);
}

/* ------------------------------------------------------------------ */
/* Display items                                                       */
/* ------------------------------------------------------------------ */

function navLabel(kind) {
  if (kind === "prev") return "§e« Trang trước";
  if (kind === "next") return "§eTrang sau »";
  return "§e« Quay lại";
}

function navItem(kind) {
  try {
    const icon = kind === "prev" ? "minecraft:arrow"
      : kind === "next" ? "minecraft:spectral_arrow"
        : "minecraft:oak_door";
    const it = new mc.ItemStack(icon, 1);
    it.nameTag = navLabel(kind);
    return it;
  } catch (_) {
    return undefined;
  }
}

/** Folders render as a chest/ender chest button, matching the Chest UI icons. */
function folderItem(node) {
  try {
    const it = new mc.ItemStack(node?.type === "folderSet" ? "minecraft:ender_chest" : "minecraft:chest", 1);
    it.nameTag = String(node?.display_name ?? node?.namespace ?? "Folder");
    if (typeof node?.sub_name === "string" && node.sub_name.trim().length > 0) {
      try { it.setLore(node.sub_name.split("\n").map(s => s.trim()).filter(Boolean)); } catch (_) {}
    }
    return it;
  } catch (_) {
    return undefined;
  }
}

function displayItemFor(session, player, entry) {
  if (!entry) return undefined;
  if (entry.node?.type !== "item") return folderItem(entry.node);
  try {
    const item = deps.getSellItem(player, session.rootName, entry.node);
    if (!item) return undefined;
    return item.clone ? item.clone() : item;
  } catch (e) {
    log("read sell item failed", { error: errText(e) });
    return undefined;
  }
}

function notifyOpenError(player, e) {
  const hint = isRestrictedError(e)
    ? "Quyền bị hạn chế (restricted-execution). Vui lòng thử lại sau một tick."
    : ({
        ContainerScreenOpen: "bạn đang mở một container khác",
        PlayerDead: "bạn đang chết",
        PlayerNotReady: "chưa sẵn sàng, thử lại sau",
        PlayerSleeping: "đang ngủ",
        PlayerSpectating: "đang xem spectator",
        PreviousScreenClosing: "màn hình trước đang đóng, thử lại sau",
      }[e?.reason] || errText(e));
  msg(player, "§c[Shopkeeper Beta] Không mở được bảng: " + hint + ".");
}

/* ------------------------------------------------------------------ */
/* Tree walking                                                        */
/* ------------------------------------------------------------------ */

/**
 * One grid = one folder level. Folders are rendered as clickable entries
 * (the original version filtered them out, so shops with folders were
 * unreachable from the beta grid).
 */
function collectEntries(root, link) {
  const node = deps.getNode(root, link);
  const children = node?.children || [];
  const out = [];
  for (const child of children) {
    if (!child || typeof child.namespace !== "string" || child.namespace.length === 0) continue;
    if (child.type === "item" || child.type === "category" || child.type === "folderSet") {
      out.push({ link: child.namespace, node: child });
    }
  }
  return out;
}

function parentLink(link) {
  if (!link) return "";
  const i = link.lastIndexOf("/");
  return i < 0 ? "" : link.slice(0, i);
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

/**
 * Fill the grid for the current page. MUST be called inside deferVc():
 * setItem is no-restricted-execution and throws from event callbacks.
 */
function renderSlots(session, player) {
  return deferVc(session, "render", () => {
    const c = session.container;
    if (!c) return;
    const start = session.page * ITEMS_PER_PAGE;
    const page = session.entries.slice(start, start + ITEMS_PER_PAGE);
    session.slotEntries = new Map();
    session.nav = new Map();

    // setItem is a script change; it does NOT fire virtualContainerItemChange
    // (that event is player-driven only), so no reconcile loop is triggered.
    for (let i = 0; i < GRID_SIZE; i++) {
      try { c.setItem(i, undefined); } catch (e) {
        log("clear slot failed", { slot: i, restricted: isRestrictedError(e), error: errText(e) });
      }
    }
    page.forEach((entry, i) => {
      const item = displayItemFor(session, player, entry);
      if (!item) return;
      try {
        c.setItem(i, item);
        session.slotEntries.set(i, entry);
      } catch (e) {
        log("set display item failed", { slot: i, restricted: isRestrictedError(e), error: errText(e) });
      }
    });
    if (session.page > 0) {
      try { c.setItem(NAV_PREV, navItem("prev")); session.nav.set(NAV_PREV, "prev"); }
      catch (e) { log("set prev nav failed", { restricted: isRestrictedError(e), error: errText(e) }); }
    }
    if (start + ITEMS_PER_PAGE < session.entries.length) {
      try { c.setItem(NAV_NEXT, navItem("next")); session.nav.set(NAV_NEXT, "next"); }
      catch (e) { log("set next nav failed", { restricted: isRestrictedError(e), error: errText(e) }); }
    }
    if (session.link) {
      try { c.setItem(NAV_BACK, navItem("back")); session.nav.set(NAV_BACK, "back"); }
      catch (e) { log("set back nav failed", { restricted: isRestrictedError(e), error: errText(e) }); }
    }
  }, (e) => {
    msg(player, "§c[Shopkeeper Beta] Không vẽ được bảng (quyền/lưu). Thử mở lại.");
  });
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/**
 * Wire the beta event handlers once. Safe to call on worlds without the beta API.
 *
 * IMPORTANT: this is called at module top level (main.js), i.e. in EARLY
 * EXECUTION. There, `World::virtualContainerManager` is a native getter that
 * throws `ReferenceError: ... cannot be used in early execution`. Never read
 * any `mc.world` property synchronously here — store deps and queue the real
 * wiring into a system.run() callback (normal execution mode).
 * Returns true when the init was accepted (wiring happens on the next tick).
 */
export function initVirtualTradeUi(options) {
  if (wired || initQueued) return true;
  deps = options || {};
  try {
    mc.system.run(() => {
      try {
        const mgr = mc.world?.virtualContainerManager;
        if (!mgr || typeof mgr.create !== "function") {
          log("virtual container manager unavailable (stable API world)");
          return;
        }
        const after = mc.world?.afterEvents;
        if (!after?.virtualContainerItemChange || !after?.virtualContainerClose) return;
        after.virtualContainerItemChange.subscribe(handleItemChange);
        after.virtualContainerClose.subscribe(handleClose);
        // Without this a player who disconnects while the grid is open leaks a
        // session entry for the rest of the world's life.
        try { after.playerLeave?.subscribe?.(handlePlayerLeave); } catch (_) {}
        wired = true;
        log("handlers wired");
      } catch (e) {
        log("virtual container wire failed", { restricted: isRestrictedError(e), error: errText(e) });
      }
    });
    initQueued = true;
    return true;
  } catch (e) {
    initQueued = false;
    log("virtual container init scheduling failed", { error: errText(e) });
    return false;
  }
}

export function isVirtualTradeUiAvailable() {
  // Do NOT touch mc.world here either: callers may run in early execution.
  return wired;
}

/**
 * Open a virtual-container trade grid for a shop/folder.
 * @param {object} player
 * @param {string} rootName shop name
 * @param {string} link folder link ("" for root)
 */
export function openVirtualTradeUi(player, rootName, link = "") {
  const mgr = mc.world?.virtualContainerManager;
  if (!mgr || typeof mgr.create !== "function") {
    msg(player, "§c[Shopkeeper] Beta UI cần Bedrock 1.26.70 preview + Beta APIs.");
    return false;
  }
  if (!wired) {
    msg(player, "§c[Shopkeeper] Beta UI chưa khởi tạo (initVirtualTradeUi).");
    return false;
  }

  const prev = sessions.get(player.id);
  if (prev) {
    prev.closing = true;
    sessions.delete(player.id);
    deferVc(prev, "close-prev", () => prev.container?.close(player));
  }

  let root, entries;
  try {
    root = deps.loadRoot(rootName);
    if (!root) throw new Error("shop not found");
    entries = collectEntries(root, link);
  } catch (e) {
    log("collect entries failed", { error: errText(e) });
    msg(player, "§c[Shopkeeper] Không đọc được cửa hàng.");
    return false;
  }

  const session = {
    container: null, rootName, link, page: 0, entries,
    slotEntries: new Map(), nav: new Map(), busy: 0, closing: false,
  };
  sessions.set(player.id, session);

  // create() is no-restricted-execution -> defer.
  deferVc(session, "create", () => {
    session.container = mgr.create({ size: GRID_SIZE, title: truncateTitle(rootName + (link ? " / " + link : "")) });
  }, (e) => {
    sessions.delete(player.id);
    notifyOpenError(player, e);
  });

  renderSlots(session, player);

  // open() is no-restricted-execution -> defer. Runs after create + render
  // because system.run callbacks execute in registration order.
  deferVc(session, "open", () => {
    if (!session.closing && session.container) session.container.open(player);
  }, (e) => {
    sessions.delete(player.id);
    notifyOpenError(player, e);
  });

  msg(player, "§7[Shopkeeper Beta] Bấm vào vật phẩm để mở giao dịch. Đây là UI thử nghiệm.");
  return true;
}

/* ------------------------------------------------------------------ */
/* Inventory reconciliation (the anti-dupe layer)                      */
/* ------------------------------------------------------------------ */

/** Total amount of one typeId currently in the player's bag. */
function countTypeId(inv, typeId) {
  let n = 0;
  for (let i = 0; i < inv.size; i++) {
    let it = null;
    try { it = inv.getItem(i); } catch (_) { continue; }
    if (it && String(it.typeId) === typeId) n += Number(it.amount ?? 1) || 1;
  }
  return n;
}

/**
 * Remove up to `desc.amount` matching items from the player. Returns what is left.
 *
 * `baseline` is the count of this typeId BEFORE the click. We never remove more
 * than the *increase* since then: without that guard the typeId fallback would
 * happily delete the player's own arrows/diamonds when the exact key misses
 * (Bedrock normalises lore/NBT on a cursor transfer).
 */
function reclaimFromPlayer(player, desc, baseline) {
  let remaining = desc?.amount ?? 0;
  if (remaining <= 0) return 0;
  let inv = null;
  try { inv = player.getComponent?.("minecraft:inventory")?.container ?? null; } catch (_) { inv = null; }
  if (!inv) return remaining;

  const now = countTypeId(inv, desc.typeId);
  const gained = Math.max(0, now - (baseline ?? 0));
  const budget = Math.min(remaining, gained);
  if (budget <= 0) return remaining; // nothing new arrived — never touch old stacks

  let left = budget;
  const exact = keyOf(desc);
  for (const mode of ["exact", "typeId"]) {
    for (let i = 0; i < inv.size && left > 0; i++) {
      let it = null;
      try { it = inv.getItem(i); } catch (_) { continue; }
      if (!it) continue;
      if (mode === "exact") {
        if (keyOf(describeStack(it)) !== exact) continue;
      } else if (String(it.typeId) !== desc.typeId) {
        continue;
      }
      const have = Number(it.amount ?? 1) || 1;
      const take = Math.min(have, left);
      let removed = false;
      try {
        if (have - take <= 0) {
          inv.setItem(i, undefined);
          removed = true;
        } else {
          const copy = it.clone ? it.clone() : it;
          copy.amount = have - take;
          inv.setItem(i, copy);
          removed = true;
        }
      } catch (e) {
        log("reclaim write failed", { error: errText(e) });
      }
      // Only count it as reclaimed once the write actually succeeded.
      if (removed) left -= take;
    }
    if (left <= 0) break;
  }
  return remaining - (budget - left);
}

/** Kill dropped item entities near the player that match what was taken. */
function sweepDroppedItems(player, desc, amount) {
  let remaining = amount;
  if (remaining <= 0) return 0;
  try {
    const dim = player.dimension;
    if (!dim || typeof dim.getEntities !== "function") return remaining;
    const found = dim.getEntities({
      type: "minecraft:item",
      location: player.location,
      maxDistance: DROP_SWEEP_RADIUS,
    }) || [];
    const want = keyOf(desc);
    for (const entity of found) {
      if (remaining <= 0) break;
      const comp = entity.getComponent?.("minecraft:item");
      const dropped = comp?.itemStack;
      // Exact key ONLY: a loose typeId match could delete an unrelated item
      // the player dropped earlier at their feet.
      if (!dropped || keyOf(describeStack(dropped)) !== want) continue;
      const n = Number(dropped.amount ?? 1) || 1;
      const take = Math.min(n, remaining);
      const loc = entity.location ?? player.location;
      let removed = false;
      try { entity.remove?.(); removed = true; }
      catch (e) { log("drop sweep remove failed", { error: errText(e) }); }
      if (!removed) continue;
      remaining -= take;
      if (n > take) {
        // Partial sweep: re-spawn the surplus rather than mutating
        // EntityItemComponent.itemStack (read-only in several 2.x builds).
        try {
          const copy = dropped.clone ? dropped.clone() : dropped;
          copy.amount = n - take;
          player.dimension?.spawnItem?.(copy, loc);
        } catch (e) { log("drop sweep respawn failed", { error: errText(e) }); }
      }
    }
  } catch (e) { log("drop sweep failed", { error: errText(e) }); }
  return remaining;
}

/** Give a stack back to the player, dropping it at their feet if the bag is full. */
function returnToPlayer(player, stack) {
  if (!stack) return;
  try {
    const inv = player.getComponent?.("minecraft:inventory")?.container;
    if (inv && typeof inv.addItem === "function") {
      const leftover = inv.addItem(stack.clone ? stack.clone() : stack);
      if (!leftover || (leftover.amount ?? 0) <= 0) return;
      try { player.dimension?.spawnItem?.(leftover, player.location); }
      catch (e) { log("spawn leftover failed", { error: errText(e) }); }
      return;
    }
  } catch (e) { log("return to bag failed", { error: errText(e) }); }
  try { player.dimension?.spawnItem?.(stack, player.location); }
  catch (e) { log("spawn returned stack failed", { error: errText(e) }); }
}

function reconcile(player, taken, placed, baseline) {
  if (!player) return;
  // `isValid` is a property in 2.x but a method in the sandbox mock.
  try {
    if (typeof player.isValid === "function" ? !player.isValid() : player.isValid === false) return;
  } catch (_) { return; }
  // Return placed FIRST so an icon moved between two slots (restored with a
  // fresh clone) is back in the bag when the baseline-guarded reclaim runs —
  // otherwise moving icons around would mint a free copy of the item.
  if (placed) {
    try { returnToPlayer(player, placed); } catch (e) { log("return placed failed", { error: errText(e) }); }
  }
  if (taken) {
    try {
      let left = reclaimFromPlayer(player, taken, baseline);
      if (left > 0) left = sweepDroppedItems(player, taken, left);
      if (left > 0) {
        log("reclaim incomplete", { player: player.name, typeId: taken.typeId, amount: left });
      } else {
        log("reclaimed taken item", { player: player.name, typeId: taken.typeId, amount: taken.amount });
      }
    } catch (e) {
      log("reclaim failed", { error: errText(e) });
    }
  }
}

/* ------------------------------------------------------------------ */
/* Event handlers                                                      */
/* ------------------------------------------------------------------ */

/** A player changed a slot. Restore it, undo the transfer, then act on the click. */
function handleItemChange(ev) {
  try {
    const container = ev.container;
    const player = ev.player;
    if (!container || !player?.id) return;
    const session = sessions.get(player.id);
    if (!session || session.container !== container || session.busy > 0 || session.closing) return;

    const slot = ev.slot;
    const navKind = session.nav.get(slot);
    const entry = session.slotEntries.get(slot);
    // An empty slot is still a real player action: anything they placed there
    // must be handed back below, so it must NOT be filtered out here.

    // Event stacks are cloned NOW: the after-event payload may dangle next tick.
    const beforeDesc = ev.beforeItemStack && (ev.beforeItemStack.amount ?? 0) > 0
      ? describeStack(ev.beforeItemStack) : null;
    let placed = null;
    if (ev.itemStack && (ev.itemStack.amount ?? 0) > 0) {
      try { placed = ev.itemStack.clone ? ev.itemStack.clone() : ev.itemStack; } catch (_) { placed = null; }
    }
    // Baseline must be read NOW, before the deferred transfer lands.
    let baseline = 0;
    if (beforeDesc) {
      try {
        const bag = player.getComponent?.("minecraft:inventory")?.container;
        if (bag) baseline = countTypeId(bag, beforeDesc.typeId);
      } catch (_) {}
    }

    // setItem is no-restricted-execution -> defer the whole reaction.
    deferVc(session, "restore+dispatch", () => {
      if (session.closing) return;

      // 1. Restore the exact display item so the grid never looks modified.
      const restored = navKind ? navItem(navKind) : displayItemFor(session, player, entry);
      container.setItem(slot, restored);

      // 2. Undo the actual transfer. Nav/folder icons are ours and harmless
      //    to take; only real trade slots get reclaimed.
      const tradeSlot = !navKind && entry?.node?.type === "item";
      const taken = tradeSlot ? beforeDesc : null;
      if (taken || placed) {
        const unchanged = taken && placed && sameStack(taken, describeStack(placed));
        if (!unchanged) {
          const placedStack = placed;
          mc.system.runTimeout(
            () => reconcile(player, taken, placedStack, baseline),
            delayTicks("reconcileDelayTicks", DEFAULT_RECONCILE_DELAY),
          );
        }
      }

      // 3. Turn the click into navigation / a trade.
      if (navKind) {
        if (navKind === "prev" && session.page > 0) session.page--;
        else if (navKind === "next" && (session.page + 1) * ITEMS_PER_PAGE < session.entries.length) session.page++;
        else if (navKind === "back") navigateTo(session, player, parentLink(session.link));
        renderSlots(session, player);
        return;
      }
      if (!entry) return; // empty / decorative slot — reconcile above already ran
      if (entry.node?.type !== "item") {
        const next = session.link ? `${session.link}/${entry.link}` : entry.link;
        navigateTo(session, player, next);
        return;
      }

      // Delegate to the existing, tested trade UI — no duplicate transaction code.
      // `parent` is the parent path: activeTrade() looks the node up inside
      // getNode(root, parent).children (see main.js activeTrade).
      let node = null;
      try {
        const root = deps.loadRoot(session.rootName);
        node = deps.getNode(root, session.link ? `${session.link}/${entry.link}` : entry.link);
      } catch (e) {
        log("resolve trade node failed", { error: errText(e) });
      }
      if (!node) return;

      const parent = session.link;
      const rootName = session.rootName;
      // The form cannot open while the container screen is up. close() is a
      // mutator too, and lands on a later tick, so openTrade is deferred.
      sessions.delete(player.id);
      deferVc(session, "close-for-trade", () => container.close(player));
      try {
        mc.system.runTimeout(() => {
          try { deps.openTrade(player, rootName, node, parent); }
          catch (e) {
            log("openTrade failed", { error: errText(e) });
            msg(player, "§c[Shopkeeper] Không mở được giao dịch từ bảng beta.");
          }
        }, delayTicks("tradeOpenDelayTicks", DEFAULT_TRADE_OPEN_DELAY));
      } catch (e) {
        log("schedule openTrade failed", { error: errText(e) });
      }
    }, (e) => {
      // Never leave a silently-taken slot: close the grid so the player must
      // reopen, and tell them why. This is the anti-dupe safety net.
      log("restore failed; closing grid", { restricted: isRestrictedError(e), error: errText(e) });
      deferVc(session, "close-after-restore-fail", () => container.close(player));
      msg(player, isRestrictedError(e)
        ? "§c[Shopkeeper Beta] Lỗi quyền khi khôi phục ô. Bảng sẽ đóng — hãy mở lại."
        : "§c[Shopkeeper Beta] Không khôi phục được ô. Bảng sẽ đóng — hãy mở lại.");
    });
  } catch (e) {
    log("itemChange handler failed", { restricted: isRestrictedError(e), error: errText(e) });
  }
}

function navigateTo(session, player, link) {
  try {
    const root = deps.loadRoot(session.rootName);
    const entries = collectEntries(root, link);
    session.link = link;
    session.page = 0;
    session.entries = entries;
    renderSlots(session, player);
    log("navigate", { player: player.name, link, entries: entries.length });
  } catch (e) {
    log("navigate failed", { error: errText(e) });
  }
}

function handleClose(ev) {
  try {
    const player = ev.player;
    if (!player) return;
    const session = sessions.get(player.id);
    if (!session || session.container !== ev.container) return;
    session.closing = true;
    sessions.delete(player.id);
    if (ev.reason === "UserBusy") log("screen not shown (UserBusy)", { player: player.name });
  } catch (e) {
    log("close handler failed", { error: errText(e) });
  }
}

function handlePlayerLeave(ev) {
  try {
    const id = ev?.playerId ?? ev?.player?.id;
    if (!id) return;
    if (sessions.delete(id)) log("session dropped on playerLeave", { id });
  } catch (e) {
    log("playerLeave handler failed", { error: errText(e) });
  }
}

/** Drop a player's session (e.g. on shutdown). Contents are display-only. */
export function closeVirtualTradeUi(player) {
  const s = sessions.get(player.id);
  if (!s) return false;
  s.closing = true;
  sessions.delete(player.id);
  deferVc(s, "close", () => s.container?.close(player));
  return true;
}

export function virtualTradeUiStats() {
  return {
    wired, sessions: sessions.size, available: isVirtualTradeUiAvailable(),
    busy: [...sessions.values()].reduce((n, s) => n + (s.busy || 0), 0),
  };
}
