import * as mc from "@minecraft/server";

const TEMP_Y = -60;
const RANGE = 2000;
const PREFIX = "shk_job_";
const CACHE_PREFIX = "shk_data_";
const CHUNK_SIZE = 30000;

function getSafeHighPos(player) {
    const dim = player.dimension;
    let y = 319;
    if (dim.id === "minecraft:nether") y = 127;
    if (dim.id === "minecraft:the_end") y = 255;
    
    const dx = Math.floor(Math.random() * 10) - 5;
    const dz = Math.floor(Math.random() * 10) - 5;
    
    return {
        x: Math.floor(player.location.x) + dx,
        y: y - 2, // -2 to ensure room for dispenser and shulker above it
        z: Math.floor(player.location.z) + dz
    };
}

function makeId() {
    return Math.floor(Math.random() * 99999999).toString();
}

export function saveShulkerCache(storageName, slot, data) {
    const keyPrefix = `${CACHE_PREFIX}${storageName}_${slot}_`;
    const str = JSON.stringify(data);
    let chunkIndex = 0;
    
    // Xóa cache cũ trước
    deleteShulkerCache(storageName, slot);

    for (let i = 0; i < str.length; i += CHUNK_SIZE) {
        const chunk = str.slice(i, i + CHUNK_SIZE);
        mc.world.setDynamicProperty(keyPrefix + chunkIndex, chunk);
        chunkIndex++;
    }
}

export function loadShulkerCache(storageName, slot) {
    const keyPrefix = `${CACHE_PREFIX}${storageName}_${slot}_`;
    let str = "";
    let chunkIndex = 0;
    
    while (true) {
        const chunk = mc.world.getDynamicProperty(keyPrefix + chunkIndex);
        if (typeof chunk === "string") {
            str += chunk;
            chunkIndex++;
        } else {
            break;
        }
    }
    
    if (str.length === 0) return null;
    try {
        return JSON.parse(str);
    } catch (e) {
        return null;
    }
}

export function deleteShulkerCache(storageName, slot) {
    const keyPrefix = `${CACHE_PREFIX}${storageName}_${slot}_`;
    let chunkIndex = 0;
    while (true) {
        const chunk = mc.world.getDynamicProperty(keyPrefix + chunkIndex);
        if (typeof chunk === "string") {
            mc.world.setDynamicProperty(keyPrefix + chunkIndex, undefined);
            chunkIndex++;
        } else {
            break;
        }
    }
}

export function deleteAllForStorage(storageName) {
	// BUG FIX: MAX_SLOTS = 255 là per-box, tối đa 10 box → cần quét tới 255*10 = 2550
	const MAX_TOTAL_SLOTS = 255 * 10;
	for (let i = 0; i < MAX_TOTAL_SLOTS; i++) {
		// Kiểm tra nhanh chunk 0 để tránh vòng lặp thừa
		const first = mc.world.getDynamicProperty(`${CACHE_PREFIX}${storageName}_${i}_0`);
		if (first !== undefined) {
			deleteShulkerCache(storageName, i);
		}
	}
}

// Bundle support — đọc trực tiếp từ component, không cần cache
export function getBundleContents(item) {
    const contents = [];
    const bundleComponent = item.getComponent("minecraft:bundle");
    if (bundleComponent) {
        const items = bundleComponent.items;
        for (let i = 0; i < items.length; i++) {
            const bItem = items[i];
            if (!bItem) continue;

            // Lấy thông tin enchantments
            let enchantments = [];
            const enchantComp = bItem.getComponent("minecraft:enchantable");
            if (enchantComp) {
                const ench = enchantComp.getEnchantments() || [];
                enchantments = ench.map(e => ({
                    id: e.type.id,
                    level: e.level
                }));
            }

            contents.push({
                typeId: bItem.typeId,
                nameTag: bItem.nameTag ?? null,
                localizationKey: bItem.localizationKey ?? null,
                amount: bItem.amount,
                lore: bItem.getLore ? bItem.getLore() ?? [] : [],
                enchantments: enchantments
            });
        }
    }
    return contents;
}


// ========== DEPRECATED: Bundle cache functions ==========
// Bundle đọc trực tiếp từ component nên không cần cache nữa.
// Giữ lại để không crash nếu addon khác gọi, nhưng không dùng.
export function saveBundleCache() {}
export function loadBundleCache() { return null; }
export function deleteBundleCache() {}
// ========== END DEPRECATED ==========

export function readShulker(item, player, storageName, slot) {
    if (!item || !item.typeId.includes("shulker_box")) return;

    const dim = player.dimension;
    const id = makeId();
    
    // Đánh dấu là đang tải
    saveShulkerCache(storageName, slot, { loading: true });

    mc.system.run(() => {
        const pos = getSafeHighPos(player);
        const dispenserPos = pos;
        const redstonePos = { x: pos.x + 1, y: pos.y, z: pos.z };
        const shulkerPos = { x: pos.x, y: pos.y + 1, z: pos.z };

        try {
            // Đặt dispenser hướng lên trên
            dim.runCommand(`setblock ${pos.x} ${pos.y} ${pos.z} dispenser ["facing_direction"=1]`);
            const dispenser = dim.getBlock(pos);
            const inv = dispenser?.getComponent("minecraft:inventory");

            if (!inv?.container) {
                saveShulkerCache(storageName, slot, { items: [] });
                return;
            }

            inv.container.setItem(0, item.clone());
            dim.runCommand(`setblock ${redstonePos.x} ${redstonePos.y} ${redstonePos.z} redstone_block`);

            mc.system.runTimeout(() => {
                    try {
                        const results = [];
                        const shulker = dim.getBlock(shulkerPos);
                        const inv2 = shulker?.getComponent("minecraft:inventory");

                if (inv2?.container) {
                    const container = inv2.container;
                    for (let i = 0; i < container.size; i++) {
                        const it = container.getItem(i);
                        if (!it) continue;

                        // Lấy thông tin enchantments
                        let enchantments = [];
                        const enchantComp = it.getComponent("minecraft:enchantable");
                        if (enchantComp) {
                            const ench = enchantComp.getEnchantments() || [];
                            enchantments = ench.map(e => ({
                                id: e.type.id,
                                level: e.level
                            }));
                        }

                        results.push({
                            typeId: it.typeId,
                            nameTag: it.nameTag ?? null,
                            localizationKey: it.localizationKey ?? null,
                            amount: it.amount,
                            lore: it.getLore ? it.getLore() ?? [] : [],
                            enchantments: enchantments
                        });
                    }
                }

                        // Xóa block
                        try { dim.runCommand(`setblock ${dispenserPos.x} ${dispenserPos.y} ${dispenserPos.z} air`); } catch(_) {}
                        try { dim.runCommand(`setblock ${redstonePos.x} ${redstonePos.y} ${redstonePos.z} air`); } catch(_) {}
                        try { dim.runCommand(`setblock ${shulkerPos.x} ${shulkerPos.y} ${shulkerPos.z} air`); } catch(_) {}

                        // Lưu kết quả
                        saveShulkerCache(storageName, slot, { items: results });
                    } catch(e) {
                        console.warn("[Shopkeeper] Error reading shulker: " + e);
                        try { dim.runCommand(`setblock ${dispenserPos.x} ${dispenserPos.y} ${dispenserPos.z} air`); } catch(_) {}
                        try { dim.runCommand(`setblock ${redstonePos.x} ${redstonePos.y} ${redstonePos.z} air`); } catch(_) {}
                        try { dim.runCommand(`setblock ${shulkerPos.x} ${shulkerPos.y} ${shulkerPos.z} air`); } catch(_) {}
                        saveShulkerCache(storageName, slot, { items: [] });
                    }
            }, 10);
        } catch (e) {
            console.warn("[Shopkeeper] Error setting up dispenser: " + e);
            try { dim.runCommand(`setblock ${pos.x} ${pos.y} ${pos.z} air`); } catch(_) {}
            try { dim.runCommand(`setblock ${pos.x + 1} ${pos.y} ${pos.z} air`); } catch(_) {}
            try { dim.runCommand(`setblock ${pos.x} ${pos.y + 1} ${pos.z} air`); } catch(_) {}
            saveShulkerCache(storageName, slot, { items: [] });
        }
    });
}
