// AC-FEAS-6: every Thunderbird API the adapters and the event page reach has a row in the
// docs/compatibility.md Permission table. Pure rule in apiCallCoverage(); readApiSources() collects
// the files it reads.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { strip } from "../check-deps.mjs";

/** The source trees whose API calls must be in the Permission table (relative to the project root). */
export const API_SOURCE_DIRS = ["src/adapters/thunderbird", "src/background"];

/**
 * A `browser.` / `messenger.` member chain. The root is the global itself (not a property `x.browser`), or the
 * global read off `globalThis` / `window` / `self` or off a parenthesized expression (the adapters' typed
 * `(globalThis as ...).browser` lookup). `?.` and whitespace between members are allowed.
 */
const CHAIN = /(?:(?<![\w$.])|(?<=\b(?:globalThis|window|self)\s*\??\.\s*)|(?<=\)\s*\??\.\s*))(?:browser|messenger)(?:\s*\??\.\s*[A-Za-z_$][\w$]*)+/g;

const lineOf = (text, index) => text.slice(0, index).split("\n").length;

/**
 * Does table entry `entry` (a namespace path such as `mailTabs.update` or `runtime.*`) cover chain `chain`
 * (`runtime.onMessage.addListener`)? Exact match, a member or event of the entry, anything under a wildcard,
 * or a bare namespace (`alarms`, handed to an adapter as an object) that the entry is a call in.
 */
function covers(entry, chain) {
  if (entry.endsWith(".*")) {
    const ns = entry.slice(0, -2);
    return chain === ns || chain.startsWith(`${ns}.`) || ns.startsWith(`${chain}.`);
  }
  return chain === entry || chain.startsWith(`${entry}.`) || entry.startsWith(`${chain}.`);
}

/**
 * Chains in `sources` that no Permission-table row covers. Comments, string literals and template text are
 * blanked first, so an API name spelled in prose or a message is not a call.
 * A call reached through a structural alias (`api.messages.query` on an object obtained from `browser`, or a
 * computed `browser?.[name]`) is covered through the interface that types the alias: see `interfaceCalls`.
 * @param {Map<string, string>} sources project-relative POSIX path -> text
 * @param {{calls?: string[]}[]} permissionTable parsed rows (scripts/lib/compat.mjs)
 * @returns {{code: string, message: string}[]}
 */
export function apiCallCoverage(sources, permissionTable) {
  const entries = permissionTable.flatMap((row) => row.calls ?? []);
  const out = [];
  for (const [path, text] of sources) {
    const { blank } = strip(text);
    for (const found of interfaceCalls(blank)) {
      if (found.namespace === undefined) {
        out.push({ code: "API_INTERFACE_UNMAPPED", message: `${path}:${lineOf(blank, found.index)} declares the API interface ${found.name}, which scripts/lib/api-calls.mjs STRUCTURAL_APIS does not map to a namespace (AC-FEAS-6)` });
      } else if (!entries.some((e) => covers(e, found.chain))) {
        out.push({ code: "API_CALL_NOT_IN_TABLE", message: `${path}:${lineOf(blank, found.index)} uses browser.${found.chain} (declared in ${found.name}), which has no row in the docs/compatibility.md Permission table (AC-FEAS-6)` });
      }
    }
    for (const m of blank.matchAll(CHAIN)) {
      const written = m[0].replace(/\s+/g, "").replace(/\?\./g, ".");
      const chain = written.replace(/^(?:browser|messenger)\./, "");
      if (entries.some((e) => covers(e, chain))) continue;
      out.push({ code: "API_CALL_NOT_IN_TABLE", message: `${path}:${lineOf(blank, m.index)} uses ${written}, which has no row in the docs/compatibility.md Permission table (AC-FEAS-6)` });
    }
  }
  return out;
}

/** The .ts/.js files (not .d.ts) under API_SOURCE_DIRS of `root`, as project-relative POSIX path -> text. */
export function readApiSources(root) {
  const sources = new Map();
  for (const dir of API_SOURCE_DIRS) {
    const abs = join(root, dir);
    if (!existsSync(abs)) continue;
    for (const rel of readdirSync(abs, { recursive: true }).map(String).sort()) {
      const name = rel.split(/[\\/]/).join("/");
      if (!/\.[cm]?[jt]sx?$/.test(name) || /\.d\.[cm]?ts$/.test(name) || !statSync(join(abs, rel)).isFile()) continue;
      sources.set(posix.join(dir, name), readFileSync(join(abs, rel), "utf8"));
    }
  }
  return sources;
}

/**
 * The structural interfaces that type the API objects adapters are handed, by name, with the namespace their members sit under ("" for
 * one that mirrors `browser` itself). Any `interface <Name>Api` / `<Name>Apis` in the API sources must be listed here.
 */
export const STRUCTURAL_APIS = Object.freeze({ ThunderbirdMailApi: "", UiApis: "", TabsApi: "", RuntimeApi: "", NewMailApi: "", AlarmsApi: "alarms", PermissionsApi: "permissions", IdentityApi: "identity" });

/** Matching close of the bracket at `open` in `text` (comments and strings already blanked). */
function closing(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{" || text[i] === "(") depth++;
    else if ((text[i] === "}" || text[i] === ")") && --depth === 0) return i;
  }
  return text.length;
}

const MEMBER = /\s*([A-Za-z_$][\w$]*)\s*\??\s*(\(|:\s*\{|:\s*\()/y;

/** Method paths declared in the object type `text[start, end)`: a method, a function-typed property, or a member of a nested object type. */
function members(text, start, end, prefix, out) {
  let depth = 0;
  for (let i = start; i < end; i++) {
    const c = text[i];
    if (depth === 0 && (i === start || "{;,\n".includes(text[i - 1]))) {
      MEMBER.lastIndex = i;
      const m = MEMBER.exec(text);
      if (m && MEMBER.lastIndex <= end) {
        const at = MEMBER.lastIndex - 1;
        const index = i + m[0].indexOf(m[1]);
        if (m[2].endsWith("{")) {
          const close = closing(text, at);
          members(text, at + 1, close, `${prefix}${m[1]}.`, out);
          i = close;
          continue;
        }
        out.push({ chain: prefix + m[1], index });
        i = closing(text, at);
        continue;
      }
    }
    if (c === "{" || c === "(") depth++;
    else if (c === "}" || c === ")") depth--;
  }
}

/** Every method path the API interfaces in `blank` declare, with the interface name and its namespace (undefined when not in STRUCTURAL_APIS). */
export function interfaceCalls(blank) {
  const out = [];
  for (const m of blank.matchAll(/\binterface\s+([A-Za-z_$][\w$]*Apis?)\s*\{/g)) {
    const name = m[1];
    const namespace = Object.hasOwn(STRUCTURAL_APIS, name) ? STRUCTURAL_APIS[name] : undefined;
    if (namespace === undefined) {
      out.push({ name, namespace, index: m.index });
      continue;
    }
    const open = m.index + m[0].length - 1;
    const found = [];
    members(blank, open + 1, closing(blank, open), namespace === "" ? "" : `${namespace}.`, found);
    for (const f of found) out.push({ name, namespace, ...f });
  }
  return out;
}
