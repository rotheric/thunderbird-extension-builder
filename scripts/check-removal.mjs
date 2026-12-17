#!/usr/bin/env node
// check:removal: the AC-REL-1 module-removal matrix. For each reference module of scripts/lib/reference-modules.mjs that the tree
// has, in a temporary copy of the tree:
//   1. delete src/reference/<id>/, tests/reference/<id>/ and the `// <module:<id>>` block of src/composition.ts;
//   2. fail if src/ or tests/ still mention reference/<id> (REMOVAL_DANGLING_REFERENCE: something outside the block depends on it;
//      tests/seeded/ is data, not code, and is not scanned);
//   3. run typecheck, the test suite (which must still count more than zero tests), the build and the packaging chain, which runs
//      check-xpi on the staged XPI (with check-deps, check-notices and check-bundle);
//   4. require that the module's registration token (the factory constant its block registers, `moduleFactories.push(<token>)`)
//      is in a build of the full tree and in no built file after the removal.
// Every step runs in a copy; the working tree is never changed. One full build plus four steps per module: expect many minutes.
//   node scripts/check-removal.mjs [--only <id>[,<id>...]] [--keep]
// Exit 0 = every removal passed, 1 = a removal failed, 2 = usage.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { REFERENCE_MODULES } from "./lib/reference-modules.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEXT_FILE = /\.(?:[cm]?[jt]sx?|json|html?|css)$/;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const walk = (dir) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.name === "node_modules" ? [] : d.isDirectory() ? walk(join(dir, d.name)) : [join(dir, d.name)])) : []);
const toPosix = (p) => p.split("\\").join("/");

/** The listed modules this tree has (a fork may already have removed some), in list order. */
export function presentModules(root) {
  return REFERENCE_MODULES.filter((id) => existsSync(join(root, "src/reference", id)) && statSync(join(root, "src/reference", id)).isDirectory());
}

/** The lines of src/composition.ts from `// <module:<id>>` to `// </module:<id>>`, as [start, end] indexes; null when not well formed. */
function blockRange(lines, id) {
  const start = lines.findIndex((l) => l.trim() === `// <module:${id}>`);
  const end = lines.findIndex((l, i) => i > start && l.trim() === `// </module:${id}>`);
  return start < 0 || end < 0 ? null : [start, end];
}

/** The factory constant a module's block registers (`moduleFactories.push(<token>)`), or null. */
export function registrationToken(root, id) {
  const lines = readFileSync(join(root, "src/composition.ts"), "utf8").split("\n");
  const range = blockRange(lines, id);
  if (!range) return null;
  const block = lines.slice(range[0] + 1, range[1]).join("\n");
  return /\bmoduleFactories\.push\(\s*([A-Za-z_$][\w$]*)\s*\)/.exec(block)?.[1] ?? null;
}

/** Deletes src/reference/<id>/, tests/reference/<id>/ and the module's composition block (with one blank line after it). */
export function removeModule(root, id) {
  const file = join(root, "src/composition.ts");
  const lines = readFileSync(file, "utf8").split("\n");
  const range = blockRange(lines, id);
  if (!range) throw new Error(`src/composition.ts has no well-formed // <module:${id}> block`);
  const [start, end] = range;
  lines.splice(start, end - start + 1 + Number(lines[end + 1]?.trim() === ""));
  writeFileSync(file, lines.join("\n"));
  for (const dir of [`src/reference/${id}`, `tests/reference/${id}`]) rmSync(join(root, dir), { recursive: true, force: true });
}

/** Every mention of reference/<id> (as a path segment) left in src/ or tests/ after the removal; tests/seeded/ is data and skipped. */
export function danglingReferences(root, id) {
  const re = new RegExp(`\\breference/${escape(id)}(?![\\w-])`);
  const out = [];
  for (const file of [...walk(join(root, "src")), ...walk(join(root, "tests"))]) {
    const rel = toPosix(relative(root, file));
    if (rel.startsWith("tests/seeded/") || !TEXT_FILE.test(rel)) continue;
    readFileSync(file, "utf8").split("\n").forEach((text, i) => {
      if (re.test(text)) out.push({ file: rel, line: i + 1, text: text.trim() });
    });
  }
  return out;
}

/** The passed-test count of a vitest run's summary (`Tests  N passed ...`); 0 when there is none. */
export function testCount(output) {
  const plain = output.replace(/\u001b\[[0-9;]*m/g, "");
  return Number(/^\s*Tests\s+(\d+) passed/m.exec(plain)?.[1] ?? 0);
}

/** Files git would commit (tracked plus untracked, not ignored); a tree that is not a git work tree is copied whole. Either copy becomes a
 * git work tree of its own with every copied file added. */
export function copyTree(root, dir) {
  const git = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (existsSync(join(root, ".git")) && git.status === 0) {
    for (const f of new Set(git.stdout.split("\0").filter(Boolean))) {
      if (!existsSync(join(root, f))) continue;
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      cpSync(join(root, f), join(dir, f));
    }
  } else {
    cpSync(root, dir, { recursive: true, filter: (p) => !/^(?:node_modules|\.git|build|dist|build-meta)(?:[\\/]|$)/.test(relative(root, p)) });
  }
  // Tests that ask git about the tree (the .gitignore and release tests: ls-files, check-ignore) need a work tree of their own,
  // with the copied files in its index. No commit is needed, so no user identity is.
  for (const args of [["init", "-q"], ["add", "-A"]]) {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} in the copy failed: ${r.stderr || r.error?.message}`);
  }
  // A real copy, not a link: the build records module paths relative to the tree (the chunk map, the module graph check:bundle reads),
  // and a linked node_modules would resolve outside it. Its own links (node_modules/.bin) stay as they are.
  if (existsSync(join(root, "node_modules"))) cpSync(join(root, "node_modules"), join(dir, "node_modules"), { recursive: true, verbatimSymlinks: true });
}

/** Files under build/ that contain `token`, repo-relative. */
const builtWith = (dir, token) => walk(join(dir, "build")).filter((f) => readFileSync(f, "utf8").includes(token)).map((f) => toPosix(relative(dir, f)));

const STEPS = ["typecheck", "test", "build", "package"];

/**
 * Runs the matrix. `run(step, cwd)` performs one step ("typecheck", "test", "build", "package") and returns `{status, output}`.
 * @returns {{failures: string[], modules: {id: string, tests: number}[]}}
 */
export function runMatrix({ root, modules, run, keep = false, out = console }) {
  const failures = [];
  const results = [];
  const kept = [];
  const copy = (label) => {
    const dir = mkdtempSync(join(tmpdir(), `tbas-removal-${label}-`));
    copyTree(root, dir);
    return dir;
  };
  // Each copy (one node_modules each) is deleted as soon as it is done with, unless --keep.
  const done = (dir) => (keep ? kept.push(dir) : rmSync(dir, { recursive: true, force: true }));
  try {
    // The tokens each module registers, and whether a build of the full tree contains them.
    const full = copy("full");
    const built = run("build", full);
    const tokens = new Map(modules.map((id) => [id, registrationToken(root, id)]));
    const inFullBuild = new Map([...tokens].map(([id, token]) => [id, built.status === 0 && token !== null && builtWith(full, token).length > 0]));
    done(full);
    if (built.status !== 0) return { failures: [`full tree: REMOVAL_STEP_FAILED: build\n${summary(built.output)}`], modules: results };
    for (const id of modules) {
      const fail = (code, detail) => failures.push(`${id}: ${code}: ${detail}`);
      const token = tokens.get(id);
      if (!token) {
        fail("REMOVAL_TOKEN_MISSING", `the // <module:${id}> block registers no factory constant (moduleFactories.push(<constant>))`);
        continue;
      }
      if (!inFullBuild.get(id)) {
        fail("REMOVAL_TOKEN_NOT_BUILT", `${token} is in no built file of the full tree, so its absence after the removal would prove nothing`);
        continue;
      }
      const dir = copy(id);
      try {
        removeModule(dir, id);
        checkRemoved(dir, id, token, run, fail, results, out);
      } finally {
        done(dir);
      }
    }
    return { failures, modules: results };
  } finally {
    if (kept.length) out.log(`check-removal: kept ${kept.join(", ")}`);
  }
}

/** The failing tests and type errors of a step's output, then its tail: enough to act on without the whole log. */
function summary(output) {
  const plain = output.replace(/\u001b\[[0-9;]*m/g, "");
  const lines = plain.split("\n").filter((l) => /^\s*(?:FAIL\s|×|✗)|error TS\d+|^check-[a-z]+: [A-Z_]+:|Error:/.test(l));
  return [...new Set(lines)].slice(0, 60).join("\n") + `\n--- last lines ---\n${plain.slice(-1500)}`;
}

/** Steps 2 to 4 for one module in its copy `dir`, where it was already removed. */
function checkRemoved(dir, id, token, run, fail, results, out) {
  const dangling = danglingReferences(dir, id);
  if (dangling.length) {
    for (const d of dangling) fail("REMOVAL_DANGLING_REFERENCE", `${d.file}:${d.line}: ${d.text}`);
    return;
  }
  let tests = 0;
  for (const step of STEPS) {
    out.log(`check-removal: ${id}: ${step}`);
    const r = run(step, dir);
    if (r.status !== 0) return void fail("REMOVAL_STEP_FAILED", `${step} exited ${r.status}\n${summary(r.output)}`);
    if (step === "test") {
      tests = testCount(r.output);
      if (tests === 0) return void fail("REMOVAL_NO_TESTS", "the suite counted no passing test after the removal");
    }
  }
  const leftovers = builtWith(dir, token);
  for (const file of leftovers) fail("REMOVAL_TOKEN_IN_BUILD", `${token} in ${file}`);
  if (leftovers.length) return;
  results.push({ id, tests });
  out.log(`check-removal: ${id}: removed; ${tests} tests passed; ${token} in no built file`);
}

/** The real steps: the package.json scripts, run with this node and without a shell. */
function npmRunner(step, cwd) {
  const commands = {
    typecheck: [join(cwd, "node_modules/typescript/bin/tsc"), "--noEmit", "-p", "tsconfig.json"],
    test: [join(cwd, "node_modules/vitest/vitest.mjs"), "run"],
    build: [join(cwd, "node_modules/vite/bin/vite.js"), "build"],
    package: [join(cwd, "scripts/package.mjs")],
  };
  const r = spawnSync(process.execPath, commands[step], { cwd, encoding: "utf8", env: { ...process.env, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" }, maxBuffer: 256 * 1024 * 1024 });
  return { status: r.status ?? 1, output: `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? `\n${r.error.message}` : ""}` };
}

function main(argv) {
  const args = argv.slice(2);
  const onlyIdx = args.indexOf("--only");
  const present = presentModules(REPO_ROOT);
  const only = onlyIdx >= 0 ? (args[onlyIdx + 1] ?? "").split(",").filter(Boolean) : null;
  const unknown = (only ?? []).filter((id) => !present.includes(id));
  if ((onlyIdx >= 0 && !only?.length) || unknown.length) {
    console.error(`check-removal: usage: --only <id>[,<id>...] with ids of ${present.join(", ")}${unknown.length ? ` (not present: ${unknown.join(", ")})` : ""}`);
    return 2;
  }
  const modules = only ?? present;
  const skipped = REFERENCE_MODULES.filter((id) => !present.includes(id));
  if (skipped.length) console.log(`check-removal: already removed from this tree: ${skipped.join(", ")}`);
  const { failures, modules: passed } = runMatrix({ root: REPO_ROOT, modules, run: npmRunner, keep: args.includes("--keep") });
  for (const f of failures) console.error(`check-removal: ${f}`);
  if (failures.length) return 1;
  console.log(`check-removal: OK (${passed.map((m) => `${m.id}: ${m.tests} tests`).join("; ")})`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv));
