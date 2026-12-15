// VirtualContainer beta UI — behaviour + anti-dupe regression tests.
// Runs against the beta mock (tests/mocks/minecraft-server-beta.mjs) through
// tests/loader-beta.mjs, which maps @minecraft/server to that mock.
import assert from "node:assert/strict";
import * as mc from "@minecraft/server";
import { flushEvents } from "@minecraft/server";
import {
  initVirtualTradeUi, openVirtualTradeUi, closeVirtualTradeUi,
  isVirtualTradeUiAvailable, virtualTradeUiStats,
} from "../virtual-container-beta/virtualTradeUi.js";

let pass = 0;
const ok = (name, cond, detail) => { assert.ok(cond, name + (detail ? " :: " + JSON.stringify(detail) : "")); pass++; };
const eq = (name, a, b) => { assert.deepEqual(a, b, name); pass++; };

const sig = mc.__signals;
const world = mc.world;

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
  log: { d: () => {} },
  // Zero delays so flushEvents() drives the deferred work deterministically.
  reconcileDelayTicks: 0,
  tradeOpenDelayTicks: 0,
};

const click = (container, slot, before, after) => sig.change.fire({
  container, player, slot, beforeItemStack: before, itemStack: after,
});
const flush = () => flushEvents();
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
/* 1. Init                                                             */
/* ------------------------------------------------------------------ */
ok("init wires with beta API", initVirtualTradeUi(calls) === true);
ok("available flag set", isVirtualTradeUiAvailable() === true);
eq("stats wired", virtualTradeUiStats().wired, true);
eq("stats sessions empty", virtualTradeUiStats().sessions, 0);

/* ------------------------------------------------------------------ */
/* 2. Open page 0 — folders are rendered too                            */
/* ------------------------------------------------------------------ */
ok("open succeeds", openVirtualTradeUi(player, "shop1", "") === true);
eq("one session", virtualTradeUiStats().sessions, 1);
const c = mc.__created.at(-1);
ok("grid title", c.title.includes("shop1"), c.title);
ok("slot0 has real itemstack", c.getItem(0)?.typeId === "minecraft:diamond", c.getItem(0));
eq("slot0 amount", c.getItem(0)?.amount, 1);
ok("slot44 filled (45 per page)", c.getItem(44) !== null);
ok("nav next at slot53", c.getItem(53) !== null && c.getItem(53).nameTag.includes("sau"));
eq("no prev on page 0", c.getItem(45), null);
eq("no back at root", c.getItem(49), null);

/* ------------------------------------------------------------------ */
/* 3. P0 — taking an item must not duplicate it                        */
/* ------------------------------------------------------------------ */
clearInv();
// The after-event fires when the slot changes, BEFORE the cursor stack lands.
click(c, 0, c.getItem(0), undefined); // player emptied the slot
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
/* 4. P0b — placing an item gives it back                              */
/* ------------------------------------------------------------------ */
clearInv();
inv.addItem(new mc.ItemStack("minecraft:dirt", 10));
openVirtualTradeUi(player, "shop1", "");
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
/* 5. Pagination                                                       */
/* ------------------------------------------------------------------ */
click(c2, 53, c2.getItem(53), undefined); // next
flush();
eq("page 2 slot0 = item45", c2.getItem(0)?.amount, 46);
ok("page 2 has prev nav", c2.getItem(45) !== null);
eq("page 2 has no next nav (51 entries)", c2.getItem(53), null);

/* ------------------------------------------------------------------ */
/* 6. P1 — folders are reachable                                       */
/* ------------------------------------------------------------------ */
eq("folder rendered at page2 slot5", c2.getItem(5)?.typeId, "minecraft:chest");
eq("folder label", c2.getItem(5)?.nameTag, "Nhóm A");
eq("folder lore", c2.getItem(5)?.getLore(), ["Mô tả nhóm", "Dòng hai"]);

click(c2, 5, c2.getItem(5), undefined); // open the folder
flush();
eq("inside folder: first child", c2.getItem(0)?.amount, 101);
eq("inside folder: only 2 entries", c2.getItem(2), null);
ok("back button appears inside a folder", c2.getItem(49) !== null);
eq("folder navigation opened no trade", opened.length, 1);
eq("session survives navigation", virtualTradeUiStats().sessions, 1);

/* ------------------------------------------------------------------ */
/* 7. Trade from inside a folder uses the parent link                  */
/* ------------------------------------------------------------------ */
click(c2, 0, c2.getItem(0), undefined);
flush();
eq("trade opened from folder", opened.length, 2);
eq("trade link is the parent folder", opened[1].link, "cat1");
eq("trade node is the folder child", opened[1].node.namespace, "innerA");

/* ------------------------------------------------------------------ */
/* 8. Back button returns to the parent folder                         */
/* ------------------------------------------------------------------ */
openVirtualTradeUi(player, "shop1", "cat1");
const c3 = mc.__created.at(-1);
ok("opened directly into a folder", c3.getItem(49) !== null);
click(c3, 49, c3.getItem(49), undefined);
flush();
eq("back returns to root page 0", c3.getItem(0)?.amount, 1);
eq("back button gone at root", c3.getItem(49), null);
eq("back did not open a trade", opened.length, 2);

/* ------------------------------------------------------------------ */
/* 9. Close / leave cleanup                                            */
/* ------------------------------------------------------------------ */
sig.close.fire({ container: c3, player, reason: "PlayerClosed", items: [] });
eq("session cleared on close", virtualTradeUiStats().sessions, 0);

openVirtualTradeUi(player, "shop1", "");
const c4 = mc.__created.at(-1);
eq("session open before leave", virtualTradeUiStats().sessions, 1);
mc._emitEvent("after", "playerLeave", { playerId: player.id, playerName: player.name });
eq("P2 — session dropped on playerLeave", virtualTradeUiStats().sessions, 0);
ok("leave left the container behind", c4.getViewers().length > 0);

/* ------------------------------------------------------------------ */
/* 10. Reopen replaces the session (no leak)                           */
/* ------------------------------------------------------------------ */
openVirtualTradeUi(player, "shop1", "");
openVirtualTradeUi(player, "shop1", "");
eq("still one session after reopen", virtualTradeUiStats().sessions, 1);
ok("helper closes", closeVirtualTradeUi(player) === true);
eq("session cleared by helper", virtualTradeUiStats().sessions, 0);
eq("helper on missing session", closeVirtualTradeUi(player), false);

/* ------------------------------------------------------------------ */
/* 11. Missing shop                                                    */
/* ------------------------------------------------------------------ */
const before = mc.__created.length;
ok("missing shop returns false", openVirtualTradeUi(player, "nope", "") === false);
eq("no container created for missing shop", mc.__created.length, before);
ok("player was told", player.msgs.some(m => m.includes("Không đọc được")));

/* ------------------------------------------------------------------ */
/* 12. P2 — title limit is 256 BYTES, not characters                   */
/* ------------------------------------------------------------------ */
const longName = "Shop Đặc Biệt Rất Dài ".repeat(20); // 3 bytes per accented char
openVirtualTradeUi(player, longName, "");
const c5 = mc.__created.at(-1);
const bytes = Buffer.byteLength(c5.title, "utf8");
ok("title fits the 256-byte cap", bytes <= 256, { bytes, len: c5.title.length });
ok("title was actually truncated", c5.title.endsWith("..."), c5.title.slice(-8));
ok("truncated title keeps the head", c5.title.startsWith("Shop Đặc Biệt"), c5.title.slice(0, 16));

/* ------------------------------------------------------------------ */
/* 13. Degraded world (no beta API) stays a no-op                      */
/* ------------------------------------------------------------------ */
eq("stats shape", Object.keys(virtualTradeUiStats()).sort(), ["available", "sessions", "wired"]);

/* ------------------------------------------------------------------ */
/* 14. Reviewer regressions — no collateral item loss                  */
/* ------------------------------------------------------------------ */
clearInv();
inv.addItem(new mc.ItemStack("minecraft:arrow", 3));
openVirtualTradeUi(player, "shop1", "");
const c6 = mc.__created.at(-1);
click(c6, 53, c6.getItem(53), undefined); // take the "next page" arrow icon
inv.addItem(new mc.ItemStack("minecraft:arrow", 1));
flush();
eq("nav icon did not delete the player's own arrows", invCount("minecraft:arrow"), 4);
eq("nav click kept the session", virtualTradeUiStats().sessions, 1);
ok("helper closes after nav", closeVirtualTradeUi(player) === true);

// Swap: player takes the sell item and puts dirt in its place.
clearInv();
inv.addItem(new mc.ItemStack("minecraft:dirt", 2));
inv.setItem(0, undefined); // the 2 dirt move into the grid slot
openVirtualTradeUi(player, "shop1", "");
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
const c9 = mc.__created.at(-1);
eq("session open before leave", virtualTradeUiStats().sessions, 1);
mc._emitEvent("after", "playerLeave", { playerId: player.id, playerName: player.name });
eq("leave cleared the session", virtualTradeUiStats().sessions, 0);
click(c9, 0, c9.getItem(0), undefined); // stale event from a closed screen
inv.addItem(new mc.ItemStack("minecraft:diamond", 1));
flush();
eq("left before reconcile: bag untouched", invCount("minecraft:diamond"), 2);
eq("no session leak at the end", virtualTradeUiStats().sessions, 0);

console.log(`PASS: ${pass} VirtualContainer beta UI assertions`);
