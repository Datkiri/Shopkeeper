// Regression: mailbox `claiming` must never be a terminal state.
// Runs from tests/mock so the sandbox @minecraft/server mock resolves.
import * as mc from "@minecraft/server";
import { Mailbox } from "../Shopkeeper Behavior Pack/scripts/mailbox.js";

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log("  PASS", name); }
  else { fail++; console.log("  FAIL", name, extra === undefined ? "" : JSON.stringify(extra)); }
};

// Faithful addItem: Bedrock returns the leftover ItemStack that could not fit.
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

const makePlayer = (admin = false) => {
  const container = new mc.Container(36);
  container.addItem = item => addItemFaithful(container, item);
  return {
    name: "Tester", id: "p_" + Math.random().toString(36).slice(2),
    dimension: mc.world.getDimension("overworld"),
    location: { x: 0, y: 64, z: 0 },
    isValid: true,
    hasTag: t => admin && t === "admin",
    sendMessage: () => {},
    getComponent(id) { return id === "minecraft:inventory" ? { container } : null; },
  };
};

// Fill all inventory slots so a claim cannot succeed.
const fillInventory = p => {
  const c = p.getComponent("minecraft:inventory").container;
  for (let i = 0; i < c.size; i++) c.setItem(i, new mc.ItemStack("minecraft:stone", 64));
  return c;
};

const findEntry = (ownerId, entryId) => {
  const list = Mailbox.listOwner(ownerId, 0, true);
  return list.entries.find(e => e.id === entryId);
};

console.log("=== Mailbox claiming-state regression ===");

// 1) addItem throws -> state restored, entry still claimable.
{
  mc._resetSandbox();
  const p = makePlayer();
  const r = Mailbox.reserve(p, new mc.ItemStack("minecraft:diamond", 3), "test");
  ok("setup reserve ok", r.ok === true, r);
  Mailbox.activate(p, r.id);
  const c = p.getComponent("minecraft:inventory").container;
  const origAdd = c.addItem.bind(c);
  c.addItem = () => { throw new Error("simulated addItem crash"); };
  const claim = Mailbox.claim(p, r.id);
  c.addItem = origAdd;
  ok("claim returns write error", claim.ok === false && claim.error === "write", claim);
  const entry = findEntry(String(p.id), r.id);
  ok("state re-armed to ready after addItem throw", entry && entry.state === "ready", entry);
}

// 2) partial delivery (inventory has room for only part) -> state restored to ready,
//    remainder stays in the physical mailbox slot and is claimable again.
{
  mc._resetSandbox();
  const p = makePlayer();
  const r = Mailbox.reserve(p, new mc.ItemStack("minecraft:diamond", 40), "test");
  Mailbox.activate(p, r.id);
  const c = p.getComponent("minecraft:inventory").container;
  // Simulate addItem accepting only part (fits() passed but Bedrock adds less,
  // e.g. per-item stack limits). Deliver 4 of 40, return 36 as leftover.
  c.addItem = (item) => {
    const accepted = item.clone(); accepted.amount = 4;
    c.setItem(0, accepted);
    const left = item.clone(); left.amount = item.amount - 4;
    return left;
  };
  const claim = Mailbox.claim(p, r.id);
  ok("partial claim reports partial", claim.ok === false && claim.error === "partial", claim);
  const entry = findEntry(String(p.id), r.id);
  ok("partial: state restored to ready (BUG FIX)", entry && entry.state === "ready", entry);
  ok("partial: preview.amount reflects remainder", entry && entry.preview.amount === 36, entry?.preview);
  // Claim again with empty inventory -> should now succeed fully.
  const p2 = makePlayer();
  p2.id = p.id; // same owner id so locate() matches entry path
  const c2 = p2.getComponent("minecraft:inventory").container;
  const claim2 = Mailbox.claim(p2, r.id);
  ok("remainder claimable after partial (BUG FIX)", claim2.ok === true, claim2);
  const got = c2.getItem(0);
  ok("remainder delivered to inventory", got && got.amount === 36, got);
}

// 3) full inventory -> nothing added, state restored to ready.
{
  mc._resetSandbox();
  const p = makePlayer();
  const r = Mailbox.reserve(p, new mc.ItemStack("minecraft:iron_ingot", 5), "test");
  Mailbox.activate(p, r.id);
  fillInventory(p);
  const claim = Mailbox.claim(p, r.id);
  ok("full inventory reports full", claim.ok === false && claim.error === "full", claim);
  const entry = findEntry(String(p.id), r.id);
  ok("full: state restored to ready", entry && entry.state === "ready", entry);
}

// 4) recoverClaiming: stale `claiming` entry + physical item present -> re-arm to ready.
{
  mc._resetSandbox();
  const p = makePlayer();
  const r = Mailbox.reserve(p, new mc.ItemStack("minecraft:gold_ingot", 8), "test");
  Mailbox.activate(p, r.id);
  // Simulate a crash mid-claim by forcing state to claiming in DP directly.
  const ownerId = String(p.id);
  const ownerKey = "shopkeeper:mail:owner:" + ownerId;
  const parts = String(r.id).split("|");
  parts.pop();
  const slot = Number(parts.pop()), number = Number(parts.pop());
  const partKey = `shopkeeper:mail:box:${ownerId}:${number}:${Math.floor(slot / 28)}`;
  const part = JSON.parse(mc.world.getDynamicProperty(partKey));
  part.entries[slot].state = "claiming";
  mc.world.setDynamicProperty(partKey, JSON.stringify(part));
  ok("precondition: entry is claiming", findEntry(ownerId, r.id).state === "claiming");
  const rec = Mailbox.recoverClaiming();
  ok("recovery reports one rearmed", rec.rearmed === 1, rec);
  ok("recovered entry is ready", findEntry(ownerId, r.id).state === "ready");
}

// 5) dropAdminReward spawn failure -> state restored, no index deletion.
{
  mc._resetSandbox();
  const admin = makePlayer(true);
  const r = Mailbox.reserve(admin, new mc.ItemStack("minecraft:emerald", 2), "test");
  Mailbox.activate(admin, r.id);
  const dim = admin.dimension;
  const origSpawn = dim.spawnItem.bind(dim);
  dim.spawnItem = () => { throw new Error("spawn blocked"); };
  const res = Mailbox.dropAdminReward(admin, r.id);
  dim.spawnItem = origSpawn;
  ok("drop reports spawn-failed", res.ok === false && res.error === "spawn-failed", res);
  const entry = findEntry(String(admin.id), r.id);
  ok("drop failure restores ready state", entry && entry.state === "ready", entry);
}

console.log(`\n=== Mailbox claiming: ${pass} passed, ${fail} failed ===`);
process.exit(fail ? 1 : 0);
