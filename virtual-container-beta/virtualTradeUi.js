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
 * EXECUTION-MODE CONTRACT (fix for beta permission / read-only errors):
 *  - In @minecraft/server 2.13.0-beta the mutators create/open/close/setItem
 *    are tagged `@privilege no-restricted-execution`. The
 *    virtualContainerItemChange / virtualContainerClose callbacks can run in
 *    restricted (read-only) execution mode, where those calls throw a
 *    permission error. Therefore EVERY mutating call goes through deferVc(),
 *    which schedules it with system.run() (normal execution mode).
 *  - Failures are classified and logged explicitly. They are never swallowed
 *    in a bare catch, because a swallowed restore failure would leave the
 *    grid showing a taken item (a duplicate-item display hazard).
 */

import * as mc from "@minecraft/server";

const GRID_SIZE = 54;              // VirtualContainer hard limit is 54 slots.
const ITEMS_PER_PAGE = 45;         // Reserve the last row for nav/footer.
const NAV_PREV = 45, NAV_NEXT = 53;

/** @type {null|{loadRoot:Function,getNode:Function,getSellItem:Function,openTrade:Function,log?:object}} */
let deps = null;
let wired = false;

/** player.id -> session */
const sessions = new Map();

function log(...args) {
  try { deps?.log?.ui?.("vc", ...args); } catch (_) {}
}

function msg(player, text) {
  try { player.sendMessage(text); } catch (_) {}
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

function truncateTitle(s) {
  const str = String(s ?? "Shopkeeper");
  return str.length > 120 ? str.slice(0, 117) + "..." : str;
}

function navItem(action, label) {
  try {
    const it = new mc.ItemStack(action === "prev" ? "minecraft:arrow" : "minecraft:spectral_arrow", 1);
    it.nameTag = label;
    return it;
  } catch (_) {
    return undefined;
  }
}

function navLabel(action) {
  return action === "prev" ? "§e« Trang trước" : "§eTrang sau »";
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

/** Wire the beta event handlers once. Safe to call on worlds without the beta API. */
export function initVirtualTradeUi(options) {
  if (wired) return true;
  const mgr = mc.world?.virtualContainerManager;
  if (!mgr || typeof mgr.create !== "function") return false;
  const after = mc.world?.afterEvents;
  if (!after?.virtualContainerItemChange || !after?.virtualContainerClose) return false;
  deps = options || {};
  try {
    after.virtualContainerItemChange.subscribe(handleItemChange);
    after.virtualContainerClose.subscribe(handleClose);
    wired = true;
    log("virtual container handlers wired");
    return true;
  } catch (e) {
    log("virtual container wire failed", { restricted: isRestrictedError(e), error: errText(e) });
    return false;
  }
}

export function isVirtualTradeUiAvailable() {
  return !!(mc.world?.virtualContainerManager && wired);
}

function collectTradeLinks(root, link) {
  const node = deps.getNode(root, link);
  const children = node?.children || [];
  const out = [];
  for (const child of children) {
    if (child.type === "item") out.push(child.namespace);
    // Folders are intentionally not flattened: one grid = one folder level,
    // matching the existing Chest UI navigation model.
  }
  return out;
}

/**
 * Fill the grid for the current page. MUST be called inside deferVc():
 * setItem is no-restricted-execution and throws from event callbacks.
 */
function renderSlots(session, player) {
  return deferVc(session, "render", () => {
    const c = session.container;
    if (!c) return;
    const start = session.page * ITEMS_PER_PAGE;
    const links = session.links.slice(start, start + ITEMS_PER_PAGE);
    session.slotLinks = new Map();
    session.nav = new Map();

    for (let i = 0; i < GRID_SIZE; i++) {
      try { c.setItem(i, undefined); } catch (e) {
        log("clear slot failed", { slot: i, restricted: isRestrictedError(e), error: errText(e) });
      }
    }
    links.forEach((link, i) => {
      let item = null;
      try { item = deps.getSellItem(player, session.rootName, deps.getNode(deps.loadRoot(session.rootName), link)); }
      catch (e) { log("read sell item failed", { slot: i, error: errText(e) }); }
      if (!item) return;
      try {
        c.setItem(i, item.clone ? item.clone() : item);
        session.slotLinks.set(i, link);
      } catch (e) {
        log("set display item failed", { slot: i, restricted: isRestrictedError(e), error: errText(e) });
      }
    });
    if (session.page > 0) {
      try { c.setItem(NAV_PREV, navItem("prev", navLabel("prev"))); session.nav.set(NAV_PREV, "prev"); }
      catch (e) { log("set prev nav failed", { restricted: isRestrictedError(e), error: errText(e) }); }
    }
    if (start + ITEMS_PER_PAGE < session.links.length) {
      try { c.setItem(NAV_NEXT, navItem("next", navLabel("next"))); session.nav.set(NAV_NEXT, "next"); }
      catch (e) { log("set next nav failed", { restricted: isRestrictedError(e), error: errText(e) }); }
    }
  }, (e) => {
    msg(player, "§c[Shopkeeper Beta] Không vẽ được bảng (quyền/lưu). Thử mở lại.");
  });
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
    deferVc(prev, "close-prev", () => prev.container.close(player));
  }

  let root, links;
  try {
    root = deps.loadRoot(rootName);
    if (!root) throw new Error("shop not found");
    links = collectTradeLinks(root, link);
  } catch (e) {
    log("collect links failed", { error: errText(e) });
    msg(player, "§c[Shopkeeper] Không đọc được cửa hàng.");
    return false;
  }

  const session = {
    container: null, rootName, link, page: 0, links,
    slotLinks: new Map(), nav: new Map(), busy: 0, closing: false,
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

/** A player changed a slot. Restore it and turn the change into a navigation click. */
function handleItemChange(ev) {
  try {
    const container = ev.container;
    const player = ev.player;
    if (!container || !player?.id) return;
    const session = sessions.get(player.id);
    if (!session || session.container !== container || session.busy > 0 || session.closing) return;

    const slot = ev.slot;
    const isNav = session.nav.has(slot);
    const action = session.nav.get(slot);
    const link = session.slotLinks.get(slot);
    if (!isNav && link === undefined) return; // decorative / empty slot

    // setItem is no-restricted-execution -> defer the whole reaction.
    deferVc(session, "restore+dispatch", () => {
      if (session.closing) return;
      let restored = undefined;
      if (isNav) {
        restored = navItem(action, navLabel(action));
      } else {
        let node = null;
        try { node = deps.getNode(deps.loadRoot(session.rootName), link); } catch (e) { log("resolve node failed", { error: errText(e) }); }
        let item = null;
        try { item = deps.getSellItem(player, session.rootName, node); } catch (e) { log("read sell item failed", { error: errText(e) }); }
        if (item) restored = item.clone ? item.clone() : item;
      }
      container.setItem(slot, restored);

      if (isNav) {
        if (action === "prev" && session.page > 0) session.page--;
        else if (action === "next" && (session.page + 1) * ITEMS_PER_PAGE < session.links.length) session.page++;
        renderSlots(session, player);
        return;
      }

      // Delegate to the existing, tested trade UI — no duplicate transaction code.
      try {
        const root = deps.loadRoot(session.rootName);
        const node = deps.getNode(root, link);
        if (node) deps.openTrade(player, session.rootName, node, link);
      } catch (e) {
        log("openTrade failed", { error: errText(e) });
        msg(player, "§c[Shopkeeper] Không mở được giao dịch từ bảng beta.");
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
