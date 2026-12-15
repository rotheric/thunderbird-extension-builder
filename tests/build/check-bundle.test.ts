// AC-FEAS-2: check:bundle must fail on each failure class (seeded negative bundles) and pass the
// real bundle (real-artifact.test.ts runs it against the actual build).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUILTIN_STUB_ALLOWLIST, NODE_BUILTINS, PI_AI_ALLOWED_ENTRY_FILES, checkBundle } from "../../scripts/check-bundle.mjs";
import { REPO } from "./helpers";

interface BundleSeed {
  description: string;
  expect: string | null;
  modules: string[];
  files?: Record<string, string>;
  builtinStubImporters?: string[];
  omitRecord?: boolean;
  tamper?: Record<string, string>; // file content after the record was written
  unrecord?: string[]; // files present in the build but absent from the record
  recordExtra?: Record<string, unknown>; // chunks the record lists that the build lacks
  externalImports?: Record<string, string[]>;
  importers?: Record<string, string[]>; // import edges: imported module -> importers
  dynamicImporters?: Record<string, string[]>;
  chunkModules?: Record<string, string[]>; // per-chunk module order; default: `modules` for every chunk
  omitImporters?: boolean; // the record has no import edges
  omitChunkModules?: boolean; // the record's chunks list no module order
  allowFeasibility?: boolean; // the smoke build
}

const sha = (s: string) => createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex");
const dirOfSeeds = join(REPO, "tests/seeded/bundle");
const seeds = readdirSync(dirOfSeeds)
  .filter((f) => f.endsWith(".json"))
  .sort()
  .map((f) => ({ name: f.replace(/\.json$/, ""), seed: JSON.parse(readFileSync(join(dirOfSeeds, f), "utf8")) as BundleSeed }));

/** Writes a build dir plus its module-graph record from a seed. */
function materialize(seed: BundleSeed) {
  const dir = mkdtempSync(join(tmpdir(), "tbas-seeded-bundle-"));
  writeFileSync(join(dir, "manifest.json"), "{}");
  const files = seed.files ?? { "background.js": "console.log('ok');\n" };
  const chunks: Record<string, unknown> = {};
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
    if (!seed.unrecord?.includes(name)) {
      chunks[name] = {
        sha256: sha(content),
        externalImports: seed.externalImports?.[name] ?? [],
        ...(seed.omitChunkModules ? {} : { modules: seed.chunkModules?.[name] ?? seed.modules }),
      };
    }
  }
  Object.assign(chunks, seed.recordExtra ?? {});
  const modulesFile = join(dir, "bundle-modules.json");
  if (!seed.omitRecord) {
    writeFileSync(
      modulesFile,
      JSON.stringify({
        version: 2,
        modules: seed.modules,
        ...(seed.omitImporters ? {} : { importers: seed.importers ?? {}, dynamicImporters: seed.dynamicImporters ?? {} }),
        builtinStubImporters: seed.builtinStubImporters ?? [],
        chunks,
      }),
    );
  }
  for (const [name, content] of Object.entries(seed.tamper ?? {})) writeFileSync(join(dir, name), content);
  return { dir, modulesFile };
}

describe("check:bundle seeded bundles (AC-FEAS-2)", () => {
  const negatives = seeds.filter((s) => s.seed.expect !== null);

  it("has a seeded negative for every failure class the AC names", () => {
    const names = seeds.map((s) => s.name);
    for (const b of NODE_BUILTINS) expect(names, `node:${b}`).toContain(`node-${b.replace("_", "-")}-text`);
    expect(names).toEqual(expect.arrayContaining(["mcp-stdio", "mcp-server-package", "mcp-node-transport", "ajv-package", "pi-compat", "pi-providers-all", "pi-oauth", "pi-bedrock-provider"]));
    // The Pi import-edge allowlist covers modules the deny-list does not name.
    expect(names).toEqual(expect.arrayContaining(["pi-edge-session-resources", "pi-edge-utils-hash", "pi-edge-providers-faux", "pi-edge-anthropic-messages", "pi-edge-root-as-value"]));
    expect(new Set(negatives.map((s) => s.seed.expect))).toEqual(
      new Set(["NODE_BUILTIN_IMPORT", "MCP_FORBIDDEN_MODULE", "AJV_IN_BUNDLE", "PI_FORBIDDEN_SUBPATH", "PI_IMPORT_EDGE_FORBIDDEN", "ZOD_JITLESS_ORDER", "FEASIBILITY_IN_PRODUCTION", "FEASIBILITY_TEXT_IN_PRODUCTION", "BUNDLE_MODULES_MISSING", "BUNDLE_MODULES_STALE"]),
    );
  });

  for (const { name, seed } of seeds) {
    it(`seeded ${seed.expect === null ? "positive" : "negative"}: ${name}`, () => {
      const { dir, modulesFile } = materialize(seed);
      const codes = checkBundle(dir, { modulesFile, allowFeasibility: seed.allowFeasibility === true }).map((v) => v.code);
      if (seed.expect === null) expect(codes).toEqual([]);
      else expect(codes).toContain(seed.expect);
    });
  }

  it("a seeded edge-allowlist negative names the importer and the pi-ai file it reached", () => {
    const { seed } = seeds.find((s) => s.name === "pi-edge-providers-faux")!;
    const { dir, modulesFile } = materialize(seed);
    const v = checkBundle(dir, { modulesFile }).filter((x) => x.code === "PI_IMPORT_EDGE_FORBIDDEN");
    expect(v).toHaveLength(1);
    expect(v[0]!.message).toContain("src/adapters/pi/models.ts");
    expect(v[0]!.message).toContain("providers/faux.js");
  });

  it("the edge allowlist is exactly the four documented entry files", () => {
    expect([...PI_AI_ALLOWED_ENTRY_FILES].sort()).toEqual(["dist/api/openai-completions.lazy.js", "dist/models.js", "dist/providers/anthropic.js", "dist/providers/openai.js"]);
  });

  it("the feasibility rule is off only for the smoke build: the same record fails without allowFeasibility", () => {
    const { seed } = seeds.find((s) => s.name === "feasibility-allowed-in-smoke-build")!;
    const { dir, modulesFile } = materialize(seed);
    expect(checkBundle(dir, { modulesFile, allowFeasibility: true })).toEqual([]);
    expect(checkBundle(dir, { modulesFile }).map((v) => v.code)).toContain("FEASIBILITY_IN_PRODUCTION");
  });

  it("CLI exits 1 naming the violation for every seeded negative and 0 for the positive", () => {
    for (const { name, seed } of seeds) {
      const { dir, modulesFile } = materialize(seed);
      const flags = seed.allowFeasibility ? ["--allow-feasibility"] : [];
      const r = spawnSync(process.execPath, [join(REPO, "scripts/check-bundle.mjs"), dir, "--modules", modulesFile, ...flags], { encoding: "utf8" });
      if (seed.expect === null) expect(r.status, `${name}: ${r.stderr}`).toBe(0);
      else {
        expect(r.status, name).toBe(1);
        expect(r.stderr, name).toContain(seed.expect);
      }
    }
  });

  it("the built-in stub allowlist names only packages' own files and gives a reason for each", () => {
    expect(BUILTIN_STUB_ALLOWLIST.size).toBeGreaterThan(0);
    for (const [importer, reason] of BUILTIN_STUB_ALLOWLIST) {
      expect(importer).toMatch(/^node_modules\//);
      expect(reason.length).toBeGreaterThan(20);
    }
  });
});
