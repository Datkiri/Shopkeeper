/**
 * Build the VirtualContainer BETA .mcaddon from the shipped stable sources.
 *
 * Stable source / artifacts are never modified. This script:
 *   1. copies BP + RP into a temp dir
 *   2. injects virtualTradeUi.js into BP scripts
 *   3. patches BP main.js (import + init + scriptevent) with assertions
 *   4. bumps manifest versions + beta API dependencies
 *   5. zips the result into Shopkeeper-Beta-VirtualContainer-1.26.70.mcaddon
 *
 * Usage: node virtual-container-beta/build-beta.mjs
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const BP = "Shopkeeper Behavior Pack";
const RP = "Shopkeeper Resource Pack";
const OUT = path.join(ROOT, "Shopkeeper-Beta-VirtualContainer-1.26.70.mcaddon");

const SERVER_BETA = "2.13.0-beta.1.26.70-preview.24";
const UI_BETA = "2.5.0-beta.1.26.70-preview.24";

const work = fs.mkdtempSync(path.join(os.tmpdir(), "sk-vc-beta-"));
const wBP = path.join(work, BP), wRP = path.join(work, RP);
fs.cpSync(path.join(ROOT, BP), wBP, { recursive: true });
fs.cpSync(path.join(ROOT, RP), wRP, { recursive: true });

// 1. inject module
fs.copyFileSync(
  path.join(ROOT, "virtual-container-beta", "virtualTradeUi.js"),
  path.join(wBP, "scripts", "virtualTradeUi.js"),
);

// 2. patch main.js
const mainPath = path.join(wBP, "scripts", "main.js");
let main = fs.readFileSync(mainPath, "utf8");

const importAnchor = 'import * as mc from "@minecraft/server";';
if (!main.includes(importAnchor)) throw new Error("main.js import anchor not found");
if (main.includes("virtualTradeUi.js")) throw new Error("main.js already patched (idempotency guard)");
main = main.replace(importAnchor,
  importAnchor + '\nimport { initVirtualTradeUi, openVirtualTradeUi, virtualTradeUiStats } from "./virtualTradeUi.js";',
);

// Init right after the stores are created (all deps defined above, enhancedTradeUi is hoisted).
const storeAnchor = 'const policyStore = createPolicyStore(mc.world, tradeStore);';
if (!main.includes(storeAnchor)) throw new Error("store anchor not found");
main = main.replace(storeAnchor, storeAnchor + `
// BETA VirtualContainer UI: pure display layer; no-op on stable API worlds.
const vcUiReady = initVirtualTradeUi({
  loadRoot: loadTradeRoot,
  getNode,
  getSellItem: (player, rootName, node) => {
    if (!node || node.type !== "item") return null;
    const storageName = node.storage ?? rootName;
    const items = storageReadForUi(player, storageName);
    return items?.[node.storageOffset || 0] ?? null;
  },
  openTrade: enhancedTradeUi,
  log,
});`);

// Scriptevent to open the grid (beta-only command namespace).
const evAnchor = 'mc.system.afterEvents.scriptEventReceive.subscribe(ev => {\n\tif (!ev.id.startsWith("namespace:")) return;';
if (!main.includes(evAnchor)) throw new Error("scriptevent anchor not found");
main = main.replace(evAnchor, `mc.system.afterEvents.scriptEventReceive.subscribe(ev => {
	if (ev.id !== "shopkeeperbeta:vc") return;
	const player = ev.sourceEntity;
	if (!player || player.typeId !== "minecraft:player") return;
	const parts = (ev.message ?? "").trim().split(/\\s+/).filter(Boolean);
	const shopName = parts[0] || "";
	const link = parts.slice(1).join("/");
	mc.system.run(() => {
		if (!shopName) { player.sendMessage("§c[Shopkeeper Beta] Dùng: /scriptevent shopkeeperbeta:vc <shop> [link]"); return; }
		openVirtualTradeUi(player, shopName, link);
	});
});

mc.system.afterEvents.scriptEventReceive.subscribe(ev => {
	if (ev.id !== "shopkeeperbeta:vcstats") return;
	const player = ev.sourceEntity;
	if (!player || player.typeId !== "minecraft:player" || !isAdminNow(player)) return;
	mc.system.run(() => player.sendMessage("§7[Shopkeeper Beta] " + JSON.stringify(virtualTradeUiStats())));
});

` + evAnchor);
fs.writeFileSync(mainPath, main);

// 3. manifests — bump engine + beta dependencies.
const bpManifestPath = path.join(wBP, "manifest.json");
const bpMan = JSON.parse(fs.readFileSync(bpManifestPath, "utf8"));
bpMan.header.version = [1, 4, 0];
bpMan.header.min_engine_version = [1, 26, 70];
bpMan.header.name = "§l§aShopkeeper MCPE §e[BETA VirtualContainer]";
bpMan.header.description = "§l§b©Datkiri001 §7— beta UI thử nghiệm (1.26.70 preview + Beta APIs)";
for (const m of bpMan.modules) m.version = [1, 4, 0];
bpMan.dependencies = bpMan.dependencies.map(d => {
  if (d.module_name === "@minecraft/server") return { ...d, version: SERVER_BETA };
  if (d.module_name === "@minecraft/server-ui") return { ...d, version: UI_BETA };
  return d;
});
fs.writeFileSync(bpManifestPath, JSON.stringify(bpMan, null, "\t") + "\n");

const rpManifestPath = path.join(wRP, "manifest.json");
const rpMan = JSON.parse(fs.readFileSync(rpManifestPath, "utf8"));
rpMan.header.version = [1, 6, 0];
rpMan.header.min_engine_version = [1, 26, 70];
rpMan.header.name = "§l§aShopkeeper MCPE §e[BETA]";
for (const m of rpMan.modules) m.version = [1, 6, 0];
rpMan.dependencies = rpMan.dependencies.map(d => ({ ...d, version: [1, 4, 0] }));
fs.writeFileSync(rpManifestPath, JSON.stringify(rpMan, null, "\t") + "\n");

// 4. zip
fs.rmSync(OUT, { force: true });
execFileSync("zip", ["-r", "-q", OUT, BP, RP, "-x", "*.DS_Store", "*/node_modules/*"], { cwd: work });

const stat = fs.statSync(OUT);
console.log(`Built: ${path.basename(OUT)} (${stat.size} bytes)`);
console.log(`Temp dir: ${work}`);
