/**
 * Generate virtualChestFormLang.js from the shipped Resource Pack language
 * files. VirtualContainer ItemStacks only accept plain strings for nameTag /
 * lore, so { translate: ... } fragments from the Chest UI screens must be
 * resolved server-side with a bundled table.
 *
 * Usage:
 *   node virtual-container-beta/gen-lang.mjs
 *   -> writes virtual-container-beta/virtualChestFormLang.js
 *
 * build-beta.mjs calls buildLangSource() directly and writes the generated
 * module into the temp pack, so the .mcaddon always reflects the current
 * texts/*.lang files.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Parse a Bedrock .lang file ("key=value", lines starting with # ignored). */
export function parseLangFile(text) {
  const out = {};
  const lines = String(text ?? "").replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (!key) continue;
    out[key] = value;
  }
  return out;
}

/** Build the JS module source for both bundled locales. */
export function buildLangSource(rpDir) {
  const texts = path.join(rpDir, "texts");
  const viPath = path.join(texts, "vi_VN.lang");
  const enPath = path.join(texts, "en_US.lang");
  const vi = parseLangFile(fs.readFileSync(viPath, "utf8"));
  const en = parseLangFile(fs.readFileSync(enPath, "utf8"));
  return [
    "// AUTO-GENERATED from Shopkeeper Resource Pack/texts/{vi_VN,en_US}.lang",
    "// by virtual-container-beta/gen-lang.mjs — do not edit by hand.",
    `export const LANG_VI = ${JSON.stringify(vi)};`,
    `export const LANG_EN = ${JSON.stringify(en)};`,
    "",
  ].join("\n");
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(here, "..");
  const rpDir = path.join(root, "Shopkeeper Resource Pack");
  const outPath = path.join(here, "virtualChestFormLang.js");
  const source = buildLangSource(rpDir);
  fs.writeFileSync(outPath, source);
  const viCount = (source.match(/LANG_VI = /) ? Object.keys(JSON.parse(source.split("LANG_VI = ")[1].split(";\n")[0])).length : 0);
  console.log(`Generated ${path.relative(root, outPath)} (${source.length} bytes, ${viCount} keys)`);
}
