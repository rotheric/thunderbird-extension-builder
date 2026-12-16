import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "vite";
import { chunkMapPlugin } from "../../scripts/lib/chunk-map.mjs";
import { createXpiBytes } from "../../scripts/lib/xpi.mjs";

export const REPO = resolve(import.meta.dirname, "../..");
export const readRepo = (path: string) => readFileSync(join(REPO, path), "utf8");

/** A minimal XPI file set that is clean under check-xpi, built from the real manifest. */
export function goodFiles(): Record<string, string> {
  return {
    "manifest.json": readRepo("manifest.json"),
    LICENSE: readRepo("LICENSE"),
    "THIRD-PARTY-NOTICES.txt": "THIRD-PARTY NOTICES\n",
    "background.js": "browser.runtime.onInstalled.addListener(() => {});\n",
    "ui/pages/space.html": "<!doctype html><title>x</title>",
    "ui/pages/settings.html": "<!doctype html><title>x</title>", // options_ui.page
    "ui/pages/popup.html": "<!doctype html><title>x</title>", // message_display_action.default_popup
  };
}

export interface XpiSeed {
  description: string;
  expect: string | null; // violation code, or null when the seed must pass
  manifestPatch?: Record<string, unknown>;
  manifestRaw?: string; // replaces manifest.json verbatim (for non-object JSON)
  set?: Record<string, string>;
  remove?: string[];
  rename?: Record<string, string>;
  compat?: string; // repo-relative path replacing docs/compatibility.md
  fixture?: EvalVariant; // files + chunk map come from a real Vite build of tests/fixtures/eval-pkg
}

export type EvalVariant = "vendor" | "own-after-vendor" | "forged-marker" | "indirect" | "own-function-value" | "vendor-function-value";

const ENTRY_SOURCES: Record<EvalVariant, string> = {
  vendor: `import { run } from "evalpkg";\nconsole.log(run(false));\n`,
  "own-after-vendor": `import { run } from "evalpkg";\nconsole.log(run(false));\nconsole.log(eval("2"));\n`,
  // Own eval after a template literal that spells a vendor module-boundary comment.
  "forged-marker": `import { run } from "evalpkg";\nconsole.log(run(false));\nconst t = \`\n// node_modules/evalpkg/index.js\n\`;\nconsole.log(t, eval("2"));\n`,
  indirect: `import { run } from "evalpkg";\nconsole.log(run(false));\nconsole.log((0, eval)("3"));\n`,
  // The Function constructor as a value (no call) in own code after a vendor module, and inside a vendor module.
  "own-function-value": `import { run } from "evalpkg";\nconsole.log(run(false));\nconst F = Function;\nconsole.log(F);\n`,
  "vendor-function-value": `import { intrinsicNames } from "evalpkg/function-value.js";\nconsole.log(intrinsicNames());\n`,
};

/** Real Vite build of the fixture package; returns the bundle files plus the build's chunk map. */
export async function buildEvalFixture(variant: EvalVariant): Promise<{ files: Record<string, string>; chunkMap: unknown }> {
  const tmp = mkdtempSync(join(tmpdir(), "tbas-fixture-"));
  cpSync(join(REPO, "tests/fixtures/eval-pkg/evalpkg"), join(tmp, "node_modules/evalpkg"), { recursive: true });
  const entry = join(tmp, "entry.js");
  writeFileSync(entry, ENTRY_SOURCES[variant]);
  const mapFile = join(tmp, "meta/chunk-modules.json");
  await build({
    configFile: false,
    logLevel: "silent",
    root: tmp,
    plugins: [chunkMapPlugin({ file: mapFile })],
    build: {
      outDir: join(tmp, "out"),
      minify: false,
      modulePreload: false,
      rollupOptions: { input: { app: entry }, output: { entryFileNames: "[name].js" } },
    },
  });
  const files: Record<string, string> = {};
  for (const name of readdirSync(join(tmp, "out"))) files[name] = readFileSync(join(tmp, "out", name), "utf8");
  return { files, chunkMap: JSON.parse(readFileSync(mapFile, "utf8")) };
}

/** JSON merge patch (RFC 7386): null deletes a key. */
function mergePatch(target: any, patch: any): any {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const out = target && typeof target === "object" && !Array.isArray(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = mergePatch(out[k], v);
  }
  return out;
}

export function loadSeeds(): { name: string; seed: XpiSeed }[] {
  const dir = join(REPO, "tests/seeded/xpi");
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => ({ name: f.replace(/\.json$/, ""), seed: JSON.parse(readFileSync(join(dir, f), "utf8")) as XpiSeed }));
}

export async function applySeed(seed: XpiSeed): Promise<{ files: Record<string, string>; compat: string; chunkMap: unknown }> {
  const files = goodFiles();
  let chunkMap: unknown = null;
  if (seed.fixture) {
    const built = await buildEvalFixture(seed.fixture);
    Object.assign(files, built.files);
    chunkMap = built.chunkMap;
  }
  if (seed.manifestPatch) files["manifest.json"] = JSON.stringify(mergePatch(JSON.parse(files["manifest.json"]!), seed.manifestPatch), null, 2);
  if (seed.manifestRaw !== undefined) files["manifest.json"] = seed.manifestRaw;
  for (const p of seed.remove ?? []) delete files[p];
  for (const [from, to] of Object.entries(seed.rename ?? {})) {
    files[to] = files[from]!;
    delete files[from];
  }
  Object.assign(files, seed.set ?? {});
  return { files, compat: readRepo(seed.compat ?? "docs/compatibility.md"), chunkMap };
}

export const seededXpi = (files: Record<string, string>) => createXpiBytes(files);

export interface RealProjectBuild {
  tmp: string;
  buildDir: string;
  /** build-meta directory of this build (`<tmp>/build-meta`, plus `/smoke` for the smoke mode). */
  metaDir: string;
  modulesFile: string;
  chunkMapFile: string;
}

/**
 * A real Vite build of the project's own vite.config.ts, with TBAS_NOTICES_FILE / TBAS_BUILD_META_DIR
 * redirected into a temp dir so the repo-root notices file and build-meta/ are never touched.
 * `mode: "smoke"` is the smoke-only build. `inject` is the source of an extra entry module that is
 * built alongside the project's own entries; it can import any package of the repo (the temp dir
 * links to the repo's node_modules), which is how a forbidden import is put into a real build.
 */
export async function buildRealProject({ mode, inject }: { mode?: "smoke"; inject?: string } = {}): Promise<RealProjectBuild> {
  const tmp = mkdtempSync(join(tmpdir(), "tbas-real-"));
  const buildDir = join(tmp, "build");
  const rollupOptions: Record<string, unknown> = {};
  if (inject !== undefined) {
    const dir = join(tmp, "inject");
    mkdirSync(dir);
    symlinkSync(join(REPO, "node_modules"), join(dir, "node_modules"), "dir");
    writeFileSync(join(dir, "inject.js"), inject);
    rollupOptions.input = { inject: join(dir, "inject.js") }; // merged with the config's own entries
  }
  const saved = { notices: process.env.TBAS_NOTICES_FILE, meta: process.env.TBAS_BUILD_META_DIR };
  process.env.TBAS_NOTICES_FILE = join(tmp, "THIRD-PARTY-NOTICES.txt");
  process.env.TBAS_BUILD_META_DIR = join(tmp, "build-meta");
  try {
    // vite.config.ts reads the env vars while it is loaded, so each build gets a fresh load.
    await build({ configFile: join(REPO, "vite.config.ts"), mode, logLevel: "silent", build: { outDir: buildDir, rollupOptions } });
  } finally {
    for (const [k, v] of [["TBAS_NOTICES_FILE", saved.notices], ["TBAS_BUILD_META_DIR", saved.meta]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  const metaDir = mode === "smoke" ? join(tmp, "build-meta", "smoke") : join(tmp, "build-meta");
  return { tmp, buildDir, metaDir, modulesFile: join(metaDir, "bundle-modules.json"), chunkMapFile: join(metaDir, "chunk-modules.json") };
}
