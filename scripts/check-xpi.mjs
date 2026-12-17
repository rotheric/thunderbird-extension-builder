#!/usr/bin/env node
// check-xpi: lints a built XPI. Pure rules live in checkXpi(); the CLI is a thin wrapper.
//   node scripts/check-xpi.mjs [<xpi>] [--compat <docs/compatibility.md>] [--chunk-map <build-meta/chunk-modules.json>] [--root <project dir>]
// With no <xpi>, the single dist/*.xpi is checked. --root (default: this repository) is the project whose
// src/adapters/thunderbird and src/background API calls are checked against the Permission table (AC-FEAS-6).
// Exit 0 = clean, 1 = violations, 2 = usage.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildMetaDir } from "./lib/build-meta.mjs";
import { sha256 } from "./lib/chunk-map.mjs";
import { apiCallCoverage, readApiSources } from "./lib/api-calls.mjs";
import { compareVersions, parseCompatibility } from "./lib/compat.mjs";
import { SENTINELS, readXpiEntries } from "./lib/xpi.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FORBIDDEN_DIRS = ["fixtures", "examples", "tests"];

const text = (bytes) => Buffer.from(bytes).toString("utf8");
const violation = (code, message) => ({ code, message });

/**
 * CSP sources a fork may allow in script directives besides 'self'. 'wasm-unsafe-eval' is
 * deliberately absent: no dependency of this skeleton needs WebAssembly. A fork that does
 * adds it here and in manifest.json (see docs/compatibility.md, "CSP and WebAssembly").
 */
const CSP_EXTRA_ALLOWED_SOURCES = new Set([]);

function sourceViolations(name, sources, out, { evalOnly = false } = {}) {
  for (const source of sources) {
    const s = source.toLowerCase();
    if (evalOnly && s !== "'unsafe-eval'" && s !== "'wasm-unsafe-eval'") continue;
    if (s === "'unsafe-eval'") out.push(violation("CSP_UNSAFE_EVAL", `${name} contains 'unsafe-eval'`));
    else if (s === "'wasm-unsafe-eval'" && !CSP_EXTRA_ALLOWED_SOURCES.has(s)) {
      out.push(violation("CSP_WASM_UNSAFE_EVAL", `${name} contains 'wasm-unsafe-eval', which this skeleton rejects: no dependency needs WebAssembly. A fork that does opts in via CSP_EXTRA_ALLOWED_SOURCES (docs/compatibility.md, "CSP and WebAssembly")`));
    } else if (s !== "'self'" && !CSP_EXTRA_ALLOWED_SOURCES.has(s)) out.push(violation("CSP_NON_SELF_SCRIPT", `${name} allows non-self source ${source}`));
  }
}

/**
 * Script-source violations in one CSP string. Each script context resolves its own effective
 * source list by CSP fallback (script-src-elem / script-src-attr -> script-src -> default-src),
 * and every distinct effective directive is validated: a script-src-* directive for one context
 * never suppresses validation of the list that governs the other. script-src itself is also
 * validated when present (it is the fallback for both contexts). Workers resolve their own
 * chain (worker-src -> child-src -> script-src -> default-src), so the first directive present
 * in that chain is validated too: a worker-src or child-src allowing a remote origin is caught
 * even when script-src is 'self', and default-src governs workers when none of the others exist.
 * eval and WebAssembly compilation are governed by script-src -> default-src whatever the per-context
 * directives say, so that chain's eval keywords are always validated: a default-src 'unsafe-eval' is caught
 * even when script-src-elem, script-src-attr and worker-src all exist (its other sources then govern no script).
 */
function cspViolations(policy) {
  const out = [];
  const byName = new Map(); // first occurrence wins, as in CSP
  for (const [name, ...sources] of policy.split(";").map((d) => d.trim().split(/\s+/)).filter(([n]) => n)) {
    const key = name.toLowerCase();
    if (!byName.has(key)) byName.set(key, sources);
  }
  const effective = new Set();
  for (const chain of [["script-src-elem", "script-src", "default-src"], ["script-src-attr", "script-src", "default-src"], ["worker-src", "child-src", "script-src", "default-src"]]) {
    const hit = chain.find((n) => byName.has(n));
    if (hit) effective.add(hit);
  }
  if (byName.has("script-src")) effective.add("script-src");
  for (const name of effective) sourceViolations(name, byName.get(name), out);
  const evalHit = ["script-src", "default-src"].find((n) => byName.has(n));
  if (evalHit && !effective.has(evalHit)) sourceViolations(evalHit, byName.get(evalHit), out, { evalOnly: true });
  return out;
}

/** Never requestable, whatever the table says (spec Decision 5: no delete, send or forward). */
export const FORBIDDEN_PERMISSIONS = new Set(["messagesDelete", "messagesSend", "messages.send"]);
/** Host patterns that grant every site; never allowed as required host permissions. */
const ALL_HOSTS = new Set(["<all_urls>", "*://*/*", "http://*/*", "https://*/*"]);

const stringArray = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);

/**
 * Manifest permissions against docs/compatibility.md's permission table (spec Decision 15,
 * AC-FEAS-4). The table is data: an API call, the permission it needs, whether the extension
 * lists it as `required` (in `permissions`), `optional` (only in `optional_permissions`) or
 * `never`, and whether the platform lets it be optional.
 */
function permissionViolations(manifest, table) {
  const out = [];
  const requested = [...stringArray(manifest.permissions), ...stringArray(manifest.optional_permissions), ...stringArray(manifest.host_permissions), ...stringArray(manifest.optional_host_permissions)];
  if (requested.length && table.length === 0) {
    out.push(violation("PERMISSION_TABLE_MISSING", "docs/compatibility.md has no Permission table rows, so no permission can be checked"));
    return out;
  }
  const modes = new Map(); // permission -> Set of modes
  const platformOptional = new Map(); // permission -> "yes" | "no" | ...
  const hostModes = new Map();
  for (const row of table) {
    for (const perm of row.permissions) {
      if (!modes.has(perm)) modes.set(perm, new Set());
      modes.get(perm).add(row.mode);
      platformOptional.set(perm, row.canBeOptional);
    }
    for (const host of row.hosts) {
      if (!hostModes.has(host)) hostModes.set(host, new Set());
      hostModes.get(host).add(row.mode);
    }
  }
  const check = (where, { optional }) => {
    for (const perm of stringArray(manifest[where])) {
      if (FORBIDDEN_PERMISSIONS.has(perm) || modes.get(perm)?.has("never")) {
        out.push(violation("PERMISSION_FORBIDDEN", `${where} requests ${perm}, which this skeleton never requests`));
        continue;
      }
      const m = modes.get(perm);
      if (!m) {
        out.push(violation("PERMISSION_NOT_IN_TABLE", `${where} requests ${perm}, which has no row in the docs/compatibility.md Permission table`));
      } else if (!optional && !m.has("required")) {
        out.push(violation("PERMISSION_OPTIONAL_AS_REQUIRED", `${where} lists ${perm} as required, but the Permission table marks it optional (declare it in optional_permissions)`));
      } else if (optional && !m.has("optional") && platformOptional.get(perm) === "no") {
        out.push(violation("PERMISSION_CANNOT_BE_OPTIONAL", `${where} lists ${perm}, which the platform does not allow as optional`));
      }
    }
  };
  check("permissions", { optional: false });
  check("optional_permissions", { optional: true });

  for (const host of stringArray(manifest.host_permissions)) {
    if (ALL_HOSTS.has(host) || hostModes.get(host)?.has("optional")) {
      out.push(violation("HOST_PERMISSION_MODEL_ORIGIN", `host_permissions lists ${host}: model and MCP origins are user-configured and belong in optional_host_permissions, requested at run time`));
    } else if (!hostModes.has(host)) {
      out.push(violation("PERMISSION_NOT_IN_TABLE", `host_permissions lists ${host}, which has no row in the docs/compatibility.md Permission table`));
    }
  }
  const optionalHosts = stringArray(manifest.optional_host_permissions);
  for (const host of optionalHosts) {
    if (ALL_HOSTS.has(host) && host !== "https://*/*") {
      out.push(violation("OPTIONAL_HOST_PERMISSION_TOO_BROAD", `optional_host_permissions lists ${host}: only https for any host and http for localhost, 127.0.0.1 and [::1] are allowed (no http for remote hosts, no <all_urls>)`));
    } else if (!hostModes.has(host)) {
      out.push(violation("PERMISSION_NOT_IN_TABLE", `optional_host_permissions lists ${host}, which has no row in the docs/compatibility.md Permission table`));
    }
  }
  // The set is exact (S10): the table's optional hosts are what the onboarding and settings pages request, so the manifest declares
  // all of them, and nothing the table does not list. Unconditional: a manifest with NO `optional_host_permissions` key (or an empty
  // one) is missing every one of them, and a request for an endpoint's origin would be rejected by the browser at run time.
  for (const [host, m] of hostModes) {
    if (m.has("optional") && !optionalHosts.includes(host)) out.push(violation("OPTIONAL_HOST_PERMISSION_MISSING", `optional_host_permissions does not list ${host}, which the Permission table gives as an optional host permission`));
  }
  return out;
}

/** A manifest path as an archive path: no leading "./" or "/", no query or fragment. */
const stripSuffix = (p) => p.split(/[?#]/)[0];
const archivePath = (p) => stripSuffix(p).replace(/^(?:\.?\/)+/, "");
// The `?query` / `#fragment` suffix is removed before the glob/URL test: `options.html?tab=x` is a
// plain path to `options.html`, whereas `*.html` and `https://...` are not paths at all.
const isPlainPath = (p) => typeof p === "string" && stripSuffix(p).trim() !== "" && !/[*]|^[a-z][a-z0-9+.-]*:/i.test(stripSuffix(p));

/**
 * Archive paths the manifest declares and the browser must be able to load: background
 * scripts/page/service worker and every page it points at (options, action/browser_action/
 * compose/message-display popups, plain-path web_accessible_resources). Globs and URLs are
 * not paths and are skipped.
 */
function declaredFiles(manifest) {
  const found = [];
  const add = (where, p) => {
    if (isPlainPath(p)) found.push({ where, path: archivePath(p) });
  };
  const bg = manifest.background;
  if (bg && typeof bg === "object") {
    for (const s of Array.isArray(bg.scripts) ? bg.scripts : []) add("background.scripts", s);
    add("background.page", bg.page);
    add("background.service_worker", bg.service_worker);
  }
  const ui = manifest.options_ui;
  if (ui && typeof ui === "object") add("options_ui.page", ui.page);
  add("options_page", manifest.options_page);
  for (const key of ["action", "browser_action", "page_action", "compose_action", "message_display_action"]) {
    const a = manifest[key];
    if (a && typeof a === "object") add(`${key}.default_popup`, a.default_popup);
  }
  const war = Array.isArray(manifest.web_accessible_resources) ? manifest.web_accessible_resources : [];
  for (const item of war) {
    if (typeof item === "string") add("web_accessible_resources", item);
    else if (item && typeof item === "object" && Array.isArray(item.resources)) for (const r of item.resources) add("web_accessible_resources", r);
  }
  return found;
}

/**
 * The package a code position belongs to, from the chunk map the build records (exact
 * vendor spans, bound to the chunk by SHA-256). Fail closed: without a map, or for a file
 * the map does not cover, a position is own code and is never allowlisted. Source text
 * (comments, string literals) is never trusted for attribution: it is forgeable.
 * @returns {{pkg: string|null}}
 */
function attribute(path, bytes, index, chunkMap) {
  const rec = chunkMap?.files?.[path];
  if (!rec) return { pkg: null };
  if (rec.sha256 !== sha256(bytes)) return { pkg: null };
  const span = rec.spans.find((sp) => sp.start <= index && index < sp.end);
  return { pkg: span ? span.pkg : null };
}

/**
 * Code-generation sites. Each pattern is matched against the chunk text and attributed to a
 * package through the chunk map, exactly like eval.
 *  - call: eval(, indirect (0, eval)( / window.eval(, Function( and new Function(
 *  - value: the Function constructor used as a bare identifier value, which a call pattern misses
 *    (`const F = Function`, `f(Function)`, `[a, Function]`, `[Function, a]`, `return Function`).
 *    Not flagged: `typeof Function`, `x instanceof Function`, `Function.prototype`, a property
 *    key `Function:`, a member `.Function` and longer names such as `isFunction`. Residual
 *    limitation: this is a text match, so a string or comment that spells ", Function)" is
 *    flagged too (it then needs a row in the Eval allowlist), and a constructor reached any other
 *    way (`(() => {}).constructor`, `globalThis["Func" + "tion"]`) is not found by any text rule;
 *    the CSP, which blocks it at run time, and the smoke's violation detector are the backstop.
 */
const EVAL_PATTERNS = [
  { re: /\beval\s*(?:\)\s*)?\(|\bFunction\s*\(/g, describe: (m) => m[0].trim() },
  {
    re: /\?\s*(?<!\btypeof\s*\(\s*)Function(?![\w$])(?!\s*[(.])|(?:(?:[=(,[:|&!]|=>)\s*|\breturn\s+)(?<!\btypeof\s*\(\s*)Function(?![\w$])(?!\s*[(.:])|(?<![\w$.])(?<!\btypeof\s*\(?\s*)(?<!\binstanceof\s+)Function(?![\w$])(?=\s*[,)\];])/g,
    describe: () => "the Function constructor as a value",
  },
];

/**
 * `import(` then any whitespace and block or line comments (`/* @vite-ignore *\/`), then a string or template
 * specifier that starts with http:, https: or `//` (protocol-relative).
 */
const DYNAMIC_IMPORT_REMOTE = /\bimport\s*\(\s*(?:(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*(?:\n|$))\s*)*["'`]\s*(?:https?:|\/\/)/i;

/**
 * Pure lint. chunkMap: parsed build-meta/chunk-modules.json, or null.
 * @param {Map<string, Uint8Array>} entries @param {string} compatMarkdown
 * sources: project-relative path -> text of the files AC-FEAS-6 covers (readApiSources); the API-call rule
 * runs only when it is given.
 * @param {{chunkMap?: any, sources?: Map<string, string>|null}} [opts]
 * @returns {{code: string, message: string}[]} */
export function checkXpi(entries, compatMarkdown, { chunkMap = null, sources = null } = {}) {
  const v = [];
  const paths = [...entries.keys()];
  const compat = parseCompatibility(compatMarkdown);

  // --- manifest
  const manifestBytes = entries.get("manifest.json");
  let manifest = null;
  let allowlist = new Set();
  if (!manifestBytes) {
    const nested = paths.find((p) => p.endsWith("/manifest.json"));
    v.push(violation("MANIFEST_NOT_AT_ROOT", nested ? `manifest found at ${nested}, not at the XPI root` : "no manifest.json"));
  } else {
    try {
      manifest = JSON.parse(text(manifestBytes));
    } catch {
      v.push(violation("MANIFEST_INVALID", "manifest.json is not valid JSON"));
    }
    if (manifest !== null && (typeof manifest !== "object" || Array.isArray(manifest))) {
      v.push(violation("MANIFEST_INVALID", "manifest.json is not a JSON object"));
      manifest = null;
    } else if (manifest === null && v.every((x) => x.code !== "MANIFEST_INVALID")) {
      v.push(violation("MANIFEST_INVALID", "manifest.json is not a JSON object"));
    }
  }
  if (manifest) {
    if (manifest.manifest_version !== 3) v.push(violation("MANIFEST_VERSION", `manifest_version is ${manifest.manifest_version}, expected 3`));
    if ("experiment_apis" in manifest) v.push(violation("EXPERIMENT_APIS", "experiment_apis is present"));
    const csp = manifest.content_security_policy;
    for (const policy of typeof csp === "string" ? [csp] : Object.values(csp ?? {})) v.push(...cspViolations(String(policy)));

    // AC-BUILD-5: manifest and docs/compatibility.md agree.
    const gecko = manifest.browser_specific_settings?.gecko;
    if (!gecko?.id) v.push(violation("GECKO_ID_MISSING", "browser_specific_settings.gecko.id is missing"));
    if (!compat.strictMinVersion) {
      v.push(violation("COMPAT_TARGET_MISSING", "docs/compatibility.md has no Target ESR row"));
    } else {
      if (gecko?.strict_min_version !== compat.strictMinVersion) {
        v.push(violation("STRICT_MIN_VERSION_MISMATCH", `manifest strict_min_version ${gecko?.strict_min_version} != recorded ${compat.strictMinVersion}`));
      }
      for (const tested of compat.testedVersions) {
        if (compareVersions(tested, compat.strictMinVersion) < 0) {
          v.push(violation("TESTED_VERSION_BELOW_MIN", `tested version ${tested} is lower than strict_min_version ${compat.strictMinVersion}`));
        }
      }
    }
    v.push(...permissionViolations(manifest, compat.permissionTable));
    for (const { where, path } of declaredFiles(manifest)) {
      if (!entries.has(path)) v.push(violation("MANIFEST_FILE_MISSING", `manifest ${where} names ${path}, which is not in the XPI`));
    }
    for (const e of compat.evalAllowlist) {
      const pkg = e.pkg.replace(/`/g, "");
      if (!e.reason.trim()) v.push(violation("EVAL_ALLOWLIST_NO_REASON", `allowlist row for ${pkg} has no reason; an unjustified entry does not allowlist anything`));
      else allowlist.add(pkg);
    }
  }

  // --- AC-FEAS-6: every API call of the adapters and the event page has a Permission-table row
  if (sources) v.push(...apiCallCoverage(sources, compat.permissionTable));

  // --- required files
  if (!entries.has("LICENSE")) v.push(violation("LICENSE_MISSING", "LICENSE is not in the XPI"));
  if (!entries.has("THIRD-PARTY-NOTICES.txt")) v.push(violation("NOTICES_MISSING", "THIRD-PARTY-NOTICES.txt is not in the XPI"));

  // --- chunk map: every mapped chunk is bound to the archive by SHA-256, whether or not it has eval
  const staleChunks = new Set();
  for (const [file, rec] of Object.entries(chunkMap?.files ?? {})) {
    if (!/\.m?js$/.test(file)) continue;
    const bytes = entries.get(file);
    if (!bytes) v.push(violation("CHUNK_MAP_CHUNK_MISSING", `the build's chunk map lists ${file}, which is not in the XPI`));
    else if (rec?.sha256 !== sha256(bytes)) {
      staleChunks.add(file);
      v.push(violation("EVAL_ATTRIBUTION_STALE", `${file} does not match the build's chunk map (rebuild)`));
    }
  }

  // --- per-file rules
  for (const path of paths) {
    const segments = path.split("/");
    const base = segments[segments.length - 1] ?? "";
    if (path.endsWith(".map")) v.push(violation("SOURCEMAP", `${path} is a source map`));
    if (segments.slice(0, -1).some((s) => FORBIDDEN_DIRS.includes(s))) v.push(violation("FORBIDDEN_PATH", `${path} comes from fixtures/, examples/ or tests/`));
    if (base === ".env" || base.startsWith(".env.")) v.push(violation("DOTENV_FILE", `${path} is an env file`));

    const content = text(entries.get(path) ?? new Uint8Array());
    for (const s of SENTINELS) {
      if (path.includes(s)) v.push(violation("SENTINEL_CREDENTIAL", `${path}: the entry name contains test sentinel ${s}`));
      if (content.includes(s)) v.push(violation("SENTINEL_CREDENTIAL", `${path} contains test sentinel ${s}`));
    }

    if (/\.(?:x?html?)$/i.test(path) && /<script\b[^>]*\bsrc\s*=\s*["']?\s*(?:https?:)?\/\//i.test(content)) {
      v.push(violation("REMOTE_SCRIPT", `${path} loads a remote <script src>`));
    }
    if (/\.m?js$/.test(path)) {
      if (DYNAMIC_IMPORT_REMOTE.test(content)) v.push(violation("DYNAMIC_IMPORT_HTTP", `${path} has a dynamic import of an http(s) or protocol-relative URL`));
      for (const { re, describe } of EVAL_PATTERNS) {
        for (const m of content.matchAll(re)) {
          if (staleChunks.has(path)) continue; // reported once above; cannot attribute against a stale map
          const { pkg } = attribute(path, entries.get(path), m.index, chunkMap);
          if (!pkg || !allowlist.has(pkg)) {
            v.push(violation("EVAL_USE", `${path} uses ${describe(m)} outside the docs/compatibility.md allowlist (package: ${pkg ?? "own code"})`));
          }
        }
      }
    }
  }
  return v;
}

function main(argv) {
  const args = argv.slice(2);
  const compatIdx = args.indexOf("--compat");
  const compatPath = compatIdx >= 0 ? args.splice(compatIdx, 2)[1] : join(REPO_ROOT, "docs/compatibility.md");
  const mapIdx = args.indexOf("--chunk-map");
  const mapPath = mapIdx >= 0 ? args.splice(mapIdx, 2)[1] : join(buildMetaDir(REPO_ROOT), "chunk-modules.json");
  const rootIdx = args.indexOf("--root");
  const root = resolve(rootIdx >= 0 ? args.splice(rootIdx, 2)[1] : REPO_ROOT);
  let xpiPath = args[0];
  if (!xpiPath) {
    const dist = join(REPO_ROOT, "dist");
    const xpis = readdirSync(dist).filter((f) => f.endsWith(".xpi"));
    if (xpis.length !== 1) {
      console.error(`check-xpi: expected exactly one XPI in dist/, found ${xpis.length}`);
      return 2;
    }
    xpiPath = join(dist, xpis[0]);
  }
  const mapExists = existsSync(mapPath);
  if (mapIdx >= 0 && !mapExists) {
    console.error(`check-xpi: CHUNK_MAP_MISSING: --chunk-map ${mapPath} does not exist (run npm run build)`);
    return 1;
  }
  const chunkMap = mapExists ? JSON.parse(readFileSync(mapPath, "utf8")) : null;
  if (!chunkMap) console.error(`check-xpi: no chunk map at ${mapPath}; every eval occurrence counts as own code (never allowlisted)`);
  const sources = readApiSources(root);
  const violations = checkXpi(readXpiEntries(readFileSync(xpiPath)), readFileSync(compatPath, "utf8"), { chunkMap, sources });
  for (const x of violations) console.error(`check-xpi: ${x.code}: ${x.message}`);
  if (violations.length) return 1;
  console.log(`check-xpi: ${xpiPath} OK`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv));
