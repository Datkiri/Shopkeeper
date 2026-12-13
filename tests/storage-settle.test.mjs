// Regression: Storage.withdraw() must check settle() result.
// Before the fix, a failed rollback write still returned ok:false/FULL or
// ok:true/partial as if the remainder had been persisted -> silent item loss.
import * as mc from "@minecraft/server";
import Storage from "../Shopkeeper Behavior Pack/scripts/storage.js";

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log("  PASS", name); }
  else { fail++; console.log("  FAIL", name, extra === undefined ? "" : JSON.stringify(extra)); }
};

function addItemFaithful(container, item) {
  if (!item) return undefined;
  let r = item.amount;
  for (let i = 0; i < container.size && r > 0; i++) {
    const e = container.getItem(i);
    if (e && e.typeId === item.typeId && e.amount < 64) {
      const a = Math.min(64 - e.amount, r); e.amount += a; r -= a;
    }
  }
  for (let i = 0; i < container.size && r > 0; i++) {
    if (!container.getItem(i)) {
      const c = item.clone(); c.amount = Math.min(r, 64);
      container.setItem(i, c); r -= c.amount;
    }
  }
  if (r > 0) { const left = item.clone(); left.amount = r; return left; }
  return undefined;
}

const makePlayer = () => {
  const container = new mc.Container(36);
  container.addItem = item => addItemFaithful(container, item);
  return {
    name: "Tester", id: "p_" + Math.random().toString(36).slice(2),
    dimension: mc.world.getDimension("overworld"),
    location: { x: 0, y: 64, z: 0 },
    isValid: true, hasTag: t => t === "admin", sendMessage: () => {},
    getComponent(id) { return id === "minecraft:inventory" ? { container } : null; },
  };
};

const countInShop = (player, nameKey) => {
  let n = 0;
  for (let b = 1; b <= 10; b++) {
    const r = Storage.resolve(nameKey, b, player);
    if (r.status !== "FOUND" || !r.entity) continue;
    const c = Storage._getContainer(r.entity);
    if (!c) continue;
    for (let i = 0; i < Storage.MAX_SLOTS; i++) { const it = c.getItem(i); if (it) n += it.amount; }
  }
  return n;
};

console.log("=== Storage withdraw settle-failure regression ===");

// 1) Baseline: normal full withdrawal still works (no regression from the fix).
{
  mc._resetSandbox();
  const p = makePlayer();
  Storage.set(p, "s_ok", 0, new mc.ItemStack("minecraft:diamond", 7));
  const res = Storage.withdraw(p, "s_ok", 0, i => addItemFaithful(p.getComponent("minecraft:inventory").container, i));
  ok("baseline full withdraw ok", res.ok === true && res.added === 7 && res.leftover === 0, res);
}

// 2) Normal full inventory: FULL rollback still restores the item.
{
  mc._resetSandbox();
  const p = makePlayer();
  Storage.set(p, "s_full", 0, new mc.ItemStack("minecraft:iron_ingot", 5));
  const c = p.getComponent("minecraft:inventory").container;
  for (let i = 0; i < c.size; i++) c.setItem(i, new mc.ItemStack("minecraft:stone", 64));
  const res = Storage.withdraw(p, "s_full", 0, i => addItemFaithful(c, i));
  ok("full inventory -> FULL", res.ok === false && res.status === "FULL", res);
  ok("full inventory -> item restored", countInShop(p, "s_full") === 5, countInShop(p, "s_full"));
}

// 3) CORE BUG: full rollback where settle() FAILS to write back to the entity.
//    Simulate by hiding the entity so _getContainer returns null during settle.
{
  mc._resetSandbox();
  const p = makePlayer();
  Storage.set(p, "s_settle_fail", 0, new mc.ItemStack("minecraft:gold_ingot", 9));
  const c = p.getComponent("minecraft:inventory").container;
  for (let i = 0; i < c.size; i++) c.setItem(i, new mc.ItemStack("minecraft:stone", 64)); // inventory full
  // Capture the entity, then break _getContainer so settle() returns false.
  const origGetContainer = Storage._getContainer;
  let called = 0;
  Storage._getContainer = function (ent) {
    called++;
    // Let the first reads (resolve + step-3 clear) work; fail settle + recover writes.
    if (called >= 3) return null;
    return origGetContainer.call(this, ent);
  };
  const res = Storage.withdraw(p, "s_settle_fail", 0, i => addItemFaithful(c, i));
  Storage._getContainer = origGetContainer;
  ok("settle-fail full rollback -> ERROR (BUG FIX)", res.ok === false && res.status === "ERROR", res);
  ok("settle-fail does NOT claim FULL", res.status !== "FULL", res);
  ok("settle-fail fallback reported", res.recoveredVia === "dropped" || res.recoveredVia === "slot", res);
  const dim = p.dimension;
  const dropped = dim._droppedItems || [];
  ok("no item lost: dropped at feet when write-back impossible",
    dropped.some(d => d.item && d.item.typeId === "minecraft:gold_ingot" && d.item.amount === 9),
    dropped.map(d => ({ t: d.item?.typeId, a: d.item?.amount })));
}

// 4) CORE BUG: partial add where settle() FAILS -> must not report clean ok:true.
{
  mc._resetSandbox();
  const p = makePlayer();
  Storage.set(p, "s_partial_fail", 0, new mc.ItemStack("minecraft:emerald", 10));
  const c = p.getComponent("minecraft:inventory").container;
  // deliver only 4, leave 6 as leftover
  const deliver = () => { const left = new mc.ItemStack("minecraft:emerald", 6); return left; };
  const origGetContainer = Storage._getContainer;
  let called = 0;
  Storage._getContainer = function (ent) {
    called++;
    if (called >= 3) return null; // settle() + recover write-back fail
    return origGetContainer.call(this, ent);
  };
  const res = Storage.withdraw(p, "s_partial_fail", 0, deliver);
  Storage._getContainer = origGetContainer;
  ok("settle-fail partial -> ERROR + recovery flagged (BUG FIX)",
    res.status === "ERROR" && (res.recoveredVia === "dropped" || res.recoveredVia === "slot"), res);
  const dim = p.dimension;
  const dropped = dim._droppedItems || [];
  ok("partial remainder not lost", dropped.some(d => d.item?.typeId === "minecraft:emerald" && d.item?.amount === 6),
    dropped.map(d => ({ t: d.item?.typeId, a: d.item?.amount })));
}

console.log(`\n=== Storage settle: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
