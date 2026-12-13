// Run every *.test.mjs in this folder through the ESM loader.
// Usage: node tests/run-all.mjs   (from repo root)
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readdirSync } from "node:fs";

const here = dirname(fileURLToPath(import.meta.url));
const loader = join(here, "loader.mjs");
const tests = readdirSync(here).filter(f => f.endsWith(".test.mjs")).sort();

let failed = 0;
for (const t of tests) {
  console.log(`\n########## ${t} ##########`);
  const r = spawnSync(process.execPath, [
    "--no-warnings", "--experimental-loader", loader, join(here, t),
  ], { stdio: "inherit" });
  if (r.status !== 0) failed++;
}
console.log(`\n==== test files: ${tests.length}, failed: ${failed} ====`);
process.exit(failed ? 1 : 0);
