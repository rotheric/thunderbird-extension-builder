#!/usr/bin/env node
// verify:reproducible — builds the XPI in two fresh temp copies of the repo, each with its
// own `npm ci`, and fails unless both XPIs have the same SHA-256 (spec Decision 6).
//   node scripts/verify-reproducible.mjs [--inject-timestamp] [--keep]
// --inject-timestamp   seeded negative: writes the current time into the second build.
// Only files git would commit (`git ls-files -co --exclude-standard`) are copied, so
// ignored files such as .env, node_modules/, build/ and dist/ never reach a copy.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * How to launch npm without a shell, on every platform: npm's own JS entry run through this node. Under
 * `npm run`, npm_execpath names that entry. Otherwise it is looked up where the Node installer puts it next
 * to the running node (win32: <dir of node.exe>\node_modules\npm\bin\npm-cli.js; POSIX:
 * <prefix>/bin/node -> <prefix>/lib/node_modules/npm/bin/npm-cli.js). The platform launchers are never
 * used: a .cmd batch file cannot be spawned with shell:false (Node refuses it with EINVAL), and a missing
 * entry is an error, not a guess.
 * @param {(path: string) => boolean} [exists]
 * @returns {{cmd: string, prefix: string[]}}
 */
export function npmCommand(env = process.env, platform = process.platform, execPath = process.execPath, exists = existsSync) {
  if (env.npm_execpath) return { cmd: execPath, prefix: [env.npm_execpath] };
  const p = platform === "win32" ? win32 : posix;
  const cli = platform === "win32"
    ? p.join(p.dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js")
    : p.join(p.dirname(execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  if (exists(cli)) return { cmd: execPath, prefix: [cli] };
  throw new Error(`cannot locate npm: npm_execpath is not set and there is no npm-cli.js at ${cli}; run it as \`npm run verify:reproducible\``);
}

function npm(args, cwd) {
  const { cmd, prefix } = npmCommand();
  const r = spawnSync(cmd, [...prefix, ...args], { cwd, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, CI: "1" }, shell: false });
  if (r.status !== 0) throw new Error(`npm ${args.join(" ")} failed in ${cwd}${r.error ? `: ${r.error.message}` : ""}`);
}

/** Tracked plus untracked-but-not-ignored files, repo-relative. */
function committableFiles() {
  const r = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ls-files failed: ${r.stderr}`);
  return [...new Set(r.stdout.split("\0").filter(Boolean))].filter((f) => existsSync(join(REPO_ROOT, f)));
}

/** Copy the committable files, build and package; returns the SHA-256 of the one XPI. */
function buildCopy({ dir, injectTimestamp }) {
  for (const file of committableFiles()) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    copyFileSync(join(REPO_ROOT, file), join(dir, file));
  }
  npm(["ci", "--no-audit", "--no-fund"], dir);
  npm(["run", "build"], dir);
  if (injectTimestamp) writeFileSync(join(dir, "build", "injected-timestamp.txt"), `${Date.now()}\n`);
  npm(["run", "package"], dir);
  const xpis = readdirSync(join(dir, "dist")).filter((f) => f.endsWith(".xpi"));
  if (xpis.length !== 1) throw new Error(`expected exactly one XPI in ${dir}/dist, found ${xpis.length}`);
  return createHash("sha256").update(readFileSync(join(dir, "dist", xpis[0]))).digest("hex");
}

function main(argv) {
  const flags = new Set(argv);
  const dirs = ["a", "b"].map((label) => mkdtempSync(join(tmpdir(), `tbas-repro-${label}-`)));
  try {
    const [hashA, hashB] = [
      buildCopy({ dir: dirs[0], injectTimestamp: false }),
      buildCopy({ dir: dirs[1], injectTimestamp: flags.has("--inject-timestamp") }),
    ];
    console.log(`verify-reproducible: build A sha256 ${hashA}\nverify-reproducible: build B sha256 ${hashB}`);
    if (hashA !== hashB) {
      console.error("verify-reproducible: NOT_REPRODUCIBLE: the two XPIs differ");
      return 1;
    }
    console.log("verify-reproducible: OK (hashes equal)");
    return 0;
  } finally {
    if (!flags.has("--keep")) for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.error(`verify-reproducible: ${e.message}`);
    process.exit(2);
  }
}
