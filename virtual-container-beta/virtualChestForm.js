/**
 * VirtualContainer-backed ChestFormData — BETA UI LAYER ONLY.
 *
 * Drop-in replacement for the ActionForm ChestFormData class: same builder API
 * (constructor size, title, button, pattern, overrideInventorySlot, show) so
 * every existing Chest UI screen renders through a real 54-slot VirtualContainer
 * instead of an ActionForm pseudo-chest.
 *
 * Requires @minecraft/server 2.13.0-beta (Bedrock 1.26.70 preview):
 *   world.virtualContainerManager.create({ size, title })
 *   container.open(player) / container.close(player)
 *   world.afterEvents.virtualContainerItemChange / virtualContainerClose
 *
 * HOW A "CLICK" WORKS (SEAMLESS HANDOFF)
 *   A VirtualContainer holds real ItemStacks, so the client can pick them up
 *   exactly like a chest slot. `virtualContainerItemChange` is an *after*
 *   event: the take cannot be cancelled. Every change is therefore treated as
 *   a button press:
 *     1. the touched slot is restored to its display stack,
 *     2. the cursor stack is cleared (the picked-up icon is deleted),
 *     3. a delayed reconcile removes only the newly gained stacks and returns
 *        anything the player placed (baseline-guarded, anti-dupe),
 *     4. the show() promise resolves with { canceled:false, selection:slot }
 *        while the container screen STAYS OPEN (state "handoff").
 *   The caller's `.then` builds the next screen and calls form.show(player):
 *     - ANY next ChestFormData (any title, any size <= container size) is
 *       rendered INTO THE SAME container — the screen is NEVER closed between
 *       Chest UI screens (no close, no reopen, no flicker), whether the last
 *       action was a click (state handoff) or a programmatic re-open (state
 *       open). `container.title` is documented readonly; a best-effort
 *       assignment is attempted so the heading follows the new screen when
 *       the runtime allows it.
 *     - An ActionForm/ModalForm (see waitForVirtualClose) or no next form
 *       within handoffGraceTicks -> the kept-open screen is closed in the
 *       background, and any waiting screen opens as soon as the
 *       virtualContainerClose event arrives.
 *   Player closing the screen resolves { canceled:true }.
 *
 * EXECUTION-MODE CONTRACT (same as virtualTradeUi.js)
 *   create/open/close/setItem are tagged `@privilege no-restricted-execution`
 *   in 2.13.0-beta. Event callbacks run in restricted (read-only) mode, so
 *   EVERY mutating call goes through deferVc() -> system.run(). init is early
 *   execution safe: it never reads mc.world synchronously.
 *
 * LIMITS
 *   - VirtualContainer max size is 54. ChestFormData("81") (shulker box /
 *     bundle preview in enhancedTradeUi_Chest) keeps its clickable 6x9 grid in
 *     slots 0..53; the extra preview rows (slots 54..80) cannot be rendered.
 *   - The ActionForm-only "inventory buttons" hack is gone: the real player
 *     inventory is already shown below a real container. inventorySlot is
 *     therefore always null.
 *   - UI texture paths (textures/ui/...) are mapped to vanilla ItemStacks via
 *     UI_TEXTURE_MAP; unknown paths fall back to minecraft:info_update2.
 */

import * as mc from "@minecraft/server";
import { LANG_BY_LOCALE, LANG_VI, LANG_EN } from "./virtualChestFormLang.js";

const MAX_SLOTS = 54;                 // VirtualContainer hard limit
const MAX_TITLE_BYTES = 256;          // create() caps the title by UTF-8 bytes
const DEFAULT_TITLE_KEY = "shopkeeper.beta.form.title";
const DROP_SWEEP_RADIUS = 6;          // blocks
const DEFAULT_RECONCILE_DELAY = 1;    // ticks after the close event
const DEFAULT_RESOLVE_DELAY = 4;      // ticks before caller opens the next UI
const DEFAULT_RECLAIM_RETRY_TICKS = [5, 15]; // extra reclaim passes after close
const DEFAULT_CLOSE_TIMEOUT_TICKS = 40;      // fallback if close event never arrives
const DEFAULT_HANDOFF_GRACE_TICKS = 20;      // keep the screen open for the next virtual form (async handlers may take a few ticks)
const MAX_LORE_LINES = 30;

/** Same size table as extensions/constants.js CHEST_UI_SIZES (kept local so
 *  this module is self-contained and directly testable). */
const CHEST_UI_SIZES = new Map([
  ["single", 27], ["small", 27], ["double", 54], ["large", 54],
  ["1", 1], ["5", 5], ["9", 9], ["18", 18], ["27", 27], ["36", 36],
  ["45", 45], ["54", 54], ["81", 81],
  [1, 1], [5, 5], [9, 9], [18, 18], [27, 27], [36, 36], [45, 45], [54, 54], [81, 81],
]);

/** UI texture path -> vanilla item used as the visible icon in the grid. */
const UI_TEXTURE_MAP = {
  "textures/ui/arrow_left": "minecraft:arrow",
  "textures/ui/arrow_right": "minecraft:spectral_arrow",
  "textures/ui/trash": "minecraft:barrier",
  "textures/ui/color_plus": "minecraft:nether_star",
  "textures/ui/book_edit_default": "minecraft:writable_book",
  "textures/ui/cancel": "minecraft:barrier",
  "textures/ui/confirm": "minecraft:emerald",
  "textures/ui/refresh": "minecraft:compass",
  "textures/ui/editIcon": "minecraft:name_tag",
  "textures/ui/settings_glyph_color_2x": "minecraft:comparator",
  "textures/ui/icon_recipe_item": "minecraft:brick",
  "textures/ui/icon_recipe_equipment": "minecraft:iron_sword",
  "textures/ui/icon_recipe_nature": "minecraft:oak_sapling",
  "textures/ui/icon_painting": "minecraft:painting",
  "textures/blocks/glass_black": "minecraft:black_stained_glass_pane",
  "textures/blocks/glass_gray": "minecraft:gray_stained_glass_pane",
  "textures/blocks/glass_brown": "minecraft:brown_stained_glass_pane",
  "textures/blocks/iron_bars": "minecraft:iron_bars",
  "textures/items/chain": "minecraft:chain",
};
const UI_BASENAME_MAP = (() => {
  const out = {};
  for (const [k, v] of Object.entries(UI_TEXTURE_MAP)) {
    out[k.split("/").pop().replace(/\.png$/i, "")] = v;
  }
  return out;
})();

/** @type {{log:any,reconcileDelayTicks?:number,resolveDelayTicks?:number,reclaimRetryTicks?:number[],closeEventTimeoutTicks?:number,handoffGraceTicks?:number}} */
let deps = { log: null };
let wired = false;
let initQueued = false;

const stats = { opened: 0, clicks: 0, closed: 0, errors: 0, reused: 0 };

/**
 * player.id -> current session {
 *   id, player, container, size, title, lang, defs, slotCount,
 *   displays: Map<slot, ItemStack>, descBySlot: Map<slot, descriptor>,
 *   pending: Array<{slot, taken, placed, baseline}>, flushScheduled,
 *   clicked, canceled, resolved, state, busy, graceTimer, resolve, reject,
 * }
 * states:
 *   pending       show() called, container open scheduled
 *   waiting       previous container of this player still closing -> open on close event
 *   open          screen visible, accepts clicks
 *   handoff       click resolved, screen kept open for the next ChestFormData
 *   reuse-pending next form with same title/size accepted, re-render scheduled
 *   closing       close requested, waiting for virtualContainerClose
 *   closed/failed terminal
 */
const sessions = new Map();
/** container -> session (keeps closing/replaced sessions reachable from events). */
const containerSessions = new Map();
/** player.id -> Set<resolve> waiting for the virtual screen to close (Action/Modal forms). */
const externalWaiters = new Map();

/* ------------------------------------------------------------------ */
/* Small utilities                                                     */
/* ------------------------------------------------------------------ */

function log(action, payload) {
  try {
    const sink = deps?.log;
    if (sink && typeof sink.d === "function") sink.d("ui", "vcform " + action, payload);
  } catch (_) {}
}

function logErr(action, e, payload) {
  try {
    const sink = deps?.log;
    if (sink && typeof sink.err === "function") sink.err("ui", e, { action: "vcform." + action, ...(payload || {}) });
    else if (sink && typeof sink.d === "function") sink.d("ui", "vcform " + action, { error: errText(e), ...(payload || {}) });
  } catch (_) {}
}

function msg(player, text) {
  try { player.sendMessage(text); } catch (_) {}
}

/** Localised string for a lang key (bundled vi/en table). */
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
 * Clear the player's cursor stack (the item the client picked up when the
 * slot was clicked). Without this the display item stays on the cursor after
 * the container closes. `clear()` is no-restricted-execution -> call only in
 * normal execution mode (deferVc / system.run). Returns true if the cursor is
 * empty afterwards.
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
    logErr("clear cursor failed", e, {});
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
 * Every create/open/close/setItem call MUST live inside a deferVc callback.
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

function utf8Length(str) {
  let n = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++; }
    else n += 3;
  }
  return n;
}

function truncateTitle(s) {
  const str = String(s ?? "Shopkeeper");
  if (utf8Length(str) <= MAX_TITLE_BYTES) return str;
  const budget = MAX_TITLE_BYTES - 3;
  let out = "";
  let used = 0;
  for (const ch of str) {
    const w = utf8Length(ch);
    if (used + w > budget) break;
    out += ch;
    used += w;
  }
  if (out.endsWith("§")) out = out.slice(0, -1);
  return out + "...";
}

/* ------------------------------------------------------------------ */
/* RawText flattening + bundled translations                           */
/* ------------------------------------------------------------------ */

function clientLocale(player) {
  // @minecraft/server 2.x exposes the client language on clientSystemInfo;
  // Player.locale does not exist there (kept as fallback for older/mock builds).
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
  // No locale information: default to Vietnamese (the addon's primary texts).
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
  // Bedrock .lang files use literal "\n" for line breaks (and "\\n" when the
  // text itself should show a backslash-n). Turn single "\n" into real newlines
  // so lore lines split correctly; keep double backslashes intact.
  out = out.replace(/\\\\/g, "\u0001").replace(/\\n/g, "\n").replace(/\u0001/g, "\\");
  return out.replace(/\u0000/g, "%");
}

function prettifyKey(key) {
  const tail = String(key ?? "").split(".").filter(Boolean).pop() || String(key ?? "");
  const words = tail.replace(/_/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : tail;
}

function flattenRawText(value, lang, depth = 0) {
  if (value == null || depth > 8) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    let out = "";
    for (const item of value) out += flattenRawText(item, lang, depth + 1);
    return out;
  }
  if (typeof value !== "object") return "";
  if (Array.isArray(value.rawtext)) return flattenRawText(value.rawtext, lang, depth + 1);
  if (typeof value.translate === "string") {
    const key = value.translate;
    const template = lookupLang(lang, key);
    const args = Array.isArray(value.with)
      ? value.with.map(a => flattenRawText(a, lang, depth + 1))
      : [];
    if (template != null) return formatTemplate(template, args);
    return prettifyKey(key);
  }
  if (value.text !== undefined) return flattenRawText(value.text, lang, depth + 1);
  return "";
}

function hasVisibleText(s) {
  return String(s ?? "").replace(/§./g, "").trim().length > 0;
}

/* ------------------------------------------------------------------ */
/* Display item building                                               */
/* ------------------------------------------------------------------ */

function resolveTypeId(texture) {
  if (texture == null) return null;
  const raw = String(texture).trim();
  if (!raw) return null;
  if (Object.prototype.hasOwnProperty.call(UI_TEXTURE_MAP, raw)) return UI_TEXTURE_MAP[raw];
  if (raw.startsWith("textures/") || raw.endsWith(".png") || raw.includes("/")) {
    const base = raw.split("/").pop().replace(/\.png$/i, "");
    if (Object.prototype.hasOwnProperty.call(UI_BASENAME_MAP, base)) return UI_BASENAME_MAP[base];
    return "minecraft:info_update2";
  }
  if (raw.includes(":")) return raw; // minecraft:* or custom namespace typeId
  return "minecraft:" + raw;
}

function createStack(typeId, amount) {
  const want = Math.max(1, Math.min(99, Math.floor(Number(amount) || 1)));
  const candidates = [typeId];
  if (typeId !== "minecraft:paper") candidates.push("minecraft:paper");
  if (typeId !== "minecraft:barrier") candidates.push("minecraft:barrier");
  for (const id of candidates) {
    try {
      const s = new mc.ItemStack(id, Math.min(want, 64));
      let max = 64;
      try { if (typeof s.maxAmount === "number" && s.maxAmount > 0) max = s.maxAmount; } catch (_) {}
      if (want > max) { try { s.amount = max; } catch (_) {} }
      return s;
    } catch (_) { /* try next candidate */ }
  }
  return null;
}

function buildItemStack(def, lang) {
  if (!def) return null;
  const typeId = resolveTypeId(def.texture);
  if (!typeId) return null;
  const stack = createStack(typeId, def.stackSize);
  if (!stack) return null;

  const nameText = flattenRawText(def.itemName, lang).replace(/\r\n?/g, "\n");
  const descText = def.itemDesc == null ? "" : flattenRawText(def.itemDesc, lang).replace(/\r\n?/g, "\n");
  const nameParts = nameText.split("\n");
  let nameLine = nameParts.shift() ?? "";
  let lore = [...nameParts, ...(descText ? descText.split("\n") : [])];
  while (lore.length && lore[lore.length - 1].trim() === "") lore.pop();
  if (!hasVisibleText(nameLine)) nameLine = " ";
  // Custom item names / lore render italic unless a formatting reset is
  // present; prefix every line with §r (Chest UI parity).
  nameLine = resetFormatting(nameLine);
  lore = lore.map(resetFormatting);

  try { stack.nameTag = nameLine; } catch (e) { log("set nameTag failed", { typeId, error: errText(e) }); }
  if (lore.length) {
    try { stack.setLore(lore); }
    catch (e) {
      try { stack.setLore(lore.slice(0, MAX_LORE_LINES)); }
      catch (e2) { log("set lore failed", { typeId, error: errText(e2) }); }
    }
  }
  if (def.durability > 0) {
    try {
      const dur = stack.getComponent?.("minecraft:durability");
      if (dur && typeof dur.maxDurability === "number" && dur.maxDurability > 1) {
        const dmg = Math.max(1, Math.min(dur.maxDurability - 1, Math.round(dur.maxDurability * (def.durability / 99))));
        dur.damage = dmg;
      }
    } catch (_) {}
  }
  return stack;
}

/* ------------------------------------------------------------------ */
/* Item identity + descriptors                                         */
/* ------------------------------------------------------------------ */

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

function cloneStack(stack) {
  if (!stack) return null;
  try {
    const copy = stack.clone ? stack.clone() : stack;
    // Beta clone may drop custom nameTag/lore: re-apply from the source
    // (idempotent when the clone already preserved them) so restored display
    // buttons never lose their name/lore.
    try { const nt = stack.nameTag; if (typeof nt === "string" && nt.length) copy.nameTag = nt; } catch (_) {}
    try { const lo = stack.getLore?.(); if (Array.isArray(lo) && lo.length) copy.setLore([...lo]); } catch (_) {}
    return copy;
  } catch (_) { return null; }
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
/* Inventory reconciliation (anti-dupe layer)                          */
/* ------------------------------------------------------------------ */

function countTypeId(inv, typeId) {
  let n = 0;
  for (let i = 0; i < inv.size; i++) {
    let it = null;
    try { it = inv.getItem(i); } catch (_) { continue; }
    if (it && String(it.typeId) === typeId) n += Number(it.amount ?? 1) || 1;
  }
  return n;
}

function readBagCount(player, typeId) {
  try {
    const bag = player.getComponent?.("minecraft:inventory")?.container;
    if (!bag) return null;
    return countTypeId(bag, typeId);
  } catch (_) { return null; }
}

function aggregateEvents(events) {
  const takenGroups = [];
  const byKey = new Map();
  const placedList = [];
  for (const e of events) {
    if (e.taken) {
      const k = keyOf(e.taken);
      const cur = byKey.get(k);
      if (cur) {
        cur.amount += e.taken.amount;
        if (e.baseline != null && (cur.baseline == null || e.baseline < cur.baseline)) cur.baseline = e.baseline;
        if (e.shiftLike) cur.shiftLike = true;
      } else {
        const group = { desc: e.taken, amount: e.taken.amount, baseline: e.baseline, shiftLike: e.shiftLike === true };
        byKey.set(k, group);
        takenGroups.push(group);
      }
    }
    if (e.placed) placedList.push(e.placed);
  }
  return { takenGroups, placedList };
}

function ensureBaselines(player, takenGroups) {
  for (const g of takenGroups) {
    if (g.baseline == null) {
      const now = readBagCount(player, g.desc.typeId);
      g.baseline = now == null ? 0 : now;
    }
  }
}

function reclaimFromPlayer(player, desc, baseline, totalAmount, shiftLike) {
  let remaining = totalAmount ?? desc?.amount ?? 0;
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

function isPlayerGone(player) {
  try {
    if (typeof player.isValid === "function") return !player.isValid();
    if (player.isValid === false) return true;
  } catch (_) { return true; }
  return false;
}

function reclaimTaken(player, takenGroups) {
  if (!player || isPlayerGone(player)) return;
  for (const g of takenGroups || []) {
    try {
      let left = reclaimFromPlayer(player, g.desc, g.baseline, g.amount, g.shiftLike === true);
      if (left > 0) left = sweepDroppedItems(player, g.desc, left);
      if (left > 0) log("reclaim incomplete", { player: player.name, typeId: g.desc.typeId, amount: left });
      else log("reclaimed taken item", { player: player.name, typeId: g.desc.typeId, amount: g.amount });
    } catch (e) { logErr("reclaim failed", e, {}); }
  }
}

function reconcileAll(player, takenGroups, placedList) {
  if (!player || isPlayerGone(player)) return;
  // Return placed stacks FIRST: a display icon moved between two slots (or
  // swapped with the cursor) arrives as a "placed" stack whose original slot
  // was restored with a fresh clone. Returning it before the reclaim pass lets
  // the baseline-guarded reclaim remove it again, so moving icons around can
  // never mint a free copy of the displayed item.
  for (const stack of placedList || []) {
    try { returnToPlayer(player, stack); } catch (e) { logErr("return placed failed", e, {}); }
  }
  reclaimTaken(player, takenGroups);
}

/**
 * Anti-dupe reconciliation after a click.
 *   - pass 1: return placed stacks, then reclaim taken stacks
 *   - retry passes: reclaim only — the cursor stack refund can land a few
 *     ticks after the close event, and a full inventory drops it on the ground.
 * Reclaim is baseline-guarded and idempotent, so extra passes never touch
 * pre-existing items.
 */
function scheduleReconcilePasses(player, takenGroups, placedList) {
  if (!player) return;
  const hasTaken = !!(takenGroups && takenGroups.length);
  const hasPlaced = !!(placedList && placedList.length);
  if (!hasTaken && !hasPlaced) return;
  const firstDelay = delayTicks("reconcileDelayTicks", DEFAULT_RECONCILE_DELAY);
  try {
    mc.system.runTimeout(() => reconcileAll(player, takenGroups, placedList), firstDelay);
  } catch (e) { logErr("schedule reconcile failed", e, {}); }
  if (!hasTaken) return;
  for (const extra of delayList("reclaimRetryTicks", DEFAULT_RECLAIM_RETRY_TICKS)) {
    try {
      mc.system.runTimeout(() => reclaimTaken(player, takenGroups), firstDelay + extra);
    } catch (e) { logErr("schedule reclaim retry failed", e, {}); }
  }
}

/* ------------------------------------------------------------------ */
/* Response helpers                                                    */
/* ------------------------------------------------------------------ */

function canceledResponse() {
  return { canceled: true, selection: undefined, inventorySlot: null };
}

function finishResolve(session, response) {
  if (!session || session.resolved) return;
  session.resolved = true;
  try { session.resolve(response); } catch (e) { logErr("resolve failed", e, {}); }
}

function finishReject(session, error) {
  if (!session || session.resolved) return;
  session.resolved = true;
  try { session.reject(error); } catch (e) { logErr("reject failed", e, {}); }
}

function notifyOpenError(player, e) {
  const hint = isRestrictedError(e)
    ? t(player, "shopkeeper.beta.reason.restricted")
    : (OPEN_REASON_KEYS[e?.reason]
        ? t(player, OPEN_REASON_KEYS[e.reason])
        : (/VirtualContainer API unavailable/.test(String(e?.message || ""))
            ? t(player, "shopkeeper.beta.reason.api_unavailable")
            : errText(e)));
  msg(player, t(player, "shopkeeper.beta.form.open.failed", [hint]));
}

/* ------------------------------------------------------------------ */
/* Event handlers                                                      */
/* ------------------------------------------------------------------ */

function ensureWiredInNormalMode() {
  if (wired) return;
  try {
    const after = mc.world?.afterEvents;
    if (!after?.virtualContainerItemChange || !after?.virtualContainerClose) {
      log("virtual container events unavailable (stable API world)");
      return;
    }
    after.virtualContainerItemChange.subscribe(handleItemChange);
    after.virtualContainerClose.subscribe(handleClose);
    try { after.playerLeave?.subscribe?.(handlePlayerLeave); } catch (_) {}
    wired = true;
    log("form handlers wired");
  } catch (e) {
    logErr("wire failed", e, { restricted: isRestrictedError(e) });
  }
}

function handleItemChange(ev) {
  try {
    const container = ev.container;
    const player = ev.player;
    if (!container || !player?.id) return;
    const session = containerSessions.get(container);
    if (!session || session.player?.id !== player.id) return;
    // "handoff" / "reuse-pending": the kept-open screen can still receive a
    // stray click before the next form is rendered; it is restored + reconciled
    // without dispatching a click.
    if (session.state !== "open" && session.state !== "handoff" && session.state !== "reuse-pending") return;

    const slot = Number(ev.slot);
    if (!Number.isInteger(slot) || slot < 0 || slot >= session.size) return;
    const disp = session.descBySlot.get(slot) || null;

    // Event stacks are cloned NOW: the after-event payload may dangle next tick.
    const before = describeStack(ev.beforeItemStack);
    const after = describeStack(ev.itemStack);

    let taken = null;
    let placed = null;

    if (disp) {
      if (!after) {
        const amt = (before && sameKey(before, disp)) ? before.amount : disp.amount;
        if (amt > 0) taken = { ...disp, amount: Math.min(amt, disp.amount) };
      } else if (sameKey(after, disp)) {
        if (after.amount < disp.amount) {
          taken = { ...disp, amount: disp.amount - after.amount };
        } else if (after.amount > disp.amount) {
          const extra = after.amount - disp.amount;
          placed = cloneEventStack(ev.itemStack);
          if (placed) { try { placed.amount = extra; } catch (_) { placed = null; } }
        }
      } else {
        // Different item in the slot now: the display stack was swapped out.
        taken = (before && sameKey(before, disp))
          ? { ...disp, amount: Math.min(before.amount, disp.amount) }
          : { ...disp, amount: disp.amount };
        placed = cloneEventStack(ev.itemStack);
      }
    } else if (after) {
      // Empty display slot: anything now in it was placed by the player.
      placed = cloneEventStack(ev.itemStack);
    }

    if (!taken && !placed) return;

    // Baseline must be read NOW, before the deferred transfer lands. If the
    // read is blocked in restricted mode, it is retried in the deferred flush
    // (still before the container closes, so the cursor stack is not in the bag).
    let baseline = null;
    let shiftLike = false;
    if (taken) {
      baseline = readBagCount(player, taken.typeId);
      // Shift+Click sends the stack straight into the bag before this event,
      // leaving the cursor empty — the baseline then already includes it.
      shiftLike = isShiftLikeClick(player);
    }

    // Snapshot the display stack + render epoch NOW: the slot may be re-rendered
    // by the next form before this batch is flushed.
    const dispStack = session.displays.get(slot);
    session.pending.push({
      slot, taken, placed, baseline, shiftLike,
      epoch: session.epoch,
      restoreStack: dispStack ? cloneStack(dispStack) : null,
    });
    scheduleFlush(session);
  } catch (e) {
    logErr("itemChange handler failed", e, { restricted: isRestrictedError(e) });
  }
}

function scheduleFlush(session) {
  if (session.flushScheduled) return;
  session.flushScheduled = true;
  // Events drained from session.pending; kept outside the callback so the
  // error path can still reclaim/return items if a restore throws mid-loop.
  let batch = [];
  const scheduled = deferVc(session, "process-click", () => {
    session.flushScheduled = false;
    const container = session.container;
    if (!container) return;
    const events = session.pending.splice(0);
    batch = events;
    if (!events.length) return;

    // 1. Restore every touched slot of the CURRENT render to its display stack
    //    (grid never looks modified). Events from an older render epoch already
    //    had their slot overwritten by the next form, so they are only
    //    reconciled (cursor cleared + taken item reclaimed) without touching
    //    the new screen.
    const freshEvents = [];
    for (const e of events) {
      if (e.epoch !== session.epoch) continue;
      freshEvents.push(e);
      const restore = e.restoreStack || session.displays.get(e.slot);
      container.setItem(e.slot, restore ? cloneStack(restore) : undefined);
    }

    // 1b. Clear the cursor stack picked up by the click so the display item
    //     does not stay on the player's cursor.
    clearCursor(session.player);

    // 2. Aggregate what was taken / placed across all events in this batch.
    const player = session.player;
    const { takenGroups, placedList } = aggregateEvents(events);
    ensureBaselines(player, takenGroups);

    // Late event after the click was already consumed, screen closed meanwhile,
    // or a stray click from the previous render: reconcile only, never dispatch
    // a click on the current form.
    if (session.clicked || session.canceled || session.resolved
        || session.state !== "open" || !freshEvents.length) {
      scheduleReconcilePasses(player, takenGroups, placedList);
      return;
    }

    // 3. Consume the click and KEEP THE SCREEN OPEN (handoff). The show()
    //    promise resolves right away so the caller can build the next screen;
    //    the same container is re-rendered when that form has the same
    //    title/size (no close, no flicker). If nothing arrives within
    //    handoffGraceTicks the screen is closed in the background.
    //    No close event is involved anymore, so reconciliation starts now.
    session.clicked = true;
    session.state = "handoff";
    stats.clicks++;
    session.reconcileData = { takenGroups, placedList };
    session.clickResponse = { canceled: false, selection: freshEvents[0].slot, inventorySlot: null };
    try { scheduleReconcilePasses(player, takenGroups, placedList); }
    catch (e) { logErr("schedule reconcile failed", e, {}); }
    finishResolve(session, session.clickResponse);
    scheduleHandoffGrace(session);
  }, (e) => {
    // Safety net: a restore failed. Close the grid, reclaim whatever was taken
    // (so a failed restore cannot leak an item), and cancel the click.
    session.flushScheduled = false;
    cancelGrace(session);
    session.state = "closing";
    const container = session.container;
    if (container && containerSessions.get(container) === session) containerSessions.delete(container);
    if (sessions.get(session.id) === session) sessions.delete(session.id);
    stats.errors++;
    logErr("process click failed; closing grid", e, { restricted: isRestrictedError(e) });
    const player = session.player;
    msg(player, isRestrictedError(e)
      ? t(player, "shopkeeper.beta.form.restore.restricted")
      : t(player, "shopkeeper.beta.form.restore.failed"));
    const events = batch.concat(session.pending.splice(0));
    batch = [];
    const { takenGroups, placedList } = aggregateEvents(events);
    ensureBaselines(player, takenGroups);
    if (takenGroups.length || placedList.length) {
      try { scheduleReconcilePasses(player, takenGroups, placedList); }
      catch (e2) { logErr("fallback reconcile failed", e2, {}); }
    }
    clearCursor(player);
    try { container?.close?.(player); } catch (_) {}
    session.state = "closed";
    finishResolve(session, canceledResponse());
    afterScreenFreed(session.id);
  });
  if (!scheduled) {
    session.flushScheduled = false;
    session.state = "closing";
    if (session.container && containerSessions.get(session.container) === session) containerSessions.delete(session.container);
    if (sessions.get(session.id) === session) sessions.delete(session.id);
    finishResolve(session, canceledResponse());
  }
}

/* ------------------------------------------------------------------ */
/* Seamless handoff helpers                                            */
/* ------------------------------------------------------------------ */

/** True while this player still owns a VirtualContainer whose close event has not fired yet. */
function hasTrackedContainer(playerId) {
  for (const s of containerSessions.values()) {
    if (s.player?.id === playerId) return true;
  }
  return false;
}

function cancelGrace(session) {
  if (!session || session.graceTimer == null) return;
  const t = session.graceTimer;
  session.graceTimer = null;
  try { mc.system.clearRun(t); } catch (_) {}
}

/** Keep the screen open for a few ticks so the next ChestFormData can reuse it. */
function scheduleHandoffGrace(session) {
  cancelGrace(session);
  try {
    session.graceTimer = mc.system.runTimeout(() => {
      session.graceTimer = null;
      if (session.state !== "handoff" || !session.clicked) return;
      // No next ChestFormData arrived: close the kept-open screen in the background.
      closeHandoffSession(session);
    }, delayTicks("handoffGraceTicks", DEFAULT_HANDOFF_GRACE_TICKS));
  } catch (e) {
    logErr("schedule handoff grace failed", e, {});
    closeHandoffSession(session);
  }
}

/** Close a kept-open (handoff) screen in the background. Its click promise is already resolved. */
function closeHandoffSession(session) {
  if (!session || session.state !== "handoff") return;
  session.state = "closing";
  const container = session.container;
  if (!container || containerSessions.get(container) !== session) {
    session.state = "closed";
    if (sessions.get(session.id) === session) sessions.delete(session.id);
    afterScreenFreed(session.id);
    return;
  }
  deferVc(session, "close-handoff", () => {
    if (session.state !== "closing") return;
    try { container.close(session.player); }
    catch (e) { logErr("close handoff failed", e, {}); }
  });
  scheduleCloseFallback(session);
}

/** Fallback when a close event never arrives (e.g. the screen was never shown). */
function scheduleCloseFallback(session) {
  try {
    mc.system.runTimeout(() => {
      const container = session.container;
      if (!container || containerSessions.get(container) !== session) return;
      if (session.state !== "closing") return;
      log("close event timeout; finalizing close", { player: session.player?.name });
      containerSessions.delete(container);
      session.state = "closed";
      if (sessions.get(session.id) === session) sessions.delete(session.id);
      if (!session.resolved) finishResolve(session, canceledResponse());
      afterScreenFreed(session.id);
    }, delayTicks("closeEventTimeoutTicks", DEFAULT_CLOSE_TIMEOUT_TICKS));
  } catch (e) { logErr("schedule close fallback failed", e, {}); }
}

/**
 * Release ActionForm/ModalForm.show() callers that were waiting for the
 * virtual screen to close. Resolved inside system.run so the waiting form's
 * native show() runs in normal execution mode, not in the restricted
 * afterEvent callback that delivered virtualContainerClose.
 */
function resolveExternalWaiters(playerId) {
  const set = externalWaiters.get(playerId);
  if (!set || !set.size) return;
  externalWaiters.delete(playerId);
  const list = [...set];
  const run = () => { for (const resolve of list) { try { resolve(); } catch (_) {} } };
  try { mc.system.run(run); }
  catch (_) { run(); }
}

/** Called whenever a container's close event arrived: open a waiting screen or release waiters. */
function afterScreenFreed(playerId) {
  if (!playerId) return;
  if (hasTrackedContainer(playerId)) return;
  const cur = sessions.get(playerId);
  if (cur && cur.state === "waiting") {
    openSession(cur);
    return;
  }
  resolveExternalWaiters(playerId);
}

/** Ask the current virtual screen of a player to close now (skips handoff grace). */
function requestScreenClose(playerId) {
  const cur = sessions.get(playerId);
  if (!cur) return;
  if (cur.state === "handoff") {
    closeHandoffSession(cur);
    return;
  }
  if (cur.state === "open" || cur.state === "reuse-pending" || cur.state === "pending") {
    cancelGrace(cur);
    cur.canceled = true;
    if (!cur.resolved) finishResolve(cur, canceledResponse());
    const container = cur.container;
    if (!container || containerSessions.get(container) !== cur) {
      cur.state = "closed";
      if (sessions.get(playerId) === cur) sessions.delete(playerId);
      return;
    }
    cur.state = "closing";
    deferVc(cur, "close-external", () => {
      if (cur.state !== "closing") return;
      try { container.close(cur.player); }
      catch (e) { logErr("close external failed", e, {}); }
    });
    scheduleCloseFallback(cur);
  }
  // "waiting"/"closing": the close event is already on its way.
}

/**
 * Pre-compute every slot's ItemStack for a form so the actual container writes
 * stay inside the deferVc() callbacks (privilege scanner requirement).
 */
function buildRenderPlan(defs, lang, size, slotCount) {
  const plan = [];
  for (let i = 0; i < size; i++) {
    const def = defs[i];
    const stack = def ? buildItemStack(def, lang) : null;
    if (!stack) { plan.push({ slot: i, stack: null, snapshot: null, desc: null }); continue; }
    // Keep our own snapshot for restore: the stack handed to setItem is owned
    // by the container afterwards and may become stale once the player takes it.
    plan.push({ slot: i, stack, snapshot: cloneStack(stack) || stack, desc: describeStack(stack) });
  }
  if (slotCount > MAX_SLOTS || slotCount > size) {
    log("slots above the container size are not rendered", { requested: slotCount, rendered: size });
  }
  return plan;
}

/** Open a session's container once no other container of this player is pending close. */
function openSession(session) {
  if (!session) return;
  if (session.state !== "pending" && session.state !== "waiting") return;
  if (session.canceled || session.resolved) return;
  if (sessions.get(session.id) !== session) return;
  session.state = "pending";
  const scheduled = deferVc(session, "open", () => {
    ensureWiredInNormalMode();
    if (session.canceled || session.resolved) return;
    if (sessions.get(session.id) !== session) return;
    if (session.state !== "pending") return;
    if (hasTrackedContainer(session.id)) {
      // Another container of this player is still closing: open on its close event.
      session.state = "waiting";
      scheduleWaitSafety(session);
      return;
    }
    const mgr = mc.world?.virtualContainerManager;
    if (!mgr || typeof mgr.create !== "function") {
      throw new Error("VirtualContainer API unavailable (requires @minecraft/server 2.13.0-beta)");
    }
    const container = mgr.create({ size: session.size, title: session.title });
    session.container = container;
    containerSessions.set(container, session);
    session.epoch = (session.epoch || 0) + 1;
    const plan = buildRenderPlan(session.defs, session.lang, session.size, session.slotCount);
    session.displays.clear();
    session.descBySlot.clear();
    for (const entry of plan) {
      container.setItem(entry.slot, entry.stack || undefined);
      if (entry.stack) {
        session.displays.set(entry.slot, entry.snapshot);
        session.descBySlot.set(entry.slot, entry.desc);
      }
    }
    container.open(session.player);
    session.state = "open";
  }, (e) => { cleanupFailedOpen(session, e); });
  if (!scheduled) cleanupFailedOpen(session, new Error("failed to schedule VirtualContainer open"));
}

function cleanupFailedOpen(session, e) {
  const container = session.container;
  if (container && containerSessions.get(container) === session) containerSessions.delete(container);
  session.container = null;
  if (sessions.get(session.id) === session) sessions.delete(session.id);
  session.state = "failed";
  stats.errors++;
  notifyOpenError(session.player, e);
  finishReject(session, e);
  afterScreenFreed(session.id);
}

/** Safety net for a waiting session when the previous close event never arrives. */
function scheduleWaitSafety(session) {
  try {
    mc.system.runTimeout(() => {
      if (session.state !== "waiting") return;
      if (sessions.get(session.id) !== session) return;
      log("wait for close event timed out; opening anyway", { player: session.player?.name });
      for (const [c, s] of [...containerSessions]) {
        if (s.player?.id === session.id) containerSessions.delete(c);
      }
      openSession(session);
    }, delayTicks("closeEventTimeoutTicks", DEFAULT_CLOSE_TIMEOUT_TICKS));
  } catch (e) { logErr("schedule wait safety failed", e, {}); }
}

/* ------------------------------------------------------------------ */
/* Event handlers                                                      */
/* ------------------------------------------------------------------ */

function handleClose(ev) {
  try {
    const player = ev.player;
    const container = ev.container;
    if (!container) return;
    const session = containerSessions.get(container);
    if (!session) return;
    containerSessions.delete(container);
    const playerId = session.player?.id ?? player?.id;
    cancelGrace(session);
    const state = session.state;
    if (state === "closing") {
      // Server-requested close completed (handoff grace, replaced screen,
      // external form, force close...). Settle the pending promise if needed,
      // then let the next waiting screen open.
      session.state = "closed";
      if (playerId && sessions.get(playerId) === session) sessions.delete(playerId);
      if (!session.resolved) finishResolve(session, canceledResponse());
      afterScreenFreed(playerId);
      return;
    }
    if (state === "handoff" || state === "reuse-pending") {
      // Player closed the screen between two forms (or while the next form was
      // being prepared). The clicked promise is already settled.
      session.state = "closed";
      session.canceled = true;
      stats.closed++;
      if (playerId && sessions.get(playerId) === session) sessions.delete(playerId);
      if (!session.resolved) finishResolve(session, canceledResponse());
      afterScreenFreed(playerId);
      return;
    }
    if (session.clicked || session.resolved) {
      // Click already settled: only reconcile anything still pending, then
      // close without letting the taken display item leak into the player bag.
      if (session.pending && session.pending.length) {
        const player = session.player;
        const events = session.pending.splice(0);
        mc.system.run(() => {
          const { takenGroups, placedList } = aggregateEvents(events);
          ensureBaselines(player, takenGroups);
          reconcileAll(player, takenGroups, placedList);
          clearCursor(player);
        });
      }
      session.state = "closed";
      if (playerId && sessions.get(playerId) === session) sessions.delete(playerId);
      afterScreenFreed(playerId);
      return;
    }
    // Player closed the screen (Esc / death / leave / UserBusy ...).
    // If a click was taken but never flushed (screen closed before the
    // deferred process-click ran), reclaim taken / return placed so the
    // taken display item is not duplicated into the player's inventory.
    if (session.pending && session.pending.length) {
      const player = session.player;
      const events = session.pending.splice(0);
      mc.system.run(() => {
        const { takenGroups, placedList } = aggregateEvents(events);
        ensureBaselines(player, takenGroups);
        reconcileAll(player, takenGroups, placedList);
        clearCursor(player);
      });
    }
    session.state = "closed";
    session.canceled = true;
    if (playerId && sessions.get(playerId) === session) sessions.delete(playerId);
    stats.closed++;
    if (ev.reason === "UserBusy") log("screen not shown (UserBusy)", { player: player?.name });
    const response = canceledResponse();
    try { mc.system.run(() => finishResolve(session, response)); }
    catch (_) { finishResolve(session, response); }
    afterScreenFreed(playerId);
  } catch (e) {
    logErr("close handler failed", e, {});
  }
}

function handlePlayerLeave(ev) {
  try {
    const id = ev?.playerId ?? ev?.player?.id;
    if (!id) return;
    const session = sessions.get(id);
    const tracked = [];
    for (const [c, s] of [...containerSessions]) {
      if (s.player?.id === id) { containerSessions.delete(c); tracked.push(s); }
    }
    for (const s of tracked) {
      cancelGrace(s);
      s.state = "closed";
      s.canceled = true;
      if (!s.resolved) finishResolve(s, canceledResponse());
    }
    if (session) {
      cancelGrace(session);
      session.state = "closed";
      session.canceled = true;
      if (sessions.get(id) === session) sessions.delete(id);
      if (!session.resolved) finishResolve(session, canceledResponse());
    }
    resolveExternalWaiters(id);
    if (session || tracked.length) log("session dropped on playerLeave", { id });
  } catch (e) {
    logErr("playerLeave handler failed", e, {});
  }
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/**
 * Wire the VirtualContainer event handlers once. Early-execution safe: never
 * reads mc.world synchronously; wiring is queued into system.run().
 */
export function initVirtualChestForm(options) {
  if (options) deps = { ...deps, ...options };
  if (wired || initQueued) return true;
  try {
    mc.system.run(() => {
      try { ensureWiredInNormalMode(); }
      catch (e) { logErr("wire failed", e, { restricted: isRestrictedError(e) }); }
    });
    initQueued = true;
    return true;
  } catch (e) {
    initQueued = false;
    logErr("init scheduling failed", e, {});
    return false;
  }
}

export function isVirtualChestFormAvailable() {
  // Never touch mc.world here: callers may run in early execution.
  return wired;
}

export function virtualChestFormStats() {
  return {
    wired,
    sessions: sessions.size,
    busy: [...sessions.values()].reduce((n, s) => n + (s.busy || 0), 0),
    opened: stats.opened,
    clicks: stats.clicks,
    closed: stats.closed,
    errors: stats.errors,
    reused: stats.reused,
  };
}

/** Force-close a player's active virtual chest screen (resolves canceled). */
export function closeVirtualChestForm(player) {
  const id = player?.id;
  const s = id ? sessions.get(id) : null;
  if (!s) return false;
  cancelGrace(s);
  s.canceled = true;
  s.clickFinalized = true;
  const container = s.container;
  const tracked = !!(container && containerSessions.get(container) === s);
  if (!tracked) {
    s.state = "closed";
    if (sessions.get(id) === s) sessions.delete(id);
    if (!s.resolved) finishResolve(s, canceledResponse());
    afterScreenFreed(id);
    return true;
  }
  s.state = "closing";
  if (sessions.get(id) === s) sessions.delete(id);
  if (s.reconcileData) {
    try { scheduleReconcilePasses(s.player, s.reconcileData.takenGroups, s.reconcileData.placedList); } catch (_) {}
  }
  if (!s.resolved) finishResolve(s, canceledResponse());
  deferVc(s, "close", () => {
    if (s.state !== "closing") return;
    try { container.close(s.player); } catch (e) { logErr("close failed", e, {}); }
  });
  scheduleCloseFallback(s);
  return true;
}

/**
 * Resolves once the player's virtual container screen (if any) has fully
 * closed. Used by the beta ActionFormData/ModalFormData wrappers
 * (wrapUiFormClass) so a Chest UI button that opens an ActionForm does not hit
 * ContainerScreenOpen / PreviousScreenClosing while the virtual screen is
 * still in handoff.
 */
export function waitForVirtualClose(player) {
  const id = player?.id;
  if (!id) return Promise.resolve();
  if (!hasTrackedContainer(id)) return Promise.resolve();
  return new Promise((resolve) => {
    let set = externalWaiters.get(id);
    if (!set) { set = new Set(); externalWaiters.set(id, set); }
    set.add(resolve);
    requestScreenClose(id);
    try {
      mc.system.runTimeout(() => {
        const s = externalWaiters.get(id);
        if (s && s.delete(resolve)) {
          if (!s.size) externalWaiters.delete(id);
          resolve();
        }
      }, delayTicks("closeEventTimeoutTicks", DEFAULT_CLOSE_TIMEOUT_TICKS));
    } catch (_) { resolve(); }
  });
}

/**
 * Wrap an @minecraft/server-ui form class (ActionFormData / ModalFormData) so
 * show() waits until any open VirtualContainer screen of that player closed.
 */
export function wrapUiFormClass(NativeFormClass) {
  return class VirtualAwareForm extends NativeFormClass {
    show(player) {
      const nativeShow = super.show.bind(this);
      return waitForVirtualClose(player).then(() => nativeShow(player));
    }
  };
}

/**
 * Drop-in ChestFormData replacement backed by VirtualContainer.
 * Same builder API as extensions/forms.js ChestFormData.
 */
export class ChestFormData {
  #titleFragments;
  #buttons;
  #inventoryOverrides;

  constructor(size = "small") {
    const sizing = CHEST_UI_SIZES.get(size) ?? CHEST_UI_SIZES.get(String(size)) ?? 27;
    this.#titleFragments = [];
    this.#buttons = Array(sizing).fill(null);
    this.slotCount = sizing;
    this.#inventoryOverrides = new Map();
  }

  /** Kept for API compatibility; the real player inventory is shown natively. */
  overrideInventorySlot(slot, data) {
    this.#inventoryOverrides.set(slot, data);
    return this;
  }

  title(text) {
    if (typeof text === "string") {
      this.#titleFragments.push({ text });
    } else if (text && typeof text === "object") {
      if (Array.isArray(text.rawtext)) this.#titleFragments.push(...text.rawtext);
      else this.#titleFragments.push(text);
    }
    return this;
  }

  #setButton(slot, itemName, itemDesc, texture, stackSize = 1, durability = 0, enchanted = false) {
    const idx = Math.max(0, Math.min(Math.floor(Number(slot) || 0), this.slotCount - 1));
    this.#buttons[idx] = {
      itemName,
      itemDesc,
      texture: texture ?? null,
      stackSize: Math.min(Math.max(Number(stackSize) || 1, 1), 99),
      durability: Math.min(Math.max(Number(durability) || 0, 0), 99),
      enchanted: !!enchanted,
    };
  }

  button(slot, itemName, itemDesc, texture, stackSize = 1, durability = 0, enchanted = false) {
    this.#setButton(slot, itemName, itemDesc, texture, stackSize, durability, enchanted);
    return this;
  }

  pattern(pattern, key) {
    if (!Array.isArray(pattern) || !key) return this;
    for (let i = 0; i < pattern.length; i++) {
      const row = String(pattern[i] ?? "");
      for (let j = 0; j < row.length; j++) {
        const letter = row.charAt(j);
        const data = key[letter];
        if (!data) continue;
        const slot = j + i * 9;
        this.#setButton(
          slot,
          data.itemName,
          data.itemDesc,
          data.texture,
          data.stackAmount ?? data.stackSize ?? 1,
          data.durability ?? 0,
          data.enchanted ?? false,
        );
      }
    }
    return this;
  }

  show(player) {
    const form = this;
    return new Promise((resolve, reject) => {
      if (!player || !player.id) {
        reject(new Error("ChestFormData.show: invalid player"));
        return;
      }
      const playerId = player.id;
      const defs = form.#buttons;
      const slotCount = form.slotCount;
      const size = Math.max(1, Math.min(slotCount, MAX_SLOTS));
      const lang = langPackFor(player);
      const fallbackTitle = lookupLang(lang, DEFAULT_TITLE_KEY) || "Shopkeeper";
      const title = truncateTitle(flattenRawText(form.#titleFragments, lang) || fallbackTitle);
      const current = sessions.get(playerId);

      // 1. Seamless reuse: the player already has a tracked container screen.
      //    EVERY new ChestFormData is rendered into the SAME container — the
      //    screen is never closed between Chest UI screens (click handoff or
      //    programmatic re-open), even when the title differs (title is
      //    readonly; assignment is attempted and a failure is harmless).
      const reusable = !!current && current.container
        && (current.state === "handoff" || current.state === "open" || current.state === "reuse-pending")
        && size <= current.size
        && containerSessions.get(current.container) === current;
      if (reusable) {
        cancelGrace(current);
        // A still-pending show() of the replaced screen resolves canceled.
        if (!current.resolved) finishResolve(current, canceledResponse());
        current.resolve = resolve;
        current.reject = reject;
        current.resolved = false;
        current.canceled = false;
        current.clicked = false;
        current.clickFinalized = false;
        current.title = title;
        current.lang = lang;
        current.defs = defs;
        current.slotCount = slotCount;
        current.reconcileData = null;
        current.clickResponse = null;
        current.state = "reuse-pending";
        const scheduled = deferVc(current, "reuse", () => {
          if (current.state !== "reuse-pending") return;
          if (sessions.get(playerId) !== current) return;
          if (current.canceled || current.resolved) return;
          ensureWiredInNormalMode();
          const container = current.container;
          if (!container || containerSessions.get(container) !== current) {
            // Screen vanished while preparing: fall back to a fresh container.
            current.container = null;
            current.state = "pending";
            openSession(current);
            return;
          }
          // Best-effort heading update: `title` is typed readonly, so this may
          // throw or be ignored; the screen must stay open either way.
          if (container.title !== current.title) {
            try { container.title = current.title; }
            catch (e) { log("title is readonly; keeping previous heading", { error: errText(e) }); }
          }
          current.epoch = (current.epoch || 0) + 1;
          const plan = buildRenderPlan(current.defs, current.lang, current.size, current.slotCount);
          current.displays.clear();
          current.descBySlot.clear();
          for (const entry of plan) {
            container.setItem(entry.slot, entry.stack || undefined);
            if (entry.stack) {
              current.displays.set(entry.slot, entry.snapshot);
              current.descBySlot.set(entry.slot, entry.desc);
            }
          }
          current.state = "open";
          stats.reused++;
        }, (e) => { cleanupFailedOpen(current, e); });
        if (!scheduled) cleanupFailedOpen(current, new Error("failed to schedule VirtualContainer reuse"));
        return;
      }

      // 2. Replace any previous screen of this player.
      if (current) {
        cancelGrace(current);
        const wasResolved = current.resolved;
        current.canceled = true;
        const prevContainer = current.container;
        const prevTracked = !!(prevContainer && containerSessions.get(prevContainer) === current);
        if (prevTracked) {
          // Close the old container first; the new session opens from its
          // virtualContainerClose event (avoids ContainerScreenOpen).
          current.state = "closing";
          deferVc(current, "close-prev", () => {
            if (current.state !== "closing") return;
            try { prevContainer.close(current.player); }
            catch (e) { logErr("close prev failed", e, {}); }
          });
          scheduleCloseFallback(current);
        } else {
          current.state = "closed";
          if (sessions.get(playerId) === current) sessions.delete(playerId);
        }
        if (!wasResolved) finishResolve(current, canceledResponse());
      }

      const session = {
        id: playerId,
        player,
        container: null,
        size,
        title,
        lang,
        defs,
        slotCount,
        displays: new Map(),
        descBySlot: new Map(),
        pending: [],
        flushScheduled: false,
        clicked: false,
        canceled: false,
        resolved: false,
        clickFinalized: false,
        reconcileData: null,
        clickResponse: null,
        graceTimer: null,
        epoch: 0,
        state: "pending",
        busy: 0,
        resolve,
        reject,
      };
      sessions.set(playerId, session);
      stats.opened++;
      if (hasTrackedContainer(playerId)) {
        // A previous container of this player is still closing: open on its close event.
        session.state = "waiting";
        scheduleWaitSafety(session);
      } else {
        openSession(session);
      }
    });
  }
}
