import { world, system, ItemTypes, BlockTypes } from "@minecraft/server";
import { log } from "../logger.js";

export const inventory_enabled = true;

export let custom_content = {};
export let number_of_custom_items = 0;
export let custom_content_keys = new Set();

function detectCustomContent() {
	const content = {};

	try {
		if (ItemTypes?.getAll) {
			for (const type of ItemTypes.getAll()) {
				if (type?.id && !type.id.startsWith("minecraft:")) {
					content[type.id] = {
						texture: type.id,
						type: "item"
					};
				}
			}
		}

		if (BlockTypes?.getAll) {
			for (const type of BlockTypes.getAll()) {
				if (type?.id && !type.id.startsWith("minecraft:")) {
					content[type.id] = {
						texture: type.id,
						type: "block"
					};
				}
			}
		}
	} catch (e) {
		log.err("flow", e, { action: "detectCustomContent" });
	}

	return content;
}

const refreshCustomContent = () => {
	custom_content = detectCustomContent();
	number_of_custom_items =
		Object.values(custom_content).filter(v => v.type === "item").length;
	custom_content_keys =
		new Set(Object.keys(custom_content));
};
if (world.afterEvents.worldLoad?.subscribe) world.afterEvents.worldLoad.subscribe(refreshCustomContent);
else system.run(refreshCustomContent);

export const CHEST_UI_SIZES = new Map([
	["single", ["§c§h§e§s§t§2§7§r", 27]],
	["small", ["§c§h§e§s§t§2§7§r", 27]],
	["double", ["§c§h§e§s§t§5§4§r", 54]],
	["large", ["§c§h§e§s§t§5§4§r", 54]],
	["1", ["§c§h§e§s§t§0§1§r", 1]],
	["5", ["§c§h§e§s§t§0§5§r", 5]],
	["9", ["§c§h§e§s§t§0§9§r", 9]],
	["18", ["§c§h§e§s§t§1§8§r", 18]],
	["27", ["§c§h§e§s§t§2§7§r", 27]],
	["36", ["§c§h§e§s§t§3§6§r", 36]],
	["45", ["§c§h§e§s§t§4§5§r", 45]],
	["54", ["§c§h§e§s§t§5§4§r", 54]],
	["81", ["§8§1§c§h§e§s§t", 81]],
	[1, ["§c§h§e§s§t§0§1§r", 1]],
	[5, ["§c§h§e§s§t§0§5§r", 5]],
	[9, ["§c§h§e§s§t§0§9§r", 9]],
	[18, ["§c§h§e§s§t§1§8§r", 18]],
	[27, ["§c§h§e§s§t§2§7§r", 27]],
	[36, ["§c§h§e§s§t§3§6§r", 36]],
	[45, ["§c§h§e§s§t§4§5§r", 45]],
	[54, ["§c§h§e§s§t§5§4§r", 54]],
	[81, ["§8§1§c§h§e§s§t", 81]]
]);
