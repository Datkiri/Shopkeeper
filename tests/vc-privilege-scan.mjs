/**
 * Static privilege scanner for the VirtualContainer beta UI.
 *
 * The @minecraft/server 2.13.0-beta API tags create/open/close/setItem with
 * `@privilege no-restricted-execution`. Calling them from an event callback
 * (restricted execution mode) throws permission/read-only errors. The fix is
 * to route every such call through deferVc() -> system.run(). This scanner
 * fails the build if any mutating call appears OUTSIDE a deferVc callback, or
 * if an error is swallowed by a bare `catch (_) {}`.
 *
 * Usage: node tests/vc-privilege-scan.mjs   (exit 1 on violation)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
function dirname(p) { return path.dirname(p); }
const target = path.join(here, "..", "virtual-container-beta", "virtualTradeUi.js");
const src = fs.readFileSync(target, "utf8");
const lines = src.split("\n");

const MUTATORS = [
  { re: /\bmgr\.create\s*\(/, label: "manager.create" },
  { re: /\.open\s*\(/, label: ".open" },
  { re: /\.close\s*\(/, label: ".close" },
  { re: /\.setItem\s*\(/, label: ".setItem" },
  { re: /\.addItem\s*\(/, label: ".addItem" },
  { re: /\.clearAll\s*\(/, label: ".clearAll" },
];

// Strip block comments and line comments so comment prose doesn't trigger.
function stripComments(code) {
  return code.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
             .replace(/\/\/[^\n]*/g, "");
}
const clean = stripComments(src);
const cleanLines = clean.split("\n");

let violations = [];
let checked = 0;

for (let i = 0; i < cleanLines.length; i++) {
  const line = cleanLines[i];
  for (const m of MUTATORS) {
    if (!m.re.test(line)) continue;
    checked++;
    // Walk backwards to the nearest enclosing function/deferVc boundary.
    // A mutator is safe only if the nearest enclosing call is deferVc(...).
    // Determine by brace depth: find the innermost `deferVc(` opened before
    // this line that hasn't closed yet.
    let depth = 0;
    let inDefer = false;
    const stack = [];
    // Build a token stack over the whole clean source up to this line.
    const upto = cleanLines.slice(0, i + 1).join("\n");
    for (let j = 0; j < upto.length; j++) {
      const ch = upto[j];
      if (ch === "{") { stack.push("{"); }
      else if (ch === "}") { stack.pop(); }
    }
    // Two safe cases:
    //  (1) `deferVc(` appears earlier on the SAME line (inline arrow callback).
    //  (2) `deferVc(` opened on an earlier line and a `{` is still open.
    const sameLineIdx = line.indexOf("deferVc(");
    const col = line.search(m.re);
    if (sameLineIdx !== -1 && sameLineIdx < col) {
      inDefer = true;
    } else {
      const before = cleanLines.slice(0, i).join("\n");
      const idx = before.lastIndexOf("deferVc(");
      if (idx !== -1) {
        const afterDefer = before.slice(idx);
        let d = 0;
        for (const ch of afterDefer) {
          if (ch === "{") d++;
          else if (ch === "}") d--;
        }
        if (d > 0) inDefer = true;
      }
    }
    if (!inDefer) {
      violations.push(`L${i + 1}: ${m.label} outside deferVc -> ${lines[i].trim()}`);
    }
  }
}

// Check that no bare `catch (_) {}` or empty catch swallows a failure in the
// mutating path. The module uses `catch (_) {}` only for read/format helpers;
// flag if one appears inside deferVc blocks (would hide a failed write).
// Approximate: any catch whose body has no `log(` within 3 lines and is inside
// a deferVc scope is suspicious (informational warning, not a hard failure).
const warnings = [];
for (let i = 0; i < cleanLines.length; i++) {
  if (/catch\s*\(\s*_\s*\)\s*\{\s*\}/.test(cleanLines[i])) {
    const ctx = cleanLines.slice(Math.max(0, i - 8), i + 1).join("\n");
    if (/deferVc\(/.test(ctx)) warnings.push(`L${i + 1}: empty catch inside deferVc scope`);
  }
}

// Any mutator line followed within 2 lines by an empty catch is a silent
// swallow: the write can fail (read-only/permission) and nobody is told.
for (let i = 0; i < cleanLines.length; i++) {
  const hasMutator = MUTATORS.some(m => m.re.test(cleanLines[i]));
  if (!hasMutator) continue;
  const window = cleanLines.slice(i, i + 3).join("\n");
  if (/catch\s*\(\s*_\s*\)\s*\{\s*\}/.test(window)) {
    violations.push(`L${i + 1}: mutator followed by empty catch (silent swallow) -> ${lines[i].trim()}`);
  }
}

if (violations.length) {
  console.error("VC PRIVILEGE SCAN FAILED — mutating calls outside deferVc():");
  for (const v of violations) console.error("  " + v);
  process.exit(1);
}
console.log(`VC PRIVILEGE SCAN OK — ${checked} mutating call sites all inside deferVc().`);
if (warnings.length) {
  console.warn("Warnings (empty catch near deferVc):");
  for (const w of warnings) console.warn("  " + w);
}
