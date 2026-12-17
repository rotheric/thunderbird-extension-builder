#!/usr/bin/env node
// npm run package: scan build/ for test-sentinel credentials (AC-SEC-1), zip build/ into a
// staged file, lint it (check-xpi, check-notices, check-bundle), and only then rename it to
// dist/<name>-<version>.xpi. On any failure no XPI is left in dist/.
//   node scripts/package.mjs [--root <project dir>]   (default: this repository)
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { buildMetaDir } from "./lib/build-meta.mjs";
import { clearDist, findSentinelFiles, promoteXpi, readXpiEntries, stageXpi } from "./lib/xpi.mjs";

const args = process.argv.slice(2);
const rootIdx = args.indexOf("--root");
const root = resolve(rootIdx >= 0 ? args[rootIdx + 1] : join(dirname(fileURLToPath(import.meta.url)), ".."));
const scripts = join(dirname(fileURLToPath(import.meta.url)));
const buildDir = join(root, "build");
const distDir = join(root, "dist");
// Before any preflight that can fail: a failed run must not leave the previous run's XPI behind.
clearDist(distDir);
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const metaDir = buildMetaDir(root);

const leaked = findSentinelFiles(buildDir);
if (leaked.length) {
  console.error(`package: SENTINEL_CREDENTIAL in build/: ${leaked.join(", ")}`);
  process.exit(1);
}

const staged = stageXpi({ buildDir, distDir, pkg });
// check-notices validates the copies that ship: build/'s and the one inside the staged XPI.
const shipped = mkdtempSync(join(tmpdir(), "tbas-shipped-notices-"));
const xpiNotices = readXpiEntries(readFileSync(staged.stagedPath)).get("THIRD-PARTY-NOTICES.txt");
if (xpiNotices) writeFileSync(join(shipped, "THIRD-PARTY-NOTICES.txt"), xpiNotices);
const packagesFile = join(metaDir, "bundled-packages.json");
const checks = [
  ["check-deps.mjs", ["--root", root]],
  ["check-xpi.mjs", [staged.stagedPath, "--compat", join(root, "docs/compatibility.md"), "--chunk-map", join(metaDir, "chunk-modules.json"), "--root", root]],
  ["check-notices.mjs", ["--packages", packagesFile, "--notices", join(buildDir, "THIRD-PARTY-NOTICES.txt")]],
  ["check-notices.mjs", ["--packages", packagesFile, "--notices", join(shipped, "THIRD-PARTY-NOTICES.txt")]],
  ["check-bundle.mjs", [buildDir, "--modules", join(metaDir, "bundle-modules.json")]],
];
for (const [script, scriptArgs] of checks) {
  const r = spawnSync(process.execPath, [join(scripts, script), ...scriptArgs], { stdio: "inherit" });
  if (r.status !== 0) {
    rmSync(staged.stagedPath, { force: true });
    rmSync(shipped, { recursive: true, force: true });
    console.error(`package: ${script} failed; no XPI written`);
    process.exit(r.status ?? 1);
  }
}
rmSync(shipped, { recursive: true, force: true });
console.log(`package: wrote ${promoteXpi(staged)}`);
