// Deterministic XPI (zip) writing and reading. Two runs over the same file set must
// produce byte-identical output, whatever the input key order, host time zone or clock.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { unzipSync, zipSync } from "fflate";

// 1980-01-01 is the zip epoch. Built from local components so fflate's local-time
// getters yield the same DOS fields in every time zone.
const FIXED_MTIME = new Date(1980, 0, 1, 0, 0, 0);
const UNIX_OS = 3;
const REGULAR_FILE_0644 = ((0o100644 << 16) >>> 0);

const bytewise = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** @param {Record<string, Uint8Array | string>} files path -> content */
export function createXpiBytes(files) {
  const enc = new TextEncoder();
  const sorted = {};
  for (const path of Object.keys(files).sort(bytewise)) {
    const content = files[path];
    sorted[path] = [
      typeof content === "string" ? enc.encode(content) : content,
      { level: 9, mtime: FIXED_MTIME, os: UNIX_OS, attrs: REGULAR_FILE_0644 },
    ];
  }
  return zipSync(sorted);
}

/** @param {Uint8Array} bytes @returns {Map<string, Uint8Array>} */
export function readXpiEntries(bytes) {
  const out = new Map();
  for (const [path, data] of Object.entries(unzipSync(bytes))) out.set(path, data);
  return out;
}

/** All files under dir as POSIX-relative path -> bytes. */
export function readDirFiles(dir) {
  const files = {};
  const walk = (abs, rel) => {
    for (const name of readdirSync(abs)) {
      const absChild = join(abs, name);
      const relChild = rel ? posix.join(rel, name) : name;
      if (statSync(absChild).isDirectory()) walk(absChild, relChild);
      else files[relChild] = readFileSync(absChild);
    }
  };
  walk(dir, "");
  return files;
}

/** Remove every XPI and staging file in distDir (a stale artifact must never outlive a failed run). */
export function clearDist(distDir) {
  if (!existsSync(distDir)) return;
  for (const f of readdirSync(distDir)) if (f.endsWith(".xpi") || f.endsWith(".xpi.tmp")) rmSync(join(distDir, f), { force: true });
}

/**
 * Zip buildDir into a staging file next to the final name (distDir/.<name>-<version>.xpi.tmp)
 * after removing every stale XPI, so a failed check never leaves an XPI in distDir.
 * Promote with promoteXpi() only after all checks pass.
 * @returns {{stagedPath: string, xpiPath: string}}
 */
export function stageXpi({ buildDir, distDir, pkg }) {
  const files = readDirFiles(buildDir);
  if (!files["manifest.json"]) throw new Error(`${buildDir}/manifest.json missing; run npm run build`);
  const manifest = JSON.parse(Buffer.from(files["manifest.json"]).toString("utf8"));
  if (manifest.version !== pkg.version) {
    throw new Error(`manifest version ${manifest.version} != package.json version ${pkg.version}`);
  }
  mkdirSync(distDir, { recursive: true });
  clearDist(distDir);
  const xpiPath = join(distDir, `${pkg.name}-${pkg.version}.xpi`);
  const stagedPath = join(distDir, `.${pkg.name}-${pkg.version}.xpi.tmp`);
  writeFileSync(stagedPath, createXpiBytes(files));
  return { stagedPath, xpiPath };
}

export function promoteXpi({ stagedPath, xpiPath }) {
  renameSync(stagedPath, xpiPath);
  return xpiPath;
}

/**
 * Zip buildDir into distDir/<name>-<version>.xpi (stage + promote, no checks in between).
 * @returns {string} path of the XPI
 */
export function packageBuildDir(opts) {
  return promoteXpi(stageXpi(opts));
}

export const SENTINELS = ["sk-test-SENTINEL", "tbas-bearer-SENTINEL"];

/** Relative paths of files under dir (recursively) whose content or relative path contains a test-sentinel credential. */
export function findSentinelFiles(dir) {
  const hits = [];
  for (const [path, data] of Object.entries(readDirFiles(dir))) {
    const text = Buffer.from(data).toString("latin1");
    if (SENTINELS.some((s) => path.includes(s) || text.includes(s))) hits.push(path);
  }
  return hits;
}
