import * as mc from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { ChestFormData } from "./extensions/forms";
import Storage from "./storage.js";
import { loadShulkerCache } from "./shulker.js";

// Protect storage entities from any damage so they never disappear or get killed.
mc.world.beforeEvents.entityHurt.subscribe((ev) => {
	const hurt = ev.hurtEntity;
	if (!hurt) return;

	const type = hurt.typeId;
	const hasTag = typeof hurt.hasTag === "function" ? hurt.hasTag("shopstorage") : false;

	if (type === "shopkeeper:storage_entity" || hasTag) {
		ev.cancel = true;
	}
});

// Load shop DP data vao RAM cache khi world start
mc.world.afterEvents.worldLoad.subscribe(() => {
	mc.system.runTimeout(() => {
		try { if (typeof Storage.loadAllToRam === "function") Storage.loadAllToRam(); }
		catch (e) { console.warn("[Shopkeeper] loadAllToRam error:", e); }
	}, 20);
});

function getNode(root, link) {
	if (!link || link.length === 0) return root;
	const parts = link.split("/");
	let current = root;
	for (let i = 0; i < parts.length; i++) {
		if (!current.children) return null;
		current = current.children.find(c => c.namespace === parts[i]);
		if (!current) return null;
	}
	return current;
}

function sendTitle(player, key, params = []) {
	player.sendMessage({
		rawtext: [
			{ translate: "shopkeeper.prefix" },
			{ translate: key, with: params }
		]
	});
}

/** RAM cache cho trade JSON — tránh đọc Dynamic Property mỗi lần */
const _tradeRam = new Map();

/** Cache getDynamicPropertyIds — tránh gọi nhiều lần trong 1 tick */
let _dpIdsCache = null;
let _dpIdsCacheTs = 0;
function getCachedDpIds() {
	const now = Date.now();
	if (_dpIdsCache && (now - _dpIdsCacheTs) < 2000) return _dpIdsCache;
	_dpIdsCache = (typeof mc.world.getDynamicPropertyIds === "function") ? mc.world.getDynamicPropertyIds() : [];
	_dpIdsCacheTs = now;
	return _dpIdsCache;
}

function loadTradeRoot(name) {
	const cached = _tradeRam.get(name);
	if (cached !== undefined) return cached;
	try {
		const key = "trade:" + name;
		const raw = mc.world.getDynamicProperty(key);
		const result = raw ? JSON.parse(raw) : null;
		_tradeRam.set(name, result);
		return result;
	} catch (e) {
		console.warn("[Shopkeeper] Failed to load trade root '" + name + "':", e);
		return null;
	}
}

function saveTradeRoot(name, root) {
	try {
		const key = "trade:" + name;
		mc.world.setDynamicProperty(key, JSON.stringify(root));
		_tradeRam.set(name, root); // update RAM cache
		return true;
	} catch (e) {
		console.warn("[Shopkeeper] Failed to save trade root '" + name + "':", e);
		return false;
	}
}

function isPlayerValid(p) {
	return !!p;
}

function saveTradeNode(name, link, modifier) {
	const root = loadTradeRoot(name);
	if (!root) return false;
	const node = getNode(root, link);
	if (!node) return false;
	modifier(node);
	return saveTradeRoot(name, root);
}

// Internal direct access kept only inside load/saveTradeRoot for the safe wrappers.
// All other code should prefer loadTradeRoot / saveTradeRoot.

function isItemShopRoot(root) {
	if (!root) return false;
	if (root.shop_type === "item") return true;
	if (root.shop_type === "folder") return false;
	// legacy without shop_type set: single direct item child
	const ch = root.children || [];
	return ch.length === 1 && ch[0] && ch[0].type === "item";
}

function getParentLink(link) {
	if (!link) return "";
	const parts = link.split("/");
	parts.pop();
	return parts.join("/");
}

function isSameItemDetailed(itemA, itemB) {
	const a = normalizeItem(itemA);
	const b = normalizeItem(itemB);
	if (!a || !b) return false;
	return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Best-effort item identity for matching ingredients vs inventory contents.
 * Limitations (by design - Bedrock script ItemStack has limited public API):
 *  - Does NOT deeply compare custom NBT, CanPlaceOn, CanDestroy, potion effects,
 *    firework data, book pages, trims, dyed leather, maps, etc.
 *  - Two items that "look the same" to a player may still fail to match if they
 *    carry addon-specific components.
 *  - We always clone on storage boundaries to avoid accidental mutation.
 */
function normalizeItem(item) {
	if (!item) return null;

	const lore = item.getLore ? item.getLore() ?? [] : (item.lore ?? []);
	const cleanLore = lore.filter(v => typeof v === "string");

	let enchantments = [];
	const enchantComp = item.getComponent ? item.getComponent("minecraft:enchantable") : null;
	if (enchantComp) {
		const ench = enchantComp.getEnchantments() || [];
		enchantments = ench.map(e => ({
			id: e.type.id,
			level: e.level
		}));
	} else if (item.enchantments) {
		enchantments = item.enchantments;
	}
	enchantments.sort((a, b) => {
		const ia = (a.id || "").toString().toLowerCase();
		const ib = (b.id || "").toString().toLowerCase();
		if (ia > ib) return 1;
		if (ia < ib) return -1;
		return (a.level || 0) - (b.level || 0);
	});

	// Prefer the component for durability/damage
	let damage = 0;
	const durComp = item.getComponent ? item.getComponent("minecraft:durability") : null;
	if (durComp) {
		damage = durComp.damage || 0;
	} else if (item.damage != null) {
		damage = item.damage;
	}

	return {
		typeId: item.typeId,
		nameTag: item.nameTag ?? null,
		lore: cleanLore,
		enchantments,
		damage
	};
}

function getDisplayDurability(item) {
	if (typeof item.getComponent === "function") {
		const durability = item.getComponent("minecraft:durability");
		if (durability) {
			const damage = durability.damage;
			const max = durability.maxDurability;
			if (max === 0) return 0;
			const percent = damage / max;
			const value = Math.floor(percent * 99);
			if (value < 0) return 0;
			if (value > 99) return 99;
			return value;
		}
	}
	// Plain display data fallback
	if (item.damage != null && item.maxDamage != null && item.maxDamage > 0) {
		const percent = (item.damage || 0) / item.maxDamage;
		const value = Math.floor(percent * 99);
		return Math.max(0, Math.min(99, value));
	}
	return 0;
}

function hasGlint(item) {
	if (typeof item.getComponent === "function") {
		const enchant = item.getComponent("minecraft:enchantable");
		if (enchant) {
			const list = enchant.getEnchantments();
			return list.length > 0;
		}
	}
	return (item.enchantments && item.enchantments.length > 0) || false;
}

const ENCHANT_MAP = {
	"power": "enchantment.arrowDamage",
	"flame": "enchantment.arrowFire",
	"infinity": "enchantment.arrowInfinite",
	"punch": "enchantment.arrowKnockback",
	"multishot": "enchantment.crossbowMultishot",
	"piercing": "enchantment.crossbowPiercing",
	"quick_charge": "enchantment.crossbowQuickCharge",
	"curse_of_binding": "enchantment.curse.binding",
	"curse_of_vanishing": "enchantment.curse.vanishing",
	"sharpness": "enchantment.damage.all",
	"bane_of_arthropods": "enchantment.damage.arthropods",
	"smite": "enchantment.damage.undead",
	"efficiency": "enchantment.digging",
	"unbreaking": "enchantment.durability",
	"fire_aspect": "enchantment.fire",
	"lure": "enchantment.fishingSpeed",
	"frost_walker": "enchantment.frostwalker",
	"breach": "enchantment.heavy_weapon.breach",
	"density": "enchantment.heavy_weapon.density",
	"wind_burst": "enchantment.heavy_weapon.windburst",
	"knockback": "enchantment.knockback",
	"looting": "enchantment.lootBonus",
	"fortune": "enchantment.lootBonusDigger",
	"luck_of_the_sea": "enchantment.lootBonusFishing",
	"mending": "enchantment.mending",
	"respiration": "enchantment.oxygen",
	"protection": "enchantment.protect.all",
	"blast_protection": "enchantment.protect.explosion",
	"feather_falling": "enchantment.protect.fall",
	"fire_protection": "enchantment.protect.fire",
	"projectile_protection": "enchantment.protect.projectile",
	"soul_speed": "enchantment.soul_speed",
	"swift_sneak": "enchantment.swift_sneak",
	"thorns": "enchantment.thorns",
	"silk_touch": "enchantment.untouching",
	"depth_strider": "enchantment.waterWalker",
	"aqua_affinity": "enchantment.waterWorker",
	"channeling": "enchantment.tridentChanneling",
	"loyalty": "enchantment.tridentLoyalty",
	"riptide": "enchantment.tridentRiptide",
	"impaling": "enchantment.tridentImpaling",
	"1": "enchantment.level.1",
	"2": "enchantment.level.2",
	"3": "enchantment.level.3",
	"4": "enchantment.level.4",
	"5": "enchantment.level.5",
	"6": "enchantment.level.6",
	"7": "enchantment.level.7",
	"8": "enchantment.level.8",
	"9": "enchantment.level.9",
	"10": "enchantment.level.10"
};

function getDisplayLore(item, storageName, slot) {
	const lore = item.getLore() ?? [];
	const enchantInfo = getEnchantmentInfo(item);
	const rawtext = [];
	if (enchantInfo.hasEnchants) {
		for (let i = 0; i < enchantInfo.enchantList.length; i++) {
			const rawMsg = enchantInfo.enchantList[i];
			for (let j = 0; j < rawMsg.rawtext.length; j++) {
				rawtext.push(rawMsg.rawtext[j]);
			}
			if (i < enchantInfo.enchantList.length - 1) {
				rawtext.push({ text: "\n" });
			}
		}
	}
	if (lore.length > 0) {
		if (enchantInfo.hasEnchants) {
			rawtext.push({ text: "\n" });
		}
		for (let i = 0; i < lore.length; i++) {
			rawtext.push({ text: lore[i] });
			if (i < lore.length - 1) {
				rawtext.push({ text: "\n" });
			}
		}
	}

	if (item && item.typeId.includes("shulker_box") && storageName !== undefined && slot !== undefined) {
		const cached = loadShulkerCache(storageName, slot);
		if (cached) {
			if (rawtext.length > 0) rawtext.push({ text: "\n" });
			if (cached.loading) {
				rawtext.push({ text: "§eĐang tải dữ liệu shulker..." });
			} else if (cached.items && cached.items.length > 0) {
				for (let i = 0; i < cached.items.length; i++) {
					const cItem = cached.items[i];
					let nameParts = [];
					if (cItem.nameTag && cItem.nameTag.trim() !== "") {
						nameParts = [{ text: cItem.nameTag }];
					} else if (cItem.localizationKey) {
						nameParts = [{ translate: cItem.localizationKey }];
					} else {
						nameParts = [{ text: cItem.typeId || "Unknown" }];
					}

					rawtext.push({ text: "§i" }, ...nameParts, { text: ` x${cItem.amount}` });

					if (cItem.enchantments && cItem.enchantments.length > 0) {
						for (const ench of cItem.enchantments) {
							const enchName = ENCHANT_MAP[ench.id] || ench.id;
							const lvlName = ENCHANT_MAP[String(ench.level)] || String(ench.level);
							rawtext.push({ text: "\n  §9" }, { translate: enchName }, { text: " " },
								ENCHANT_MAP[String(ench.level)] ? { translate: lvlName } : { text: lvlName });
						}
					}

					if (cItem.lore && cItem.lore.length > 0) {
						for (const l of cItem.lore) {
							rawtext.push({ text: `\n  §7${l}` });
						}
					}

					if (i < cached.items.length - 1) {
						rawtext.push({ text: "\n" });
					}
				}
			} else {
				rawtext.push({ text: "§e(Shulker trống)" });
			}
		}
	}

	if (item && item.typeId.includes("bundle") && storageName !== undefined && slot !== undefined) {
		const bundleComp = item.getComponent("minecraft:bundle");
		if (bundleComp) {
			const bundleItems = bundleComp.items;
			if (bundleItems && bundleItems.length > 0) {
				if (rawtext.length > 0) rawtext.push({ text: "\n" });
				for (let i = 0; i < bundleItems.length; i++) {
					const bItem = bundleItems[i];
					if (!bItem) continue;

					let nameParts = [];
					if (bItem.nameTag && bItem.nameTag.trim() !== "") {
						nameParts = [{ text: bItem.nameTag }];
					} else if (typeof bItem.localizationKey === "string") {
						nameParts = [{ translate: bItem.localizationKey }];
					} else {
						nameParts = [{ text: bItem.typeId || "Unknown" }];
					}

					rawtext.push({ text: "§i" }, ...nameParts, { text: ` x${bItem.amount}` });

					const enchComp = bItem.getComponent && bItem.getComponent("minecraft:enchantable");
					if (enchComp) {
						const enchList = enchComp.getEnchantments();
						if (enchList && enchList.length > 0) {
							for (const ench of enchList) {
								const enchName = ENCHANT_MAP[ench.type.id] || ench.type.id;
								const lvlName = ENCHANT_MAP[String(ench.level)] || String(ench.level);
								rawtext.push({ text: "\n  §9" }, { translate: enchName }, { text: " " },
									ENCHANT_MAP[String(ench.level)] ? { translate: lvlName } : { text: lvlName });
							}
						}
					}

					const bLore = bItem.getLore && bItem.getLore();
					if (bLore && bLore.length > 0) {
						for (const l of bLore) {
							rawtext.push({ text: `\n  §7${l}` });
						}
					}

					if (i < bundleItems.length - 1) {
						rawtext.push({ text: "\n" });
					}
				}
			} else {
				if (rawtext.length > 0) rawtext.push({ text: "\n" });
					rawtext.push({ text: "§e(Bundle trống)" });
			}
		}
	}
	return { rawtext };
}

function getEnchantmentInfo(item) {
	if (!item) return { hasEnchants: false, enchantList: [] };
	const comp = item.getComponent("minecraft:enchantable");
	if (!comp) return { hasEnchants: false, enchantList: [] };
	const enchantments = comp.getEnchantments();
	if (!enchantments || enchantments.length === 0) {
		return { hasEnchants: false, enchantList: [] };
	}
	const list = [];
	for (let i = 0; i < enchantments.length; i++) {
		const ench = enchantments[i];
		const fullId = ench.type.id;
		const level = ench.level || 1;
		const enchantName = ENCHANT_MAP[fullId] || fullId;

		let levelPart;
		const levelKey = String(level);
		if (ENCHANT_MAP[levelKey]) {
			levelPart = { translate: ENCHANT_MAP[levelKey] };
		} else {
			levelPart = { text: String(level) };
		}

		list.push({
			rawtext: [
				{ text: "§9" },
				{ translate: enchantName },
				{ text: " " },
				levelPart
			]
		});
	}
	return {
		hasEnchants: list.length > 0,
		enchantList: list
	};
}

function getItemDisplayName(item) {
	if (!item) return "Unknown";
	if (item.nameTag && item.nameTag.trim() !== "") {
		return item.nameTag;
	}
	if (item.localizationKey) {
		return { rawtext: [{ translate: item.localizationKey }] };
	}
	return item.typeId || "Unknown";
}

function selectItemUi(player, shopId, link) {
	selectItemFromInventory(player, null, (invIndex) => {
		if (invIndex === null) {
			// For Vật phẩm (item) shop, on cancel during choose: if no child yet, do nothing (avoid folder).
			// Only fallback to folder for non-item or if child exists.
			const r = loadTradeRoot(shopId);
			const isItem = r && r.shop_type === "item";
			if (isItem && r.children && r.children.length > 0) {
				const ch = r.children[0];
				enhancedTradeUi(player, shopId, ch, "");
			} else if (!isItem) {
				folderUi(player, shopId, "");
			}
			// else: item shop, no child yet -> silent cancel, next NPC click will re-trigger select for admin
			return;
		}
		const inv = player.getComponent("minecraft:inventory").container;
		const item = inv.getItem(invIndex);
		if (!item) {
			sendTitle(player, "shopkeeper.item.invalid");
			return;
		}
		const rootKey = "trade:" + shopId;
		const data = loadTradeRoot(shopId);
		if (!data) return;

		// For Vật phẩm item shop, ensure single child at [0], do not dupe
		let ch;
		if (data.shop_type === "item" && data.children && data.children.length > 0) {
			ch = data.children[0];
			ch.type = "item";
			ch.namespace = shopId;
			ch.display_name = getItemDisplayName(item);
			ch.storage = shopId;
			if (ch.storageOffset === undefined) ch.storageOffset = 0;
		} else {
			ch = {
				type: "item",
				namespace: shopId,
				display_name: getItemDisplayName(item),
				storage: shopId,
				storageOffset: 0
			};
			if (!data.children) data.children = [];
			data.children.push(ch);
		}
		if (ch.storageOffset === undefined) ch.storageOffset = 0;
		saveTradeRoot(shopId, data);
		Storage.set(player, shopId, ch.storageOffset + 0, item.clone());
		sendTitle(player, "shopkeeper.item.added");
		// Delay the UI open (and any immediate getAll inside enhancedTradeUi) 
		// to give the queued spawn + delayed write in Storage.set time to complete.
		// This prevents the "no sell item" path from re-showing the select UI.
		mc.system.run(() => {
			enhancedTradeUi(player, shopId, ch, "");
		});
	});
}

mc.world.beforeEvents.playerInteractWithEntity.subscribe((ev) => {
	const player = ev.player;
	const npc = ev.target;
	const item = ev.itemStack;
	if (npc.typeId !== "minecraft:npc") return;
	const shopTag = npc.getTags().find(tag => tag.startsWith("shopkeeper:"));
	if (shopTag) {
		// Support both old format "shopkeeper:a" and new "shopkeeper:a:item" / "shopkeeper:a:folder"
		let shopName = shopTag.replace("shopkeeper:", "");
		if (shopName.includes(":")) {
			shopName = shopName.split(":")[0];
		}
			// For admin with "ngối" (sneaking/sitting), do not cancel the event and do not open the shop UI
		if (player.hasTag("admin") && player.isSneaking) {
			return;
		}

		const root = loadTradeRoot(shopName);

		if (!root) {
			// Shop data không còn tồn tại (đã bị xóa qua manager hoặc thủ công) → dọn tag mồ côi trên NPC
			try {
				if (typeof npc.removeTag === "function") {
					npc.removeTag(shopTag);
				}
			} catch (e) { }
			// Gửi thông báo nhẹ và hủy tương tác để tránh mở UI rác (thư mục trống)
			player.sendMessage({ rawtext: [{ text: "§cShop này đã bị xóa hoặc không hợp lệ, tag trên NPC đã được dọn." }] });
			ev.cancel = true;
			return;
		}

		ev.cancel = true;
		mc.system.run(() => {
			const children = root.children || [];
			const isItemShop = isItemShopRoot(root);

			if (isItemShop) {
				if (children.length === 1 && children[0].type === "item") {
					// Normal case: has the sell item -> direct craft UI
					enhancedTradeUi(player, shopName, children[0], "");
				} else if (player.hasTag("admin")) {
					// Admin on "Vật phẩm" shop with no item child yet (e.g. after remove, or first time incomplete):
					// Directly trigger item selection (will add child + set storage + open craft on success)
					selectItemUi(player, shopName);
				} else {
					sendTitle(player, "shopkeeper.sellitem.missing");
				}
			} else {
				// Folder / category style (or multi-item): show the list browser
				folderUi(player, shopName, "");
			}
		});
		return;
	}
	if (!player.hasTag("admin") || !item || item.typeId !== "minecraft:stick") return;
	ev.cancel = true;
	mc.system.run(() => {
		new ModalFormData()
			.title({ translate: "shopkeeper.setup.title" })
			.dropdown({ translate: "shopkeeper.setup.type.label" }, ["Vật phẩm", "Thư mục"])
			.textField({ translate: "shopkeeper.setup.tag.label" }, "", { defaultValue: "" })
			.textField({ translate: "shopkeeper.setup.npcname.label" }, "", { defaultValue: "" })
			.show(player)
			.then(res => {
				if (res.canceled) return;
				const shopType = res.formValues[0];
				const rawTag = res.formValues[1]?.trim();
				const displayName = res.formValues[2]?.trim();
				if (!rawTag || !/^[a-zA-Z0-9_]+$/.test(rawTag)) {
					sendTitle(player, "shopkeeper.tag.invalid");
					return;
				}
				const existingRoot = loadTradeRoot(rawTag);
				const actualType = existingRoot
					? (existingRoot.shop_type === "item" ? "item" : "folder")
					: (shopType === 0 ? "item" : "folder");
				const typeStr = actualType;
				const finalTag = `shopkeeper:${rawTag}:${typeStr}`;
				npc.addTag(finalTag);
				npc.nameTag = displayName || "§eShopkeeper";
				if (!existingRoot) {
					const root = {
						namespace: "root",
						display_name: displayName || "Shop",
						children: [],
						shop_type: shopType === 0 ? "item" : "folder"
					};
					saveTradeRoot(rawTag, root);
				}
				if (!existingRoot) {
					if (shopType === 0) {
						selectItemUi(player, rawTag);
					} else if (shopType === 1) {
						sendTitle(player, "shopkeeper.folder.shop.created", [rawTag]);
					}
				} else {
					// Reusing existing shop tag for additional NPC/entity for the same shop.
					// Do not force selectItemUi again. Use actual type from data for the tag.
					player.sendMessage({
					rawtext: [{ text: `§a[Shopkeeper] §fĐã gán NPC vào shop hiện có §e${rawTag}§f (type: ${typeStr}).` }]
					});
				}
			});
	});

});

function createCategory(player, rootName, parentLink) {
	new ModalFormData()
		.title({ translate: "shopkeeper.folder.create.title" })
		.textField({ translate: "shopkeeper.folder.create.name.label" }, "", { defaultValue: "Thư mục mới" })
		.textField({ translate: "shopkeeper.folder.create.subname.label" }, "", { defaultValue: "" })
		.textField({ translate: "shopkeeper.folder.create.texture.label" }, "", { defaultValue: "minecraft:chest" })
		.toggle({ translate: "shopkeeper.folder.create.glint.label" }, { defaultValue: false })
		.show(player)
		.then(res => {
			if (res.canceled) return folderUi(player, rootName, parentLink);
			const displayName = res.formValues[0] || "Thư mục mới";
			const subName = res.formValues[1] || "";
			const texture = res.formValues[2] || "minecraft:chest";
			const glint = !!res.formValues[3];
			const root = loadTradeRoot(rootName);
			if (!root) return;
			const parent = getNode(root, parentLink);
			if (!parent) return;
			if (!parent.children) parent.children = [];
			let maxId = 0;
			for (const child of parent.children) {
				if (!child.namespace) continue;
				const match = child.namespace.match(/^cat_(\d+)$/);
				if (!match) continue;
				const id = Number(match[1]);
				if (id > maxId) maxId = id;
			}
			const namespace = "cat_" + (maxId + 1);
			parent.children.push({
				namespace,
				type: "category",
				display_name: displayName,
				sub_name: subName,
				texture,
				glint,
				children: []
			});
			const newLink = parentLink && parentLink.length > 0
				? parentLink + "/" + namespace
				: namespace;
			saveTradeRoot(rootName, root);
			sendTitle(player, "shopkeeper.folder.created");
			mc.system.run(() => folderUi(player, rootName, newLink));
		});
}

function getFreeOffset(root) {
	if (!root || !root.children) return 0;
	const used = new Set();
	function scan(node) {
		if (node.storageOffset !== undefined) used.add(node.storageOffset);
		if (node.children) node.children.forEach(scan);
	}
	scan(root);
	let offset = 0;
	while (used.has(offset)) offset += 10;
	return offset;
}

function createNewTradeItem(player, name, link) {
	const root = loadTradeRoot(name);
	if (!root) return;
	const node = getNode(root, link);
	if (!node) return;
	// Use timestamp + small random to reduce collision chance on rapid creation
	const namespace = "trade_" + Date.now() + "_" + Math.floor(Math.random() * 10000);
	selectItemFromInventory(player, null, (slot) => {
		if (slot === null || slot === undefined) {
			folderUi(player, name, link);
			return;
		}
		const inv = player.getComponent("minecraft:inventory").container;
		const item = inv.getItem(slot);
		if (!item) {
			sendTitle(player, "shopkeeper.slot.empty");
			return;
		}
		const currentRoot = loadTradeRoot(name) || root;
		const currentNode = getNode(currentRoot, link) || node;
		const offset = getFreeOffset(currentRoot);

		currentNode.children = currentNode.children || [];
		currentNode.children.push({
			type: "item",
			namespace,
			display_name: getItemDisplayName(item),
			storage: name,
			storageOffset: offset
		});
		saveTradeRoot(name, currentRoot);
		Storage.set(player, name, offset + 0, item.clone());
		sendTitle(player, "shopkeeper.trade.item.created");
		// Delay folder re-render to allow Storage.set's queued write (for newly spawned entity) to take effect.
		mc.system.run(() => {
			folderUi(player, name, link);
		});
	});
}

function deleteNodeUI(player, rootName, parentLink) {
	const root = loadTradeRoot(rootName);
	if (!root) return;
	const parent = getNode(root, parentLink);
	if (!parent || !parent.children || parent.children.length === 0) {
		sendTitle(player, "shopkeeper.delete.noitems");
		return;
	}
	function nameToPlain(n) {
		if (typeof n === "string") return n;
		if (n && n.rawtext && Array.isArray(n.rawtext)) {
			let out = "";
			for (const p of n.rawtext) {
				if (typeof p.text === "string") out += p.text;
				else if (typeof p.translate === "string") out += p.translate;
			}
			return out.trim();
		}
		return String(n);
	}
	const form = new ChestFormData("54").title({ translate: "shopkeeper.delete.title" });
	applyFolderPattern(form);
	const children = parent.children;
	for (let i = 0; i < children.length && i < 28; i++) {
		const row = Math.floor(i / 7) + 1;
		const col = (i % 7) + 1;
		const slot = row * 9 + col;
		const child = children[i];
		if (child.type === "category") {
			let loreArr = [];
			if (typeof child.sub_name === "string" && child.sub_name.length > 0) {
				loreArr = child.sub_name
					.split("\n")
					.map(v => v.trim())
					.filter(v => v.length > 0);
			}
			const loreObj = { rawtext: [] };
			for (const line of loreArr) {
				loreObj.rawtext.push({ text: line });
				loreObj.rawtext.push({ text: "\n" });
			}
			loreObj.rawtext.push({ translate: "shopkeeper.delete.click" });
			form.button(
				slot,
				child.display_name ?? child.namespace,
				loreObj,
				child.texture ?? "minecraft:chest",
				1,
				0,
				child.glint ?? false
			);
		} else if (child.type === "item") {
			const storageName = child.storage ?? rootName;
			const offset = child.storageOffset || 0;
			const sellItem = Storage.get(player, storageName, offset + 0);
			if (!sellItem) {
				form.button(
					slot,
					{ translate: "shopkeeper.item.error" },
					{ rawtext: [{ translate: "shopkeeper.item.notfound" }, { text: "\n" }, { translate: "shopkeeper.delete.click" }] },
					"minecraft:barrier",
					1,
					0,
					false
				);
				continue;
			}
			const baseLore = getDisplayLore(sellItem, storageName, 0);
			const deleteLore = { rawtext: [...baseLore.rawtext] };
			if (deleteLore.rawtext.length > 0) {
				deleteLore.rawtext.push({ text: "\n" });
			}
			deleteLore.rawtext.push({ translate: "shopkeeper.delete.click" });
			form.button(
				slot,
				getItemDisplayName(sellItem),
				deleteLore,
				sellItem.typeId,
				sellItem.amount ?? 1,
				getDisplayDurability(sellItem),
				hasGlint(sellItem)
			);
		}
	}
	form.button(47, { translate: "shopkeeper.back" }, { rawtext: [{ translate: "shopkeeper.back.hint" }] }, "textures/ui/arrow_left", 1);
	mc.system.run(() => {
		form.show(player).then(res => {
			if (!isPlayerValid(player)) return;
			if (res.canceled) {
				mc.system.run(() => folderUi(player, rootName, parentLink));
				return;
			}
			const slot = res.selection;
			if (slot === 47) {
				mc.system.run(() => folderUi(player, rootName, parentLink));
				return;
			}
			const row = Math.floor(slot / 9);
			const col = slot % 9;
			if (row === 0 || row === 5 || col === 0 || col === 8) return;
			const index = (row - 1) * 7 + (col - 1);
			if (index < 0 || index >= children.length) return;
			const removed = children.splice(index, 1)[0];
			saveTradeRoot(rootName, root);
			sendTitle(player, "shopkeeper.deleted", [nameToPlain(removed.display_name ?? removed.namespace)]);
			if (parent.children && parent.children.length > 0) {
				mc.system.run(() => deleteNodeUI(player, rootName, parentLink));
			} else {
				mc.system.run(() => folderUi(player, rootName, parentLink));
			}
		});
	});  // close the system.run wrapper for form.show
}

function applyFolderPattern(form) {
	form.pattern(
		[
			"#########",
			"#_______#",
			"#_______#",
			"#_______#",
			"#_______#",
			"#########"
		],
		{
			"#": { texture: "textures/blocks/glass_black", itemName: "", stackAmount: 1 }
		},
		{
			"_": {
				texture: "textures/ui/color_plus",
				itemName: { translate: "shopkeeper.slot.empty" },
				itemDesc: { rawtext: [{ translate: "shopkeeper.slot.hint" }] },
				stackAmount: 1
			}
		}
	);
}

const TRADE_SUCCESS_RATE = 100;

function getStatusRaw(item, missing) {
	const required = item?.amount ?? 1;
	const nameObj = getItemDisplayName(item);
	const ok = (missing === 0);
	const out = { rawtext: [] };
	out.rawtext.push({ text: "\n" }, { translate: "shopkeeper.craft.need" }, { text: "§e" }, { text: `x${required}` }, { text: "§r " });
	if (typeof nameObj === "string") {
		out.rawtext.push({ text: nameObj });
	} else if (nameObj?.rawtext) {
		out.rawtext.push(...nameObj.rawtext);
	} else {
		out.rawtext.push({ text: item?.typeId ?? "" });
	}
	out.rawtext.push({ text: "§r |:" }, { translate: ok ? "shopkeeper.craft.enough" : "shopkeeper.craft.notenough" });
	return out;
}

/** Wrap plain display data → object quack như ItemStack cho UI functions (getLore, getComponent, ...) */
function _wrapDisplay(data) {
	if (!data || typeof data.getLore === "function") return data;
	return {
		typeId: data.typeId || "minecraft:air",
		amount: data.amount ?? 1,
		nameTag: data.nameTag ?? null,
		localizationKey: data.localizationKey ?? null,
		damage: data.damage ?? 0,
		maxDamage: data.maxDamage ?? (data.damage ? 999 : 0),
		enchantments: data.enchantments || [],
		lore: data.lore || [],
		getLore: function () { return this.lore; },
		setLore: function (arr) { this.lore = arr; },
		getComponent: function (id) {
			if (id === "minecraft:enchantable") {
				return this.enchantments.length > 0 ? { getEnchantments: () => this.enchantments.map(e => ({ type: { id: e.id }, level: e.level })) } : null;
			}
			if (id === "minecraft:durability") {
				return this.maxDamage > 0 ? { damage: this.damage || 0, maxDurability: this.maxDamage } : null;
			}
			if (id === "minecraft:bundle") {
				return null; // bundle không trong display data
			}
			return null;
		},
	};
}

function folderUi(player, name, link) {
	link = typeof link === "string" ? link : "";
	const root = loadTradeRoot(name);
	if (!root) return;
	const node = getNode(root, link);
	if (!node) return;

	if (node.type === "item") {
		const backLink = getParentLink(link);
		enhancedTradeUi(player, name, node, backLink);
		return;
	}

	// Strict separation: for "Vật phẩm" (item) shop root (even with 0 children after remove), 
	// always avoid folder/list UI. Redirect to craft or (for admin) to item selection.
	// This ensures item type never shows thư mục interface.
	if (link === "" && isItemShopRoot(root)) {
		const ch = (root.children || [])[0];
		if (ch && ch.type === "item") {
			enhancedTradeUi(player, name, ch, "");
			return;
		} else if (player.hasTag("admin")) {
			// Admin on empty item shop: show selection UI instead of empty folder list
			selectItemUi(player, name);
			return;
		}
		// Non-admin on empty: fall through to empty list (shouldn't normally happen due to interact logic)
	}

	let shopTitle = node.display_name ?? name;
	// Note: for pure "Vật phẩm" roots we redirect before reaching here (see isItemShopRoot guard above).
	// No need for special [Vật phẩm] prefix in this path.
	const form = new ChestFormData("54").title(shopTitle);
	applyFolderPattern(form);
	const children = node.children || [];
	// Cache Storage.getAll per storageName — tránh đọc entity 28 lần khi render 1 page
	const _storageCache = new Map();
	const _getStorage = (sn) => {
		if (!_storageCache.has(sn)) _storageCache.set(sn, Storage.getDisplayData(sn));
		return _storageCache.get(sn);
	};
	const _wrapCache = new Map();
	const _getWrapped = (sn, offset) => {
		const key = sn + "@" + offset;
		const cached = _wrapCache.get(key);
		if (cached !== undefined) return cached;
		const all = _getStorage(sn);
		const result = all[String(offset)] ? _wrapDisplay(all[String(offset)]) : null;
		_wrapCache.set(key, result);
		return result;
	};
	// Batch inventory scan — 1 lần cho toàn bộ page, thay vì 28 lần
	const playerInv = player.getComponent("minecraft:inventory").container;
	const _invMap = new Map();
	const _ingKey = new Map();
	const _getKey = (it) => {
		if (!it) return null;
		const n = normalizeItem(it);
		return JSON.stringify(n);
	};
	for (let s = 0; s < (playerInv.size ?? 36); s++) {
		const invItem = playerInv.getItem(s);
		if (!invItem) continue;
		const key = _getKey(invItem);
		_invMap.set(key, (_invMap.get(key) || 0) + (invItem.amount ?? 0));
	}
	for (let i = 0; i < children.length && i < 28; i++) {
		const row = Math.floor(i / 7) + 1;
		const col = (i % 7) + 1;
		const slot = row * 9 + col;
		const child = children[i];
		if (child.type === "category") {
			let loreArr = [];
			if (typeof child.sub_name === "string" && child.sub_name.length > 0) {
				loreArr = child.sub_name
					.split("\n")
					.map(v => v.trim())
					.filter(v => v.length > 0);
			}
			if (player.hasTag("admin")) {
				const nextLink = link.length > 0 ? link + "/" + child.namespace : child.namespace;
				const uiLine = `UI: /scriptevent namespace:${name} ${nextLink}`;
				const loreObj = { rawtext: [] };
				for (let li = 0; li < loreArr.length; li++) {
					loreObj.rawtext.push({ text: loreArr[li] });
					if (li < loreArr.length - 1) loreObj.rawtext.push({ text: "\n" });
				}
				if (loreArr.length > 0) loreObj.rawtext.push({ text: "\n" });
				loreObj.rawtext.push({ text: "§7" }, { text: uiLine });
				form.button(
					slot,
					child.display_name ?? child.namespace,
					loreObj,
					child.texture ?? "minecraft:chest",
					1,
					0,
					child.glint ?? false
				);
			} else {
				const loreObj = { rawtext: [] };
				for (let li = 0; li < loreArr.length; li++) {
					loreObj.rawtext.push({ text: loreArr[li] });
					if (li < loreArr.length - 1) loreObj.rawtext.push({ text: "\n" });
				}
				form.button(
					slot,
					child.display_name ?? child.namespace,
					loreObj,
					child.texture ?? "minecraft:chest",
					1,
					0,
					child.glint ?? false
				);
			}
			continue;
		}
		if (child.type === "item") {
			const storageName = child.storage ?? name;
			const offset = child.storageOffset || 0;
			const sellItem = _getWrapped(storageName, offset + 0);
			if (!sellItem) {
				if (player.hasTag("admin")) {
					// For admin, render a placeholder button; clicking it will trigger selection in enhancedTradeUi
					form.button(
						slot,
						{ translate: "shopkeeper.sellitem.missing" },
						{ rawtext: [{ translate: "shopkeeper.item.notfound" }, { text: "\n§c[Admin] Click to choose sell item" }] },
						"minecraft:barrier",
						1
					);
					continue;
				}
				continue;
			}
			const ingredients = [];
			for (let j = 1; j <= 9; j++) {
				ingredients.push(_getWrapped(storageName, offset + j));
			}
			const sellLoreObj = getDisplayLore(sellItem, storageName, offset + 0);
			// Dung _invMap da scan san (1 lan cho toan page thay vi 28 lan)
			const _localAvail = new Map(_invMap);
			for (let k = 0; k < 9; k++) {
				const mat = ingredients[k];
				if (!mat) continue;
				const key = _getKey(mat);
				const required = mat.amount ?? 1;
				const available = _localAvail.get(key) || 0;
				const missing = Math.max(0, required - available);
				_localAvail.set(key, Math.max(0, available - required));
				const status = getStatusRaw(mat, missing);
				sellLoreObj.rawtext.push(...status.rawtext);
			}
			if (player.hasTag("admin")) {
				const itemLink = link.length > 0 ? link + "/" + child.namespace : child.namespace;
				const uiLine = `UI: /scriptevent namespace:${name} ${itemLink}`;
				sellLoreObj.rawtext.push({ text: "\n" }, { text: "§7" }, { text: uiLine });
			}
			form.button(
				slot,
				getItemDisplayName(sellItem),
				sellLoreObj,
				sellItem.typeId,
				sellItem.amount ?? 1,
				getDisplayDurability(sellItem),
				hasGlint(sellItem)
			);
		}
	}
	if (link.length > 0) {
		form.button(
			47,
			{ translate: "shopkeeper.back" },
			{ rawtext: [{ translate: "shopkeeper.back.hint" }] },
			"textures/ui/arrow_left",
			1
		);
	}
	if (player.hasTag("admin")) {
		form.button(48, { translate: "shopkeeper.create.folder" }, { rawtext: [{ translate: "shopkeeper.create.folder.hint" }] }, "textures/ui/color_plus", 1);
		form.button(49, { translate: "shopkeeper.create.item" }, { rawtext: [{ translate: "shopkeeper.create.item.hint" }] }, "minecraft:chest", 1, 0, true);
		form.button(50, { translate: "shopkeeper.delete" }, { rawtext: [{ translate: "shopkeeper.delete.hint" }] }, "textures/ui/trash", 1);
		form.button(51, { translate: "shopkeeper.properties" }, { rawtext: [{ translate: "shopkeeper.properties.hint" }] }, "textures/ui/book_edit_default", 1);
	}
	mc.system.run(() => {
		form.show(player).then(res => {
			if (!isPlayerValid(player)) return;
			if (res.canceled) return;
			const slot = res.selection;
			if (slot === 47 && link.length > 0) {
				const parts = link.split("/");
				parts.pop();
				const parentLink = parts.join("/");
				folderUi(player, name, parentLink);
				return;
			}
			if (player.hasTag("admin")) {
				if (slot === 48) {
					createCategory(player, name, link);
					return;
				}
				if (slot === 49) {
					createNewTradeItem(player, name, link);
					return;
				}
				if (slot === 50) {
					deleteNodeUI(player, name, link);
					return;
				}
				if (slot === 51) {
					editFolderProperties(player, name, link);
					return;
				}
			}
			const row = Math.floor(slot / 9);
			const col = slot % 9;
			if (row < 1 || row > 4 || col < 1 || col > 7) return;
			const index = (row - 1) * 7 + (col - 1);
			const child = children[index];
			if (!child) return;
			if (child.type === "category") {
				const nextLink = link.length > 0 ? link + "/" + child.namespace : child.namespace;
				folderUi(player, name, nextLink);
				return;
			}
			if (child.type === "item") {
				enhancedTradeUi(player, name, child, link);
				return;
			}
		});
	});  // close mc.system.run for the form.show
}

function removeSellItemAsAdmin(player, rootName, tradeNode, link, sellItem, storageName) {
	if (!player.hasTag("admin")) return;

	const offset = tradeNode.storageOffset || 0;
	const playerInv = player.getComponent("minecraft:inventory").container;

	// Give the sell item back to admin's inventory
	const sellLeftover = playerInv.addItem(sellItem.clone());
	if (sellLeftover) {
		player.dimension.spawnItem(sellLeftover, player.location);
	}

	// Also return any ingredients (so deleting the shop entry returns all associated items)
	const allStored = Storage.getAll(player, storageName);
	for (let j = 1; j <= 9; j++) {
		const ing = allStored[offset + j];
		if (ing) {
			const ingLeftover = playerInv.addItem(ing.clone());
			if (ingLeftover) {
				player.dimension.spawnItem(ingLeftover, player.location);
			}
		}
	}

	// Remove this trade item from the shop tree
	const root = loadTradeRoot(rootName);
	if (root) {
		const parent = getNode(root, link);
		if (parent && parent.children) {
			const idx = parent.children.findIndex(c => c && c.namespace === tradeNode.namespace);
			if (idx !== -1) {
				parent.children.splice(idx, 1);
				saveTradeRoot(rootName, root);
			}
		}
	}

	// Clear the storage entity/container for this shop item (clean up data)
	for (let s = 0; s < 10; s++) {
		Storage.set(player, storageName, offset + s, undefined);
	}

	sendTitle(player, "shopkeeper.deleted", [
		(typeof sellItem.nameTag === "string" && sellItem.nameTag) ? sellItem.nameTag : (sellItem.typeId || "item")
	]);

	// For item-type (Vật phẩm) shops, after deleting the item, do not open folder UI to keep types separated.
	// For folder shops, open list as usual.
	const rootAfterDel = loadTradeRoot(rootName);
	const stillItemShop = isItemShopRoot(rootAfterDel);
	if (!stillItemShop) {
		folderUi(player, rootName, link);
	}
}

function enhancedTradeUi(player, rootName, tradeNode, link) {
	const storageName = tradeNode.storage ?? rootName;
	const offset = tradeNode.storageOffset || 0;
	const allItems = Storage.getAll(player, storageName);
	if (!allItems || !allItems[offset + 0]) {
		if (player.hasTag("admin")) {
			// For admin on item shop with no sell item set yet, show selection instead of error
			selectItemFromInventory(player, null, (invIndex) => {
				if (invIndex === null) {
					return;
				}
				const inv = player.getComponent("minecraft:inventory").container;
				const item = inv.getItem(invIndex);
				if (!item) {
					sendTitle(player, "shopkeeper.item.invalid");
					return;
				}
				Storage.set(player, storageName, offset + 0, item.clone());
				// update display name on the node
				const r = loadTradeRoot(rootName);
				if (r) {
					const ch = (r.children || []).find(c => c.namespace === tradeNode.namespace);
					if (ch) {
						ch.display_name = getItemDisplayName(item);
						saveTradeRoot(rootName, r);
					}
				}
				tradeNode.display_name = getItemDisplayName(item);
				// Delay to ensure Storage.set (which may have queued spawn/write) completes before re-entering enhancedTradeUi (which does getAll check).
				mc.system.run(() => {
					enhancedTradeUi(player, rootName, tradeNode, link);
				});
			});
			return;
		} else {
			sendTitle(player, "shopkeeper.sellitem.missing");
			return;
		}
	}
	const sellItem = allItems[offset + 0];
	const ingredients = [];
	for (let i = 1; i <= 9; i++) {
		ingredients.push(allItems[offset + i] ?? null);
	}
	const playerInv = player.getComponent("minecraft:inventory").container;
	const rate = Number(tradeNode.successRate ?? TRADE_SUCCESS_RATE);
	function getItemKeyForCompare(it) {
		const n = normalizeItem(it);
		return JSON.stringify(n);
	}
	const inventoryAvailable = {};
	for (let i = 0; i < (playerInv.size ?? 36); i++) {
		const it = playerInv.getItem(i);
		if (!it) continue;
		const key = getItemKeyForCompare(it);
		inventoryAvailable[key] = (inventoryAvailable[key] || 0) + (it.amount ?? 0);
	}
	const patternItems = {
		"x": { texture: "textures/blocks/glass_black", itemName: "", stackAmount: 1 },
		"i": {
			texture: sellItem.typeId,
			itemName: getItemDisplayName(sellItem),
			itemDesc: (() => {
				const base = getDisplayLore(sellItem, storageName, offset + 0);
				if (player.hasTag("admin")) {
					const desc = base.rawtext ? { rawtext: [...base.rawtext] } : { rawtext: [] };
					desc.rawtext.push({ text: "\n§c[Admin] Click để xóa item khỏi shop và trả về túi" });
					return desc;
				}
				return base;
			})(),
			stackAmount: sellItem.amount ?? 1,
			durability: getDisplayDurability(sellItem),
			enchanted: hasGlint(sellItem)
		},
		"z": {
			texture: "minecraft:crafting_table",
			itemName: { translate: "shopkeeper.craft" },
			itemDesc: { rawtext: [{ translate: "shopkeeper.craft.hint", with: [String(rate)] }] },
			stackAmount: 1,
			enchanted: true
		},
		"y": {
			texture: "minecraft:crafting_table",
			itemName: { translate: "shopkeeper.craft.multiple" },
			itemDesc: { rawtext: [{ translate: "shopkeeper.craft.multiple.hint", with: [String(rate)] }] },
			stackAmount: 64
		},
		"r": { texture: "textures/blocks/glass_brown", itemName: "", stackAmount: 1 },
		"q": { texture: "textures/items/chain", itemName: "", stackAmount: 1 },
		"_": { texture: "textures/blocks/iron_bars", itemName: "", stackAmount: 1 }
	};
	const craftSummary = [];
	const slotLetters = ['a', 'b', 'c', 'd', 'f', 'g', 'h', 'j', 'k'];
	for (let idx = 0; idx < 9; idx++) {
		const mat = ingredients[idx];
		const letter = slotLetters[idx];
		if (mat) {
			const key = getItemKeyForCompare(mat);
			const required = mat.amount ?? 1;
			const available = inventoryAvailable[key] || 0;
			const missing = Math.max(0, required - available);

			// Trức đi số lượng đã tính cho slot này để slot sau (nếu trùng item) phải tính phần còn lại
			inventoryAvailable[key] = Math.max(0, available - required);

			const enchantInfo = getEnchantmentInfo(mat);
			let lore = getDisplayLore(mat, storageName, offset + idx + 1);
			lore.rawtext.push({ text: "\n§l§e--------------------" });
			lore.rawtext.push({ text: "\n" }, { translate: "shopkeeper.craft.require" }, { text: "§l§6" + required });
			lore.rawtext.push({ text: "\n§l§e--------------------" });
			if (player.hasTag("admin")) {
				lore.rawtext.push({ text: "\n\n" }, { translate: "shopkeeper.ingredient.change.hint" });
			}
			// Short per-ingredient status indicator (the button itself represents the item)
			const ok = (missing === 0);
			lore.rawtext.push({ text: "\n" }, { translate: ok ? "shopkeeper.craft.enough" : "shopkeeper.craft.notenough" });
			// Full "Cần xN Name |: Đứ/Không đứ" lines go only to summary (shown on craft buttons)
			// so that the "phần item đứ và thiếu" presentation is consistent with folder list view.
			const status = getStatusRaw(mat, missing);
			craftSummary.push(...status.rawtext);
			patternItems[letter] = {
				texture: mat.typeId,
				itemName: getItemDisplayName(mat),
				itemDesc: lore,
				stackAmount: required,
				durability: getDisplayDurability(mat),
				enchanted: enchantInfo.hasEnchants
			};
		} else {
			if (player.hasTag("admin")) {
				patternItems[letter] = {
					texture: "textures/ui/color_plus",
					itemName: "",
					stackAmount: 1
				};
			} else {
				patternItems[letter] = {
					texture: "textures/blocks/glass_black",
					itemName: { translate: "shopkeeper.empty" },
					itemDesc: { rawtext: [{ translate: "shopkeeper.ingredient.set.hint" }] },
					stackAmount: 1
				};
			}
		}
	}
	const formPattern = [
		'rrr___rrr',
		'rzr_i_ryr',
		'rrr___rrr',
		'qqqqqqqqq',
		'abcdfghjk',
		'rr.pemrrr'
	];
	if (player.hasTag("admin")) {
		patternItems["p"] = {
			texture: "textures/ui/settings_glyph_color_2x",
			itemName: { translate: "shopkeeper.settings" },
			itemDesc: { rawtext: [{ translate: "shopkeeper.settings.hint" }] },
			stackAmount: 1
		};
		patternItems["e"] = {
			texture: "textures/ui/editIcon",
			itemName: { translate: "shopkeeper.sellitem.change" },
			itemDesc: { rawtext: [{ translate: "shopkeeper.sellitem.change.hint" }] },
			stackAmount: 1
		};
		patternItems["m"] = {
			texture: "textures/ui/cancel",
			itemName: { translate: "shopkeeper.ingredient.remove" },
			itemDesc: { rawtext: [{ translate: "shopkeeper.ingredient.remove.hint" }] },
			stackAmount: 1
		};
		patternItems["."] = {
			texture: "textures/ui/arrow_left",
			itemName: { translate: "shopkeeper.back" },
			itemDesc: { rawtext: [{ translate: "shopkeeper.back.hint" }] },
			stackAmount: 1
		};
	} else {
		formPattern[5] = 'rrrx1xrrr';
		patternItems["1"] = {
			texture: "textures/ui/arrow_left",
			itemName: { translate: "shopkeeper.back" },
			itemDesc: { rawtext: [{ translate: "shopkeeper.back.hint" }] },
			stackAmount: 1
		};
	}
	if (craftSummary.length > 0) {
		for (const btnKey of ["z", "y"]) {
			if (!patternItems[btnKey]) continue;
			const base = patternItems[btnKey].itemDesc || { rawtext: [] };
			const raw = { rawtext: [] };
			if (base.rawtext) raw.rawtext.push(...base.rawtext);
			else if (typeof base === "string") raw.rawtext.push({ text: base });
			raw.rawtext.push({ text: "\n" });
			raw.rawtext.push(...craftSummary);
			patternItems[btnKey].itemDesc = raw;
		}
	}

	let formSize = "large";
	if (sellItem && sellItem.typeId.includes("shulker_box") && storageName !== undefined) {
		formSize = "81";
		const cached = loadShulkerCache(storageName, offset + 0);
		const shulkerChars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0";
		let row1 = "", row2 = "", row3 = "";
		for (let i = 0; i < 27; i++) {
			const char = shulkerChars[i];
			if (i < 9) row1 += char;
			else if (i < 18) row2 += char;
			else row3 += char;

			if (cached && cached.items && cached.items[i]) {
				const cItem = cached.items[i];
				let itemName = cItem.typeId;
				if (cItem.nameTag && cItem.nameTag.trim() !== "") {
					itemName = cItem.nameTag;
				} else if (cItem.localizationKey) {
					itemName = { translate: cItem.localizationKey };
				}
				
				const itemRawtext = [];
				if (cItem.enchantments && cItem.enchantments.length > 0) {
					for (let j = 0; j < cItem.enchantments.length; j++) {
						const ench = cItem.enchantments[j];
						const enchName = ENCHANT_MAP[ench.id] || ench.id;
						const lvlName = ENCHANT_MAP[String(ench.level)] || String(ench.level);
						
						itemRawtext.push({ text: "§9" }, { translate: enchName }, { text: " " });
						if (ENCHANT_MAP[String(ench.level)]) {
							itemRawtext.push({ translate: lvlName });
						} else {
							itemRawtext.push({ text: lvlName });
						}
						
						if (j < cItem.enchantments.length - 1) {
							itemRawtext.push({ text: "\n" });
						}
					}
				}
				
				if (cItem.lore && cItem.lore.length > 0) {
					if (cItem.enchantments && cItem.enchantments.length > 0) {
						itemRawtext.push({ text: "\n" });
					}
					for (let j = 0; j < cItem.lore.length; j++) {
						itemRawtext.push({ text: `§7${cItem.lore[j]}` });
						if (j < cItem.lore.length - 1) {
							itemRawtext.push({ text: "\n" });
						}
					}
				}

				patternItems[char] = {
					texture: cItem.typeId,
					itemName: itemName,
					stackAmount: cItem.amount || 1,
					durability: cItem.damage != null ? cItem.damage : undefined
				};
				if (itemRawtext.length > 0) {
					patternItems[char].itemDesc = { rawtext: itemRawtext };
				}
				if (cItem.enchantments && cItem.enchantments.length > 0) {
					patternItems[char].enchanted = true;
				}
			} else {
				patternItems[char] = {
					texture: "textures/blocks/glass_black",
					itemName: { translate: "shopkeeper.empty" },
					stackAmount: 1
				};
			}
		}
		formPattern.push(row1, row2, row3);
	} else if (sellItem && sellItem.typeId.includes("bundle") && storageName !== undefined) {
		const bundleComp = sellItem.getComponent("minecraft:bundle");
		if (bundleComp) {
			const bundleItems = bundleComp.items;
			if (bundleItems && bundleItems.length > 0) {
				formSize = "81";
				const bundleChars = "lnostuvw23456789!@$%^&*()-=+";
				let row1 = "", row2 = "", row3 = "";
				const maxSlots = Math.min(27, bundleItems.length);
				for (let i = 0; i < 27; i++) {
					const char = bundleChars[i];
					if (i < 9) row1 += char;
					else if (i < 18) row2 += char;
					else row3 += char;
					if (i < maxSlots && bundleItems[i]) {
						const bItem = bundleItems[i];
						let itemName = bItem.typeId;
						if (bItem.nameTag && bItem.nameTag.trim() !== "") {
							itemName = bItem.nameTag;
						} else if (bItem.localizationKey) {
							itemName = { translate: bItem.localizationKey };
						}
						const itemRawtext = [];
						const enchComp = bItem.getComponent && bItem.getComponent("minecraft:enchantable");
						if (enchComp) {
							const enchList = enchComp.getEnchantments();
							if (enchList && enchList.length > 0) {
								for (let j = 0; j < enchList.length; j++) {
									const ench = enchList[j];
									const enchName = ENCHANT_MAP[ench.type.id] || ench.type.id;
									const lvlName = ENCHANT_MAP[String(ench.level)] || String(ench.level);
									itemRawtext.push({ text: "§9" }, { translate: enchName }, { text: " " });
									if (ENCHANT_MAP[String(ench.level)]) {
										itemRawtext.push({ translate: lvlName });
									} else {
										itemRawtext.push({ text: lvlName });
									}
									if (j < enchList.length - 1) {
										itemRawtext.push({ text: "\n" });
									}
								}
							}
						}
						const bLore = bItem.getLore && bItem.getLore();
						if (bLore && bLore.length > 0) {
							if (itemRawtext.length > 0) {
								itemRawtext.push({ text: "\n" });
							}
							for (let j = 0; j < bLore.length; j++) {
								itemRawtext.push({ text: "§7" + bLore[j] });
								if (j < bLore.length - 1) {
									itemRawtext.push({ text: "\n" });
								}
							}
						}
						patternItems[char] = {
							texture: bItem.typeId,
							itemName: itemName,
							stackAmount: bItem.amount || 1,
						};
						const durComp = bItem.getComponent && bItem.getComponent("minecraft:durability");
						if (durComp) {
							patternItems[char].durability = durComp.damage;
						}
						if (itemRawtext.length > 0) {
							patternItems[char].itemDesc = { rawtext: itemRawtext };
						}
						if (enchComp && enchComp.getEnchantments && enchComp.getEnchantments().length > 0) {
							patternItems[char].enchanted = true;
						}
					} else {
						patternItems[char] = {
							texture: "textures/blocks/glass_black",
							itemName: { translate: "shopkeeper.empty" },
							stackAmount: 1
						};
					}
				}
				formPattern.push(row1, row2, row3);
			}
		}
	}

	new ChestFormData(formSize)
		.title(getItemDisplayName(sellItem))
		.pattern(formPattern, patternItems)
		.show(player)
		.then(res => {
			if (res.canceled) return;
			const sel = res.selection;

			// Admin special: click the sell item preview (slot 13 in the pattern, row 1 col 4)
			// to delete this trade item from the shop and return the item (and ingredients) to inventory
			if (sel === 13 && player.hasTag("admin")) {
				removeSellItemAsAdmin(player, rootName, tradeNode, link, sellItem, storageName);
				return;
			}

			if (sel === 10) {
				craftOnce(player, storageName, sellItem, ingredients, playerInv, rootName, tradeNode, link);
				return;
			}
			if (sel === 16) {
				craftMultiple(player, storageName, sellItem, ingredients, playerInv, rootName, tradeNode, link);
				return;
			}
			if (sel === 47) {
				// For item-type (Vật phẩm) shops, back from craft should NOT open folder/list UI.
			// Only open folder for thư mục (folder) type shops to keep types separated.
				const root = loadTradeRoot(rootName);
				const isItemShop = isItemShopRoot(root);
				if (!isItemShop) {
					folderUi(player, rootName, link);
				}
				return;
			}
			if (player.hasTag("admin")) {
				if (sel === 48) {
					setting(player, tradeNode, rootName, link);
					return;
				}
				if (sel === 49) {
					changeSellItem(player, storageName, playerInv, rootName, tradeNode, link);
					return;
				}
				if (sel === 50) {
					removeIngredient(player, storageName, sellItem, playerInv, rootName, tradeNode, link);
					return;
				}
			}
			if (!player.hasTag("admin")) {
				if (sel === 49) {
					const root = loadTradeRoot(rootName);
					const isItemShop = isItemShopRoot(root);
					if (!isItemShop) {
						folderUi(player, rootName, link);
					}
					return;
				}
			}
			if (player.hasTag("admin")) {
				if (sel >= 36 && sel <= 44) {
					const storageSlot = (sel - 36) + 1;
					selectItemFromInventory(player, ingredients[storageSlot - 1], (invIndex) => {
						if (invIndex === null) {
							enhancedTradeUi(player, rootName, tradeNode, link);
							return;
						}
						const invItem = playerInv.getItem(invIndex);
						if (!invItem) {
							enhancedTradeUi(player, rootName, tradeNode, link);
							return;
						}
						Storage.set(player, storageName, offset + storageSlot, invItem);
						enhancedTradeUi(player, rootName, tradeNode, link);
					});
					return;
				}
			}
		});
}

function setting(player, tradeNode, rootName, link) {
	const current = Number(tradeNode.successRate ?? TRADE_SUCCESS_RATE);
	new ModalFormData()
		.title({ rawtext: [{ translate: "shopkeeper.settings.title" }] })
		.slider(
			{ rawtext: [{ translate: "shopkeeper.settings.successrate.label" }] },
			0,
			100,
			{ defaultValue: current }
		)
		.show(player)
		.then(res => {
			if (!isPlayerValid(player)) return;
			if (res.canceled) {
				enhancedTradeUi(player, rootName, tradeNode, link);
				return;
			}
			const value = Number(res.formValues[0]);
			if (isNaN(value)) {
				sendTitle(player, "shopkeeper.value.invalid");
				return;
			}
			tradeNode.successRate = value;
			const root = loadTradeRoot(rootName);
			if (!root) return;
		// BUG FIX: link trố đến folder cha, không phải item.
		// Phải tìm đúng item node theo namespace trong children của folder cha.
			const parentNode = getNode(root, link);
			if (!parentNode) return;
			const itemNode = (parentNode.children || []).find(c => c && c.namespace === tradeNode.namespace);
			if (!itemNode) return;
			itemNode.successRate = value;
			saveTradeRoot(rootName, root);
			sendTitle(player, "shopkeeper.success.rate.set", [String(value)]);
			enhancedTradeUi(player, rootName, tradeNode, link);
		});
}

function craftOnce(player, storageName, sellItem, ingredients, inventory, rootName, tradeNode, link) {
	const successRate = tradeNode.successRate ?? 100;
	if (!hasEnoughIngredients(inventory, ingredients)) {
		sendTitle(player, "shopkeeper.craft.missing.ingredients");
		return;
	}
	removeIngredients(inventory, ingredients);
	const roll = Math.random() * 100;
	const isSuccess = roll < successRate;
	if (isSuccess) {
		const result = sellItem.clone();
		const leftover = inventory.addItem(result);
		if (leftover) {
			player.dimension.spawnItem(leftover, player.location);
			sendTitle(player, "shopkeeper.craft.full.storage");
		} else {
			sendTitle(player, "shopkeeper.craft.success");
		}
		player.playSound("random.levelup", { volume: 0.5 });
	} else {
		sendTitle(player, "shopkeeper.craft.failure");
		player.playSound("random.break", { volume: 0.5 });
	}
	enhancedTradeUi(player, rootName, tradeNode, link);
}

function craftMultiple(player, storageName, sellItem, ingredients, inventory, rootName, tradeNode, link) {
	const successRate = tradeNode.successRate ?? 100;
	let maxByIngredients = Infinity;
	for (let mat of ingredients) {
		if (!mat) continue;
		let total = 0;
		for (let s = 0; s < inventory.size; s++) {
			const invItem = inventory.getItem(s);
			if (isSameItemDetailed(invItem, mat)) {
				total += invItem.amount;
			}
		}
		const possible = Math.floor(total / mat.amount);
		if (possible < maxByIngredients) maxByIngredients = possible;
	}
	if (maxByIngredients <= 0) {
		sendTitle(player, "shopkeeper.craft.missing.ingredients");
		return;
	}
	const maxByInventory = getMaxCraftableByInventory(sellItem, inventory);
	const maxPossible = Math.min(maxByIngredients, maxByInventory);
	if (maxPossible <= 0) {
		sendTitle(player, "shopkeeper.inventory.no.space");
		return;
	}
	new ModalFormData()
		.title({ translate: "shopkeeper.craft.multiple.title" })
		.textField({ translate: "shopkeeper.craft.amount.input.label", with: [String(maxPossible)] }, "", { defaultValue: "1" })
		.show(player)
		.then(res => {
			if (!isPlayerValid(player)) return;
			if (res.canceled) {
				enhancedTradeUi(player, rootName, tradeNode, link);
				return;
			}
			const amount = parseInt(res.formValues[0]);
			if (isNaN(amount) || amount <= 0 || amount > maxPossible) {
				sendTitle(player, "shopkeeper.craft.amount.invalid", [String(maxPossible)]);
				enhancedTradeUi(player, rootName, tradeNode, link);
				return;
			}

			// Safer incremental per-attempt loop:
			// - Only consume ingredients for the crafts we actually attempt
			// - Roll immediately after each removal (consistent with craftOnce)
			// - Stops early on desync / running out
			let successCount = 0;
			let attempted = 0;
			for (let i = 0; i < amount; i++) {
				if (!hasEnoughIngredients(inventory, ingredients)) {
					break;
				}
				removeIngredients(inventory, ingredients);
				attempted++;
				if (Math.random() * 100 < successRate) {
					successCount++;
				}
			}

			if (attempted === 0) {
				sendTitle(player, "shopkeeper.craft.missing.ingredients");
				enhancedTradeUi(player, rootName, tradeNode, link);
				return;
			}

			if (successCount > 0) {
				const result = sellItem.clone();
				result.amount = sellItem.amount * successCount;
				const leftover = inventory.addItem(result);
				if (leftover) {
					player.dimension.spawnItem(leftover, player.location);
				}
				sendTitle(player, "shopkeeper.craft.success.multiple", [String(successCount)]);
				player.playSound("random.levelup", { volume: 0.5 });
			} else {
				sendTitle(player, "shopkeeper.craft.all.failed");
				player.playSound("random.break", { volume: 0.5 });
			}
			enhancedTradeUi(player, rootName, tradeNode, link);
		});
}

function getMaxCraftableByInventory(item, inventory) {
	const maxStack = item.maxAmount || 64;
	const amountPerCraft = item.amount || 1;
	if (amountPerCraft <= 0) return 0;

	let emptySlots = 0;
	let partialRoom = 0;
	for (let i = 0; i < inventory.size; i++) {
		const invItem = inventory.getItem(i);
		if (!invItem) emptySlots++;
		else if (isSameItemDetailed(invItem, item) && invItem.amount < maxStack) {
			partialRoom += maxStack - invItem.amount;
		}
	}
	if (maxStack <= 1) {
		return Math.floor(emptySlots / amountPerCraft);
	}
	let maxCraft = 0;
	while (true) {
		const totalItems = (maxCraft + 1) * amountPerCraft;
		let remaining = totalItems;
		const usedPartial = Math.min(partialRoom, remaining);
		remaining -= usedPartial;
		const neededSlots = Math.ceil(remaining / maxStack) || 0;
		if (neededSlots <= emptySlots) maxCraft++;
		else break;
		if (maxCraft > 100000) break; // safety
	}
	return maxCraft;
}

function hasEnoughIngredients(inventory, ingredients) {
	const required = [];
	for (let mat of ingredients) {
		if (!mat) continue;
		let found = false;
		for (let r of required) {
			if (isSameItemDetailed(r.item, mat)) {
				r.amount += mat.amount;
				found = true;
				break;
			}
		}
		if (!found) {
			required.push({ item: mat, amount: mat.amount });
		}
	}
	for (let req of required) {
		let total = 0;
		for (let i = 0; i < inventory.size; i++) {
			const invItem = inventory.getItem(i);
			if (isSameItemDetailed(invItem, req.item)) {
				total += invItem.amount;
			}
		}
		if (total < req.amount) return false;
	}
	return true;
}

function removeIngredients(inventory, ingredients) {
	for (let mat of ingredients) {
		if (!mat) continue;
		let needed = mat.amount;
		for (let i = 0; i < inventory.size && needed > 0; i++) {
			const invItem = inventory.getItem(i);
			if (!isSameItemDetailed(invItem, mat)) continue;
			if (invItem.amount <= needed) {
				needed -= invItem.amount;
				inventory.setItem(i, undefined);
			} else {
				invItem.amount -= needed;
				inventory.setItem(i, invItem);
				needed = 0;
			}
		}
	}
}

function removeIngredient(player, storageName, sellItem, inventory, rootName, tradeNode, link) {
	const offset = tradeNode.storageOffset || 0;
	const all = Storage.getAll(player, storageName);
	const available = [];
	for (let i = 1; i <= 9; i++) if (all[offset + i]) available.push({ slot: i, item: all[offset + i] });
	if (available.length === 0) {
		sendTitle(player, "shopkeeper.ingredient.none");
		return;
	}
	const form = new ChestFormData("54").title({ translate: "shopkeeper.ingredient.select.title" });
	for (let i = 0; i < 54; i++) form.button(i, "", [], "textures/blocks/glass_black", 1);
	for (let i = 0; i < available.length; i++) {
		const { slot, item } = available[i];
		const loreObj = getDisplayLore(item, storageName, offset + slot);
		const descObj = { rawtext: [...(loreObj.rawtext || []), { text: "\n" }, { translate: "shopkeeper.delete.click" }] };
		form.button(i, getItemDisplayName(item), descObj, item.typeId, item.amount);
	}
	form.button(49, { translate: "shopkeeper.back" }, { rawtext: [{ translate: "shopkeeper.back.hint" }] }, "textures/ui/arrow_left", 1);
	form.show(player).then(res => {
		if (res.selection === 49) {
			enhancedTradeUi(player, rootName, tradeNode, link);
			return;
		}
		const idx = res.selection;
		if (idx >= 0 && idx < available.length) {
			const slot = available[idx].slot;
			Storage.set(player, storageName, offset + slot, undefined);
			sendTitle(player, "shopkeeper.ingredient.deleted");
			enhancedTradeUi(player, rootName, tradeNode, link);
		}
	});
}

function changeSellItem(player, storageName, inventory, rootName, tradeNode, link) {
	const offset = tradeNode.storageOffset || 0;
	selectItemFromInventory(player, null, (slot) => {
		if (slot === null || slot === undefined) {
			enhancedTradeUi(player, rootName, tradeNode, link);
			return;
		}
		const item = inventory.getItem(slot);
		if (!item) {
			sendTitle(player, "shopkeeper.slot.empty");
			enhancedTradeUi(player, rootName, tradeNode, link);
			return;
		}
		Storage.set(player, storageName, offset + 0, item.clone());
		sendTitle(player, "shopkeeper.sellitem.changed");
		enhancedTradeUi(player, rootName, tradeNode, link);
	});
}

mc.system.beforeEvents.startup.subscribe(init => {
	init.customCommandRegistry.registerCommand({
		name: "e:ecraft",
		description: "Ecraft",
		permissionLevel: mc.CommandPermissionLevel.Any,
	}, (ctx) => {
		const player = ctx.sourceEntity;
		if (player instanceof mc.Player) {
			mc.system.run(() => {
				if (!loadTradeRoot("ecraft")) {
					const root = {
						namespace: "root",
						display_name: "Ecraft",
						children: []
					};
					saveTradeRoot("ecraft", root);
				}
				folderUi(player, "ecraft", "");
			});
		}
	});

	init.customCommandRegistry.registerCommand({
		name: "e:manager",
		description: "Shop Manager - xem và quản lý tất cả shop đã tạo",
		permissionLevel: mc.CommandPermissionLevel.Any,
	}, (ctx) => {
		const player = ctx.sourceEntity;
		if (player instanceof mc.Player) {
			mc.system.run(() => {
				shopManagerUi(player);
			});
		}
	});

	init.customCommandRegistry.registerCommand({
		name: "e:migrate_entities",
		description: "Gộp các entity storage cũ để tối ưu 255 slot",
		permissionLevel: mc.CommandPermissionLevel.Admin,
	}, (ctx) => {
		const player = ctx.sourceEntity;
		if (player instanceof mc.Player) {
			mc.system.run(() => migrateEntitiesCommand(player));
		}
	});
});

function migrateEntitiesCommand(player) {
	player.sendMessage("§e[Shopkeeper] Đang tiến hành gộp entity (Migration)...");
	let totalMerged = 0;
	const shops = getAllShops();
	for (const shop of shops) {
		const rootName = shop.name;
		const root = shop.root;
		let updated = false;

		function migrateNode(node) {
			if (node.type === "item" && node.storage && node.storage.startsWith("trade_")) {
				const oldStorageName = node.storage;
				const offset = getFreeOffset(root);
				// copy items
				const oldItems = Storage.getAll(player, oldStorageName);
				let hasItem = false;
				for (let i = 0; i < 10; i++) {
					const it = oldItems[i];
					if (it) {
						Storage.set(player, rootName, offset + i, it.clone());
						hasItem = true;
					}
				}
				if (hasItem) {
					totalMerged++;
				}
				// update JSON
				node.storage = rootName;
				node.storageOffset = offset;
				updated = true;

				// Clear old entity
				for (let i = 0; i < 10; i++) {
					Storage.set(player, oldStorageName, i, undefined);
				}
				Storage.deleteFor(oldStorageName, player);
			}
			if (node.children) node.children.forEach(migrateNode);
		}

		(root.children || []).forEach(migrateNode);

		if (updated) {
			saveTradeRoot(rootName, root);
		}
	}
	player.sendMessage("§a[Shopkeeper] Hoàn tất gộp " + totalMerged + " entity lưu trứ cũ thành công!");
}

function getAllShops() {
	const ids = getCachedDpIds();
	const shops = [];
	for (const id of ids) {
		if (typeof id !== "string" || !id.startsWith("trade:")) continue;
		const name = id.substring(6);
		if (!name || name === "ecraft") continue;
		const root = loadTradeRoot(name);
		if (!root) continue;
		const children = root.children || [];
		let shopType = root.shop_type || "folder";
		if (!root.shop_type && children.length === 1 && children[0] && children[0].type === "item") {
			shopType = "item";
		}
		shops.push({
			name,
			displayName: root.display_name || name,
			shopType,
			childCount: children.length,
			root
		});
	}
	shops.sort((a, b) => (a.displayName || "").localeCompare(b.displayName || ""));
	return shops;
}

function deleteShop(player, shopName) {
	const root = loadTradeRoot(shopName);
	if (!root) {
		sendTitle(player, "shopkeeper.item.error");
		return;
	}

	// Thu thập tất cả storage name được dùng bởi shop này
	const storagesToClean = new Set();
	storagesToClean.add(shopName);
	function collectStorages(node) {
		if (!node) return;
		if (node.storage) storagesToClean.add(node.storage);
		if (node.type === "item" && !node.storage) {
			storagesToClean.add(shopName);
			if (node.namespace) storagesToClean.add(node.namespace);
		}
		if (Array.isArray(node.children)) {
			node.children.forEach(collectStorages);
		}
	}
	(root.children || []).forEach(collectStorages);

	// Xóa data JSON trước
	mc.world.setDynamicProperty("trade:" + shopName, undefined);
	sendTitle(player, "shopkeeper.deleted", [shopName]);

	// XÓA TẤT CẢ entity tương ưng (kế cả sub-item storage trong Thư mục)
	storagesToClean.forEach(sn => Storage.deleteFor(sn, player));

	// Dữn tag "shopkeeper:xxx" hoặc "shopkeeper:xxx:item/folder" trên NPC (nếu NPC vẫn còn tag, click sẽ bị orphan)
	try {
		const dimensions = ["overworld", "nether", "the_end"];
		const prefix = `shopkeeper:${shopName}`;
		for (const dimName of dimensions) {
			const dim = mc.world.getDimension(dimName);
			// Get all NPCs and filter (to support prefixed tags)
			const allNpcs = dim.getEntities({ type: "minecraft:npc" });
			for (const npc of allNpcs) {
				try {
					if (!npc || typeof npc.getTags !== "function") continue;
					const tags = npc.getTags();
					for (const t of tags) {
						if (t === prefix || t.startsWith(prefix + ":")) {
							npc.removeTag(t);
						}
					}
				} catch (e) { }
			}
		}
	} catch (e) { }

	player.sendMessage({
		rawtext: [
			{ text: "§a[Shopkeeper] §fĐã xóa shop §e${shopName}§f (cấu trúc + toàn bộ entity storage liên quan)." }
		]
	});

	// Refresh list
	mc.system.run(() => shopManagerUi(player));
}

function showShopActions(player, shop) {
	const isAdmin = !!player.hasTag && player.hasTag("admin");
	const form = new ActionFormData()
		.title({ text: `§l${shop.displayName}` })
		.body(`NameKey: ${shop.name}\nLoại: ${shop.shopType}\nSố mục con: ${shop.childCount}`);

	form.button({ text: "§aMở shop (giao diện người dùng)" });
	form.button({ text: "§bXem Storage (xem item thô của shop)" });
	if (isAdmin) {
		form.button({ text: "§c§lXÓA SHOP NÀY (vĩnh viễn)" });
	}
	form.button({ text: "§7Quay lại danh sách" });

	mc.system.run(() => {
		form.show(player).then(res => {
			if (res.canceled || res.selection === undefined) {
				mc.system.run(() => shopManagerUi(player));
				return;
			}
			const choice = res.selection;
			if (choice === 0) {
				// Open shop UI (respect item vs folder)
				mc.system.run(() => {
					const root = loadTradeRoot(shop.name);
					if (isItemShopRoot(root)) {
						const ch = (root.children || [])[0];
						if (ch) enhancedTradeUi(player, shop.name, ch, "");
						else folderUi(player, shop.name, "");
					} else {
						folderUi(player, shop.name, "");
					}
				});
			} else if (choice === 1) {
				openStoragePage(player, shop.name, 0, "");
			} else if (choice === 2 && isAdmin) {
				// Hard delete confirm
				const confirm = new ActionFormData()
					.title({ text: "§c§lXÁC NHẬN XÓA" })
					.body(`Bạn có CHẮC muốn XÓA VĨNH VIỄN shop:\n"${shop.displayName}" (${shop.name})\n\n- Xóa hết JSON data\n- Dọn sạch mọi storage entity liên quan\n- Hành động KHÔNG THỂ hoàn tác!`);
				confirm.button({ text: "§c§lXÓA NGAY" });
				confirm.button({ text: "Hủy" });
				mc.system.run(() => {
					confirm.show(player).then(cres => {
						if (cres.selection === 0) {
							deleteShop(player, shop.name);
						} else {
							mc.system.run(() => shopManagerUi(player));
						}
					});
				});
			} else {
				mc.system.run(() => shopManagerUi(player));
			}
		});
	});
}

function shopManagerUi(player) {
	const shops = getAllShops();
	const form = new ChestFormData("54")
		.title({ text: "§l§aShop Manager §7(/e:manager)" });

	applyFolderPattern(form);

	if (shops.length === 0) {
		form.button(22, { text: "§7Chưa có shop nào được tạo" }, { text: "§7Dùng stick + click NPC để tạo shop (Vật phẩm hoặc Thư mục)" }, "minecraft:barrier", 1);
	} else {
		for (let i = 0; i < shops.length && i < 28; i++) {
			const shop = shops[i];
			const row = Math.floor(i / 7) + 1;
			const col = (i % 7) + 1;
			const slot = row * 9 + col;

			const typeBadge = shop.shopType === "item" ? "§b[Vật phẩm]" : "§6[Thư mục]";
			const title = `${typeBadge} §f${shop.displayName}`;
			const lore = {
				rawtext: [
					{ text: `§7NameKey: §f${shop.name}\n` },
					{ text: `§7Loại: §f${shop.shopType}   §7Số con: §f${shop.childCount}\n` },
					{ text: player.hasTag("admin") ? "§e[Admin] Nhấn để xem tùy chọn" : "§7Nhấn để mở shop" }
				]
			};
			const texture = shop.shopType === "item" ? "minecraft:emerald" : "minecraft:chest";
			form.button(slot, { text: title }, lore, texture, 1, 0, false);
		}
	}

	form.button(47, { translate: "shopkeeper.back" }, { rawtext: [{ translate: "shopkeeper.back.hint" }] }, "textures/ui/arrow_left", 1);
	if (player.hasTag("admin")) {
		form.button(51, "§eDữn dẻ Storage", { rawtext: [{ text: "§7Gộp storage bị trùng và xóa rác\n§7(dùng khi có quá nhiều storage entity)" }] }, "minecraft:hopper", 1);
	}

	mc.system.run(() => {
		form.show(player).then(res => {
			if (!isPlayerValid(player)) return;
			if (res.canceled) return;
			const sel = res.selection;
			if (sel === 47) {
				return; // close
			}
			if (sel === 51 && player.hasTag("admin")) {
				const validShopKeys = Array.from(getAllActiveStorageNames());
				const removed = Storage.cleanupAndMerge(validShopKeys);
			player.sendMessage({ rawtext: [{ text: `§a[Shopkeeper] Đã dọn dẻ và gộp §e${removed}§a storage entity bị trùng hoặc rác.` }] });
				return;
			}
			// Reverse slot -> shop index
			let clickedIndex = -1;
			const r = Math.floor(sel / 9);
			const c = sel % 9;
			if (r >= 1 && r <= 4 && c >= 1 && c <= 7) {
				const idx = (r - 1) * 7 + (c - 1);
				if (idx >= 0 && idx < shops.length) clickedIndex = idx;
			}
			if (clickedIndex === -1) return;

			const shop = shops[clickedIndex];
			showShopActions(player, shop);
		});
	});
}

function openStoragePage(player, storageName, page, searchKey) {
	const all = Storage.getAll(player, storageName);
	const contentSlots = [];
	for (let row = 1; row <= 4; row++) {
		for (let col = 1; col <= 7; col++) {
			contentSlots.push(row * 9 + col);
		}
	}
	const pageSize = contentSlots.length;
	let filtered = [];
	for (let i = 0; i < all.length; i++) {
		const item = all[i];
		if (!item) continue;
		if (!searchKey || searchKey === "") {
			filtered.push({ item, slot: i });
			continue;
		}
		const name = (item.nameTag ?? "").toLowerCase();
		const type = item.typeId.toLowerCase();
		const keyLower = searchKey.toLowerCase();
		if (name.includes(keyLower) || type.includes(keyLower)) {
			filtered.push({ item, slot: i });
		}
	}
	const maxPage = Math.max(0, Math.floor((filtered.length - 1) / pageSize));
	if (page < 0) page = 0;
	if (page > maxPage) page = maxPage;
	const form = new ChestFormData("54")
		.title({ translate: "shopkeeper.storage.title", with: [String(page + 1)] });
	form.pattern(
		[
			"xxxxxxxxx",
			"x_______x",
			"x_______x",
			"x_______x",
			"x_______x",
			"xxxt.sxxx"
		],
		{
			"x": { texture: "textures/blocks/glass_black", itemName: "", stackAmount: 1 },
			"t": { texture: "minecraft:arrow", itemName: { translate: "shopkeeper.page.previous" }, stackAmount: 1 },
			"s": { texture: "minecraft:arrow", itemName: { translate: "shopkeeper.page.next" }, stackAmount: 1, enchanted: true },
			".": { texture: "minecraft:compass", itemName: { translate: "shopkeeper.search" }, itemDesc: searchKey ? { rawtext: [{ translate: "shopkeeper.search.key", with: [searchKey] }] } : { rawtext: [{ translate: "shopkeeper.search.hint" }] }, stackAmount: 1 }
		}
	);
	for (let i = 0; i < pageSize; i++) {
		const data = filtered[page * pageSize + i];
		if (!data) continue;
		const slotIndex = contentSlots[i];
		const item = data.item;
		const enchantInfo = getEnchantmentInfo(item);
		let lore = getDisplayLore(item, storageName, data.slot);
		form.button(
			slotIndex,
			getItemDisplayName(item),
			lore,
			item.typeId,
			item.amount ?? 1,
			getDisplayDurability(item),
			enchantInfo.hasEnchants
		);
	}
	mc.system.run(() => {
		form.show(player).then(res => {
			if (res.canceled) return;
			if (res.selection === undefined) return;
			const selected = res.selection;
			if (selected === 48) {
				openStoragePage(player, storageName, page - 1, searchKey);
				return;
			}
			if (selected === 50) {
				openStoragePage(player, storageName, page + 1, searchKey);
				return;
			}
			if (selected === 49) {
				const modal = new ModalFormData()
					.title({ translate: "shopkeeper.search.title" })
					.textField({ translate: "shopkeeper.search.input.label" }, "", { defaultValue: searchKey ?? "" });
				mc.system.run(() => {
					modal.show(player).then(r => {
						if (r.canceled) return;
						const newKey = r.formValues[0] ?? "";
						openStoragePage(player, storageName, 0, newKey);
					});
				});
				return;
			}
			const contentIndex = contentSlots.indexOf(selected);
			if (contentIndex === -1) return;
			const data = filtered[page * pageSize + contentIndex];
			if (!data) return;
			const item = Storage.get(player, storageName, data.slot);
			if (!item) return;
			const inv = player.getComponent("minecraft:inventory").container;
			const leftover = inv.addItem(item.clone());
			if (leftover) {
				sendTitle(player, "shopkeeper.inventory.full");
				return;
			}
			Storage.set(player, storageName, data.slot, undefined);
			// For item-type (Vật phẩm) shops, after taking item to inventory, reopen the craft UI instead of storage list
	// to keep separation from thư mục (folder) type.
			const rootCheck = loadTradeRoot(storageName);
			const isItemShopStorage = rootCheck && rootCheck.shop_type === "item";
			if (isItemShopStorage) {
				const ch = (rootCheck.children || []).find(c => c.storage === storageName || c.namespace === storageName);
				if (ch) {
					enhancedTradeUi(player, storageName, ch, "");
					return;
				}
			}
			openStoragePage(player, storageName, page, searchKey);
		});
	});  // close the system.run for restricted execution (form.show)
}

function selectItemFromInventory(player, previewItem, callback) {
	const form = new ChestFormData("54").title({ translate: "shopkeeper.inventory.select.title" });
	const preview = previewItem ? getDisplayLore(previewItem, undefined, undefined).rawtext : [];
	form.pattern(
		[
			"####_####",
			"+++++++++",
			"+++++++++",
			"+++++++++",
			"+++++++++",
			"####b####"
		],
		{
			"#": { texture: "textures/blocks/glass_gray", itemName: "", stackAmount: 1 },
			"_": {
				texture: previewItem?.typeId ?? "minecraft:barrier",
				itemName: previewItem ? getItemDisplayName(previewItem) : { translate: "shopkeeper.preview" },
				itemDesc: preview,
				stackAmount: previewItem?.amount ?? 0,
				durability: previewItem ? getDisplayDurability(previewItem) : 0,
				enchanted: previewItem ? hasGlint(previewItem) : false
			},
			"b": { texture: "minecraft:arrow", itemName: { translate: "shopkeeper.back" }, stackAmount: 1 }
		}
	);
	const inv = player.getComponent("minecraft:inventory").container;
	for (let i = 0; i < inv.size; i++) {
		const item = inv.getItem(i);
		if (!item) continue;
		const row = Math.floor(i / 9) + 1;
		const col = i % 9;
		const slot = row * 9 + col;
		if (slot >= 9 && slot <= 44) {
			const lore = getDisplayLore(item, undefined, undefined);
			form.button(
				slot,
				getItemDisplayName(item),
				lore,
				item.typeId,
				item.amount ?? 0,
				getDisplayDurability(item),
				hasGlint(item)
			);
		}
	}
	mc.system.run(() => {
		form.show(player).then(res => {
			if (res.canceled) return;
			if (res.selection === 49) {
				callback(null);
				return;
			}
			if (res.selection >= 9 && res.selection <= 44) {
				const invIndex = res.selection - 9;
				callback(invIndex);
			}
		});
	});
}

function editFolderProperties(player, rootName, link) {
	const root = loadTradeRoot(rootName);
	if (!root) return;
	const node = getNode(root, link);
	if (!node) return;
	const nameVal = node.display_name ?? "";
	const subVal = node.sub_name ?? "";
	const texVal = node.texture ?? "minecraft:chest";
	const glintVal = node.glint ?? false;
	new ModalFormData()
		.title({ translate: "shopkeeper.folder.properties.title" })
		.textField({ translate: "shopkeeper.folder.properties.name.label" }, "", { defaultValue: nameVal })
		.textField({ translate: "shopkeeper.folder.properties.subname.label" }, "", { defaultValue: subVal })
		.textField({ translate: "shopkeeper.folder.properties.texture.label" }, "", { defaultValue: texVal })
		.toggle({ translate: "shopkeeper.folder.properties.glint.label" }, { defaultValue: glintVal })
		.show(player)
		.then(res => {
			if (res.canceled) return;
			const newName = res.formValues?.[0] ?? "";
			const newSub = res.formValues?.[1] ?? "";
			const newTex = res.formValues?.[2] ?? "minecraft:chest";
			const newGl = !!res.formValues?.[3];
			node.display_name = newName.trim();
			node.sub_name = newSub.trim();
			node.texture = newTex.trim();
			node.glint = newGl;
			saveTradeRoot(rootName, root);
			sendTitle(player, "shopkeeper.folder.properties.updated");
			folderUi(player, rootName, link);
		});
}

mc.system.afterEvents.scriptEventReceive.subscribe(ev => {
	if (!ev.id.startsWith("namespace:")) return;
	const player = ev.sourceEntity;
	if (!player || player.typeId !== "minecraft:player") return;
	const name = ev.id.replace("namespace:", "");
	const link = ev.message ?? "";
	mc.system.run(() => {
		const root = loadTradeRoot(name);
		if (!root) return;
		const targetNode = getNode(root, link);
		if (targetNode && targetNode.type === "item") {
			const backLink = getParentLink(link);
			enhancedTradeUi(player, name, targetNode, backLink);
			return;
		}
		if (isItemShopRoot(root) && (link === "" || !link)) {
			const ch = (root.children || [])[0];
			enhancedTradeUi(player, name, ch, "");
		} else {
			folderUi(player, name, link);
		}
	});
});

/**
 * Lấy tập hợp tất cả storage name đang được sử dụng bởi các shop còn tồn tại.
 * Bao gồm: tên root shop + storage của các item con (kế cả sub-item trong Thư mục).
 * Dùng để bảo vệ entity của shop/item còn active, không bị dọn nhầm.
 */
function getAllActiveStorageNames() {
	const ids = getCachedDpIds();
	const active = new Set();
	for (const id of ids) {
		if (typeof id !== "string" || !id.startsWith("trade:")) continue;
		const name = id.substring(6);
		const root = loadTradeRoot(name);
		if (!root) continue;
		active.add(name);
		function walk(node) {
			if (!node) return;
			if (node.storage) active.add(node.storage);
			if (node.type === "item" && !node.storage) {
				active.add(name);
				if (node.namespace) active.add(node.namespace);
			}
			if (Array.isArray(node.children)) {
				node.children.forEach(walk);
			}
		}
		(root.children || []).forEach(walk);
	}
	return active;
}

/**
 * Garbage collector: chạy mỗi giây.
 * Quét tất cả storage entities.
 * Chỉ xóa entity nếu nameKey của nó KHÔNG còn được tham chiếu bởi BẤT KỸ shop/item nào còn tồn tại (dựa trên getAllActiveStorageNames).
 * Điều này đảm bảo: entity của shop còn tồn tại (kế cả item con bên trong Thư mục) sẽ KHÔNG bị xóa.
 */
function cleanupOrphanedStorageEntities() {
	const activeStorages = getAllActiveStorageNames();
	const validShopKeys = Array.from(activeStorages);

	const removed = Storage.cleanupAndMerge(validShopKeys);
	if (removed > 0) {
		console.warn(`[Shopkeeper] Tự động dọn dẻ và gộp ${removed} storage entity bị trùng/rác.`);
	}
}

// Chạy dọn dẻ mỗi 60 giây (1200 ticks) để gộp entity trùng và xóa rác
mc.system.runInterval(cleanupOrphanedStorageEntities, 1200);

// Chạy một lần sớm sau khi script load để dọn orphan ngay khi vào world
mc.system.runTimeout(cleanupOrphanedStorageEntities, 100);
