// Builds the real project (outside build/ and dist/, so test order never matters) and
// checks the artifact: AC-BUILD-1 content, AC-BUILD-2 pass on the real XPI, AC-BUILD-4
// license/notices contents, AC-SEC-1 sentinel scan, determinism of build + package.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";
import { beforeAll, describe, expect, it } from "vitest";
import { checkBundle } from "../../scripts/check-bundle.mjs";
import { checkXpi } from "../../scripts/check-xpi.mjs";
import { findLicenseProblems, findMissingNotices, renderNotices } from "../../scripts/lib/notices.mjs";
import { findSentinelFiles, packageBuildDir, readDirFiles, readXpiEntries } from "../../scripts/lib/xpi.mjs";
import { checkSmokeXpi, hashFileSet } from "../../scripts/smoke/run-smoke.mjs";
import { REPO, buildRealProject, readRepo } from "./helpers";

const pkg = JSON.parse(readRepo("package.json"));

/** Real build of the repo's config. Notices and build-meta go to the temp dir, never the repo. */
async function buildAndPackage() {
  const tmp = mkdtempSync(join(tmpdir(), "tbas-real-"));
  const buildDir = join(tmp, "build");
  const saved = { notices: process.env.TBAS_NOTICES_FILE, meta: process.env.TBAS_BUILD_META_DIR };
  process.env.TBAS_NOTICES_FILE = join(tmp, "THIRD-PARTY-NOTICES.txt");
  process.env.TBAS_BUILD_META_DIR = join(tmp, "build-meta");
  try {
    // vite.config.ts reads the env vars while it is loaded, so each build gets a fresh load.
    await build({ configFile: join(REPO, "vite.config.ts"), logLevel: "silent", build: { outDir: buildDir } });
  } finally {
    for (const [k, v] of [["TBAS_NOTICES_FILE", saved.notices], ["TBAS_BUILD_META_DIR", saved.meta]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  const xpi = packageBuildDir({ buildDir, distDir: join(tmp, "dist"), pkg });
  return { tmp, buildDir, xpi, bytes: readFileSync(xpi) };
}

/** A project root for scripts/package.mjs --root, seeded from a real build's outputs. */
function projectRootFrom(built: { tmp: string }) {
  const root = mkdtempSync(join(tmpdir(), "tbas-pkgroot-"));
  cpSync(join(built.tmp, "build"), join(root, "build"), { recursive: true });
  cpSync(join(built.tmp, "build-meta"), join(root, "build-meta"), { recursive: true });
  cpSync(join(built.tmp, "THIRD-PARTY-NOTICES.txt"), join(root, "THIRD-PARTY-NOTICES.txt"));
  // package.mjs runs check:deps over <root>/src.
  cpSync(join(REPO, "src"), join(root, "src"), { recursive: true });
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "docs/compatibility.md"), readRepo("docs/compatibility.md"));
  writeFileSync(join(root, "package.json"), readRepo("package.json"));
  return root;
}
const packageScript = (root: string, env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [join(REPO, "scripts/package.mjs"), "--root", root], { encoding: "utf8", env: { ...process.env, ...env } });
const distXpis = (root: string) => (existsSync(join(root, "dist")) ? readdirSync(join(root, "dist")) : []);

describe("real artifact", () => {
  let first: Awaited<ReturnType<typeof buildAndPackage>>;
  const repoSideOutputs = ["THIRD-PARTY-NOTICES.txt", "build-meta/bundled-packages.json", "build-meta/chunk-modules.json", "build-meta/bundle-modules.json", "build-meta/smoke/bundle-modules.json", "build-meta/smoke/THIRD-PARTY-NOTICES.txt"].map((f) => join(REPO, f));
  const stamp = () => repoSideOutputs.map((f) => (existsSync(f) ? `${statSync(f).mtimeMs}:${readFileSync(f, "utf8")}` : "absent"));
  let before: string[];
  beforeAll(async () => {
    before = stamp();
    first = await buildAndPackage();
  });

  it("is named dist/<name>-<version>.xpi and is the only XPI", () => {
    expect(first.xpi.endsWith(`${pkg.name}-${pkg.version}.xpi`)).toBe(true);
    expect(readdirSync(join(first.tmp, "dist"))).toHaveLength(1);
  });

  it("fails closed without a chunk map: the shipping bundle holds the openai SDK, whose Function-value reads are only allowlisted through attribution", () => {
    // S4 bundles Pi into the product. Without the map every such read counts as own code, and nothing but that is reported.
    const codes = new Set(checkXpi(readXpiEntries(first.bytes), readRepo("docs/compatibility.md")).map((v) => v.code));
    expect([...codes]).toEqual(["EVAL_USE"]);
  });

  it("passes check-xpi with the build's own chunk map: it lists only chunks the build wrote", () => {
    const chunkMap = JSON.parse(readFileSync(join(first.tmp, "build-meta/chunk-modules.json"), "utf8"));
    const entries = readXpiEntries(first.bytes);
    for (const file of Object.keys(chunkMap.files)) expect(entries.has(file), file).toBe(true);
    expect(checkXpi(entries, readRepo("docs/compatibility.md"), { chunkMap })).toEqual([]);
  });

  it("passes check-bundle, and contains no feasibility probe, CSP watcher, MCP or zod code (S2's probe is smoke-only; the composition root bundles the Pi model client, agent runtime, validator and the MCP client)", () => {
    const modulesFile = join(first.tmp, "build-meta/bundle-modules.json");
    expect(checkBundle(first.buildDir, { modulesFile })).toEqual([]);
    const record = JSON.parse(readFileSync(modulesFile, "utf8"));
    expect(record.modules.filter((m: string) => m.startsWith("src/feasibility/"))).toEqual([]);
    // S8: the MCP client ships (only the browser client and its core, behind the zod jitless guard); the server package, the Node and stdio
    // transports, ajv and every test module do not.
    const mcpModules = record.modules.filter((m: string) => /node_modules\/@modelcontextprotocol\//.test(m));
    expect(mcpModules.length).toBeGreaterThan(0);
    expect(mcpModules.every((m: string) => /^node_modules\/@modelcontextprotocol\/(?:client|core)\//.test(m))).toBe(true); // the client and the core it is built on
    expect(mcpModules.filter((m: string) => /stdio/.test(m))).toEqual([]);
    expect(record.modules).toContain("src/adapters/mcp/zod-jitless.ts");
    expect(record.modules.filter((m: string) => /node_modules\/ajv\//.test(m) || m.startsWith("tests/"))).toEqual([]);
    // S4: composition wires the Pi model client and agent runtime next to the validator, so these Pi packages ship.
    const piPackages = new Set(record.modules.filter((m: string) => m.includes("@earendil-works/")).map((m: string) => m.split("/").slice(0, 3).join("/")));
    expect(piPackages).toEqual(new Set(["node_modules/@earendil-works/pi-ai", "node_modules/@earendil-works/pi-agent-core", "node_modules/@earendil-works/pi-schema", "node_modules/@earendil-works/pi-telemetry"]));
    const entries = readXpiEntries(first.bytes);
    expect([...entries.keys()].filter((p) => p.startsWith("smoke/"))).toEqual([]);
    for (const [path, bytes] of entries) {
      const text = Buffer.from(bytes).toString("utf8");
      expect(text, path).not.toMatch(/tbas-feasibility|TBAS_SMOKE/);
    }
  });

  it("contains LICENSE (MIT), THIRD-PARTY-NOTICES.txt, manifest and the entry points at the root", () => {
    const entries = readXpiEntries(first.bytes);
    expect(Buffer.from(entries.get("LICENSE")!).toString()).toMatch(/^MIT License/);
    expect(Buffer.from(entries.get("THIRD-PARTY-NOTICES.txt")!).toString()).toContain("THIRD-PARTY NOTICES");
    expect([...entries.keys()]).toEqual(expect.arrayContaining(["manifest.json", "background.js", "ui/pages/space.html"]));
  });

  it("holds no test-sentinel credential in build/", () => {
    expect(findSentinelFiles(first.buildDir)).toEqual([]);
  });

  it("never rewrites the repo-root THIRD-PARTY-NOTICES.txt or build-meta/", () => {
    expect(stamp()).toEqual(before);
    // The temp build wrote them into its own dir.
    expect(existsSync(join(first.tmp, "THIRD-PARTY-NOTICES.txt"))).toBe(true);
    expect(existsSync(join(first.tmp, "build-meta/bundled-packages.json"))).toBe(true);
    expect(existsSync(join(first.tmp, "build-meta/chunk-modules.json"))).toBe(true);
    expect(existsSync(join(first.tmp, "build-meta/bundle-modules.json"))).toBe(true);
  });

  it("records a chunk map covering the emitted chunks", () => {
    const map = JSON.parse(readFileSync(join(first.tmp, "build-meta/chunk-modules.json"), "utf8"));
    expect(Object.keys(map.files)).toContain("background.js");
  });

  it("package.mjs promotes a staged XPI only after every check passes", () => {
    const root = projectRootFrom(first);
    const r = packageScript(root);
    expect(r.status, r.stderr).toBe(0);
    expect(distXpis(root)).toEqual([`${pkg.name}-${pkg.version}.xpi`]);
    expect(Buffer.from(readFileSync(join(root, "dist", distXpis(root)[0]!))).equals(Buffer.from(first.bytes))).toBe(true);
  });

  it("package.mjs scans build/ for sentinels before packaging and leaves no XPI", () => {
    const root = projectRootFrom(first);
    writeFileSync(join(root, "build/leak.txt"), "key sk-test-SENTINEL-1\n");
    const r = packageScript(root);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("SENTINEL_CREDENTIAL");
    expect(distXpis(root)).toEqual([]);
  });

  it("package.mjs runs check:deps: a dependency-rule violation in src/ leaves no XPI (gates releases)", () => {
    const root = projectRootFrom(first);
    writeFileSync(join(root, "src/domain/bad.ts"), 'import "../adapters/pi";\n');
    const r = packageScript(root);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("FORBIDDEN_LAYER_IMPORT");
    expect(r.stderr).toContain("check-deps.mjs failed; no XPI written");
    expect(distXpis(root)).toEqual([]);
  });

  it("package.mjs removes the previous run's XPI before any preflight that can fail", () => {
    const stale = `${pkg.name}-${pkg.version}.xpi`;
    const cases: [string, (root: string) => void][] = [
      ["sentinel in build/", (root) => writeFileSync(join(root, "build/leak.txt"), "key sk-test-SENTINEL-1\n")],
      ["missing build/", (root) => rmSync(join(root, "build"), { recursive: true })],
      ["manifest version mismatch", (root) => {
        const m = JSON.parse(readFileSync(join(root, "build/manifest.json"), "utf8"));
        writeFileSync(join(root, "build/manifest.json"), JSON.stringify({ ...m, version: "9.9.9" }));
      }],
    ];
    for (const [name, breakIt] of cases) {
      const root = projectRootFrom(first);
      mkdirSync(join(root, "dist"));
      writeFileSync(join(root, "dist", stale), "stale xpi from a previous run");
      writeFileSync(join(root, "dist", `.${stale}.tmp`), "stale staging file");
      breakIt(root);
      const r = packageScript(root);
      expect(r.status, name).not.toBe(0);
      expect(distXpis(root), name).toEqual([]);
    }
  });

  it("package.mjs leaves no XPI when a later check fails", () => {
    const root = projectRootFrom(first);
    writeFileSync(join(root, "build/background.js.map"), "{}");
    const r = packageScript(root);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("SOURCEMAP");
    expect(distXpis(root)).toEqual([]);
  });

  it("package.mjs resolves the build-meta dir through TBAS_BUILD_META_DIR, as vite.config.ts does", () => {
    const root = projectRootFrom(first);
    const elsewhere = mkdtempSync(join(tmpdir(), "tbas-meta-"));
    cpSync(join(root, "build-meta"), elsewhere, { recursive: true });
    rmSync(join(root, "build-meta"), { recursive: true });
    const withEnv = packageScript(root, { TBAS_BUILD_META_DIR: elsewhere });
    expect(withEnv.status, withEnv.stderr).toBe(0);
    expect(distXpis(root)).toHaveLength(1);
    rmSync(join(root, "dist"), { recursive: true });
    const withoutEnv = packageScript(root, { TBAS_BUILD_META_DIR: "" });
    expect(withoutEnv.status).not.toBe(0);
    expect(distXpis(root)).toEqual([]);
  });

  it("package.mjs fails closed with CHUNK_MAP_MISSING when the chunk map is absent", () => {
    const root = projectRootFrom(first);
    rmSync(join(root, "build-meta/chunk-modules.json"));
    const r = packageScript(root, { TBAS_BUILD_META_DIR: "" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("CHUNK_MAP_MISSING");
    expect(distXpis(root)).toEqual([]);
  });

  it("package.mjs validates the notices copy that ships (build/), not the repo-root copy", () => {
    const root = projectRootFrom(first);
    const listed = [{ name: "zzpkg", version: "1.0.0", license: "MIT" }];
    writeFileSync(join(root, "build-meta/bundled-packages.json"), JSON.stringify(listed));
    // The repo-root copy is complete; the copy in build/ (which ships) lacks the entry.
    writeFileSync(join(root, "THIRD-PARTY-NOTICES.txt"), renderNotices([{ ...listed[0]!, licenseText: "MIT License" }]));
    const r = packageScript(root, { TBAS_BUILD_META_DIR: "" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("NOTICE_MISSING");
    expect(distXpis(root)).toEqual([]);
  });

  it("is byte-identical across two builds", async () => {
    const second = await buildAndPackage();
    expect(Buffer.from(second.bytes).equals(Buffer.from(first.bytes))).toBe(true);
  });
});

describe("real smoke build (vite build --mode smoke)", () => {
  let prod: Awaited<ReturnType<typeof buildAndPackage>>;
  let smoke: Awaited<ReturnType<typeof buildRealProject>>;
  beforeAll(async () => {
    prod = await buildAndPackage();
    smoke = await buildRealProject({ mode: "smoke" });
  });
  const record = () => JSON.parse(readFileSync(smoke.modulesFile, "utf8"));

  it("passes check-bundle only with --allow-feasibility: the probe is in it, and that is the one thing allowed", () => {
    expect(checkBundle(smoke.buildDir, { modulesFile: smoke.modulesFile, allowFeasibility: true })).toEqual([]);
    const codes = new Set(checkBundle(smoke.buildDir, { modulesFile: smoke.modulesFile }).map((v) => v.code));
    expect([...codes].sort()).toEqual(["FEASIBILITY_IN_PRODUCTION", "FEASIBILITY_TEXT_IN_PRODUCTION"]);
    expect(record().modules).toEqual(expect.arrayContaining(["src/feasibility/probe.ts", "src/feasibility/csp-watch.ts", "src/feasibility/entry.ts"]));
  });

  it("holds the real Pi and MCP code: browser export condition (cfworker, no ajv), all four Pi packages' modules", () => {
    const modules: string[] = record().modules;
    expect(modules.some((m) => /@modelcontextprotocol\/client\/dist\/shimsBrowser\.mjs$/.test(m))).toBe(true);
    expect(modules.some((m) => /@modelcontextprotocol\/client\/dist\/cfWorkerProvider/.test(m))).toBe(true);
    expect(modules.some((m) => /ajv/i.test(m))).toBe(false);
    for (const pkgName of ["@earendil-works/pi-ai", "@earendil-works/pi-agent-core", "@earendil-works/pi-schema", "@modelcontextprotocol/client", "zod"]) {
      expect(modules.some((m) => m.includes(`node_modules/${pkgName}/`)), pkgName).toBe(true);
    }
  });

  it("places src/adapters/mcp/zod-jitless.ts before the first MCP module in the entry chunk (the build records the order)", () => {
    const order: string[] = record().chunks["smoke/feasibility.js"].modules;
    const guard = order.indexOf("src/adapters/mcp/zod-jitless.ts");
    const firstMcp = order.findIndex((m) => m.includes("node_modules/@modelcontextprotocol/"));
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(firstMcp).toBeGreaterThan(guard);
  });

  it("is the production XPI plus smoke/ files: check-xpi passes with the smoke chunk map, and fails closed without it", () => {
    const entries = readXpiEntries(prod.bytes);
    const smokeFiles = Object.fromEntries(Object.entries(readDirFiles(smoke.buildDir)).filter(([path]) => path.startsWith("smoke/"))) as Record<string, Uint8Array>;
    const chunkMap = JSON.parse(readFileSync(smoke.chunkMapFile, "utf8"));
    const productionChunkMap = JSON.parse(readFileSync(join(prod.tmp, "build-meta/chunk-modules.json"), "utf8"));
    const compat = readRepo("docs/compatibility.md");
    // The very composition the smoke runner audits before it installs anything: the shipping chunks (S4: Pi is in the
    // product) are attributed with the production map, the smoke files with the smoke map.
    expect(checkSmokeXpi(entries, smokeFiles, compat, chunkMap, productionChunkMap)).toEqual([]);
    // Without the production map the shipping chunks' vendor reads count as own code.
    expect(new Set(checkSmokeXpi(entries, smokeFiles, compat, chunkMap).map((v) => v.code))).toEqual(new Set(["EVAL_USE"]));
    // No map at all: zod's guarded probe and the openai SDK's intrinsic list count as own code.
    expect(new Set(checkSmokeXpi(entries, smokeFiles, compat, null).map((v) => v.code))).toEqual(new Set(["EVAL_USE"]));
    // A smoke file that constructs code from a string is a violation, and a source map is one too.
    const dirty = { ...smokeFiles, "smoke/extra.js": Buffer.from('new Function("return 1")();\n'), "smoke/feasibility.js.map": Buffer.from("{}") };
    const codes = checkSmokeXpi(entries, dirty, compat, chunkMap, productionChunkMap).map((v) => v.code);
    expect(codes).toEqual(expect.arrayContaining(["EVAL_USE", "SOURCEMAP"]));
  });

  it("has a license entry for every bundled package (supplemental licenses cover the Pi tarballs)", () => {
    const packages = JSON.parse(readFileSync(join(smoke.metaDir, "bundled-packages.json"), "utf8"));
    const notices = readFileSync(join(smoke.tmp, "build-meta/smoke/THIRD-PARTY-NOTICES.txt"), "utf8");
    expect(packages.map((p: { name: string }) => p.name)).toEqual(expect.arrayContaining(["@earendil-works/pi-ai", "@modelcontextprotocol/client", "zod"]));
    expect(findMissingNotices(packages, notices)).toEqual([]);
    expect(findLicenseProblems(packages, notices)).toEqual([]);
  });

  it("is byte-identical across two builds", async () => {
    const again = await buildRealProject({ mode: "smoke" });
    const files = (b: typeof smoke) => Object.fromEntries(Object.entries(readDirFiles(b.buildDir)).filter(([p]) => p.startsWith("smoke/")));
    expect(hashFileSet(files(again))).toBe(hashFileSet(files(smoke)));
  });
});
