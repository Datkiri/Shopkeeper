import assert from "node:assert/strict";
import * as mc from "@minecraft/server";
import {
  initVirtualTradeUi, openVirtualTradeUi, closeVirtualTradeUi,
  isVirtualTradeUiAvailable, virtualTradeUiStats,
} from "../virtual-container-beta/virtualTradeUi.js";

let pass = 0;
const ok = (name, cond, detail) => { assert.ok(cond, name + (detail ? " :: " + JSON.stringify(detail) : "")); pass++; };
const eq = (name, a, b) => { assert.deepEqual(a, b, name); pass++; };

const sig = mc.__signals;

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
const calls = {
  loadRoot: (name) => name === "shop1" ? root : null,
  getNode: (r, link) => !link ? r : (r.children.find(c => c.namespace === link) || null),
  getSellItem: (_p, _name, node) => sellFor(node),
  openTrade: (p, name, node, link) => { opened.push({ p, name, node, link }); },
  log: { ui: () => {} },
};

// 1. init + availability
ok("init wires with beta API", initVirtualTradeUi(calls) === true);
ok("available flag set", isVirtualTradeUiAvailable() === true);
eq("stats wired", virtualTradeUiStats().wired, true);

// 2. open page 0
ok("open succeeds", openVirtualTradeUi(player, "shop1", "") === true);
eq("one session", virtualTradeUiStats().sessions, 1);
const c = mc.__created.at(-1);
ok("grid title", c.title.includes("shop1"), c.title);
ok("slot0 has real itemstack", c.getItem(0)?.typeId === "minecraft:diamond", c.getItem(0));
eq("slot0 amount", c.getItem(0)?.amount, 1);
ok("slot44 filled (45 items)", c.getItem(44) !== null);
ok("nav next at slot53", c.getItem(53) !== null && c.getItem(53).nameTag.includes("sau"));
ok("no prev on page 0", c.getItem(45) === null);

// 3. click a trade slot -> restore + openTrade
const click = (container, slot, before, after) => sig.change.fire({
  container, player, slot, beforeItemStack: before, itemStack: after,
});
click(c, 0, c.getItem(0), undefined);
eq("trade opened on click", opened.length, 1);
eq("opened link", opened[0].link, "item0");
eq("slot restored after click", c.getItem(0)?.amount, 1);
eq("session still alive", virtualTradeUiStats().sessions, 1);

// 4. player trying to take item cannot remove it (safety property)
click(c, 1, c.getItem(1), new mc.ItemStack("minecraft:dirt", 64));
ok("slot1 still diamond", c.getItem(1)?.typeId === "minecraft:diamond", c.getItem(1));
eq("no extra trade from nav/empty", opened.length, 2); // item1 opened

// 5. category slot (empty) -> no trade, no crash
click(c, 50, undefined, new mc.ItemStack("minecraft:dirt", 1)); // slot 50 is nav? no: page0 items 0..44, slot50 empty
eq("empty slot no trade", opened.length, 2);

// 6. next page navigation
click(c, 53, c.getItem(53), undefined);
ok("page2 slot0 has item45", c.getItem(0)?.amount === 46, c.getItem(0)?.amount); // index 45 -> amount 46
ok("page2 has prev nav", c.getItem(45) !== null);
ok("page2 no next nav (only 5 items left)", c.getItem(53) === null);
eq("nav click did not open trade", opened.length, 2);

// 7. prev page navigation
click(c, 45, c.getItem(45), undefined);
eq("back to page1 slot0 amount", c.getItem(0)?.amount, 1);

// 8. close via event
sig.close.fire({ container: c, player, reason: "PlayerClosed", items: [...c._items] });
eq("session cleared on close", virtualTradeUiStats().sessions, 0);

// 9. reopen replaces session (no leak)
openVirtualTradeUi(player, "shop1", "");
const c2 = mc.__created.at(-1);
openVirtualTradeUi(player, "shop1", "");
eq("still one session after reopen", virtualTradeUiStats().sessions, 1);
ok("new container used", c2 !== mc.__created.at(-1));

// 10. closeVirtualTradeUi helper
ok("helper closes", closeVirtualTradeUi(player) === true);
eq("session cleared by helper", virtualTradeUiStats().sessions, 0);

// 11. unavailable shop -> false, no container
const before = mc.__created.length;
ok("missing shop returns false", openVirtualTradeUi(player, "nope", "") === false);
eq("no container created for missing shop", mc.__created.length, before);
ok("player was told", player.msgs.some(m => m.includes("Không đọc được")));

console.log(`PASS: ${pass} VirtualContainer beta UI assertions`);
