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
import { LANG_BY_LOCALE, LANG_VI, LANG_EN } from "./virtualChestFormLang.js";

const GRID_SIZE = 54;              // VirtualContainer hard limit is 54 slots.
const ITEMS_PER_PAGE = 45;         // Reserve the last row for nav/footer.
const NAV_PREV = 45;               // pagination row: 45 .. 53
const NAV_BACK = 49;               // "up one folder", only inside a folder
const NAV_NEXT = 53;
const MAX_TITLE_BYTES = 256;       // create() caps the title by UTF-8 bytes
const DROP_SWEEP_RADIUS = 6;       // blocks; the screen blocks movement anyway

const DEFAULT_RECONCILE_DELAY = 1; // ticks — let the cursor stack land first
const DEFAULT_TRADE_OPEN_DELAY = 4; // ticks after the close event before the trade form opens
const DEFAULT_RECLAIM_RETRY_TICKS = [5, 15, 25]; // extra reclaim passes (cursor refund can lag)
const DEFAULT_CLOSE_TIMEOUT_TICKS = 40; // fallback when virtualContainerClose never arrives

/** @type {null|{loadRoot:Function,getNode:Function,getSellItem:Function,openTrade:Function,log?:object,reconcileDelayTicks?:number,tradeOpenDelayTicks?:number,reclaimRetryTicks?:number[],closeEventTimeoutTicks?:number}} */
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
 *   state: "open"|"closing"|"closed",
 *   clickFinalized: boolean,
 *   reclaimGroups: Array<{key:string, desc:object, amount:number, remaining:number, baseline:number|null}>,
 *   trade: null|{rootName:string, node:object, parent:string},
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

/* ------------------------------------------------------------------ */
/* Localisation (bundled vi/en table, same source as virtualChestForm) */
/* ------------------------------------------------------------------ */

function clientLocale(player) {
  try {
    const loc = player?.clientSystemInfo?.locale;
    if (typeof loc === "string" && loc.trim()) return loc.trim();
  } catch (_) {}
  try {
    const loc = player?.locale;
    if (typeof loc === "string" && loc.trim()) return loc.trim();
  } catch (_) {}
  return "";
}

function langPackFor(player) {
  const raw = clientLocale(player).replace(/-/g, "_");
  if (!raw) return { primary: LANG_VI, secondary: LANG_EN };
  const lower = raw.toLowerCase();
  const codes = Object.keys(LANG_BY_LOCALE);
  let code = codes.find(c => c.toLowerCase() === lower);
  if (!code) {
    const prefix = lower.split("_")[0];
    code = codes.find(c => c.toLowerCase().split("_")[0] === prefix);
  }
  if (!code) return { primary: LANG_EN, secondary: LANG_VI };
  return {
    primary: LANG_BY_LOCALE[code],
    secondary: code.toLowerCase() === "en_us" ? LANG_VI : LANG_EN,
  };
}

function lookupLang(lang, key) {
  if (lang?.primary && Object.prototype.hasOwnProperty.call(lang.primary, key)) return lang.primary[key];
  if (lang?.secondary && Object.prototype.hasOwnProperty.call(lang.secondary, key)) return lang.secondary[key];
  return null;
}

function formatTemplate(tpl, args) {
  let out = String(tpl).replace(/%%/g, "\u0000");
  let i = 0;
  out = out.replace(/%s/g, () => (i < args.length ? String(args[i++]) : ""));
  out = out.replace(/\\\\/g, "\u0001").replace(/\\n/g, "\n").replace(/\u0001/g, "\\");
  return out.replace(/\u0000/g, "%");
}

function t(player, key, args) {
  const template = lookupLang(langPackFor(player), key);
  if (template == null) return key;
  return formatTemplate(template, args || []);
}

/** Prefix `§r` so custom item names / lore lines are not rendered italic. */
function resetFormatting(line) {
  const s = String(line ?? "");
  return s.startsWith("§r") ? s : "§r" + s;
}

/**
 * Clear the player's cursor stack picked up by a click, so the display item
 * never stays on the cursor after the slot is restored / screen closes.
 * `clear()` is no-restricted-execution -> call only in normal execution mode.
 */
function clearCursor(player) {
  try {
    const comp = player?.getComponent?.("minecraft:cursor_inventory");
    if (!comp) return false;
    if (typeof comp.clear === "function") comp.clear();
    let left = null;
    try { left = comp.item; } catch (_) { left = null; }
    return !left || (Number(left.amount ?? 0) <= 0);
  } catch (e) {
    log("clear cursor failed", { error: errText(e) });
    return false;
  }
}

/**
 * True when the player's cursor holds no stack at event time. A normal click
 * leaves the taken display stack on the cursor (cleared before reconcile), so
 * the bag count is unchanged. Shift+Click sends the stack straight into the
 * bag BEFORE the after-event fires, leaving the cursor empty — in that case
 * the baseline already includes the taken stack and exact-key reclaim must
 * still be allowed.
 */
function isShiftLikeClick(player) {
  try {
    const comp = player?.getComponent?.("minecraft:cursor_inventory");
    const cur = comp?.item;
    return !cur || (Number(cur.amount ?? 0) <= 0);
  } catch (_) { return false; }
}

function decorateDisplay(stack) {
  if (!stack) return stack;
  try {
    const nt = stack.nameTag;
    if (typeof nt === "string" && nt.length > 0) stack.nameTag = resetFormatting(nt);
  } catch (_) {}
  try {
    const lore = stack.getLore?.();
    if (Array.isArray(lore) && lore.length) stack.setLore(lore.map(resetFormatting));
  } catch (_) {}
  return stack;
}

const OPEN_REASON_KEYS = {
  ContainerScreenOpen: "shopkeeper.beta.reason.container_open",
  PlayerDead: "shopkeeper.beta.reason.dead",
  PlayerNotReady: "shopkeeper.beta.reason.not_ready",
  PlayerSleeping: "shopkeeper.beta.reason.sleeping",
  PlayerSpectating: "shopkeeper.beta.reason.spectating",
  PreviousScreenClosing: "shopkeeper.beta.reason.previous_closing",
  UserBusy: "shopkeeper.beta.reason.user_busy",
};

function delayTicks(key, fallback) {
  const v = deps?.[key];
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

function delayList(key, fallback) {
  const v = deps?.[key];
  if (Array.isArray(v)) return v.filter(n => Number.isFinite(n) && n >= 0);
  return fallback;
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

function sameKey(a, b) {
  if (!a || !b) return false;
  return a.typeId === b.typeId && a.nameTag === b.nameTag && a.damage === b.damage && a.loreKey === b.loreKey;
}

function sameStack(a, b) {
  if (!a || !b) return false;
  return a.amount === b.amount && keyOf(a) === keyOf(b);
}

function cloneEventStack(stack) {
  if (!stack) return null;
  try { return stack.clone ? stack.clone() : stack; } catch (_) {
    try {
      const s = new mc.ItemStack(stack.typeId, Math.max(1, Number(stack.amount ?? 1) || 1));
      if (stack.nameTag) s.nameTag = stack.nameTag;
      const lore = stack.getLore?.();
      if (lore && lore.length) s.setLore(lore);
      return s;
    } catch (_2) { return null; }
  }
}

/* ------------------------------------------------------------------ */
/* Display items                                                       */
/* ------------------------------------------------------------------ */

function navLabel(kind, player) {
  if (kind === "prev") return t(player, "shopkeeper.beta.trade.nav.prev");
  if (kind === "next") return t(player, "shopkeeper.beta.trade.nav.next");
  return t(player, "shopkeeper.beta.trade.nav.back");
}

function navItem(kind, player) {
  try {
    const icon = kind === "prev" ? "minecraft:arrow"
      : kind === "next" ? "minecraft:spectral_arrow"
        : "minecraft:oak_door";
    const it = new mc.ItemStack(icon, 1);
    it.nameTag = resetFormatting(navLabel(kind, player));
    return it;
  } catch (_) {
    return undefined;
  }
}

/** Folders render as a chest/ender chest button, matching the Chest UI icons. */
function folderItem(node, player) {
  try {
    const it = new mc.ItemStack(node?.type === "folderSet" ? "minecraft:ender_chest" : "minecraft:chest", 1);
    const fallback = t(player, "shopkeeper.beta.trade.folder.default");
    it.nameTag = resetFormatting(String(node?.display_name ?? node?.namespace ?? fallback));
    if (typeof node?.sub_name === "string" && node.sub_name.trim().length > 0) {
      try {
        it.setLore(node.sub_name.split("\n").map(s => s.trim()).filter(Boolean).map(resetFormatting));
      } catch (_) {}
    }
    return it;
  } catch (_) {
    return undefined;
  }
}

function displayItemFor(session, player, entry) {
  if (!entry) return undefined;
  if (entry.node?.type !== "item") return folderItem(entry.node, player);
  try {
    const item = deps.getSellItem(player, session.rootName, entry.node);
    if (!item) return undefined;
    const copy = item.clone ? item.clone() : item;
    // Bedrock beta clone có thể thả custom nameTag/lore: lấy lại từ source trước
    // khi decorateDisplay chỉ định dạng (thêm §r), không tự bổ sung tên/lore.
    try {
      const srcName = item.nameTag;
      if (typeof srcName === "string" && srcName.length) copy.nameTag = srcName;
    } catch (_) {}
    try {
      const srcLore = item.getLore?.();
      if (Array.isArray(srcLore) && srcLore.length) copy.setLore([...srcLore]);
    } catch (_) {}
    return decorateDisplay(copy);
  } catch (e) {
    log("read sell item failed", { error: errText(e) });
    return undefined;
  }
}

function notifyOpenError(player, e) {
  const hint = isRestrictedError(e)
    ? t(player, "shopkeeper.beta.reason.restricted")
    : (OPEN_REASON_KEYS[e?.reason] ? t(player, OPEN_REASON_KEYS[e.reason]) : errText(e));
  msg(player, t(player, "shopkeeper.beta.trade.open.failed", [hint]));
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
      try { c.setItem(NAV_PREV, navItem("prev", player)); session.nav.set(NAV_PREV, "prev"); }
      catch (e) { log("set prev nav failed", { restricted: isRestrictedError(e), error: errText(e) }); }
    }
    if (start + ITEMS_PER_PAGE < session.entries.length) {
      try { c.setItem(NAV_NEXT, navItem("next", player)); session.nav.set(NAV_NEXT, "next"); }
      catch (e) { log("set next nav failed", { restricted: isRestrictedError(e), error: errText(e) }); }
    }
    if (session.link) {
      try { c.setItem(NAV_BACK, navItem("back", player)); session.nav.set(NAV_BACK, "back"); }
      catch (e) { log("set back nav failed", { restricted: isRestrictedError(e), error: errText(e) }); }
    }
  }, (e) => {
    msg(player, t(player, "shopkeeper.beta.trade.render.failed"));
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
    msg(player, t(player, "shopkeeper.beta.trade.api.unavailable"));
    return false;
  }
  if (!wired) {
    msg(player, t(player, "shopkeeper.beta.trade.not_initialized"));
    return false;
  }

  const prev = sessions.get(player.id);
  if (prev) {
    prev.closing = true;
    prev.state = "closing";
    sessions.delete(player.id);
    scheduleReconcilePasses(prev, []);
    deferVc(prev, "close-prev", () => prev.container?.close(player));
  }

  let root, entries;
  try {
    root = deps.loadRoot(rootName);
    if (!root) throw new Error("shop not found");
    entries = collectEntries(root, link);
  } catch (e) {
    log("collect entries failed", { error: errText(e) });
    msg(player, t(player, "shopkeeper.beta.trade.shop.unreadable"));
    return false;
  }

  const session = {
    player, container: null, rootName, link, page: 0, entries,
    slotEntries: new Map(), nav: new Map(), busy: 0, closing: false,
    state: "pending", clickFinalized: false,
    reclaimGroups: [], trade: null,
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
    if (!session.closing && session.container) {
      session.container.open(player);
      session.state = "open";
    }
  }, (e) => {
    sessions.delete(player.id);
    notifyOpenError(player, e);
  });

  msg(player, t(player, "shopkeeper.beta.trade.hint"));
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
function reclaimFromPlayer(player, desc, baseline, shiftLike) {
  let remaining = desc?.amount ?? 0;
  if (remaining <= 0) return 0;
  let inv = null;
  try { inv = player.getComponent?.("minecraft:inventory")?.container ?? null; } catch (_) { inv = null; }
  if (!inv) return remaining;

  const now = countTypeId(inv, desc.typeId);
  const baselineDelta = Math.max(0, now - (baseline ?? 0));
  const exact = keyOf(desc);

  // 1) Exact-key pass: the key identifies the display stack precisely. On a
  //    Shift+Click the stack lands in the bag BEFORE the after-event, so the
  //    baseline already includes it — allow reclaiming up to `remaining`.
  //    On a normal click the bag count only grows when the cursor refund lands
  //    (baselineDelta), so keep the baseline guard there.
  const exactBudget = shiftLike ? remaining : Math.min(remaining, baselineDelta);
  let left = exactBudget;
  for (let i = 0; i < inv.size && left > 0; i++) {
    let it = null;
    try { it = inv.getItem(i); } catch (_) { continue; }
    if (!it) continue;
    if (keyOf(describeStack(it)) !== exact) continue;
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
  const exactReclaimed = exactBudget - left;

  // 2) TypeId fallback: only for what the exact pass missed (Bedrock
  //    normalises lore/NBT on a cursor transfer), and capped by the bag
  //    increase since baseline (minus what exact already reclaimed) so
  //    pre-existing stacks are never touched.
  let typeBudget = Math.min(remaining - exactReclaimed, Math.max(0, baselineDelta - exactReclaimed));
  let typeLeft = typeBudget;
  for (let i = 0; i < inv.size && typeLeft > 0; i++) {
    let it = null;
    try { it = inv.getItem(i); } catch (_) { continue; }
    if (!it) continue;
    if (String(it.typeId) !== desc.typeId) continue;
    const have = Number(it.amount ?? 1) || 1;
    const take = Math.min(have, typeLeft);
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
    if (removed) typeLeft -= take;
  }

  const typeReclaimed = typeBudget - typeLeft;
  return remaining - exactReclaimed - typeReclaimed;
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

function readBagCount(player, typeId) {
  try {
    const bag = player.getComponent?.("minecraft:inventory")?.container;
    if (!bag) return null;
    return countTypeId(bag, typeId);
  } catch (_) { return null; }
}

function isPlayerGone(player) {
  try {
    if (typeof player.isValid === "function") return !player.isValid();
    if (player.isValid === false) return true;
  } catch (_) { return true; }
  return false;
}

/** Register a taken display stack in the session's reclaim queue. */
function addReclaimGroup(session, desc, baseline, shiftLike) {
  if (!desc || desc.amount <= 0) return null;
  const k = keyOf(desc);
  let g = session.reclaimGroups.find(x => x.key === k);
  if (!g) {
    g = {
      key: k,
      desc: { ...desc, amount: 1 },
      amount: desc.amount,
      remaining: desc.amount,
      baseline: baseline ?? null,
      shiftLike: shiftLike === true,
    };
    session.reclaimGroups.push(g);
  } else {
    g.amount += desc.amount;
    g.remaining += desc.amount;
    if (baseline != null && (g.baseline == null || baseline < g.baseline)) g.baseline = baseline;
    if (shiftLike) g.shiftLike = true;
  }
  return g;
}

function reclaimGroups(player, groups) {
  if (!player || isPlayerGone(player)) return;
  for (const g of groups || []) {
    if (g.remaining <= 0) continue;
    try {
      if (g.baseline == null) {
        const n = readBagCount(player, g.desc.typeId);
        g.baseline = n == null ? 0 : n;
      }
      const want = { ...g.desc, amount: g.remaining };
      let left = reclaimFromPlayer(player, want, g.baseline, g.shiftLike === true);
      if (left > 0) left = sweepDroppedItems(player, want, left);
      if (left > 0) log("reclaim incomplete", { player: player.name, typeId: g.desc.typeId, amount: left });
      else log("reclaimed taken item", { player: player.name, typeId: g.desc.typeId, amount: g.amount });
      g.remaining = left;
    } catch (e) {
      log("reclaim failed", { error: errText(e) });
    }
  }
}

/**
 * Anti-dupe reconciliation for the trade grid.
 *  - returns placed stacks FIRST so an icon moved between two slots (restored
 *    with a fresh clone) can never mint a free copy of the displayed item;
 *  - reclaims every taken display stack (baseline-guarded, exact key first,
 *    typeId fallback capped by the gained delta);
 *  - retries later because the cursor stack refund only lands when the screen
 *    actually closes (virtualContainerClose), and a full inventory drops it.
 */
function scheduleReconcilePasses(session, placedList) {
  if (!session || !session.player) return;
  const player = session.player;
  const placed = placedList ? placedList.slice() : [];
  const groups = session.reclaimGroups;
  const hasTaken = groups.some(g => g.remaining > 0);
  const hasPlaced = placed.length > 0;
  if (!hasTaken && !hasPlaced) return;
  const firstDelay = delayTicks("reconcileDelayTicks", DEFAULT_RECONCILE_DELAY);
  const pass = () => {
    for (const stack of placed.splice(0)) {
      try { returnToPlayer(player, stack); } catch (e) { log("return placed failed", { error: errText(e) }); }
    }
    reclaimGroups(player, groups);
  };
  try { mc.system.runTimeout(pass, firstDelay); }
  catch (e) { log("schedule reconcile failed", { error: errText(e) }); }
  if (!hasTaken) return;
  for (const extra of delayList("reclaimRetryTicks", DEFAULT_RECLAIM_RETRY_TICKS)) {
    try { mc.system.runTimeout(() => reclaimGroups(player, groups), firstDelay + extra); }
    catch (e) { log("schedule reclaim retry failed", { error: errText(e) }); }
  }
}

/** Finalize a trade click after the container screen has actually closed. */
function finishTradeClick(session) {
  if (!session || session.clickFinalized) return;
  session.clickFinalized = true;
  session.closing = true;
  session.state = "closed";
  if (sessions.get(session.player.id) === session) sessions.delete(session.player.id);
  const player = session.player;
  const trade = session.trade;
  const run = () => {
    scheduleReconcilePasses(session, []);
    if (!trade) return;
    try {
      mc.system.runTimeout(() => {
        try { deps.openTrade(player, trade.rootName, trade.node, trade.parent); }
        catch (e) {
          log("openTrade failed", { error: errText(e) });
          msg(player, t(player, "shopkeeper.beta.trade.open.failed.from_grid"));
        }
      }, delayTicks("tradeOpenDelayTicks", DEFAULT_TRADE_OPEN_DELAY));
    } catch (e) {
      log("schedule openTrade failed", { error: errText(e) });
    }
  };
  try { mc.system.run(run); }
  catch (e) { log("schedule finish trade failed", { error: errText(e) }); run(); }
}

/** Fallback when virtualContainerClose never arrives (screen was never shown). */
function scheduleCloseFallback(session) {
  try {
    mc.system.runTimeout(() => {
      if (session.clickFinalized || session.state !== "closing") return;
      log("close event timeout; finalizing trade click", { player: session.player?.name });
      finishTradeClick(session);
    }, delayTicks("closeEventTimeoutTicks", DEFAULT_CLOSE_TIMEOUT_TICKS));
  } catch (e) { log("schedule close fallback failed", { error: errText(e) }); }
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
    if (session.state !== "open") return;

    const slot = ev.slot;
    const navKind = session.nav.get(slot);
    const entry = session.slotEntries.get(slot);
    // An empty slot is still a real player action: anything they placed there
    // must be handed back below, so it must NOT be filtered out here.

    // Event stacks are cloned NOW: the after-event payload may dangle next tick.
    const beforeDesc = ev.beforeItemStack && (ev.beforeItemStack.amount ?? 0) > 0
      ? describeStack(ev.beforeItemStack) : null;
    const afterDesc = ev.itemStack && (ev.itemStack.amount ?? 0) > 0
      ? describeStack(ev.itemStack) : null;

    let taken = null;
    let placed = null;
    if (beforeDesc) {
      if (!afterDesc) {
        taken = beforeDesc;
      } else if (sameKey(beforeDesc, afterDesc)) {
        if (afterDesc.amount < beforeDesc.amount) {
          taken = { ...beforeDesc, amount: beforeDesc.amount - afterDesc.amount };
        } else if (afterDesc.amount > beforeDesc.amount) {
          placed = cloneEventStack(ev.itemStack);
          if (placed) {
            try { placed.amount = afterDesc.amount - beforeDesc.amount; }
            catch (_) { placed = null; }
          }
        }
      } else {
        // Different item in the slot now: the display stack was swapped out.
        taken = beforeDesc;
        placed = cloneEventStack(ev.itemStack);
      }
    } else if (afterDesc) {
      placed = cloneEventStack(ev.itemStack);
    }
    if (!taken && !placed) return;

    // Baseline must be read NOW, before the deferred transfer lands.
    const baseline = taken ? readBagCount(player, taken.typeId) : null;
    // Shift+Click sends the stack straight into the bag before this event,
    // leaving the cursor empty — the baseline then already includes it.
    const shiftLike = taken ? isShiftLikeClick(player) : false;

    // setItem is no-restricted-execution -> defer the whole reaction.
    deferVc(session, "restore+dispatch", () => {
      if (session.closing) return;

      // 1. Restore the exact display item so the grid never looks modified.
      const restored = navKind ? navItem(navKind, player) : displayItemFor(session, player, entry);
      container.setItem(slot, restored);
      // 1b. Clear the cursor stack picked up by the click BEFORE anything else
      //     (and before any close), otherwise the display item stays on the cursor.
      clearCursor(player);

      // 2. Queue the anti-dupe reclaim for EVERY button (nav arrows, folder
      //    icons and trade slots alike — none of them may be kept).
      if (taken) addReclaimGroup(session, taken, baseline, shiftLike);
      scheduleReconcilePasses(session, placed ? [placed] : []);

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
      // The form cannot open while the container screen is up. close() is
      // asynchronous: wait for virtualContainerClose (cursor stack refunded)
      // before reconciling and opening the trade.
      session.state = "closing";
      session.closing = true;
      session.trade = { rootName, node, parent };
      let closeRequested = false;
      try {
        container.close(player);
        closeRequested = true;
      } catch (e) {
        log("close for trade failed", { restricted: isRestrictedError(e), error: errText(e) });
      }
      if (!closeRequested) finishTradeClick(session);
      else if (!session.clickFinalized) scheduleCloseFallback(session);
    }, (e) => {
      // Never leave a silently-taken slot: close the grid so the player must
      // reopen, and tell them why. This is the anti-dupe safety net.
      log("restore failed; closing grid", { restricted: isRestrictedError(e), error: errText(e) });
      session.closing = true;
      session.state = "closing";
      if (sessions.get(player.id) === session) sessions.delete(player.id);
      if (taken) addReclaimGroup(session, taken, baseline, shiftLike);
      scheduleReconcilePasses(session, placed ? [placed] : []);
      clearCursor(player);
      deferVc(session, "close-after-restore-fail", () => container.close(player));
      msg(player, isRestrictedError(e)
        ? t(player, "shopkeeper.beta.trade.restore.restricted")
        : t(player, "shopkeeper.beta.trade.restore.failed"));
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
    if (!player?.id) return;
    const session = sessions.get(player.id);
    if (!session || session.container !== ev.container) return;
    session.closing = true;
    if (session.state === "closing" && session.trade) {
      // Our close() request completed and the cursor stack refund has landed:
      // reconcile now, then open the trade form.
      finishTradeClick(session);
      return;
    }
    session.state = "closed";
    if (sessions.get(player.id) === session) sessions.delete(player.id);
    if (ev.reason === "UserBusy") log("screen not shown (UserBusy)", { player: player.name });
    // Player closed the screen themselves: any button icon picked up earlier
    // is refunded on close, so run the reclaim passes now.
    if (session.reclaimGroups.length) {
      const run = () => scheduleReconcilePasses(session, []);
      try { mc.system.run(run); } catch (e) { log("schedule close reconcile failed", { error: errText(e) }); run(); }
    }
  } catch (e) {
    log("close handler failed", { error: errText(e) });
  }
}

function handlePlayerLeave(ev) {
  try {
    const id = ev?.playerId ?? ev?.player?.id;
    if (!id) return;
    const session = sessions.get(id);
    if (!session) return;
    session.closing = true;
    session.state = "closed";
    sessions.delete(id);
    log("session dropped on playerLeave", { id });
  } catch (e) {
    log("playerLeave handler failed", { error: errText(e) });
  }
}

/** Drop a player's session (e.g. on shutdown). Contents are display-only. */
export function closeVirtualTradeUi(player) {
  const s = sessions.get(player.id);
  if (!s) return false;
  s.closing = true;
  s.state = "closing";
  s.clickFinalized = true;
  sessions.delete(player.id);
  if (s.reclaimGroups.length) scheduleReconcilePasses(s, []);
  deferVc(s, "close", () => s.container?.close(player));
  return true;
}

export function virtualTradeUiStats() {
  return {
    wired, sessions: sessions.size, available: isVirtualTradeUiAvailable(),
    busy: [...sessions.values()].reduce((n, s) => n + (s.busy || 0), 0),
  };
}
