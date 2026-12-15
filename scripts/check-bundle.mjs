#!/usr/bin/env node
// check:bundle — audits the production bundle's module graph (AC-FEAS-2). Fails when the bundle
//   - imports a Node built-in (fs, child_process, net, tls, http, https, os, path),
//   - contains the stdio, server or Node-transport MCP modules,
//   - contains ajv (the MCP client must resolve its `browser` export condition, which selects the
//     cfworker validator; the Node/default condition pulls Ajv, which compiles with `new Function`),
//   - contains a Pi module outside the allowed subpaths, by import edge (PI_IMPORT_EDGE_FORBIDDEN):
//     a module outside @earendil-works/* may import only the four allowed pi-ai entry files and
//     never the pi-ai root as a value; a deny-list of known-bad Pi modules runs as a second layer,
//   - has an MCP module in a chunk before (or without) src/adapters/mcp/zod-jitless.ts in that
//     chunk (ZOD_JITLESS_ORDER: zod must be put in jitless mode before the MCP client creates a schema),
//   - contains src/feasibility (the S2 probe) outside the smoke build (FEASIBILITY_IN_PRODUCTION),
//     or the probe's reserved literals in emitted text (FEASIBILITY_TEXT_IN_PRODUCTION).
// The primary evidence is build-meta/bundle-modules.json, written by the build from the bundler's
// own module graph and bound to the emitted chunks by SHA-256. Chunk text is additionally scanned
// for literal built-in import specifiers. Fails closed when the record is missing or stale.
//   node scripts/check-bundle.mjs [<build-dir>] [--modules <bundle-modules.json>] [--allow-feasibility]
// --allow-feasibility is for the smoke build (vite build --mode smoke) only; npm run package never passes it.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildMetaDir } from "./lib/build-meta.mjs";
import { sha256 } from "./lib/chunk-map.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const NODE_BUILTINS = ["fs", "child_process", "net", "tls", "http", "https", "os", "path"];

/**
 * Importers allowed to reach a bundler-stubbed Node built-in, each with the reason it is inert.
 * Vite replaces an imported built-in with an empty module; the importer decides whether that is
 * a bug. Anything not listed here fails.
 */
export const BUILTIN_STUB_ALLOWLIST = new Map([
  [
    "node_modules/@earendil-works/pi-ai/dist/utils/provider-env.js",
    "require('node:fs') runs only when process.versions.bun is set and process.env is empty (a Bun sandbox workaround); an extension has no process",
  ],
]);

const NM = "node_modules/";
const nodeModulesPath = (id) => {
  const at = id.lastIndexOf(NM);
  return at < 0 ? null : id.slice(at + NM.length);
};
const packageOf = (rel) => (rel.startsWith("@") ? rel.split("/").slice(0, 2).join("/") : rel.split("/")[0]);

/** The pi-ai files (package-relative) that modules outside @earendil-works/* may import. */
export const PI_AI_ALLOWED_ENTRY_FILES = new Set([
  "dist/models.js",
  "dist/providers/openai.js",
  "dist/providers/anthropic.js",
  "dist/api/openai-completions.lazy.js",
]);
const PI_AI_PREFIX = "@earendil-works/pi-ai/";
const PI_AI_ROOT = "dist/index.js";
const ZOD_JITLESS_MODULE = "src/adapters/mcp/zod-jitless.ts";
const isMcpModule = (id) => nodeModulesPath(id)?.startsWith("@modelcontextprotocol/") ?? false;
/** True for a module that is not part of a Pi package (own code or any other dependency). */
const outsidePi = (id) => !(nodeModulesPath(id)?.startsWith("@earendil-works/") ?? false);

/** Modules that must never be in the bundle, each with a violation code. Tested on `node_modules/`-relative paths. */
const FORBIDDEN_MODULES = [
  { code: "MCP_FORBIDDEN_MODULE", test: (rel) => /^@modelcontextprotocol\/client\/dist\/stdio[.-]/.test(rel), why: "MCP stdio client transport (spawns a process)" },
  { code: "MCP_FORBIDDEN_MODULE", test: (rel) => packageOf(rel) === "cross-spawn", why: "cross-spawn (stdio transport dependency)" },
  { code: "MCP_FORBIDDEN_MODULE", test: (rel) => packageOf(rel) === "@modelcontextprotocol/server", why: "MCP server package" },
  { code: "MCP_FORBIDDEN_MODULE", test: (rel) => packageOf(rel) === "@modelcontextprotocol/node", why: "MCP Node HTTP transport" },
  { code: "AJV_IN_BUNDLE", test: (rel) => /^ajv(?:-[a-z]+)?\//.test(rel) || /^@modelcontextprotocol\/client\/dist\/ajvProvider/.test(rel), why: "Ajv compiles validators with new Function, which the extension CSP forbids; resolve the `browser` export condition so the cfworker validator is used" },
  // Pi: the primary rule is the import-edge allowlist above (PI_IMPORT_EDGE_FORBIDDEN). These deny
  // rules are a second layer: they catch a known-bad module even when a Pi package is its importer.
  { code: "PI_FORBIDDEN_SUBPATH", test: (rel) => /^@earendil-works\/pi-ai\/dist\/(?:compat|oauth|bun-oauth|lazy-oauth|bedrock-provider|lazy-bedrock-provider|cli)(?:\.js|\/)/.test(rel), why: "Pi entry point outside the allowed subpaths (/compat, /oauth, /bedrock-provider, ...)" },
  { code: "PI_FORBIDDEN_SUBPATH", test: (rel) => /^@earendil-works\/pi-ai\/dist\/providers\/(?!(?:openai|anthropic|faux)(?:\.|\/)|data\/)/.test(rel), why: "Pi provider module other than /providers/openai and /providers/anthropic (e.g. /providers/all, google, bedrock)" },
  { code: "PI_FORBIDDEN_SUBPATH", test: (rel) => /^@earendil-works\/pi-ai\/dist\/auth\/oauth\/(?!load\.js$)/.test(rel), why: "Pi OAuth flow module (loads node:http callback servers)" },
  { code: "PI_FORBIDDEN_SUBPATH", test: (rel) => /^@earendil-works\/pi-ai\/dist\/api\/(?:bedrock|google|azure|mistral|cloudflare|openai-codex|openrouter-|pi-|llama-cpp|typesafe)/.test(rel), why: "Pi API implementation outside /api/openai-completions.lazy and the allowed providers" },
];

// The probe's reserved literals, exactly as src/feasibility emits them: its two event names (as
// string literals) and its console markers. Prose that merely mentions "TBAS_SMOKE" is not one of
// them. This is a backstop for the module-graph rule (FEASIBILITY_IN_PRODUCTION); it has its own
// code (FEASIBILITY_TEXT_IN_PRODUCTION). The tokens are documented in docs/build-and-distribution.md.
export const FEASIBILITY_RESERVED_TEXT = /["'`]tbas-feasibility(?:-done)?["'`]|TBAS_SMOKE_(?:RESULT|CSP_VIOLATION|FATAL)\b|TBAS_SMOKE (?:event received|event-page-start|onSuspend)\b/;

// Literal built-in specifiers in emitted code: `from "node:fs"`, `import("fs")`, `require("http")`.
const BUILTIN_ALT = NODE_BUILTINS.join("|");
const BUILTIN_SPECIFIER = new RegExp(`(?:\\bfrom\\s*|\\bimport\\s*\\(\\s*|\\brequire\\s*\\(\\s*|\\bimport\\s+)["'\`](?:node:)?(?:${BUILTIN_ALT})(?:/[\\w/]*)?["'\`]`, "g");

function listFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out;
}

/**
 * @param {string} buildDir
 * @param {{modulesFile?: string|null, allowFeasibility?: boolean}} [opts] modulesFile: build-meta/bundle-modules.json
 *   (null: not available); allowFeasibility: the smoke build, which contains src/feasibility by design.
 * @returns {{code: string, message: string}[]}
 */
export function checkBundle(buildDir, { modulesFile = null, allowFeasibility = false } = {}) {
  if (!existsSync(join(buildDir, "manifest.json"))) {
    return [{ code: "BUILD_MISSING", message: `${buildDir}/manifest.json not found (run npm run build)` }];
  }
  const v = [];
  const add = (code, message) => v.push({ code, message });

  // --- chunk text: literal built-in specifiers (defense in depth; the graph below is primary)
  const jsFiles = listFiles(buildDir).filter((f) => /\.m?js$/.test(f));
  for (const file of jsFiles) {
    const text = readFileSync(file, "utf8");
    const seen = new Set();
    for (const m of text.matchAll(BUILTIN_SPECIFIER)) {
      const spec = m[0].replace(/^[^"'`]*["'`]/, "").replace(/["'`]$/, "");
      if (seen.has(spec)) continue;
      seen.add(spec);
      add("NODE_BUILTIN_IMPORT", `${relative(buildDir, file)} imports Node built-in "${spec}"`);
    }
    if (!allowFeasibility && FEASIBILITY_RESERVED_TEXT.test(text)) add("FEASIBILITY_TEXT_IN_PRODUCTION", `${relative(buildDir, file)} contains a feasibility-probe reserved literal (${FEASIBILITY_RESERVED_TEXT.exec(text)?.[0]}): the probe belongs to the smoke build only`);
  }

  // --- module graph
  if (!modulesFile || !existsSync(modulesFile)) {
    add("BUNDLE_MODULES_MISSING", `module-graph record ${modulesFile ?? "(none given)"} not found: cannot audit the bundle (run npm run build)`);
    return v;
  }
  let record;
  try {
    record = JSON.parse(readFileSync(modulesFile, "utf8"));
  } catch {
    add("BUNDLE_MODULES_MISSING", `module-graph record ${modulesFile} is not valid JSON`);
    return v;
  }
  const isObject = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
  if (!Array.isArray(record?.modules) || !isObject(record?.chunks)) {
    add("BUNDLE_MODULES_MISSING", `module-graph record ${modulesFile} has no modules/chunks`);
    return v;
  }
  if (!isObject(record.importers) || !isObject(record.dynamicImporters)) {
    add("BUNDLE_MODULES_MISSING", `module-graph record ${modulesFile} has no importers/dynamicImporters (import edges): cannot audit who imports Pi modules (rebuild)`);
    return v;
  }

  // Bound to this build: every emitted .js is recorded with the same hash, and nothing recorded is missing.
  const onDisk = new Map(jsFiles.map((f) => [relative(buildDir, f).replace(/\\/g, "/"), f]));
  for (const [name, f] of onDisk) {
    const rec = record.chunks[name];
    if (!rec) add("BUNDLE_MODULES_STALE", `${name} is in the build but not in the module-graph record (rebuild)`);
    else if (rec.sha256 !== sha256(readFileSync(f))) add("BUNDLE_MODULES_STALE", `${name} does not match the module-graph record (rebuild)`);
  }
  for (const name of Object.keys(record.chunks)) if (!onDisk.has(name)) add("BUNDLE_MODULES_STALE", `module-graph record lists ${name}, which is not in the build (rebuild)`);

  // Chunks the build lacks are already reported stale; every chunk that exists needs its module order.
  const unordered = Object.entries(record.chunks).filter(([name, rec]) => onDisk.has(name) && !Array.isArray(rec?.modules));
  for (const [name] of unordered) add("BUNDLE_MODULES_MISSING", `module-graph record ${modulesFile} lists no module order for chunk ${name}: cannot audit execution order (rebuild)`);

  const reported = new Set();
  for (const id of record.modules) {
    const rel = nodeModulesPath(id);
    if (rel === null) continue;
    for (const rule of FORBIDDEN_MODULES) {
      if (!rule.test(rel)) continue;
      const key = `${rule.code}:${rel}`;
      if (reported.has(key)) continue;
      reported.add(key);
      add(rule.code, `${rel} is in the bundle: ${rule.why}`);
    }
  }

  // --- Pi import edges: an allowlist. Pi packages may use pi-ai freely; anyone else may import
  // only the four entry files, and the root only through a Pi package (pi-agent-core).
  const edgeReported = new Set();
  for (const id of record.modules) {
    const rel = nodeModulesPath(id);
    if (rel === null || !rel.startsWith(PI_AI_PREFIX)) continue;
    const file = rel.slice(PI_AI_PREFIX.length);
    const allowedEntry = PI_AI_ALLOWED_ENTRY_FILES.has(file);
    for (const [kind, edges] of [["imports", record.importers], ["dynamically imports", record.dynamicImporters]]) {
      for (const importer of edges[id] ?? []) {
        if (!outsidePi(importer) || allowedEntry) continue;
        const key = `${importer}>${rel}`;
        if (edgeReported.has(key)) continue;
        edgeReported.add(key);
        const what = file === PI_AI_ROOT ? "the pi-ai root as a value (only pi-agent-core may; use the four allowed subpaths)" : `${PI_AI_PREFIX}${file}, which is not one of the four allowed pi-ai entry files (${[...PI_AI_ALLOWED_ENTRY_FILES].join(", ")})`;
        add("PI_IMPORT_EDGE_FORBIDDEN", `${importer} ${kind} ${what}`);
      }
    }
  }

  // --- zod must be in jitless mode before the MCP client creates a schema: per chunk, the guard
  // module precedes the first MCP module in the order the bundler placed them (= execution order).
  for (const [name, rec] of Object.entries(record.chunks)) {
    if (!Array.isArray(rec?.modules)) continue; // reported above (or the chunk is stale)
    const first = rec.modules.findIndex(isMcpModule);
    if (first < 0) continue;
    const guard = rec.modules.indexOf(ZOD_JITLESS_MODULE);
    if (guard < 0) add("ZOD_JITLESS_ORDER", `chunk ${name} contains ${rec.modules[first]} but not ${ZOD_JITLESS_MODULE}: zod would not be in jitless mode when the MCP client creates its schemas (import the client through src/adapters/mcp/client.ts)`);
    else if (guard > first) add("ZOD_JITLESS_ORDER", `chunk ${name} places ${rec.modules[first]} before ${ZOD_JITLESS_MODULE}: zod would not be in jitless mode when the MCP client creates its schemas (import the client through src/adapters/mcp/client.ts)`);
  }

  // --- the S2 probe and CSP watcher exist only in the smoke build
  if (!allowFeasibility) {
    for (const id of record.modules) if (id.startsWith("src/feasibility/")) add("FEASIBILITY_IN_PRODUCTION", `${id} is in the bundle: the feasibility probe belongs to the smoke build (vite build --mode smoke), never the shipping XPI`);
  }

  for (const importer of record.builtinStubImporters ?? []) {
    const rel = nodeModulesPath(importer);
    const allowed = rel !== null && [...BUILTIN_STUB_ALLOWLIST.keys()].some((k) => k === `node_modules/${rel}`);
    if (!allowed) add("NODE_BUILTIN_IMPORT", `${importer} imports a Node built-in (the bundler stubbed it out, so it would throw at run time)`);
  }
  for (const [name, rec] of Object.entries(record.chunks)) {
    for (const ext of rec.externalImports ?? []) {
      if (new RegExp(`^(?:node:)?(?:${BUILTIN_ALT})$`).test(ext)) add("NODE_BUILTIN_IMPORT", `${name} imports external "${ext}"`);
    }
  }
  return v;
}

function main(argv) {
  const args = argv.slice(2);
  const modIdx = args.indexOf("--modules");
  const modulesFile = modIdx >= 0 ? args.splice(modIdx, 2)[1] : join(buildMetaDir(REPO_ROOT), "bundle-modules.json");
  const flagIdx = args.indexOf("--allow-feasibility");
  const allowFeasibility = flagIdx >= 0;
  if (allowFeasibility) args.splice(flagIdx, 1);
  const violations = checkBundle(resolve(args[0] ?? join(REPO_ROOT, "build")), { modulesFile, allowFeasibility });
  for (const x of violations) console.error(`check-bundle: ${x.code}: ${x.message}`);
  if (!violations.length) console.log("check-bundle: OK");
  return violations.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv));
