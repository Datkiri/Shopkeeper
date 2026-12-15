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

/** Build the JS module source for every shipped locale (texts/*.lang). */
export function buildLangSource(rpDir) {
  const texts = path.join(rpDir, "texts");
  const files = fs.readdirSync(texts).filter(f => f.toLowerCase().endsWith(".lang")).sort();
  const byLocale = {};
  for (const file of files) {
    const code = file.slice(0, -".lang".length);
    byLocale[code] = parseLangFile(fs.readFileSync(path.join(texts, file), "utf8"));
  }
  return [
    "// AUTO-GENERATED from Shopkeeper Resource Pack/texts/*.lang",
    "// by virtual-container-beta/gen-lang.mjs — do not edit by hand.",
    `export const LANG_BY_LOCALE = ${JSON.stringify(byLocale)};`,
    'export const LANG_VI = LANG_BY_LOCALE["vi_VN"] || {};',
    'export const LANG_EN = LANG_BY_LOCALE["en_US"] || {};',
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
  const viCount = Object.keys(JSON.parse(source.split("export const LANG_BY_LOCALE = ")[1].split(";\n")[0])).length;
  console.log(`Generated ${path.relative(root, outPath)} (${source.length} bytes, ${viCount} locales)`);
}
