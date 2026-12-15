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
import zlib from "node:zlib";
import { buildLangSource } from "./gen-lang.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const BP = "Shopkeeper Behavior Pack";
const RP = "Shopkeeper Resource Pack";
const OUT = path.join(ROOT, "Shopkeeper-Beta-VirtualContainer-1.26.70.mcaddon");

// manifest.json phải dùng TÊN PHIÊN BẢN MODULE mà Bedrock hiểu, không phải
// tên gói npm. Đã đo trên BDS 1.26.70.3 (release) VÀ 1.26.70.24 (preview):
//   available = 0.1.0 | 1.19.0 | 2.12.0 | 2.13.0-beta | 3.0.0-alpha
// Chuỗi "2.13.0-beta.1.26.70-preview.24" bị từ chối ở CẢ HAI bản → pack
// không bao giờ load được. Giữ comment ở đây cho biết bản preview nguồn.
// Nguồn npm: @minecraft/server 2.13.0-beta.1.26.70-preview.24
//            @minecraft/server-ui 2.5.0-beta.1.26.70-preview.24
const SERVER_BETA = "2.13.0-beta";
const UI_BETA = "2.5.0-beta";

const work = fs.mkdtempSync(path.join(os.tmpdir(), "sk-vc-beta-"));
const wBP = path.join(work, BP), wRP = path.join(work, RP);
fs.cpSync(path.join(ROOT, BP), wBP, { recursive: true });
fs.cpSync(path.join(ROOT, RP), wRP, { recursive: true });

// 1. inject modules
fs.copyFileSync(
  path.join(ROOT, "virtual-container-beta", "virtualTradeUi.js"),
  path.join(wBP, "scripts", "virtualTradeUi.js"),
);
fs.copyFileSync(
  path.join(ROOT, "virtual-container-beta", "virtualChestForm.js"),
  path.join(wBP, "scripts", "virtualChestForm.js"),
);
// ActionFormData / ModalFormData wrappers: wait for the virtual screen to close
// before showing so Chest UI -> ActionForm transitions never hit
// ContainerScreenOpen / PreviousScreenClosing.
fs.copyFileSync(
  path.join(ROOT, "virtual-container-beta", "virtualForms.js"),
  path.join(wBP, "scripts", "virtualForms.js"),
);
// Bundle vi/en texts from the CURRENT RP .lang files so {translate} fragments
// render inside VirtualContainer ItemStacks (nameTag/lore are plain strings).
fs.writeFileSync(
  path.join(wBP, "scripts", "virtualChestFormLang.js"),
  buildLangSource(wRP),
);

// 1b. redirect ChestFormData imports to the VirtualContainer-backed class.
//     Extension screens live in scripts/extensions/, main.js in scripts/.
function patchFile(absPath, patches, guard) {
  const raw = fs.readFileSync(absPath, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  let text = eol === "\r\n" ? raw.split("\r\n").join("\n") : raw;
  if (guard && text.includes(guard)) throw new Error(`${path.basename(absPath)} already patched (idempotency guard)`);
  for (const [anchor, replacement] of patches) {
    if (!text.includes(anchor)) throw new Error(`${path.basename(absPath)} anchor not found: ${anchor.slice(0, 60)}`);
    text = text.replace(anchor, replacement);
  }
  fs.writeFileSync(absPath, eol === "\r\n" ? text.replace(/\n/g, "\r\n") : text);
  return text;
}

const extDir = path.join(wBP, "scripts", "extensions");
patchFile(path.join(extDir, "folderSetUi.js"), [[
  'import { ChestFormData } from "./forms";',
  'import { ChestFormData } from "../virtualChestForm.js";',
], [
  'import { ActionFormData, ModalFormData } from "@minecraft/server-ui";',
  'import { ActionFormData, ModalFormData } from "../virtualForms.js";',
]], "virtualChestForm.js");
patchFile(path.join(extDir, "mailboxUi.js"), [[
  'import { ChestFormData } from "./forms.js";',
  'import { ChestFormData } from "../virtualChestForm.js";',
], [
  'import { ActionFormData } from "@minecraft/server-ui";',
  'import { ActionFormData } from "../virtualForms.js";',
]], "virtualChestForm.js");
patchFile(path.join(extDir, "policyAdminUi.js"), [[
  'import { ChestFormData } from "./forms.js";',
  'import { ChestFormData } from "../virtualChestForm.js";',
], [
  'import { ActionFormData, ModalFormData } from "@minecraft/server-ui";',
  'import { ActionFormData, ModalFormData } from "../virtualForms.js";',
]], "virtualChestForm.js");
patchFile(path.join(extDir, "forms.js"), [[
  "import { ActionFormData } from '@minecraft/server-ui';",
  "import { ActionFormData } from '../virtualForms.js';",
]], "virtualForms.js");

// 1c. lock the beta build to Chest UI: /e:ui and the settings toggle stay
//     harmless instead of switching back to ActionForm (which would hide the
//     VirtualContainer grid behind an ActionForm again).
{
  const uiModePath = path.join(extDir, "uiMode.js");
  let uiMode = fs.readFileSync(uiModePath, "utf8");
  const eol = uiMode.includes("\r\n") ? "\r\n" : "\n";
  if (eol === "\r\n") uiMode = uiMode.split("\r\n").join("\n");
  if (uiMode.includes("BETA VirtualContainer")) throw new Error("uiMode.js already patched (idempotency guard)");

  const getAnchor = "export function getUiMode(worldRef) {";
  if (!uiMode.includes(getAnchor)) throw new Error("uiMode.js getUiMode anchor not found");
  uiMode = uiMode.replace(getAnchor, getAnchor + "\n\t// BETA VirtualContainer: luôn dùng Chest UI (container ảo).\n\treturn UI_MODE_CHEST;");

  const setAnchor = '\tconst normalized = typeof mode === "string" ? mode.trim().toLowerCase() : "";';
  if (!uiMode.includes(setAnchor)) throw new Error("uiMode.js setUiMode anchor not found");
  uiMode = uiMode.replace(setAnchor,
    '\t// BETA VirtualContainer: khoá Chest UI, không cho đổi sang ActionForm.\n'
    + '\treturn { ok: false, mode: UI_MODE_CHEST, message: { rawtext: [{ translate: "shopkeeper.prefix" }, { text: " " }, { translate: "shopkeeper.beta.ui.locked" }] } };\n'
    + setAnchor);

  const afAnchor = `export function isActionFormMode(worldRef) {
\treturn getUiMode(worldRef) === UI_MODE_ACTIONFORM;
}`;
  if (!uiMode.includes(afAnchor)) throw new Error("uiMode.js isActionFormMode anchor not found");
  uiMode = uiMode.replace(afAnchor, `export function isActionFormMode(worldRef) {
\t// BETA VirtualContainer: Chest UI (container ảo) luôn bật.
\treturn false;
}`);

  fs.writeFileSync(uiModePath, eol === "\r\n" ? uiMode.replace(/\n/g, "\r\n") : uiMode);
}

// 2. patch main.js
// Worktree này checkout bằng core.autocrlf=true nên main.js là CRLF, trong khi
// các anchor bên dưới viết bằng "\n". Chuẩn hoá về LF để patch rồi trả lại đúng
// EOL gốc khi ghi — trước đây script chỉ chạy được với source LF (git archive).
const mainPath = path.join(wBP, "scripts", "main.js");
const rawMain = fs.readFileSync(mainPath, "utf8");
const mainEol = rawMain.includes("\r\n") ? "\r\n" : "\n";
let main = mainEol === "\r\n" ? rawMain.split("\r\n").join("\n") : rawMain;

const importAnchor = 'import * as mc from "@minecraft/server";';
if (!main.includes(importAnchor)) throw new Error("main.js import anchor not found");
if (main.includes("virtualTradeUi.js")) throw new Error("main.js already patched (idempotency guard)");
main = main.replace(importAnchor,
  importAnchor + '\nimport { initVirtualTradeUi, openVirtualTradeUi, virtualTradeUiStats } from "./virtualTradeUi.js";'
  + '\nimport { ChestFormData, initVirtualChestForm, virtualChestFormStats } from "./virtualChestForm.js";',
);
// Drop the stable ChestFormData import (now imported from ./virtualChestForm.js).
const formsImport = 'import { ChestFormData } from "./extensions/forms";';
if (!main.includes(formsImport)) throw new Error("main.js ChestFormData import anchor not found");
main = main.replace(formsImport, "// ChestFormData -> ./virtualChestForm.js (BETA VirtualContainer)");
// Route ActionFormData / ModalFormData through the VirtualContainer-aware wrappers.
const uiImport = 'import { ActionFormData, ModalFormData } from "@minecraft/server-ui";';
if (!main.includes(uiImport)) throw new Error("main.js server-ui import anchor not found");
main = main.replace(uiImport, 'import { ActionFormData, ModalFormData } from "./virtualForms.js";');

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
});
// BETA VirtualContainer ChestFormData: mọi màn Chest UI render qua container ảo.
// Early-execution safe (wiring queued vào system.run), không đọc mc.world ở đây.
const vcFormReady = initVirtualChestForm({ log });`);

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
		if (!shopName) { player.sendMessage({ rawtext: [{ translate: "shopkeeper.beta.vc.usage" }] }); return; }
		openVirtualTradeUi(player, shopName, link);
	});
});

mc.system.afterEvents.scriptEventReceive.subscribe(ev => {
	if (ev.id !== "shopkeeperbeta:vcstats") return;
	const player = ev.sourceEntity;
	if (!player || player.typeId !== "minecraft:player" || !isAdminNow(player)) return;
	mc.system.run(() => player.sendMessage({ rawtext: [{ translate: "shopkeeper.beta.prefix" }, { text: " " + JSON.stringify({ trade: virtualTradeUiStats(), form: virtualChestFormStats() }) }] }));
});

` + evAnchor);
fs.writeFileSync(mainPath, mainEol === "\r\n" ? main.replace(/\n/g, "\r\n") : main);

// 3. manifests — bump engine + beta dependencies.
const bpManifestPath = path.join(wBP, "manifest.json");
const bpMan = JSON.parse(fs.readFileSync(bpManifestPath, "utf8"));
bpMan.header.version = [1, 5, 0];
bpMan.header.min_engine_version = [1, 26, 70];
bpMan.header.name = "§l§aShopkeeper MCPE §e[BETA VirtualContainer]";
bpMan.header.description = "§l§b©Datkiri001 §7— beta UI thử nghiệm (1.26.70 preview + Beta APIs)";
for (const m of bpMan.modules) m.version = [1, 5, 0];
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
rpMan.dependencies = rpMan.dependencies.map(d => ({ ...d, version: [1, 5, 0] }));
fs.writeFileSync(rpManifestPath, JSON.stringify(rpMan, null, "\t") + "\n");

// 4. zip — tự ghi ZIP bằng zlib thay vì gọi binary `zip`, để build chạy được
// cả trên Windows không cài Info-ZIP (trước đây script chết ở bước này).
// Gọi ở CUỐI file vì writer dùng const CRC_TABLE (không hoist như function).

/* ------------------------------------------------------------------ */
/* ZIP writer tối giản (deflate, fallback store)                        */
/* ------------------------------------------------------------------ */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** Liệt kê entry theo thứ tự tên ổn định (giống `zip -r`). */
function collectEntries(rootDir, dirs, keep) {
  const out = [];
  const walk = (abs, rel) => {
    const entries = fs.readdirSync(abs, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const childAbs = path.join(abs, entry.name);
      const childRel = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!keep(`${childRel}/`)) continue;
        out.push({ name: `${childRel}/`, dir: true });
        walk(childAbs, childRel);
      } else if (entry.isFile() && keep(childRel)) {
        out.push({ name: childRel, dir: false, abs: childAbs });
      }
    }
  };
  for (const dir of dirs) {
    out.push({ name: `${dir}/`, dir: true });
    walk(path.join(rootDir, dir), dir);
  }
  return out;
}

function writeZip(outPath, rootDir, dirs, keep) {
  const local = [];
  const central = [];
  let offset = 0;
  let count = 0;
  for (const item of collectEntries(rootDir, dirs, keep)) {
    const nameBuf = Buffer.from(item.name, "utf8");
    const data = item.dir ? Buffer.alloc(0) : fs.readFileSync(item.abs);
    const deflated = item.dir ? data : zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = !item.dir && deflated.length < data.length;
    const payload = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;
    const crc = item.dir ? 0 : crc32(data);

    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);       // version needed
    header.writeUInt16LE(0, 6);        // flags
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(0, 10);       // mod time
    header.writeUInt16LE(0x21, 12);    // mod date = 1980-01-01
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(payload.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(0, 28);       // extra len
    local.push(header, nameBuf, payload);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);           // version made by
    cd.writeUInt16LE(20, 6);           // version needed
    cd.writeUInt16LE(0, 8);            // flags
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);           // mod time
    cd.writeUInt16LE(0x21, 14);        // mod date
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);           // extra len
    cd.writeUInt16LE(0, 32);           // comment len
    cd.writeUInt16LE(0, 34);           // disk start
    cd.writeUInt16LE(0, 36);           // internal attrs
    cd.writeUInt32LE(0, 38);           // external attrs
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);

    offset += header.length + nameBuf.length + payload.length;
    count++;
  }

  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  fs.writeFileSync(outPath, Buffer.concat([...local, cdBuf, eocd]));
}

/* ------------------------------------------------------------------ */
/* 4. zip                                                              */
/* ------------------------------------------------------------------ */
fs.rmSync(OUT, { force: true });
writeZip(OUT, work, [BP, RP], name => !name.endsWith(".DS_Store") && !name.includes("node_modules/"));

const stat = fs.statSync(OUT);
console.log(`Built: ${path.basename(OUT)} (${stat.size} bytes)`);
console.log(`Temp dir: ${work}`);

