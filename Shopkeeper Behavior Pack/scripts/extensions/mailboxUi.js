import * as mc from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";
import { ChestFormData } from "./forms.js";
import { Mailbox } from "../mailbox.js";
import { plainLocalizationKey } from "../serialize.js";

const CONTENT = Array.from({ length: 28 }, (_, i) => (Math.floor(i / 7) + 1) * 9 + (i % 7) + 1);
const t = (key, args = []) => ({ translate: `shopkeeper.mailbox.${key}`, with: args.map(String) });
const say = (player, key, args = []) => player.sendMessage({ rawtext: [{ translate: "shopkeeper.prefix" }, t(key, args)] });
const name = item => item.nameTag || (plainLocalizationKey(item) ? { translate: plainLocalizationKey(item) } : item.typeId);
const detail = entry => ({ rawtext: [
  t("entry_source", [entry.source || "Shopkeeper"]), { text: "\n" },
  t("entry_time", [new Date(entry.at).toISOString().replace("T", " ").slice(0, 16) + " UTC"])
] });
const utc = time => new Date(time).toISOString().replace("T", " ").slice(0, 16) + " UTC";
const locationText = location => location ? `${location.dimension} ${location.x}, ${location.y}, ${location.z}` : null;

function base(title) {
  const form = new ChestFormData("54").title(title);
  form.pattern([
    "#########", "#_______#", "#_______#", "#_______#", "#_______#", "#########"
  ], { "#": { texture: "textures/blocks/glass_black", itemName: " ", stackAmount: 1 } });
  return form;
}

function show(form, player, callback, onInventorySlot) {
  mc.system.run(() => form.show(player).then(response => {
    if (response.inventorySlot !== null && response.inventorySlot !== undefined) return mc.system.run(() => show(form, player, callback, onInventorySlot));
    if (!response.canceled) callback(response.selection);
  }).catch(() => say(player, "read_error")));
}

export function openMailboxUi(player, { back = null, page = 0 } = {}) {
  const data = Mailbox.list(player, page);
  if (data.error) return say(player, "read_error");
  const form = base(t("title", [String(data.total)]));
  if (!data.entries.length) form.button(22, t("empty"), undefined, "minecraft:chest", 1);
  data.entries.forEach((entry, index) => {
    form.button(CONTENT[index], name(entry.preview), detail(entry), entry.preview.typeId,
      entry.preview.amount, entry.preview.damage || 0, !!entry.preview.glint);
}, () => openMailboxUi(player, { back, page: data.page }));
  form.button(47, t("back"), undefined, "textures/ui/arrow_left", 1);
  if (data.page > 0) form.button(48, t("prev"), undefined, "minecraft:arrow", 1);
  form.button(49, t("claim_many"), undefined, "minecraft:hopper", 1);
  form.button(50, t("count", [String(data.total), String(data.page + 1), String(data.pages)]), undefined, "minecraft:book", 1);
  if (data.page + 1 < data.pages) form.button(51, t("next"), undefined, "minecraft:arrow", 1);
  show(form, player, async slot => {
    if (slot === 47) return back?.();
    if (slot === 48 && data.page > 0) return openMailboxUi(player, { back, page: data.page - 1 });
    if (slot === 51 && data.page + 1 < data.pages) return openMailboxUi(player, { back, page: data.page + 1 });
    if (slot === 49) {
      const result = await Mailbox.claimMany(player);
      if (player.isValid === false) return;
      if (result.error) say(player, "read_error");
      else say(player, "claim_many_result", [result.claimed, result.skipped]);
      return openMailboxUi(player, { back, page: data.page });
    }
    const index = CONTENT.indexOf(slot);
    if (index < 0 || !data.entries[index]) return;
    const result = Mailbox.claim(player, data.entries[index].id);
    say(player, result.ok ? "claimed" : result.error === "full" ? "inventory_full" : result.error === "unavailable" ? "unavailable"
      : ["write", "partial", "index"].includes(result.error) ? "write_error" : "read_error");
    if (result.error === "unavailable" && result.location) say(player, "storage_location", [locationText(result.location)]);
    openMailboxUi(player, { back, page: data.page });
  });
  // Inventory clicks must reopen the same mailbox page.
  // The callback is installed below after the form handler is built.
}

function ownerPage(admin, ownerId, page, back) {
  if (!admin.hasTag("admin")) return;
  const data = Mailbox.listOwner(ownerId, page, true);
  if (data.error || !data.owner) return say(admin, "read_error");
  const form = base(t("admin_owner", [data.owner.name, data.owner.id]));
  if (!data.entries.length) form.button(22, t("empty"), undefined, "minecraft:chest", 1);
  data.entries.forEach((entry, index) => {
    form.button(CONTENT[index], name(entry.preview), { rawtext: [
      ...detail(entry).rawtext, { text: "\n" }, t("entry_state", [entry.state]),
      ...(entry.location ? [{ text: "\n" }, t("storage_location", [locationText(entry.location)])] : [])
    ] }, entry.preview.typeId, entry.preview.amount, entry.preview.damage || 0, !!entry.preview.glint);
  }, () => giftPicker(admin, ownerId, back, page));
  form.button(47, t("back"), undefined, "textures/ui/arrow_left", 1);
  if (data.page > 0) form.button(48, t("prev"), undefined, "minecraft:arrow", 1);
  form.button(49, t("admin_gift"), undefined, "minecraft:chest", 1);
  form.button(50, t("count", [String(data.total), String(data.page + 1), String(data.pages)]),
    t("admin_owner_detail", [data.owner.name, data.owner.id, utc(data.owner.firstSeen), utc(data.owner.lastSeen), data.total]), "minecraft:book", 1);
  if (data.page + 1 < data.pages) form.button(51, t("next"), undefined, "minecraft:arrow", 1);
  show(form, admin, slot => {
    if (slot === 47) return back();
    if (slot === 48 && data.page > 0) return ownerPage(admin, ownerId, data.page - 1, back);
    if (slot === 51 && data.page + 1 < data.pages) return ownerPage(admin, ownerId, data.page + 1, back);
    if (slot === 49) return giftPicker(admin, ownerId, () => ownerPage(admin, ownerId, data.page, back));
    const index = CONTENT.indexOf(slot);
    if (index < 0 || !data.entries[index]) return;
    const entry = data.entries[index];
    const actions = new ActionFormData().title(t("admin_item_title")).body({ rawtext: [
      t("admin_item_detail", [data.owner.name, entry.preview.typeId, entry.preview.amount]),
      { text: "\n" }, ...detail(entry).rawtext,
      { text: "\n" }, t("entry_state", [entry.state])
    ] }).button(t("admin_remove")).button(t("back"));
    mc.system.run(() => actions.show(admin).then(result => {
      if (result.canceled || result.selection === 1) return ownerPage(admin, ownerId, data.page, back);
      confirmRemove(admin, ownerId, entry, () => ownerPage(admin, ownerId, data.page, back));
    }).catch(() => say(admin, "read_error")));
  }, () => openMailboxAdminUi(admin, { back, page }));
}

function confirmRemove(admin, ownerId, entry, back) {
  const form = new ActionFormData().title(t("admin_remove")).body(t("admin_remove_confirm", [entry.preview.typeId]))
    .button(t("admin_remove")).button(t("admin_cancel"));
  mc.system.run(() => form.show(admin).then(result => {
    if (!result.canceled && result.selection === 0) {
      const removed = Mailbox.adminRemove(admin, ownerId, entry.id);
      say(admin, removed.ok ? "admin_removed" : removed.error === "full" ? "inventory_full" : removed.error === "unavailable" ? "unavailable" : "write_error", [entry.preview.typeId]);
      if (removed.error === "unavailable" && removed.location) say(admin, "storage_location", [locationText(removed.location)]);
    }
    back();
  }).catch(() => say(admin, "read_error")));
}

function giftPicker(admin, ownerId, back, page = 0) {
  const inventory = admin.getComponent("minecraft:inventory")?.container;
  if (!inventory) return say(admin, "read_error");
  const form = base(t("admin_gift"));
  for (let index = 0; index < CONTENT.length; index++) {
    if (page * CONTENT.length + index >= inventory.size) break;
    const item = inventory.getItem(page * CONTENT.length + index);
    if (item) form.button(CONTENT[index], name(item), t("admin_gift_hint"), item.typeId, item.amount);
  }
  form.button(47, t("back"), undefined, "textures/ui/arrow_left", 1);
  if (page > 0) form.button(48, t("prev"), undefined, "minecraft:arrow", 1);
  if ((page + 1) * CONTENT.length < inventory.size) form.button(51, t("next"), undefined, "minecraft:arrow", 1);
  show(form, admin, slot => {
    if (slot === 47) return back();
    if (slot === 48 && page > 0) return giftPicker(admin, ownerId, back, page - 1);
    if (slot === 51 && (page + 1) * CONTENT.length < inventory.size) return giftPicker(admin, ownerId, back, page + 1);
    const index = CONTENT.indexOf(slot);
    if (index < 0) return;
    const sourceSlot = page * CONTENT.length + index;
    if (sourceSlot >= inventory.size) return;
    const item = inventory.getItem(sourceSlot);
    if (!item) return giftPicker(admin, ownerId, back, page);
    const confirm = new ActionFormData().title(t("admin_gift")).body(t("admin_gift_confirm", [item.amount, item.typeId]))
      .button(t("admin_gift")).button(t("admin_cancel"));
    mc.system.run(() => confirm.show(admin).then(result => {
      if (result.canceled || result.selection !== 0) return back();
      const current = inventory.getItem(sourceSlot);
      if (!current || current.amount !== item.amount || current.typeId !== item.typeId || current.nameTag !== item.nameTag) {
        say(admin, "admin_gift_changed"); return back();
      }
      let owner;
      try { owner = Mailbox.listOwners().find(record => record.id === ownerId); }
      catch (_) { say(admin, "read_error"); return back(); }
      if (!owner) { say(admin, "read_error"); return back(); }
      const saved = Mailbox.reserveFor(admin, ownerId, current, `admin:${admin.name}`);
      if (!saved.ok) { say(admin, saved.error === "unavailable" ? "unavailable" : "write_error"); return back(); }
      try { inventory.setItem(sourceSlot, undefined); }
      catch (_) { Mailbox.cancelFor(ownerId, saved.id); say(admin, "write_error"); return back(); }
      if (!Mailbox.activateFor(ownerId, saved.id)) { say(admin, "write_error"); return back(); }
      say(admin, "admin_gift_sent", [owner.name]);
	  const recipient = mc.world.getAllPlayers().find(player => player.id === ownerId);
	  if (recipient) {
		const newItems = Mailbox.unread(recipient);
		if (newItems) say(recipient, "new_items", [newItems]);
	  }
      back();
    }).catch(() => say(admin, "read_error")));
  });
}

export function openMailboxAdminUi(admin, { back = null, page = 0 } = {}) {
  if (!admin.hasTag("admin")) return;
  let owners;
  try { owners = Mailbox.listOwners(); }
  catch (_) { say(admin, "read_error"); return; }
  const pages = Math.max(1, Math.ceil(owners.length / CONTENT.length));
  page = Math.max(0, Math.min(page, pages - 1));
  const current = owners.slice(page * CONTENT.length, (page + 1) * CONTENT.length);
  const form = base(t("admin_title"));
  if (!current.length) form.button(22, t("no_players"), undefined, "minecraft:barrier", 1);
  current.forEach((owner, index) => form.button(CONTENT[index], owner.name,
    t("admin_owner_detail", [owner.name, owner.id, utc(owner.firstSeen), utc(owner.lastSeen), owner.count]), "minecraft:book", 1));
  form.button(47, t("back"), undefined, "textures/ui/arrow_left", 1);
  if (page > 0) form.button(48, t("prev"), undefined, "minecraft:arrow", 1);
  form.button(50, t("count", [owners.length, page + 1, pages]), undefined, "minecraft:book", 1);
  if (page + 1 < pages) form.button(51, t("next"), undefined, "minecraft:arrow", 1);
  show(form, admin, slot => {
    if (slot === 47) return back?.();
    if (slot === 48 && page > 0) return openMailboxAdminUi(admin, { back, page: page - 1 });
    if (slot === 51 && page + 1 < pages) return openMailboxAdminUi(admin, { back, page: page + 1 });
    const index = CONTENT.indexOf(slot);
    if (index >= 0 && current[index]) ownerPage(admin, current[index].id, 0, () => openMailboxAdminUi(admin, { back, page }));
  });
}
