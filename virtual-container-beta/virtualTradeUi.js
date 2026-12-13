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
 */

import * as mc from "@minecraft/server";

const GRID_SIZE = 54;              // VirtualContainer hard limit is 54 slots.
const ITEMS_PER_PAGE = 45;         // Reserve the last row for nav/footer.
const NAV_PREV = 45, NAV_NEXT = 53;
const MAX_TITLE_BYTES = 256;

/** @type {null|{loadRoot:Function,getNode:Function,getSellItem:Function,openTrade:Function,log?:object}} */
let deps = null;
let wired = false;

/** player.id -> { container, rootName, link, page, links:Array<string|null>, nav:Map<number,string>, restoring:boolean } */
const sessions = new Map();

function log(...args) {
  try { deps?.log?.ui?.("vc", ...args); } catch (_) {}
}

function msg(player, text) {
  try { player.sendMessage(text); } catch (_) {}
}

function truncateTitle(s) {
  const str = String(s ?? "Shopkeeper");
  // Titles are limited to 256 bytes; keep it well under with a safe slice.
  return str.length > 120 ? str.slice(0, 117) + "..." : str;
}

function navItem(evt, label) {
  try {
    const it = new mc.ItemStack(evt === "prev" ? "minecraft:arrow" : "minecraft:spectral_arrow", 1);
    it.nameTag = label;
    return it;
  } catch (_) {
    return undefined;
  }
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
    log("virtual container wire failed", e);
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

function render(session, player) {
  const c = session.container;
  const start = session.page * ITEMS_PER_PAGE;
  const links = session.links.slice(start, start + ITEMS_PER_PAGE);

  // Rebuild slot -> link + nav maps for this page.
  session.slotLinks = new Map();
  session.nav = new Map();

  // Clear the grid first (setItem is a script change; it does NOT fire
  // virtualContainerItemChange, which is player-driven only).
  session.restoring = true;
  try {
    for (let i = 0; i < GRID_SIZE; i++) {
      try { c.setItem(i, undefined); } catch (_) {}
    }
    links.forEach((link, i) => {
      let item = null;
      try { item = deps.getSellItem(player, session.rootName, deps.getNode(deps.loadRoot(session.rootName), link)); } catch (_) {}
      if (!item) return;
      try {
        c.setItem(i, item.clone ? item.clone() : item);
        session.slotLinks.set(i, link);
      } catch (_) {}
    });
    if (session.page > 0) {
      try { c.setItem(NAV_PREV, navItem("prev", "§e« Trang trước")); session.nav.set(NAV_PREV, "prev"); } catch (_) {}
    }
    if (start + ITEMS_PER_PAGE < session.links.length) {
      try { c.setItem(NAV_NEXT, navItem("next", "§eTrang sau »")); session.nav.set(NAV_NEXT, "next"); } catch (_) {}
    }
  } finally {
    session.restoring = false;
  }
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

  // One grid per player: close any previous session first.
  const prev = sessions.get(player.id);
  if (prev) { try { prev.container.close(player); } catch (_) { sessions.delete(player.id); } }

  let root, links;
  try {
    root = deps.loadRoot(rootName);
    if (!root) throw new Error("shop not found");
    links = collectTradeLinks(root, link);
  } catch (e) {
    log("collect links failed", e);
    msg(player, "§c[Shopkeeper] Không đọc được cửa hàng.");
    return false;
  }

  let container;
  try {
    container = mgr.create({ size: GRID_SIZE, title: truncateTitle(rootName + (link ? " / " + link : "")) });
  } catch (e) {
    log("create failed", e);
    msg(player, "§c[Shopkeeper] Không tạo được container ảo (kích thước/tiêu đề).");
    return false;
  }

  const session = {
    container, rootName, link, page: 0, links,
    slotLinks: new Map(), nav: new Map(), restoring: false,
  };
  sessions.set(player.id, session);
  render(session, player);

  try {
    container.open(player);
  } catch (e) {
    sessions.delete(player.id);
    const reason = e?.reason || e?.message || "unknown";
    log("open failed", { reason });
    const hint = {
      ContainerScreenOpen: "bạn đang mở một container khác",
      PlayerDead: "bạn đang chết",
      PlayerNotReady: "chưa sẵn sàng, thử lại sau",
      PlayerSleeping: "đang ngủ",
      PlayerSpectating: "đang xem spectator",
      PreviousScreenClosing: "màn hình trước đang đóng, thử lại sau",
    }[reason] || reason;
    msg(player, "§c[Shopkeeper] Không mở được bảng beta: " + hint + ".");
    return false;
  }
  msg(player, "§7[Shopkeeper Beta] Bấm vào vật phẩm để mở giao dịch. Đây là UI thử nghiệm.");
  return true;
}

/** A player changed a slot. Restore it and turn the change into a navigation click. */
function handleItemChange(ev) {
  try {
    const container = ev.container;
    const player = ev.player;
    if (!player || !container) return;
    const session = sessions.get(player.id);
    if (!session || session.container !== container || session.restoring) return;

    const slot = ev.slot;
    const isNav = session.nav.has(slot);
    const link = session.slotLinks.get(slot);

    // Restore the exact display item regardless of what the player tried to do.
    // This is the key safety property: nothing can be withdrawn from the grid.
    session.restoring = true;
    try {
      let restored = undefined;
      if (isNav) restored = navItem(session.nav.get(slot), session.nav.get(slot) === "prev" ? "§e« Trang trước" : "§eTrang sau »");
      else if (link !== undefined) {
        let node = null;
        try { node = deps.getNode(deps.loadRoot(session.rootName), link); } catch (_) {}
        let item = null;
        try { item = deps.getSellItem(player, session.rootName, node); } catch (_) {}
        if (item) restored = item.clone ? item.clone() : item;
      }
      try { container.setItem(slot, restored); } catch (_) {}
    } finally {
      session.restoring = false;
    }

    if (isNav) {
      const action = session.nav.get(slot);
      if (action === "prev" && session.page > 0) session.page--;
      else if (action === "next" && (session.page + 1) * ITEMS_PER_PAGE < session.links.length) session.page++;
      render(session, player);
      return;
    }
    if (link === undefined) return; // decorative / empty slot

    // Delegate to the existing, tested trade UI — no duplicate transaction code.
    try {
      const root = deps.loadRoot(session.rootName);
      const node = deps.getNode(root, link);
      if (node) deps.openTrade(player, session.rootName, node, link);
    } catch (e) {
      log("openTrade failed", e);
      msg(player, "§c[Shopkeeper] Không mở được giao dịch từ bảng beta.");
    }
  } catch (e) {
    log("itemChange handler failed", e);
  }
}

function handleClose(ev) {
  try {
    const player = ev.player;
    if (!player) return;
    const session = sessions.get(player.id);
    if (!session || session.container !== ev.container) return;
    sessions.delete(player.id);
    // PlayerClosed is the normal path; UserBusy means the screen never showed.
    if (ev.reason === "UserBusy") {
      log("screen not shown (UserBusy)", { player: player.name });
    }
  } catch (e) {
    log("close handler failed", e);
  }
}

/** Drop a player's session (e.g. on shutdown). VirtualContainer contents are
 *  intentionally discarded: they are display-only, never economy state. */
export function closeVirtualTradeUi(player) {
  const s = sessions.get(player.id);
  if (!s) return false;
  sessions.delete(player.id);
  try { s.container.close(player); } catch (_) {}
  return true;
}

export function virtualTradeUiStats() {
  return { wired, sessions: sessions.size, available: isVirtualTradeUiAvailable() };
}
