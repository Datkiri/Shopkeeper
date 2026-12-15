// VirtualContainer-backed ChestFormData — beta UI regression tests.
// Runs against the beta mock through tests/loader-beta.mjs, which maps
// @minecraft/server to tests/mocks/minecraft-server-beta.mjs.
import assert from "node:assert/strict";
import * as mc from "@minecraft/server";
import {
  ChestFormData, initVirtualChestForm, isVirtualChestFormAvailable,
  virtualChestFormStats, closeVirtualChestForm,
  waitForVirtualClose, wrapUiFormClass,
} from "../virtual-container-beta/virtualChestForm.js";

let pass = 0;
const ok = (name, cond, detail) => { assert.ok(cond, name + (detail !== undefined ? " :: " + JSON.stringify(detail) : "")); pass++; };
const eq = (name, a, b) => { assert.deepEqual(a, b, name); pass++; };

const sig = mc.__signals;
const flush = mc.flushBetaEvents;

const player = new mc.Player("Tester");
player.msgs = [];
player.sendMessage = (t) => { player.msgs.push(typeof t === "string" ? t : JSON.stringify(t)); };
const inv = player.getComponent("minecraft:inventory").container;
const invCount = (typeId) => {
  let n = 0;
  for (let i = 0; i < inv.size; i++) {
    const it = inv.getItem(i);
    if (it && it.typeId === typeId) n += it.amount;
  }
  return n;
};
const clearInv = () => { for (let i = 0; i < inv.size; i++) inv.setItem(i, undefined); };
const fireChange = (container, slot, before, after) => sig.change.fire({
  container, player, slot, beforeItemStack: before, itemStack: after,
});
const logCalls = [];
const calls = {
  log: { d: (...a) => logCalls.push(a), err: (...a) => logCalls.push(a) },
  reconcileDelayTicks: 0,
  resolveDelayTicks: 0,
  reclaimRetryTicks: [],
  handoffGraceTicks: 0,
};

/* ------------------------------------------------------------------ */
/* A. Class API + early-execution-safe init                            */
/* ------------------------------------------------------------------ */
eq("size 54", new ChestFormData("54").slotCount, 54);
eq("size small", new ChestFormData("small").slotCount, 27);
eq("size large", new ChestFormData("large").slotCount, 54);
eq("size 81", new ChestFormData("81").slotCount, 81);
eq("unknown size falls back to 27", new ChestFormData("nope").slotCount, 27);
{
  const f = new ChestFormData("54");
  ok("builder methods chain", f.title("x") === f && f.button(0, "a", undefined, "minecraft:stone") === f && f.pattern([], {}) === f && f.overrideInventorySlot(0, {}) === f);
}

// init must not read mc.world synchronously (early execution safety).
const mgrDesc = Object.getOwnPropertyDescriptor(mc.world, "virtualContainerManager");
let syncRead = false;
Object.defineProperty(mc.world, "virtualContainerManager", {
  configurable: true,
  get() { throw new Error("early execution native getter"); },
});
try { ok("init accepted", initVirtualChestForm(calls) === true); }
catch (_) { syncRead = true; }
Object.defineProperty(mc.world, "virtualContainerManager", mgrDesc);
ok("init does not read world synchronously", syncRead === false);
ok("not wired before deferred tick", isVirtualChestFormAvailable() === false);
flush();
ok("wired after deferred tick", isVirtualChestFormAvailable() === true);
eq("stats wired", virtualChestFormStats().wired, true);
eq("no sessions yet", virtualChestFormStats().sessions, 0);

/* ------------------------------------------------------------------ */
/* B. Rendering: title, translate, pattern, texture mapping            */
/* ------------------------------------------------------------------ */
{
  clearInv();
  const form = new ChestFormData("54")
    .title({ translate: "shopkeeper.ui.page", with: ["2", "5"] })
    .button(10, { translate: "shopkeeper.back" }, { rawtext: [{ translate: "shopkeeper.back.hint" }] }, "textures/ui/arrow_left", 1)
    .button(11, { translate: "shopkeeper.craft.hint", with: ["80"] }, undefined, "minecraft:crafting_table", 1)
    .button(12, "Tên thường", "Dòng 1\nDòng 2", "minecraft:chest", 1)
    .button(13, "Vật phẩm lạ", undefined, "textures/ui/unknown_icon_xyz", 1)
    .button(14, "Custom", undefined, "shopkeeper:tool", 1)
    .pattern(["A_B_____C"], {
      A: { texture: "textures/ui/trash", itemName: "Xoá", stackAmount: 1 },
      _: { texture: undefined, itemName: " ", stackAmount: 1 },
      B: { texture: "textures/ui/confirm", itemName: "OK", stackAmount: 1 },
      C: { texture: "textures/blocks/glass_black", itemName: "", stackAmount: 1 },
    });
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  eq("container size 54", c.size, 54);
  eq("title translate + with", c.title, "§8(trang 2/5)");
  eq("arrow icon mapped", c.getItem(10)?.typeId, "minecraft:arrow");
  eq("arrow name translated", c.getItem(10)?.nameTag, "§r§aQuay lại");
  eq("arrow lore translated", c.getItem(10)?.getLore(), ["§r§l§6|§r§e Nhấn để quay lại"]);
  eq("craft icon type", c.getItem(11)?.typeId, "minecraft:crafting_table");
  eq("craft first line becomes nameTag", c.getItem(11)?.nameTag, "§r§aTỉ lệ thành công: 80%");
  eq("craft lore splits \\n and replaces %%", c.getItem(11)?.getLore(), [
    "§r§l§6|§r§e Nhấn để chế tạo 1 lần",
  ]);
  eq("plain name/lore", c.getItem(12)?.getLore(), ["§rDòng 1", "§rDòng 2"]);
  eq("unknown texture path falls back to info_update2", c.getItem(13)?.typeId, "minecraft:info_update2");
  eq("custom namespace kept as typeId", c.getItem(14)?.typeId, "shopkeeper:tool");
  eq("pattern trash -> barrier", c.getItem(0)?.typeId, "minecraft:barrier");
  eq("pattern trash label", c.getItem(0)?.nameTag, "§rXoá");
  eq("pattern undefined texture stays empty", c.getItem(1), null);
  eq("pattern confirm -> emerald", c.getItem(2)?.typeId, "minecraft:emerald");
  eq("pattern glass -> pane", c.getItem(8)?.typeId, "minecraft:black_stained_glass_pane");
  eq("empty glass name hidden", c.getItem(8)?.nameTag, "§r ");
  eq("unset slot stays empty", c.getItem(20), null);
  ok("player has one viewer", c.getViewers().includes(player));
  // close via helper
  const resP = p;
  ok("helper closes session", closeVirtualChestForm(player) === true);
  flush();
  eq("closed helper -> canceled", (await resP).canceled, true);
  eq("viewer released", c.getViewers().length, 0);
}

/* ------------------------------------------------------------------ */
/* B2. Locale selection: clientSystemInfo.locale drives translations   */
/* ------------------------------------------------------------------ */
{
  const locPlayer = new mc.Player("LocaleTester");
  const mk = (loc) => {
    locPlayer.clientSystemInfo = { locale: loc };
    const form = new ChestFormData("54").title("Loc")
      .button(0, { translate: "shopkeeper.back" }, { translate: "shopkeeper.back.hint" }, "textures/ui/arrow_left", 1);
    const p = form.show(locPlayer);
    flush();
    const c = mc.__created.at(-1);
    const out = { name: c.getItem(0)?.nameTag, lore: c.getItem(0)?.getLore() };
    closeVirtualChestForm(locPlayer);
    flush();
    return p.then(() => out);
  };
  const en = await mk("en_US");
  eq("en_US name from clientSystemInfo.locale", en.name, "§r§aBack");
  eq("en_US lore from clientSystemInfo.locale", en.lore, ["§r§l§6|§r§e Click to go back"]);
  const ja = await mk("ja_JP");
  eq("ja_JP name from clientSystemInfo.locale", ja.name, "§r§a戻る");
  const fr = await mk("fr");
  eq("locale prefix fallback fr -> fr_FR", fr.name, "§r§aRetour");
  const unknown = await mk("xx_YY");
  eq("unknown locale falls back to English", unknown.name, "§r§aBack");
}

// title 256-byte cap
{
  const long = "Shop Đặc Biệt Rất Dài ".repeat(20);
  const form = new ChestFormData("54").title(long);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  ok("title capped at 256 bytes", Buffer.byteLength(c.title, "utf8") <= 256, Buffer.byteLength(c.title, "utf8"));
  ok("long title truncated with ellipsis", c.title.endsWith("..."), c.title.slice(-6));
  closeVirtualChestForm(player);
  flush();
  await p;
}

// 81-slot form is clamped to the 54-slot VirtualContainer limit
{
  const form = new ChestFormData("81").title("Shulker");
  form.button(0, "Đầu", undefined, "minecraft:chest", 1);
  form.button(53, "Cuối", undefined, "minecraft:chest", 1);
  form.button(60, "Ngoài giới hạn", undefined, "minecraft:chest", 1);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  eq("81-slot form renders 54 slots", c.size, 54);
  eq("slot 0 rendered", c.getItem(0)?.nameTag, "§rĐầu");
  eq("slot 53 rendered", c.getItem(53)?.nameTag, "§rCuối");
  eq("slot 60 not rendered", c.getItem(60), null);
  closeVirtualChestForm(player);
  flush();
  await p;
}

/* ------------------------------------------------------------------ */
/* C. Click = take: restore + baseline-guarded reclaim + resolve       */
/* ------------------------------------------------------------------ */
{
  clearInv();
  inv.addItem(new mc.ItemStack("minecraft:diamond", 3)); // player's own diamonds
  const form = new ChestFormData("54").title("Take");
  form.button(10, { text: "§bKim cương" }, "Mô tả", "minecraft:diamond", 1);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  eq("display amount", c.getItem(10)?.amount, 1);
  const display = c.getItem(10).clone();
  fireChange(c, 10, display, undefined);
  eq("no synchronous mutation in restricted callback", c.getItem(10)?.nameTag, "§r§bKim cương");
  inv.addItem(display.clone()); // cursor stack returns to the bag after close
  flush();
  const res = await p;
  eq("take resolves selection", res, { canceled: false, selection: 10, inventorySlot: null });
  eq("taken diamond reclaimed, own 3 untouched", invCount("minecraft:diamond"), 3);
  eq("slot restored", c.getItem(10)?.nameTag, "§r§bKim cương");
  eq("slot restored amount", c.getItem(10)?.amount, 1);
  eq("container closed after click", c.getViewers().length, 0);
  eq("sessions cleaned", virtualChestFormStats().sessions, 0);
}

/* ------------------------------------------------------------------ */
/* D. Click = place into empty slot: item returned, slot stays empty   */
/* ------------------------------------------------------------------ */
{
  clearInv();
  inv.addItem(new mc.ItemStack("minecraft:dirt", 5));
  const form = new ChestFormData("54").title("Place");
  form.button(10, "Kim cương", undefined, "minecraft:diamond", 1);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  inv.setItem(0, undefined); // 5 dirt move to cursor
  fireChange(c, 12, undefined, new mc.ItemStack("minecraft:dirt", 5));
  flush();
  const res = await p;
  eq("place resolves selection 12", res.selection, 12);
  eq("placed dirt returned to bag", invCount("minecraft:dirt"), 5);
  eq("empty slot stays empty", c.getItem(12), null);
}

/* ------------------------------------------------------------------ */
/* E. Click = swap: display taken, placed item returned                */
/* ------------------------------------------------------------------ */
{
  clearInv();
  inv.addItem(new mc.ItemStack("minecraft:dirt", 2));
  const form = new ChestFormData("54").title("Swap");
  form.button(10, "Kim cương", undefined, "minecraft:diamond", 1);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  const display = c.getItem(10).clone();
  inv.setItem(0, undefined); // 2 dirt on cursor
  fireChange(c, 10, display, new mc.ItemStack("minecraft:dirt", 2));
  inv.addItem(display.clone()); // cursor receives the display stack
  flush();
  const res = await p;
  eq("swap resolves selection", res.selection, 10);
  eq("swap: taken diamond reclaimed", invCount("minecraft:diamond"), 0);
  eq("swap: placed dirt returned", invCount("minecraft:dirt"), 2);
  eq("swap: slot restored to display item", c.getItem(10)?.typeId, "minecraft:diamond");
  eq("swap: restored amount 1", c.getItem(10)?.amount, 1);
}

/* ------------------------------------------------------------------ */
/* E2. Moving a display icon between two slots must not mint a copy    */
/* ------------------------------------------------------------------ */
{
  clearInv();
  const form = new ChestFormData("54").title("MoveIcon");
  form.button(10, "Kim cương", undefined, "minecraft:diamond", 1);
  form.button(12, "Mũi tên", undefined, "minecraft:arrow", 1);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  const displayD = c.getItem(10).clone();
  const displayA = c.getItem(12).clone();
  fireChange(c, 10, displayD, undefined);            // pick up display diamond
  fireChange(c, 12, displayA, displayD.clone());     // drop it onto the arrow slot
  inv.addItem(displayA.clone());                     // cursor arrow returns to bag on close
  flush();
  const res = await p;
  eq("move icon resolves first slot", res.selection, 10);
  eq("move icon: no free diamond", invCount("minecraft:diamond"), 0);
  eq("move icon: cursor arrow reclaimed", invCount("minecraft:arrow"), 0);
  eq("move icon: slot 10 restored", c.getItem(10)?.typeId, "minecraft:diamond");
  eq("move icon: slot 12 restored", c.getItem(12)?.typeId, "minecraft:arrow");
}

/* ------------------------------------------------------------------ */
/* E3. Own item placed + display taken in one batch keeps own item     */
/* ------------------------------------------------------------------ */
{
  clearInv();
  inv.addItem(new mc.ItemStack("minecraft:diamond", 1));
  const form = new ChestFormData("54").title("OwnPlusTake");
  form.button(10, "Kim cương", undefined, "minecraft:diamond", 1);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  const displayD = c.getItem(10).clone();
  inv.setItem(0, undefined); // own plain diamond moves to cursor
  fireChange(c, 12, undefined, new mc.ItemStack("minecraft:diamond", 1)); // placed into empty slot
  fireChange(c, 10, displayD, undefined);                                  // display taken
  inv.addItem(displayD.clone());                                           // cursor display returns to bag
  flush();
  const res = await p;
  eq("own+take resolves first slot", res.selection, 12);
  eq("own+take: own diamond kept, display reclaimed", invCount("minecraft:diamond"), 1);
  eq("own+take: empty slot stays empty", c.getItem(12), null);
  eq("own+take: display slot restored", c.getItem(10)?.typeId, "minecraft:diamond");
}

/* ------------------------------------------------------------------ */
/* F. Click = merge onto same stack: only the extra amount is returned */
/* ------------------------------------------------------------------ */
{
  clearInv();
  const form = new ChestFormData("54").title("Merge");
  form.button(10, "Mũi tên", undefined, "minecraft:arrow", 1);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  const display = c.getItem(10).clone(); // amount 1
  const merged = display.clone();
  merged.amount = 3; // player placed 2 more identical arrows onto the slot
  fireChange(c, 10, display, merged);
  flush();
  const res = await p;
  eq("merge resolves selection", res.selection, 10);
  eq("merge: extra 2 returned", invCount("minecraft:arrow"), 2);
  eq("merge: slot restored to amount 1", c.getItem(10)?.amount, 1);
}

/* ------------------------------------------------------------------ */
/* G. Click = partial take (right-click half)                          */
/* ------------------------------------------------------------------ */
{
  clearInv();
  const form = new ChestFormData("54").title("Partial");
  form.button(10, "Đá", undefined, "minecraft:stone", 8);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  const display = c.getItem(10).clone(); // stone x8, name "Đá"
  const left = display.clone();
  left.amount = 4;
  fireChange(c, 10, display, left);
  inv.addItem(new mc.ItemStack("minecraft:stone", 4)); // 4 taken, plain NBT
  flush();
  const res = await p;
  eq("partial resolves selection", res.selection, 10);
  eq("partial: taken 4 reclaimed via typeId fallback", invCount("minecraft:stone"), 0);
  eq("partial: slot restored to 8", c.getItem(10)?.amount, 8);
}

/* ------------------------------------------------------------------ */
/* H. Filler glass click + baseline guard on existing player stacks    */
/* ------------------------------------------------------------------ */
{
  clearInv();
  inv.addItem(new mc.ItemStack("minecraft:black_stained_glass_pane", 1)); // own pane
  const form = new ChestFormData("54").title("Filler");
  form.pattern(["#________"], { "#": { texture: "textures/blocks/glass_black", itemName: "", stackAmount: 1 } });
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  const display = c.getItem(0).clone();
  fireChange(c, 0, display, undefined);
  inv.addItem(display.clone()); // bag now has 2 panes
  flush();
  await p;
  eq("filler take reclaimed only the gained pane", invCount("minecraft:black_stained_glass_pane"), 1);
  eq("filler slot restored", c.getItem(0)?.typeId, "minecraft:black_stained_glass_pane");
}

/* ------------------------------------------------------------------ */
/* I. Baseline guard with typeId fallback (lore normalised away)       */
/* ------------------------------------------------------------------ */
{
  clearInv();
  inv.addItem(new mc.ItemStack("minecraft:diamond", 5));
  const form = new ChestFormData("54").title("Fallback");
  form.button(10, "§eĐặc biệt", undefined, "minecraft:diamond", 1);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  const display = c.getItem(10).clone();
  fireChange(c, 10, display, undefined);
  inv.addItem(new mc.ItemStack("minecraft:diamond", 1)); // plain diamond (key misses)
  flush();
  await p;
  eq("fallback removed only the newly arrived diamond", invCount("minecraft:diamond"), 5);
}

/* ------------------------------------------------------------------ */
/* J. Multi-slot batch (double-click gather) is restored + reconciled  */
/* ------------------------------------------------------------------ */
{
  clearInv();
  const form = new ChestFormData("54").title("Batch");
  form.button(10, "Ngọc", undefined, "minecraft:emerald", 1);
  form.button(11, "Ngọc", undefined, "minecraft:emerald", 1);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  const d10 = c.getItem(10).clone();
  const d11 = c.getItem(11).clone();
  fireChange(c, 10, d10, undefined);
  fireChange(c, 11, d11, undefined);
  inv.addItem(d10.clone());
  inv.addItem(d11.clone());
  flush();
  const res = await p;
  eq("batch resolves once with first slot", res.selection, 10);
  eq("batch reclaimed both emeralds", invCount("minecraft:emerald"), 0);
  ok("batch restored both slots", c.getItem(10)?.typeId === "minecraft:emerald" && c.getItem(11)?.typeId === "minecraft:emerald");
}

/* ------------------------------------------------------------------ */
/* K. Close / playerLeave / replace / errors                           */
/* ------------------------------------------------------------------ */
{
  // Esc close
  const form = new ChestFormData("54").title("Close");
  form.button(10, "X", undefined, "minecraft:chest", 1);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  sig.close.fire({ container: c, player, reason: "PlayerClosed", items: [] });
  flush();
  const res = await p;
  eq("user close resolves canceled", res.canceled, true);
  eq("user close selection undefined", res.selection, undefined);
  eq("session cleaned after close", virtualChestFormStats().sessions, 0);
}
{
  // playerLeave
  const form = new ChestFormData("54").title("Leave");
  const p = form.show(player);
  flush();
  mc._emitEvent("after", "playerLeave", { playerId: player.id, playerName: player.name });
  const res = await p;
  eq("playerLeave resolves canceled", res.canceled, true);
  eq("playerLeave cleans session", virtualChestFormStats().sessions, 0);
}
{
  // A programmatic re-open (show without click) reuses the open container too:
  // the previous promise resolves canceled, the screen never closes.
  const formA = new ChestFormData("54").title("A");
  formA.button(0, "A", undefined, "minecraft:diamond", 1);
  const pA = formA.show(player);
  flush();
  const cA = mc.__created.at(-1);
  const createdBefore = mc.__created.length;
  const formB = new ChestFormData("54").title("B");
  formB.button(5, "B", undefined, "minecraft:emerald", 1);
  const pB = formB.show(player);
  flush();
  const cB = mc.__created.at(-1);
  eq("replace: previous resolves canceled", (await pA).canceled, true);
  ok("replace: same container reused (never closed)", cB === cA);
  eq("replace: no new container created", mc.__created.length, createdBefore);
  eq("replace: container stays open", cA.getViewers().includes(player), true);
  eq("replace: new content rendered", cA.getItem(5)?.typeId, "minecraft:emerald");
  eq("replace: old content cleared", cA.getItem(0), null);
  eq("replace: still one session", virtualChestFormStats().sessions, 1);
  closeVirtualChestForm(player);
  flush();
  await pB;
}
{
  // Missing manager -> reject + message
  const form = new ChestFormData("54").title("NoMgr");
  const mgr = mc.world.virtualContainerManager;
  mc.world.virtualContainerManager = undefined;
  const msgsBefore = player.msgs.length;
  const pErr = form.show(player).then(() => null, (e) => e);
  flush();
  mc.world.virtualContainerManager = mgr;
  const err = await pErr;
  ok("missing manager rejects", err instanceof Error && /VirtualContainer API unavailable/.test(err.message), String(err && err.message));
  ok("missing manager tells player", player.msgs.length > msgsBefore && player.msgs.slice(msgsBefore).some(m => m.includes("Không mở được bảng")));
  eq("missing manager cleans session", virtualChestFormStats().sessions, 0);
}
{
  // Restore failure -> close grid, reclaim, cancel, tell player
  clearInv();
  const form = new ChestFormData("54").title("Fail");
  form.button(10, "X", undefined, "minecraft:diamond", 1);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  const display = c.getItem(10).clone();
  c.setItem = () => { throw new Error("simulated write failure"); };
  const msgsBefore = player.msgs.length;
  fireChange(c, 10, display, undefined);
  inv.addItem(display.clone());
  flush();
  const res = await p;
  eq("restore failure resolves canceled", res.canceled, true);
  eq("restore failure closed container", c.getViewers().length, 0);
  ok("restore failure told player", player.msgs.length > msgsBefore && player.msgs.slice(msgsBefore).some(m => m.includes("khôi phục")));
  eq("restore failure reclaimed taken item", invCount("minecraft:diamond"), 0);
  eq("restore failure cleaned session", virtualChestFormStats().sessions, 0);
}

/* ------------------------------------------------------------------ */
/* L. Stale event after click is ignored                               */
/* ------------------------------------------------------------------ */
{
  clearInv();
  const form = new ChestFormData("54").title("Stale");
  form.button(10, "X", undefined, "minecraft:diamond", 1);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  const display = c.getItem(10).clone();
  fireChange(c, 10, display, undefined);
  inv.addItem(display.clone());
  flush();
  await p;
  clearInv();
  inv.addItem(new mc.ItemStack("minecraft:diamond", 2));
  fireChange(c, 10, display, undefined); // stale event from a closed screen
  flush();
  eq("stale event leaves bag untouched", invCount("minecraft:diamond"), 2);
  eq("no session leak at the end", virtualChestFormStats().sessions, 0);
  eq("stats busy drained", virtualChestFormStats().busy, 0);
}

/* ------------------------------------------------------------------ */
/* L2. Cursor stack is cleared BEFORE the screen closes                */
/* ------------------------------------------------------------------ */
{
  clearInv();
  const form = new ChestFormData("54").title("Cursor");
  form.button(10, "Kim cương", undefined, "minecraft:diamond", 1);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  const display = c.getItem(10).clone();
  const cursor = player.getComponent("minecraft:cursor_inventory");
  let cursorAtClose = "unset";
  const origClose = c.close.bind(c);
  c.close = (pl) => { cursorAtClose = cursor.item; return origClose(pl); };
  player._cursor.setItem(0, display.clone()); // client picked the item up onto the cursor
  fireChange(c, 10, display, undefined);
  flush();
  const res = await p;
  eq("cursor: selection resolved", res.selection, 10);
  eq("cursor: cursor empty when container closes", cursorAtClose, undefined);
  eq("cursor: cursor empty after flush", cursor.item, undefined);
  eq("cursor: nothing duplicated into bag", invCount("minecraft:diamond"), 0);
  eq("cursor: slot restored", c.getItem(10)?.typeId, "minecraft:diamond");
}

/* ------------------------------------------------------------------ */
/* M. Handoff: click keeps the screen open and the next form reuses it */
/* ------------------------------------------------------------------ */
{
  initVirtualChestForm({ handoffGraceTicks: 50 }); // keep the screen open during this test
  clearInv();
  const form1 = new ChestFormData("54").title("Shop");
  form1.button(10, "Kim cương", undefined, "minecraft:diamond", 1);
  form1.button(20, "Ngọc", undefined, "minecraft:emerald", 1);
  const p1 = form1.show(player);
  flush();
  const c1 = mc.__created.at(-1);
  const createdBefore = mc.__created.length;
  const d10 = c1.getItem(10).clone();
  fireChange(c1, 10, d10, undefined);
  inv.addItem(d10.clone());
  flush();
  const res1 = await p1;
  eq("handoff: click resolves selection", res1, { canceled: false, selection: 10, inventorySlot: null });
  eq("handoff: screen stays open after click", c1.getViewers().includes(player), true);
  eq("handoff: session kept during grace", virtualChestFormStats().sessions, 1);
  eq("handoff: clicked display reclaimed", invCount("minecraft:diamond"), 0);

  // Next screen with the SAME title + size renders into the same container.
  const form2 = new ChestFormData("54").title("Shop");
  form2.button(10, "Đá", undefined, "minecraft:stone", 1);
  form2.button(11, "Mũi tên", undefined, "minecraft:arrow", 1);
  const p2 = form2.show(player);
  flush();
  eq("reuse: no new container created", mc.__created.length, createdBefore);
  eq("reuse: same container still open", c1.getViewers().includes(player), true);
  eq("reuse: new item rendered", c1.getItem(10)?.typeId, "minecraft:stone");
  eq("reuse: new item name rendered", c1.getItem(10)?.nameTag, "§rĐá");
  eq("reuse: added slot rendered", c1.getItem(11)?.typeId, "minecraft:arrow");
  eq("reuse: stale slot cleared", c1.getItem(20), null);
  eq("reuse: one session", virtualChestFormStats().sessions, 1);
  ok("reuse: stats.reused incremented", virtualChestFormStats().reused >= 1, virtualChestFormStats().reused);
  // Clicking the new screen works too.
  const d11 = c1.getItem(11).clone();
  fireChange(c1, 11, d11, undefined);
  inv.addItem(d11.clone());
  flush();
  const res2 = await p2;
  eq("reuse: click on reused screen resolves new selection", res2.selection, 11);
  eq("reuse: taken arrow reclaimed", invCount("minecraft:arrow"), 0);
  closeVirtualChestForm(player);
  flush();
  eq("reuse: closed at the end", virtualChestFormStats().sessions, 0);
  initVirtualChestForm({ handoffGraceTicks: 0 });
}

/* ------------------------------------------------------------------ */
/* N. Handoff with a different title reuses the SAME container (never  */
/*    closes the screen); title is updated when the runtime allows it  */
/* ------------------------------------------------------------------ */
{
  initVirtualChestForm({ handoffGraceTicks: 50 });
  const form1 = new ChestFormData("54").title("Title A");
  form1.button(0, "A", undefined, "minecraft:diamond", 1);
  const p1 = form1.show(player);
  flush();
  const c1 = mc.__created.at(-1);
  const createdBefore = mc.__created.length;
  const reusedBefore = virtualChestFormStats().reused;
  const d0 = c1.getItem(0).clone();
  fireChange(c1, 0, d0, undefined);
  inv.addItem(d0.clone());
  flush();
  const res1 = await p1;
  eq("retitle: first click resolves", res1.selection, 0);
  const form2 = new ChestFormData("54").title("Title B");
  form2.button(5, "B", undefined, "minecraft:emerald", 1);
  const p2 = form2.show(player);
  flush();
  const c2 = mc.__created.at(-1);
  ok("retitle: same container reused (no close)", c2 === c1);
  eq("retitle: no new container created", mc.__created.length, createdBefore);
  eq("retitle: screen never closed", c1.getViewers().includes(player), true);
  eq("retitle: title updated when writable", c1.title, "Title B");
  eq("retitle: new item rendered", c1.getItem(5)?.typeId, "minecraft:emerald");
  eq("retitle: old item cleared", c1.getItem(0), null);
  eq("retitle: one session", virtualChestFormStats().sessions, 1);
  eq("retitle: reused counter incremented", virtualChestFormStats().reused, reusedBefore + 1);
  closeVirtualChestForm(player);
  flush();
  await p2;
  initVirtualChestForm({ handoffGraceTicks: 0 });
}

/* ------------------------------------------------------------------ */
/* N2. Readonly title (real API): screen still stays open and renders  */
/*     the new items; only the heading keeps the old text              */
/* ------------------------------------------------------------------ */
{
  initVirtualChestForm({ handoffGraceTicks: 50 });
  const form1 = new ChestFormData("54").title("Readonly A");
  form1.button(0, "A", undefined, "minecraft:diamond", 1);
  const p1 = form1.show(player);
  flush();
  const c1 = mc.__created.at(-1);
  Object.defineProperty(c1, "title", { value: "Readonly A", writable: false, configurable: true });
  const d0 = c1.getItem(0).clone();
  fireChange(c1, 0, d0, undefined);
  flush();
  await p1;
  const createdBefore = mc.__created.length;
  const form2 = new ChestFormData("54").title("Readonly B");
  form2.button(3, "B", undefined, "minecraft:stone", 1);
  const p2 = form2.show(player);
  flush();
  eq("readonly title: no new container created", mc.__created.length, createdBefore);
  eq("readonly title: screen stays open", c1.getViewers().includes(player), true);
  eq("readonly title: heading keeps old text", c1.title, "Readonly A");
  eq("readonly title: new item rendered", c1.getItem(3)?.typeId, "minecraft:stone");
  eq("readonly title: old item cleared", c1.getItem(0), null);
  eq("readonly title: one session", virtualChestFormStats().sessions, 1);
  closeVirtualChestForm(player);
  flush();
  await p2;
  initVirtualChestForm({ handoffGraceTicks: 0 });
}

/* ------------------------------------------------------------------ */
/* O. Grace expiry closes the kept-open screen when nothing follows    */
/* ------------------------------------------------------------------ */
{
  // handoffGraceTicks: 0 (suite default) -> grace timer fires in the same flush.
  const form = new ChestFormData("54").title("Grace");
  form.button(10, "X", undefined, "minecraft:diamond", 1);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  const d = c.getItem(10).clone();
  fireChange(c, 10, d, undefined);
  flush();
  const res = await p;
  eq("grace expiry: click resolves", res.selection, 10);
  eq("grace expiry: container closed after grace", c.getViewers().length, 0);
  eq("grace expiry: session cleaned", virtualChestFormStats().sessions, 0);
}

/* ------------------------------------------------------------------ */
/* P. User closing during handoff cleans up; next form opens fresh     */
/* ------------------------------------------------------------------ */
{
  initVirtualChestForm({ handoffGraceTicks: 50 });
  const form = new ChestFormData("54").title("EscDuringHandoff");
  form.button(10, "X", undefined, "minecraft:diamond", 1);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  const d = c.getItem(10).clone();
  fireChange(c, 10, d, undefined);
  flush();
  await p;
  eq("handoff esc: screen still open", c.getViewers().includes(player), true);
  sig.close.fire({ container: c, player, reason: "PlayerClosed", items: [] });
  flush();
  eq("handoff esc: session cleaned", virtualChestFormStats().sessions, 0);
  const form2 = new ChestFormData("54").title("AfterEsc");
  form2.button(1, "Y", undefined, "minecraft:stone", 1);
  const p2 = form2.show(player);
  flush();
  const c2 = mc.__created.at(-1);
  ok("handoff esc: fresh container opened", c2 !== c);
  eq("handoff esc: fresh container open", c2.getViewers().includes(player), true);
  closeVirtualChestForm(player);
  flush();
  await p2;
  initVirtualChestForm({ handoffGraceTicks: 0 });
}

/* ------------------------------------------------------------------ */
/* Q. waitForVirtualClose closes the screen before an ActionForm-like  */
/* ------------------------------------------------------------------ */
{
  initVirtualChestForm({ handoffGraceTicks: 50 });
  const form = new ChestFormData("54").title("WaitClose");
  form.button(0, "X", undefined, "minecraft:diamond", 1);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  let released = false;
  const w = waitForVirtualClose(player).then(() => { released = true; });
  await Promise.resolve();
  eq("waitForVirtualClose: not released before close event", released, false);
  flush();
  await w;
  eq("waitForVirtualClose: released after close", released, true);
  eq("waitForVirtualClose: screen closed", c.getViewers().length, 0);
  eq("waitForVirtualClose: pending show resolved canceled", (await p).canceled, true);
  eq("waitForVirtualClose: session cleaned", virtualChestFormStats().sessions, 0);
  let immediate = false;
  await waitForVirtualClose(player).then(() => { immediate = true; });
  eq("waitForVirtualClose: immediate when no screen", immediate, true);
  initVirtualChestForm({ handoffGraceTicks: 0 });
}

/* ------------------------------------------------------------------ */
/* R. wrapUiFormClass delays show() until the virtual screen closed    */
/* ------------------------------------------------------------------ */
{
  initVirtualChestForm({ handoffGraceTicks: 50 });
  class FakeNativeForm {
    constructor() { this.shown = 0; this.lastPlayer = null; }
    show(p) { this.shown++; this.lastPlayer = p; return Promise.resolve({ canceled: false, native: true }); }
  }
  const WrappedForm = wrapUiFormClass(FakeNativeForm);
  const form = new ChestFormData("54").title("BeforeAction");
  form.button(0, "X", undefined, "minecraft:diamond", 1);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  const wrapped = new WrappedForm();
  const wp = wrapped.show(player);
  eq("wrapUiFormClass: native show not called while screen open", wrapped.shown, 0);
  flush();
  const wres = await wp;
  eq("wrapUiFormClass: native show called after close", wrapped.shown, 1);
  eq("wrapUiFormClass: native result passed through", wres, { canceled: false, native: true });
  eq("wrapUiFormClass: player forwarded", wrapped.lastPlayer, player);
  eq("wrapUiFormClass: screen closed", c.getViewers().length, 0);
  eq("wrapUiFormClass: pending chest form canceled", (await p).canceled, true);
  initVirtualChestForm({ handoffGraceTicks: 0 });
}

/* ------------------------------------------------------------------ */
/* S. Stray click during handoff is restored/reconciled, no 2nd click  */
/* ------------------------------------------------------------------ */
{
  initVirtualChestForm({ handoffGraceTicks: 50 });
  clearInv();
  const form1 = new ChestFormData("54").title("Stray");
  form1.button(10, "Kim cương", undefined, "minecraft:diamond", 1);
  form1.button(20, "Ngọc", undefined, "minecraft:emerald", 1);
  const p1 = form1.show(player);
  flush();
  const c = mc.__created.at(-1);
  const d10 = c.getItem(10).clone();
  fireChange(c, 10, d10, undefined);
  flush();
  const r1 = await p1;
  eq("stray: first click resolved", r1.selection, 10);
  eq("stray: screen kept open", c.getViewers().includes(player), true);
  // Second stray click while the screen is in handoff (still open).
  const d20 = c.getItem(20).clone();
  fireChange(c, 20, d20, undefined);
  inv.addItem(d20.clone());
  flush();
  eq("stray: slot restored during handoff", c.getItem(20)?.typeId, "minecraft:emerald");
  eq("stray: stray take reclaimed", invCount("minecraft:emerald"), 0);
  eq("stray: still one session", virtualChestFormStats().sessions, 1);
  // The next form reuses the kept-open screen and accepts clicks normally.
  const form2 = new ChestFormData("54").title("Stray");
  form2.button(10, "Đá", undefined, "minecraft:stone", 1);
  const p2 = form2.show(player);
  flush();
  eq("stray: reused screen rendered", c.getItem(10)?.typeId, "minecraft:stone");
  const dStone = c.getItem(10).clone();
  fireChange(c, 10, dStone, undefined);
  inv.addItem(dStone.clone());
  flush();
  const r2 = await p2;
  eq("stray: real click on reused form resolves", r2.selection, 10);
  eq("stray: taken stone reclaimed", invCount("minecraft:stone"), 0);
  closeVirtualChestForm(player);
  flush();
  eq("stray: session cleaned", virtualChestFormStats().sessions, 0);
  initVirtualChestForm({ handoffGraceTicks: 0 });
}

/* ------------------------------------------------------------------ */
/* T. Shift+Click: item lands in bag BEFORE the after-event fires      */
/* ------------------------------------------------------------------ */
{
  clearInv();
  inv.addItem(new mc.ItemStack("minecraft:diamond", 2)); // player's own diamonds
  const form = new ChestFormData("54").title("ShiftTake");
  form.button(10, "Kim cương", undefined, "minecraft:diamond", 1);
  const p = form.show(player);
  flush();
  const c = mc.__created.at(-1);
  const display = c.getItem(10).clone();
  // Shift+Click moves the display stack straight into the bag BEFORE the
  // after-event fires, so the baseline read in the handler already includes it.
  // A named stack does not merge with the plain own diamonds in real Bedrock.
  inv.setItem(1, display.clone());
  fireChange(c, 10, display, undefined);
  flush();
  await p;
  eq("shift-click: taken display reclaimed, own 2 untouched", invCount("minecraft:diamond"), 2);
  eq("shift-click: slot restored", c.getItem(10)?.nameTag, "§rKim cương");
  eq("shift-click: slot restored amount", c.getItem(10)?.amount, 1);
}

console.log(`PASS: ${pass} VirtualContainer ChestFormData assertions (render + click + anti-dupe + handoff reuse + restricted-execution)`);
