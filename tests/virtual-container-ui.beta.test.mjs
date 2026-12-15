// VirtualContainer beta UI — behaviour + anti-dupe + restricted-execution
// regression tests. Runs against the beta mock through tests/loader-beta.mjs,
// which maps @minecraft/server to tests/mocks/minecraft-server-beta.mjs.
import assert from "node:assert/strict";
import * as mc from "@minecraft/server";
import {
  initVirtualTradeUi, openVirtualTradeUi, closeVirtualTradeUi,
  isVirtualTradeUiAvailable, virtualTradeUiStats,
} from "../virtual-container-beta/virtualTradeUi.js";

let pass = 0;
const ok = (name, cond, detail) => { assert.ok(cond, name + (detail !== undefined ? " :: " + JSON.stringify(detail) : "")); pass++; };
const eq = (name, a, b) => { assert.deepEqual(a, b, name); pass++; };

const sig = mc.__signals;
const flush = mc.flushBetaEvents;

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const player = new mc.Player("Tester");
player.msgs = [];
player.sendMessage = (t) => { player.msgs.push(typeof t === "string" ? t : JSON.stringify(t)); };
const inv = player.getComponent("minecraft:inventory").container;

const item = (i, storage = "shop1") => ({
  type: "item", namespace: "item" + i, storage, storageOffset: i,
});

// 50 items + one folder with 2 items = 51 entries (forces pagination).
const folder = {
  type: "category", namespace: "cat1", display_name: "Nhóm A",
  sub_name: "Mô tả nhóm\nDòng hai",
  children: [
    { type: "item", namespace: "innerA", storage: "shop1", storageOffset: 100 },
    { type: "item", namespace: "innerB", storage: "shop1", storageOffset: 101 },
  ],
};
const root = { children: [...Array.from({ length: 50 }, (_, i) => item(i)), folder] };

const sellFor = (node) => node?.type === "item"
  ? new mc.ItemStack("minecraft:diamond", (node.storageOffset ?? 0) + 1)
  : null;

const opened = [];
const logCalls = [];
const calls = {
  loadRoot: (name) => (name === "nope" ? null : root),
  getNode: (r, link) => {
    if (!link) return r;
    const parts = link.split("/");
    let cur = r;
    for (const p of parts) {
      cur = (cur?.children || []).find(c => c.namespace === p);
      if (!cur) return null;
    }
    return cur;
  },
  getSellItem: (_p, _name, node) => sellFor(node),
  openTrade: (p, name, node, link) => { opened.push({ p, name, node, link }); },
  log: { d: (...a) => logCalls.push(a) },
  // Zero delays so flush() drives the deferred work deterministically.
  reconcileDelayTicks: 0,
  tradeOpenDelayTicks: 0,
  reclaimRetryTicks: [],
};

const click = (container, slot, before, after) => sig.change.fire({
  container, player, slot, beforeItemStack: before, itemStack: after,
});
const invCount = (typeId) => {
  let n = 0;
  for (let i = 0; i < inv.size; i++) {
    const it = inv.getItem(i);
    if (it && it.typeId === typeId) n += it.amount;
  }
  return n;
};
const clearInv = () => { for (let i = 0; i < inv.size; i++) inv.setItem(i, undefined); };

/* ------------------------------------------------------------------ */
/* A. Restricted-execution model fidelity                              */
/* ------------------------------------------------------------------ */
mc.__setRestricted(true);
let threw = false;
try { mc.world.virtualContainerManager.create({ size: 9 }); } catch (e) { threw = /restricted-execution/i.test(e.message); }
ok("create throws in restricted mode", threw);
mc.__setRestricted(false);
const probe = mc.world.virtualContainerManager.create({ size: 9 });
mc.__setRestricted(true);
threw = false;
try { probe.setItem(0, new mc.ItemStack("minecraft:stone", 1)); } catch (e) { threw = /restricted-execution/i.test(e.message); }
ok("setItem throws in restricted mode", threw);
mc.__setRestricted(false);
probe.setItem(0, new mc.ItemStack("minecraft:stone", 1));
ok("setItem works in normal mode", probe.getItem(0)?.typeId === "minecraft:stone");
ok("getItem readable in restricted mode", (() => {
  mc.__setRestricted(true);
  const r = probe.getItem(0)?.typeId;
  mc.__setRestricted(false);
  return r === "minecraft:stone";
})());

/* ------------------------------------------------------------------ */
/* B. Init / availability                                              */
/* ------------------------------------------------------------------ */
ok("init wires with beta API", initVirtualTradeUi(calls) === true);
// initVirtualTradeUi is called from main.js at module top level (early
// execution), so it now defers all mc.world access into system.run(). Drain
// that callback before asserting the wired/available state.
flush();
ok("available flag set", isVirtualTradeUiAvailable() === true);
eq("stats wired", virtualTradeUiStats().wired, true);
eq("stats sessions empty", virtualTradeUiStats().sessions, 0);

/* ------------------------------------------------------------------ */
/* C. Open page 0 — folders rendered, all mutators deferred            */
/* ------------------------------------------------------------------ */
ok("open request accepted (deferred)", openVirtualTradeUi(player, "shop1", "") === true);
flush();
eq("one session after flush", virtualTradeUiStats().sessions, 1);
eq("busy drained to zero", virtualTradeUiStats().busy, 0);
const c = mc.__created.at(-1);
ok("grid title", c.title.includes("shop1"), c.title);
ok("slot0 has real itemstack", c.getItem(0)?.typeId === "minecraft:diamond", c.getItem(0));
eq("slot0 amount", c.getItem(0)?.amount, 1);
ok("slot44 filled (45 per page)", c.getItem(44) !== null);
ok("nav next at slot53", c.getItem(53) !== null && c.getItem(53).nameTag.includes("sau"));
eq("no prev on page 0", c.getItem(45), null);
eq("no back at root", c.getItem(49), null);

/* ------------------------------------------------------------------ */
/* D. Deferred click + P0 — taking an item must not duplicate it       */
/* ------------------------------------------------------------------ */
clearInv();
// The after-event fires when the slot changes, BEFORE the cursor stack lands.
click(c, 0, c.getItem(0), undefined);
ok("no trade opened synchronously in restricted callback", opened.length === 0);
eq("slot untouched before flush", c.getItem(0)?.amount, 1);
inv.addItem(new mc.ItemStack("minecraft:diamond", 1)); // transfer lands after the event
flush();

eq("taken item reclaimed from bag", invCount("minecraft:diamond"), 0);
eq("slot still shows the item", c.getItem(0)?.typeId, "minecraft:diamond");
eq("slot restored to full amount", c.getItem(0)?.amount, 1);
eq("trade opened on click", opened.length, 1);
eq("trade parent link at root", opened[0].link, "");
eq("trade node is item0", opened[0].node.namespace, "item0");
eq("session closed before opening the form", virtualTradeUiStats().sessions, 0);
eq("container screen released", c.getViewers().length, 0);

/* ------------------------------------------------------------------ */
/* E. P0b — placing an item gives it back                              */
/* ------------------------------------------------------------------ */
clearInv();
inv.addItem(new mc.ItemStack("minecraft:dirt", 10));
openVirtualTradeUi(player, "shop1", "");
flush();
const c2 = mc.__created.at(-1);
// Player drags 5 dirt into an empty grid slot: bag drops to 5.
const taken5 = inv.getItem(0).clone();
taken5.amount = 5;
inv.setItem(0, taken5);
click(c2, 50, undefined, new mc.ItemStack("minecraft:dirt", 5));
flush();
eq("placed item returned to bag", invCount("minecraft:dirt"), 10);
eq("empty slot stays empty", c2.getItem(50), null);
eq("no trade from an empty slot", opened.length, 1);

/* ------------------------------------------------------------------ */
/* F. Pagination                                                       */
/* ------------------------------------------------------------------ */
click(c2, 53, c2.getItem(53), undefined); // next
flush();
eq("page 2 slot0 = item45", c2.getItem(0)?.amount, 46);
ok("page 2 has prev nav", c2.getItem(45) !== null);
eq("page 2 has no next nav (51 entries)", c2.getItem(53), null);
eq("nav click opened no trade", opened.length, 1);
click(c2, 45, c2.getItem(45), undefined); // prev
flush();
eq("back to page 1 slot0 amount", c2.getItem(0)?.amount, 1);

/* ------------------------------------------------------------------ */
/* G. P1 — folders are reachable                                       */
/* ------------------------------------------------------------------ */
click(c2, 53, c2.getItem(53), undefined); // next again
flush();
eq("folder rendered at page2 slot5", c2.getItem(5)?.typeId, "minecraft:chest");
eq("folder label", c2.getItem(5)?.nameTag, "§rNhóm A");
eq("folder lore", c2.getItem(5)?.getLore(), ["§rMô tả nhóm", "§rDòng hai"]);

const folderIcon = c2.getItem(5).clone();
click(c2, 5, folderIcon, undefined); // open the folder
inv.addItem(folderIcon.clone()); // cursor stack refunds to the bag on close
flush();
eq("inside folder: first child", c2.getItem(0)?.amount, 101);
eq("inside folder: only 2 entries", c2.getItem(2), null);
ok("back button appears inside a folder", c2.getItem(49) !== null);
eq("folder navigation opened no trade", opened.length, 1);
eq("session survives navigation", virtualTradeUiStats().sessions, 1);
eq("folder icon reclaimed (not kept)", invCount("minecraft:chest"), 0);

/* ------------------------------------------------------------------ */
/* H. Trade from inside a folder uses the parent link                  */
/* ------------------------------------------------------------------ */
click(c2, 0, c2.getItem(0), undefined);
flush();
eq("trade opened from folder", opened.length, 2);
eq("trade link is the parent folder", opened[1].link, "cat1");
eq("trade node is the folder child", opened[1].node.namespace, "innerA");

/* ------------------------------------------------------------------ */
/* I. Back button returns to the parent folder                         */
/* ------------------------------------------------------------------ */
openVirtualTradeUi(player, "shop1", "cat1");
flush();
const c3 = mc.__created.at(-1);
ok("opened directly into a folder", c3.getItem(49) !== null);
click(c3, 49, c3.getItem(49), undefined);
flush();
eq("back returns to root page 0", c3.getItem(0)?.amount, 1);
eq("back button gone at root", c3.getItem(49), null);
eq("back did not open a trade", opened.length, 2);

/* ------------------------------------------------------------------ */
/* J. Close / leave cleanup                                            */
/* ------------------------------------------------------------------ */
sig.close.fire({ container: c3, player, reason: "PlayerClosed", items: [] });
eq("session cleared on close", virtualTradeUiStats().sessions, 0);

openVirtualTradeUi(player, "shop1", "");
flush();
const c4 = mc.__created.at(-1);
eq("session open before leave", virtualTradeUiStats().sessions, 1);
mc._emitEvent("after", "playerLeave", { playerId: player.id, playerName: player.name });
eq("P2 — session dropped on playerLeave", virtualTradeUiStats().sessions, 0);
ok("leave left the container behind", c4.getViewers().length > 0);

/* ------------------------------------------------------------------ */
/* K. Reopen replaces the session (no leak)                            */
/* ------------------------------------------------------------------ */
openVirtualTradeUi(player, "shop1", "");
flush();
const beforeReopen = mc.__created.at(-1);
openVirtualTradeUi(player, "shop1", "");
flush();
eq("still one session after reopen", virtualTradeUiStats().sessions, 1);
ok("new container used", beforeReopen !== mc.__created.at(-1));

ok("helper closes", closeVirtualTradeUi(player) === true);
flush();
eq("session cleared by helper", virtualTradeUiStats().sessions, 0);
eq("helper on missing session", closeVirtualTradeUi(player), false);

/* ------------------------------------------------------------------ */
/* L. Missing shop                                                     */
/* ------------------------------------------------------------------ */
const before = mc.__created.length;
ok("missing shop returns false", openVirtualTradeUi(player, "nope", "") === false);
eq("no container created", mc.__created.length, before);
ok("player was told", player.msgs.some(m => m.includes("Không đọc được")));

/* ------------------------------------------------------------------ */
/* M. P2 — title limit is 256 BYTES, not characters                    */
/* ------------------------------------------------------------------ */
const longName = "Shop Đặc Biệt Rất Dài ".repeat(20); // 3 bytes per accented char
openVirtualTradeUi(player, longName, "");
flush();
const c5 = mc.__created.at(-1);
const bytes = Buffer.byteLength(c5.title, "utf8");
ok("title fits the 256-byte cap", bytes <= 256, { bytes, len: c5.title.length });
ok("title was actually truncated", c5.title.endsWith("..."), c5.title.slice(-8));
ok("truncated title keeps the head", c5.title.startsWith("Shop Đặc Biệt"), c5.title.slice(0, 16));
closeVirtualTradeUi(player);
flush();

/* ------------------------------------------------------------------ */
/* N. Reviewer regressions — no collateral item loss                   */
/* ------------------------------------------------------------------ */
clearInv();
inv.addItem(new mc.ItemStack("minecraft:arrow", 3));
openVirtualTradeUi(player, "shop1", "");
flush();
const c6 = mc.__created.at(-1);
click(c6, 53, c6.getItem(53), undefined); // take the "next page" nav icon
const navIcon = c6.getItem(53).clone();
inv.addItem(navIcon.clone()); // cursor stack returns to the bag on close
flush();
eq("nav icon did not delete the player's own arrows", invCount("minecraft:arrow"), 3);
eq("nav icon itself reclaimed", invCount("minecraft:spectral_arrow"), 0);
eq("nav click kept the session", virtualTradeUiStats().sessions, 1);
ok("helper closes after nav", closeVirtualTradeUi(player) === true);
flush();

// Swap: player takes the sell item and puts dirt in its place.
clearInv();
inv.addItem(new mc.ItemStack("minecraft:dirt", 2));
inv.setItem(0, undefined); // the 2 dirt move into the grid slot
openVirtualTradeUi(player, "shop1", "");
flush();
const c7 = mc.__created.at(-1);
const sell = c7.getItem(0).clone();
click(c7, 0, sell, new mc.ItemStack("minecraft:dirt", 2));
inv.addItem(sell); // the taken diamond lands in the bag on the next tick
flush();
eq("swap: taken diamond reclaimed", invCount("minecraft:diamond"), 0);
eq("swap: placed dirt returned", invCount("minecraft:dirt"), 2);

// typeId fallback is capped by the count delta, so a pre-existing stack survives.
clearInv();
inv.addItem(new mc.ItemStack("minecraft:diamond", 5));
openVirtualTradeUi(player, "shop1", "");
flush();
const c8 = mc.__created.at(-1);
const special = c8.getItem(1).clone();
special.nameTag = "§eSpecial";
click(c8, 1, special, undefined);
inv.addItem(new mc.ItemStack("minecraft:diamond", 1)); // lore normalised away
flush();
eq("fallback removed only the newly arrived diamond", invCount("minecraft:diamond"), 5);

// Disconnect before the deferred reconcile tick: no crash, no phantom reclaim.
clearInv();
inv.addItem(new mc.ItemStack("minecraft:diamond", 1));
openVirtualTradeUi(player, "shop1", "");
flush();
const c9 = mc.__created.at(-1);
eq("session open before leave", virtualTradeUiStats().sessions, 1);
mc._emitEvent("after", "playerLeave", { playerId: player.id, playerName: player.name });
eq("leave cleared the session", virtualTradeUiStats().sessions, 0);
click(c9, 0, c9.getItem(0), undefined); // stale event from a closed screen
inv.addItem(new mc.ItemStack("minecraft:diamond", 1));
flush();
eq("left before reconcile: bag untouched", invCount("minecraft:diamond"), 2);
eq("no session leak at the end", virtualTradeUiStats().sessions, 0);

/* ------------------------------------------------------------------ */
/* O. Restore failure is NOT silently swallowed                        */
/* ------------------------------------------------------------------ */
openVirtualTradeUi(player, "shop1", "");
flush();
const c10 = mc.__created.at(-1);
c10.setItem = () => { throw new Error("simulated write failure"); };
const msgsBefore = player.msgs.length;
click(c10, 0, c10.getItem(0), undefined);
flush();
ok("restore failure told the player", player.msgs.length > msgsBefore && player.msgs.slice(msgsBefore).some(m => m.includes("khôi phục")), player.msgs.slice(msgsBefore));
ok("restore failure logged", logCalls.some(a => a.some(v => String(v).includes("failed"))), logCalls.slice(-4));
eq("grid closed on restore failure", virtualTradeUiStats().sessions, 0);
closeVirtualTradeUi(player);
flush();

/* ------------------------------------------------------------------ */
/* P0. Locale selection for nav labels (clientSystemInfo.locale)       */
/* ------------------------------------------------------------------ */
{
  const locPlayer = new mc.Player("LocaleTrade");
  locPlayer.clientSystemInfo = { locale: "en_US" };
  openVirtualTradeUi(locPlayer, "shop1", "");
  flush();
  const cl = mc.__created.at(-1);
  ok("en_US nav label translated", cl.getItem(53)?.nameTag.includes("Next page"), cl.getItem(53)?.nameTag);
  closeVirtualTradeUi(locPlayer);
  flush();
}

/* ------------------------------------------------------------------ */
/* O2. Cursor stack is cleared on nav + item clicks                    */
/* ------------------------------------------------------------------ */
clearInv();
openVirtualTradeUi(player, "shop1", "");
flush();
const c12 = mc.__created.at(-1);
const cursor12 = player.getComponent("minecraft:cursor_inventory");
// nav click: cursor holds the nav icon, grid stays open, cursor is cleared
const navIcon12 = c12.getItem(53).clone();
player._cursor.setItem(0, navIcon12.clone());
click(c12, 53, navIcon12, undefined);
flush();
eq("cursor: nav click cleared cursor", cursor12.item, undefined);
eq("cursor: nav click kept the grid open", virtualTradeUiStats().sessions, 1);
eq("cursor: nav icon not duplicated into bag", invCount("minecraft:spectral_arrow"), 0);
// item click: cursor is empty when the container closes to open the trade
const sell12 = c12.getItem(0).clone();
let cursorAtClose12 = "unset";
const origClose12 = c12.close.bind(c12);
c12.close = (pl) => { cursorAtClose12 = cursor12.item; return origClose12(pl); };
const openedBefore12 = opened.length;
player._cursor.setItem(0, sell12.clone());
click(c12, 0, sell12, undefined);
flush();
eq("cursor: cursor empty when grid closes for trade", cursorAtClose12, undefined);
eq("cursor: trade opened after item click", opened.length, openedBefore12 + 1);
eq("cursor: item not duplicated into bag", invCount("minecraft:diamond"), 0);

/* ------------------------------------------------------------------ */
/* P. Async close: reconcile + openTrade wait for virtualContainerClose */
/* ------------------------------------------------------------------ */
clearInv();
openVirtualTradeUi(player, "shop1", "");
flush();
const c11 = mc.__created.at(-1);
const openedBefore = opened.length;
c11.close = (p) => { c11._viewers = c11._viewers.filter(x => x !== p); return 1; }; // async close: no event yet
const sell11 = c11.getItem(0).clone();
click(c11, 0, sell11, undefined);
flush(); // pre-close pass runs while the taken stack is still on the cursor
eq("async close: trade not opened before close event", opened.length, openedBefore);
eq("async close: session waits for close event", virtualTradeUiStats().sessions, 1);
eq("async close: item not in bag before close", invCount("minecraft:diamond"), 0);
inv.addItem(sell11.clone()); // cursor stack refunds when the screen actually closes
sig.close.fire({ container: c11, player, reason: "ServerClosed", items: [] });
flush();
eq("async close: trade opens after close event", opened.length, openedBefore + 1);
eq("async close: taken item reclaimed after close", invCount("minecraft:diamond"), 0);
eq("async close: session cleared", virtualTradeUiStats().sessions, 0);

/* Shift+Click: item lands in bag BEFORE the after-event fires (baseline
   already includes it) — exact-key reclaim must still remove the taken stack. */
clearInv();
inv.addItem(new mc.ItemStack("minecraft:diamond", 2)); // player's own diamonds
openVirtualTradeUi(player, "shop1", "");
flush();
const cShift = mc.__created.at(-1);
const sellShift = cShift.getItem(0).clone(); // diamond amount 1
inv.addItem(sellShift.clone()); // Shift+Click: straight into the bag
click(cShift, 0, sellShift, undefined);
flush();
eq("shift-click: taken display reclaimed, own stack intact", invCount("minecraft:diamond"), 2);

console.log(`PASS: ${pass} VirtualContainer beta UI assertions (incl. restricted-execution regression)`);
