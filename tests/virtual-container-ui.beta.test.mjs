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

const player = {
  id: "vc_player_1", name: "Tester", typeId: "minecraft:player", isValid: true,
  msgs: [], sendMessage(t) { this.msgs.push(t); },
};

// 50 item children -> forces pagination (ITEMS_PER_PAGE = 45).
const children = Array.from({ length: 50 }, (_, i) => ({
  type: "item", namespace: "item" + i, storage: "shop1", storageOffset: i,
}));
children.push({ type: "category", namespace: "cat1" });
const root = { children };

const sellFor = (node) => node?.type === "item" ? new mc.ItemStack("minecraft:diamond", node.storageOffset + 1) : null;
const opened = [];
const logCalls = [];
const calls = {
  loadRoot: (name) => name === "shop1" ? root : null,
  getNode: (r, link) => !link ? r : (r.children.find(c => c.namespace === link) || null),
  getSellItem: (_p, _name, node) => sellFor(node),
  openTrade: (p, name, node, link) => { opened.push({ p, name, node, link }); },
  log: { ui: (...a) => logCalls.push(a) },
};

// ── A. Restricted-execution model fidelity ──────────────────────────────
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
ok("getItem readable in restricted mode", (() => { mc.__setRestricted(true); const r = probe.getItem(0)?.typeId; mc.__setRestricted(false); return r === "minecraft:stone"; })());

// ── B. init / availability ──────────────────────────────────────────────
ok("init wires with beta API", initVirtualTradeUi(calls) === true);
ok("available flag set", isVirtualTradeUiAvailable() === true);
eq("stats wired", virtualTradeUiStats().wired, true);

// ── C. Open grid (all mutators deferred out of restricted context) ──────
ok("open request accepted (deferred)", openVirtualTradeUi(player, "shop1", "") === true);
flush();
eq("one session after flush", virtualTradeUiStats().sessions, 1);
eq("busy drained to zero", virtualTradeUiStats().busy, 0);
const c = mc.__created.at(-1);
ok("grid title", c.title.includes("shop1"), c.title);
ok("slot0 has real itemstack", c.getItem(0)?.typeId === "minecraft:diamond", c.getItem(0));
eq("slot0 amount", c.getItem(0)?.amount, 1);
ok("slot44 filled (45 items)", c.getItem(44) !== null);
ok("nav next at slot53", c.getItem(53) !== null && c.getItem(53).nameTag.includes("sau"));
ok("no prev on page 0", c.getItem(45) === null);

// ── D. Click restore happens in NORMAL mode despite restricted event ───
const click = (container, slot, before, after) => sig.change.fire({
  container, player, slot, beforeItemStack: before, itemStack: after,
});
click(c, 0, c.getItem(0), undefined);
ok("no trade opened synchronously in restricted callback", opened.length === 0);
eq("slot untouched before flush", c.getItem(0)?.amount, 1);
flush();
eq("trade opened after flush", opened.length, 1);
eq("opened link", opened[0].link, "item0");
eq("slot restored after flush", c.getItem(0)?.amount, 1);
eq("session alive", virtualTradeUiStats().sessions, 1);

click(c, 1, c.getItem(1), new mc.ItemStack("minecraft:dirt", 64));
flush();
ok("slot1 still diamond", c.getItem(1)?.typeId === "minecraft:diamond", c.getItem(1));
eq("item1 trade opened", opened.length, 2);

click(c, 50, undefined, new mc.ItemStack("minecraft:dirt", 1));
flush();
eq("empty slot no trade", opened.length, 2);

// ── E. Pagination ───────────────────────────────────────────────────────
click(c, 53, c.getItem(53), undefined);
flush();
ok("page2 slot0 has item45 (amount 46)", c.getItem(0)?.amount === 46, c.getItem(0)?.amount);
ok("page2 has prev nav", c.getItem(45) !== null);
ok("page2 no next nav (only 5 left)", c.getItem(53) === null);
eq("nav click opened no trade", opened.length, 2);
click(c, 45, c.getItem(45), undefined);
flush();
eq("back to page1 slot0 amount", c.getItem(0)?.amount, 1);

// ── F. Close ────────────────────────────────────────────────────────────
sig.close.fire({ container: c, player, reason: "PlayerClosed", items: [...c._items] });
eq("session cleared on close", virtualTradeUiStats().sessions, 0);

// ── G. Reopen replaces session ──────────────────────────────────────────
openVirtualTradeUi(player, "shop1", ""); flush();
const c2 = mc.__created.at(-1);
openVirtualTradeUi(player, "shop1", ""); flush();
eq("still one session after reopen", virtualTradeUiStats().sessions, 1);
ok("new container used", c2 !== mc.__created.at(-1));

// ── H. closeVirtualTradeUi helper ───────────────────────────────────────
ok("helper closes", closeVirtualTradeUi(player) === true);
flush();
eq("session cleared by helper", virtualTradeUiStats().sessions, 0);

// ── I. Missing shop -> false, no container ──────────────────────────────
const before = mc.__created.length;
ok("missing shop returns false", openVirtualTradeUi(player, "nope", "") === false);
eq("no container created", mc.__created.length, before);
ok("player was told", player.msgs.some(m => m.includes("Không đọc được")));

// ── J. Restore failure is NOT silently swallowed (regression for this bug) ──
openVirtualTradeUi(player, "shop1", ""); flush();
const c3 = mc.__created.at(-1);
c3.setItem = () => { throw new Error("simulated write failure"); };
const msgsBefore = player.msgs.length;
click(c3, 0, c3.getItem(0), undefined);
flush();
ok("restore failure told the player", player.msgs.length > msgsBefore && player.msgs.slice(msgsBefore).some(m => m.includes("khôi phục")), player.msgs.slice(msgsBefore));
ok("restore failure logged", logCalls.some(a => a.some(v => String(v).includes("failed"))), logCalls.slice(-4));
eq("grid closed on restore failure", virtualTradeUiStats().sessions, 0);
closeVirtualTradeUi(player); flush();

console.log(`PASS: ${pass} VirtualContainer beta UI assertions (incl. restricted-execution regression)`);
