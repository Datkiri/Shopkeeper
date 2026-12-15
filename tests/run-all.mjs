// Run every *.test.mjs in this folder through the ESM loader.
// Usage: node tests/run-all.mjs   (from repo root)
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { readdirSync } from "node:fs";

const here = dirname(fileURLToPath(import.meta.url));
// Windows: `--experimental-loader` needs a file:// URL and a bare `D:\...`
// entry is parsed as a URL scheme, so the test path goes through as a
// forward-slash path.
const asArg = p => p.replace(/\\/g, "/");
const stableLoader = join(here, "loader.mjs");
const betaLoader = join(here, "loader-beta.mjs");
const tests = readdirSync(here).filter(f => f.endsWith(".test.mjs")).sort();

// Static privilege scan: mutating VirtualContainer calls must be deferred
// out of restricted-execution mode (no-restricted-execution API tag).
console.log("\n########## vc-privilege-scan ##########");
const scan = spawnSync(process.execPath, [join(here, "vc-privilege-scan.mjs")], { stdio: "inherit" });
if (scan.status !== 0) {
  console.error("VC privilege scan failed — aborting test suite.");
  process.exit(1);
}

let failed = 0;
for (const t of tests) {
  console.log(`\n########## ${t} ##########`);
  // *.beta.test.mjs use the VirtualContainer beta mock; the rest use stable.
  const loader = pathToFileURL(t.includes(".beta.test.mjs") ? betaLoader : stableLoader).href;
  const r = spawnSync(process.execPath, [
    "--no-warnings", "--experimental-loader", loader, asArg(join(here, t)),
  ], { stdio: "inherit" });
  if (r.status !== 0) failed++;
}
console.log(`\n==== test files: ${tests.length}, failed: ${failed} ====`);
process.exit(failed ? 1 : 0);
