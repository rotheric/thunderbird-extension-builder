#!/usr/bin/env node
// check:notices — every package that reached the bundle must have an entry (package,
// version, license identifier and license text) in THIRD-PARTY-NOTICES.txt. Run after `npm run build`.
//   node scripts/check-notices.mjs [--packages <json>] [--notices <txt>]
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildMetaDir, noticesFile as defaultNoticesFile } from "./lib/build-meta.mjs";
import { findLicenseProblems, findMissingNotices } from "./lib/notices.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function main(argv, env = process.env) {
  const opt = (name, fallback) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : fallback;
  };
  const packagesFile = opt("--packages", join(buildMetaDir(REPO_ROOT, env), "bundled-packages.json"));
  const noticesFile = opt("--notices", defaultNoticesFile(REPO_ROOT, env));
  for (const f of [packagesFile, noticesFile]) {
    if (!existsSync(f)) {
      console.error(`check-notices: ${f} not found (run npm run build first)`);
      return 2;
    }
  }
  const packages = JSON.parse(readFileSync(packagesFile, "utf8"));
  const notices = readFileSync(noticesFile, "utf8");
  const missing = findMissingNotices(packages, notices);
  for (const p of missing) console.error(`check-notices: NOTICE_MISSING: ${p.name}@${p.version} (${p.license}) has no entry`);
  const unlicensed = findLicenseProblems(packages, notices);
  for (const p of unlicensed) console.error(`check-notices: ${p.code}: ${p.name}@${p.version}: ${p.reason}`);
  if (missing.length || unlicensed.length) return 1;
  console.log("check-notices: OK");
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
