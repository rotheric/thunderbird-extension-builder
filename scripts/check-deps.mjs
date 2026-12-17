#!/usr/bin/env node
// check:deps — audits the source tree's dependency rules (spec section 3.1, architecture.md Boundary Rules).
//   AC-ARCH-1  src/domain and src/application import nothing from src/adapters, src/ui, src/background,
//              src/reference, src/composition.ts, the Pi packages, the MCP SDK, idb or TypeBox, and use
//              no `browser`/`messenger` global; src/domain does not import src/application either.
//              The set of top-level areas under src/ is closed (KNOWN_AREAS): anything else is UNKNOWN_AREA, so a
//              new directory (a `shared/` re-export, say) cannot launder a forbidden import past these rules.
//              Any bare `globalThis`/`self`/`window` token in domain or application is a violation too: reaching
//              `browser` through an alias or bracket access is not statically decidable.
//   AC-ARCH-2  only the file src/composition.ts (not a src/composition/ directory: UNKNOWN_AREA) imports a concrete adapter (src/adapters/**). src/feasibility
//              (the S2 smoke probe, never in the shipping bundle; check:bundle enforces that) is exempt.
//   Boundary 4 reference modules take no namespace import or star re-export of the application (REFERENCE_NAMESPACE_IMPORT);
//              they never import each other, nor the composition root, background, feasibility or ui, nor
//              the privileged factories `createGuardedActions` / `ModuleHost` (by name or by the path of
//              application/guarded-actions or application/module-registration): REFERENCE_FORBIDDEN_IMPORT.
//   AC-POL-5   reference modules never name `MailActions` or `McpClient`, and `ModuleContext` has no field
//              of either type; in src/composition.ts a `// <module:ID>` block names no raw port (`MailActions`,
//              `McpClient`, `raw*` variables) and the raw ports reach only GuardedActions. `ModuleContext` also has no
//              `GuardedActions` / `GuardedActionsHost` field: authority is bound by the host at dispatch.
//   Decision 10 src/composition.ts has well-formed, unique, non-nested `// <module:ID>` ... `// </module:ID>`
//              blocks; every src/reference/<id>/ has one; a module is mentioned (imported) nowhere outside
//              its own block, so deleting the directory and the block removes it completely.
//   AC-PROMPT-5 no file under src/adapters or src/application exports a VALUE whose name ends in `Prompt` or `PROMPT`
//              (PROMPT_NAMED_EXPORT): prompt templates, output schemas and default model roles live in
//              src/reference/<id>/prompts.ts, so a lower layer cannot grow its own. Types and interfaces are not values and
//              are exempt (`export type`, `export interface`, `export { type X }`); a re-export is judged by its exported name.
//   AC-PROMPT-6 a registered reference module (one with a composition block) that issues model prompts, i.e. whose code names
//              `promptExecutor` or the context's `agent` (`.agent`, `{ agent }`), has src/reference/<id>/prompts.ts
//              (PROMPT_MODULE_WITHOUT_PROMPTS): its templates, schemas and roles have that one documented home.
//   AC-CONS-8  the normative part of docs/architecture.md ("## Normative guide" up to "## Defect checklist") has at most 300 lines
//              (DOC_NORMATIVE_SIZE); a tree without that document is not checked.
//   AC-SEC-3   no `eval`, `Function(...)`, `new Function`, `importScripts`, remote or non-literal `import()`,
//              remote module specifier or remote <script src> anywhere under src/. `import.meta.glob` is banned
//              everywhere (it imports modules the layer rules cannot see), and so is any `import.meta` use other
//              than `import.meta.url`. Text-level rules: a
//              constructor reached indirectly is out of reach; the extension CSP and check:xpi back this up.
// Comments, string literals and regex literals are blanked before the identifier rules run, so prose
// that mentions `browser.` or `eval` is not a violation.
//   node scripts/check-deps.mjs [--root <project dir>]   (default: this repository)
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Directories under src/ that may import adapters without being the composition root, each with its reason. */
export const ADAPTER_IMPORT_EXEMPT = new Map([["feasibility", "the S2 smoke-only probe; check:bundle fails the production bundle if it appears (FEASIBILITY_IN_PRODUCTION)"]]);

/** The closed set of top-level areas under src/ (a file's area is its first path segment, extension removed). */
export const KNOWN_AREAS = new Set(["domain", "application", "adapters", "presentation", "ui", "background", "reference", "feasibility", "composition"]);

const FORBIDDEN_PACKAGES = [/^@earendil-works\//, /^@mariozechner\//, /^@modelcontextprotocol\//, /^idb(\/|$)/, /^(@sinclair\/)?typebox(\/|$)/];
/** The composition root: the one file allowed to import concrete adapters (a directory of that name is not it). */
const COMPOSITION_ROOT = /^composition\.[cm]?[jt]sx?$/;
const CODE_FILE = /\.(?:[cm]?[jt]sx?)$/;
/** Areas a reference module must not import (composition root, event page, shell, S2 probe). */
const REFERENCE_FORBIDDEN_LAYERS = new Set(["composition", "background", "feasibility", "ui"]);
/** application/guarded-actions and application/module-registration, with or without an extension or a deeper path. */
const PRIVILEGED_APPLICATION_FILE = /^application\/(?:guarded-actions|module-registration)(?:[./]|$)/;
/** Privileged factories and hosts: they create guarded actions or hand them out. */
const PRIVILEGED_FACTORY = /\b(?:createGuardedActions|ModuleHost)\b/g;

/**
 * Removes comments from `text`; `blank` additionally blanks string, template-text and regex contents.
 * Newlines are kept so offsets map to the same line numbers. `kept` keeps strings (for specifiers).
 */
export function strip(text) {
  let kept = "";
  let blank = "";
  const both = (k, b = k) => {
    kept += k;
    blank += b;
  };
  const spaces = (s) => s.replace(/[^\n]/g, " ");
  const stack = []; // brace depth to return to when a `${` template expression closes
  let depth = 0;
  let prev = ""; // last significant character
  let prevWord = "";
  let i = 0;
  const REGEX_AFTER_WORD = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do", "instanceof", "yield", "await"]);

  // Scans template text from i (just after an opening backtick or the `}` that closed a `${...}`) up to
  // the closing backtick or the next `${`, which switches back to code with its own brace depth.
  const templateText = () => {
    while (i < text.length) {
      const c = text[i];
      if (c === "\\") {
        both(text.slice(i, i + 2), spaces(text.slice(i, i + 2)));
        i += 2;
      } else if (c === "`") {
        both("`", "`");
        i++;
        prev = "`";
        return;
      } else if (c === "$" && text[i + 1] === "{") {
        both("${", "  ");
        i += 2;
        stack.push(depth);
        depth = 0;
        prev = "{";
        return;
      } else {
        both(c, c === "\n" ? "\n" : " ");
        i++;
      }
    }
  };

  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (c === "/" && n === "/") {
      const end = text.indexOf("\n", i);
      const stop = end < 0 ? text.length : end;
      both(spaces(text.slice(i, stop)));
      i = stop;
    } else if (c === "/" && n === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? text.length : end + 2;
      both(spaces(text.slice(i, stop)));
      i = stop;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      const lit = text.slice(i, j + 1);
      both(lit, c + spaces(lit.slice(1, -1)) + c);
      i = j + 1;
      prev = c;
      prevWord = "";
    } else if (c === "`") {
      both("`", "`");
      i++;
      templateText();
    } else if (c === "}" && stack.length && depth === 0) {
      depth = stack.pop();
      both("}", " ");
      i++;
      templateText();
    } else if (c === "/" && (prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev) || REGEX_AFTER_WORD.has(prevWord))) {
      let j = i + 1;
      let inClass = false;
      while (j < text.length && text[j] !== "\n" && (inClass || text[j] !== "/")) {
        if (text[j] === "\\") j++;
        else if (text[j] === "[") inClass = true;
        else if (text[j] === "]") inClass = false;
        j++;
      }
      j++;
      while (/[a-z]/i.test(text[j] ?? "")) j++;
      const lit = text.slice(i, j);
      both(lit, spaces(lit));
      i = j;
      prev = "/";
      prevWord = "";
    } else {
      if (c === "{") depth++;
      if (c === "}") depth--;
      both(c);
      if (/[\w$]/.test(c)) {
        prevWord = /[\w$]/.test(text[i - 1] ?? "") ? prevWord + c : c;
        prev = c;
      } else if (!/\s/.test(c)) {
        prev = c;
        prevWord = "";
      }
      i++;
    }
  }
  return { kept, blank };
}

const lineOf = (text, index) => text.slice(0, index).split("\n").length;

/** A model prompt issued by a module (AC-PROMPT-6): the context's typed executor, or an agent run (`ctx.agent`, a destructured `{ agent }`). Matched on blanked code. */
const PROMPT_USE = /(?<![\w$])promptExecutor(?![\w$])|\.\s*agent(?![\w$])|[{,]\s*agent\s*[,}:]/;

/** Names the AC-PROMPT-5 rule forbids for an exported value: ends in `Prompt` or `PROMPT`. */
const PROMPT_NAME = /(?:Prompt|PROMPT)$/;
/** A line starting with one of these at depth 0 begins a new statement (ASI), so a declaration list has ended. */
const STATEMENT_START = /^\s*(?:export|import|const|let|var|function|class|interface|type|enum|declare|abstract|async|namespace|module|return|if|for|while|switch|try|throw)\b/;

/** Binding names of one declarator target: an identifier, or the names bound by an object/array pattern. */
function bindingNames(pattern) {
  if (!/^[{[]/.test(pattern)) return /^[A-Za-z_$][\w$]*$/.test(pattern) ? [pattern] : [];
  // In `{ key: name = dflt, other }` an identifier followed by `:` is a property key, not a binding.
  return [...pattern.matchAll(/([A-Za-z_$][\w$]*)(\s*:)?/g)].filter((m) => !m[2]).map((m) => m[1]);
}

/**
 * The names of the VALUES a module exports, `blank` being its comment- and string-free text:
 * `export const|let|var` (every declarator, patterns included), `export function|class|enum|namespace NAME`,
 * `export { a, b as c }` (with or without `from`; a `type` specifier or `export type { }` is not a value) and
 * `export * as NAME from`. [{name, line}]
 */
export function exportedValueNames(blank) {
  const found = [];
  const add = (name, index) => name && found.push({ name, line: lineOf(blank, index) });
  for (const m of blank.matchAll(/\bexport\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:const\s+)?(?:function\s*\*?|class|enum|namespace|module)\s+([A-Za-z_$][\w$]*)/g)) add(m[1], m.index);
  for (const m of blank.matchAll(/\bexport\s+(?:declare\s+)?(?:const|let|var)\s+(?!enum\b)/g)) {
    let i = m.index + m[0].length;
    let depth = 0;
    let targetStart = i;
    let atTarget = true;
    for (; i < blank.length; i++) {
      const c = blank[i];
      if (atTarget) {
        // The binding target runs to the first `=`, `:`, `,` or `;` at depth 0 (or the end of the line for `let x`).
        if ("{[(".includes(c)) depth++;
        else if ("}])".includes(c)) depth--;
        if (depth === 0 && (c === "=" || c === ":" || c === "," || c === ";" || c === "\n")) {
          for (const name of bindingNames(blank.slice(targetStart, i).trim())) add(name, targetStart);
          atTarget = false;
          if (c === "," || c === ";" || c === "\n") {
            if (c === ";") break;
            atTarget = true;
            targetStart = i + 1;
            if (c === "\n" && STATEMENT_START.test(blank.slice(i + 1, blank.indexOf("\n", i + 1) < 0 ? undefined : blank.indexOf("\n", i + 1)))) break;
          }
        }
        continue;
      }
      // Inside a type annotation or initializer: skip to the next declarator, the end of the statement, or an ASI break.
      if ("{[(".includes(c)) depth++;
      else if ("}])".includes(c)) depth--;
      else if (depth === 0 && c === ";") break;
      else if (depth === 0 && c === ",") {
        const ahead = /^\s*(?:[A-Za-z_$][\w$]*|[{[][^=;]*?[}\]])[ \t]*(?:=|:|,|;|\n|$)/.exec(blank.slice(i + 1, i + 200));
        if (ahead) {
          atTarget = true;
          targetStart = i + 1;
        }
      } else if (depth === 0 && c === "\n" && STATEMENT_START.test(blank.slice(i + 1, blank.indexOf("\n", i + 1) < 0 ? undefined : blank.indexOf("\n", i + 1)))) break;
      else if (depth < 0) break;
    }
    // A target at the very end of the text (no terminator) still counts.
    if (atTarget && targetStart < blank.length) for (const name of bindingNames(blank.slice(targetStart).split("\n")[0].trim())) add(name, targetStart);
  }
  for (const m of blank.matchAll(/\bexport\s*(type\s*)?\{([^}]*)\}/g)) {
    if (m[1]) continue; // export type { ... }
    for (const spec of m[2].split(",")) {
      const text = spec.trim();
      if (!text || /^type\s/.test(text)) continue;
      const alias = /\bas\s+([A-Za-z_$][\w$]*)\s*$/.exec(text);
      add(alias ? alias[1] : /^([A-Za-z_$][\w$]*)/.exec(text)?.[1], m.index);
    }
  }
  for (const m of blank.matchAll(/\bexport\s*\*\s*as\s+([A-Za-z_$][\w$]*)/g)) add(m[1], m.index);
  return found;
}

// The whole argument of `import(...)` / `require(...)`, from just after the opening parenthesis: a literal only when it
// is a single string literal or a template without substitutions, followed directly by the end of the argument list
// (`import()` may carry an options argument after a comma). `"./" + file`, `` `./${file}` ``, `cond ? "a" : "b"` and
// `("a")` are not literals: the specifier is computed.
const LITERAL_ARGUMENT = { import: /\s*(?:"([^"\n]*)"|'([^'\n]*)'|`([^`$]*)`)\s*[,)]/y, require: /\s*(?:"([^"\n]*)"|'([^'\n]*)'|`([^`$]*)`)\s*\)/y };

/**
 * Module specifiers: [{spec, line, kind: "static"|"dynamic"|"require", literal}]. `kept` is the comment-free text (it still
 * holds string contents, which specifiers need); `blank` is the same text with string, template and regex contents blanked
 * (same length, same offsets). The `import`/`export`/`require` TOKENS are located in `blank`, so prose inside a string
 * ("Please import (optional) data") or a template is never taken for a statement; only then are the specifiers read from
 * the same offsets in `kept`.
 */
export function findImports(kept, blank = kept) {
  const found = [];
  const add = (re, kind) => {
    for (const m of blank.matchAll(re)) {
      const [from, to] = m.indices[1];
      found.push({ spec: kept.slice(from, to), line: lineOf(blank, m.index), kind, literal: true });
    }
  };
  // `star`: the clause between the keyword and `from` holds a `*` (`import * as X from`, `export * from`, `export * as X from`).
  for (const m of blank.matchAll(/\b(?:import|export)\b((?:\s+type\b)?[^"'`;]*?)\bfrom\s*["']([^"']*)["']/dg)) {
    const [from, to] = m.indices[2];
    found.push({ spec: kept.slice(from, to), line: lineOf(blank, m.index), kind: "static", literal: true, star: m[1].includes("*") });
  }
  add(/\bimport\s*["']([^"']*)["']/dg, "static");
  for (const [word, kind] of [["import", "dynamic"], ["require", "require"]]) {
    const argument = LITERAL_ARGUMENT[word];
    for (const m of blank.matchAll(new RegExp(String.raw`\b${word}\s*\(`, "g"))) {
      argument.lastIndex = m.index + m[0].length;
      const lit = argument.exec(kept);
      const line = lineOf(kept, m.index);
      found.push(lit ? { spec: lit[1] ?? lit[2] ?? lit[3], line, kind, literal: true } : { spec: "", line, kind, literal: false });
    }
  }
  return found;
}

/** Area of a path relative to src/ (posix, no extension): domain, application, adapters/<name>, ... */
export function areaOf(rel) {
  const parts = rel.replace(/\.[^/.]+$/, "").split("/");
  if (parts[0] === "adapters") return `adapters/${parts[1] ?? ""}`;
  if (parts[0] === "reference") return `reference/${parts[1] ?? ""}`;
  if (parts[0] === "composition" || parts.join("/") === "composition") return "composition";
  return parts[0];
}

function walk(dir) {
  return readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));
}

const MARKER = /^\s*\/\/\s*<(\/?)module:([^>\s]*)>\s*$/;

/** Parses `// <module:ID>` blocks of composition.ts. */
function moduleBlocks(rawText, add) {
  const blocks = [];
  let open = null;
  rawText.split("\n").forEach((line, idx) => {
    const m = MARKER.exec(line);
    if (!m) return;
    const [, closing, id] = m;
    const ln = idx + 1;
    if (!/^[a-z][a-z0-9-]*$/.test(id)) add("MODULE_BLOCK_MALFORMED", "src/composition.ts", ln, `invalid module id in marker: ${JSON.stringify(id)}`);
    if (!closing) {
      if (open) add("MODULE_BLOCK_MALFORMED", "src/composition.ts", ln, `block ${id} opens inside block ${open.id} (blocks must not nest)`);
      if (blocks.some((b) => b.id === id)) add("MODULE_BLOCK_MALFORMED", "src/composition.ts", ln, `duplicate block for module ${id}`);
      open = { id, start: ln, end: null };
      blocks.push(open);
    } else if (!open || open.id !== id) {
      add("MODULE_BLOCK_MALFORMED", "src/composition.ts", ln, `closing marker for ${id} without a matching open block`);
    } else {
      open.end = ln;
      open = null;
    }
  });
  if (open) add("MODULE_BLOCK_MALFORMED", "src/composition.ts", open.start, `block ${open.id} is never closed`);
  return blocks.filter((b) => b.end !== null);
}

/** @returns {{code: string, file: string, line: number, message: string}[]} */
export function checkDeps(root = REPO_ROOT) {
  const violations = [];
  const add = (code, file, line, message) => violations.push({ code, file, line, message });
  const srcDir = join(root, "src");
  if (!existsSync(srcDir)) {
    add("SRC_MISSING", "src", 0, `${srcDir} does not exist`);
    return violations;
  }
  const files = walk(srcDir);
  const prompting = new Map(); // module id -> first file:line that issues a prompt (AC-PROMPT-6)

  for (const file of files) {
    const rel = relative(srcDir, file).split("\\").join("/");
    const shown = `src/${rel}`;
    const raw = readFileSync(file, "utf8");
    // composition.ts is the one assembly point for all adapters and application modules.
    const lines = raw.split("\n").length - Number(raw.endsWith("\n"));
    if (rel !== "composition.ts" && lines > 600) add("SOURCE_SIZE", shown, 601, `source file has ${lines} lines (maximum 600)`);
    if (file.endsWith(".d.ts")) continue;

    const topArea = areaOf(rel).split("/")[0];
    if (rel.startsWith("composition/")) add("UNKNOWN_AREA", shown, 0, "src/composition/ is not an area: the composition root is the single file src/composition.ts, and only that file may import an adapter");
    else if (!KNOWN_AREAS.has(topArea)) add("UNKNOWN_AREA", shown, 0, `src/${topArea} is not a known area (${[...KNOWN_AREAS].join(", ")}); the layer rules cannot vouch for it`);

    if (/\.html?$/i.test(file)) {
      for (const m of raw.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']?\s*((?:https?:)?\/\/[^"'\s>]+)/gi)) add("SOURCE_REMOTE_SCRIPT", shown, lineOf(raw, m.index), `remote script ${m[1]}`);
      continue;
    }
    if (!CODE_FILE.test(file)) continue;

    const { kept, blank } = strip(raw);
    const area = areaOf(rel);
    const layer = area.split("/")[0];
    const imports = findImports(kept, blank);

    // AC-SEC-3: eval and remote code.
    for (const [re, what] of [
      [/(?<![\w$.])eval\b(?!\s*:)/g, "eval"],
      [/\bnew\s+Function\b/g, "new Function"],
      [/(?<![\w$.])Function\s*\(/g, "Function(...)"],
      [/(?<![\w$.])importScripts\b/g, "importScripts"],
    ]) {
      for (const m of blank.matchAll(re)) add(what === "importScripts" ? "SOURCE_REMOTE_IMPORT" : "SOURCE_EVAL", shown, lineOf(blank, m.index), `${what} is forbidden under the extension CSP (AC-SEC-3)`);
    }
    // Vite's `import.meta.glob` resolves a pattern to modules at build time: an import the layer rules above cannot
    // see (`../adapters/*.ts` from application). Nothing in src/ uses it, so it is banned everywhere, and with it every
    // way of reaching it: `import.meta` itself may only be followed by `.url`.
    for (const m of blank.matchAll(/(?<![\w$.])import\s*\.\s*meta\b(?!\s*\.\s*url\b)/g)) add("SOURCE_IMPORT_META_GLOB", shown, lineOf(blank, m.index), "import.meta.glob (and any use of import.meta other than import.meta.url: bracket access, aliasing, destructuring) is forbidden: it imports modules the layer rules cannot see");
    for (const imp of imports) {
      if (!imp.literal && imp.kind !== "static") add("SOURCE_DYNAMIC_IMPORT_NONLITERAL", shown, imp.line, `${imp.kind === "require" ? "require()" : "import()"} of a non-literal specifier (anything but one plain string) cannot be bundled (AC-SEC-3)`);
      else if (/^(?:https?:|data:|blob:|\/\/)/i.test(imp.spec)) add("SOURCE_REMOTE_IMPORT", shown, imp.line, `import of a remote URL: ${imp.spec}`);
      // Vite resolves `/x` against its root (src/), so `/adapters/...` would reach a layer without being a relative path the
      // rules below can place. Nothing in src/ uses root-relative specifiers, so they are rejected rather than resolved.
      else if (imp.literal && imp.spec.startsWith("/")) add("SOURCE_ROOT_RELATIVE_IMPORT", shown, imp.line, `import of a root-relative specifier ${imp.spec}: Vite resolves it against src/, past the layer rules; use a relative path`);
    }

    // Resolve relative imports to areas.
    const targets = imports
      .filter((i) => i.literal && i.spec.startsWith("."))
      .map((i) => ({ ...i, rel: posix.normalize(posix.join(posix.dirname(rel), i.spec.split("\\").join("/"))) }))
      .map((i) => ({ ...i, area: areaOf(i.rel), layer: areaOf(i.rel).split("/")[0] }));

    if (layer === "presentation") {
      for (const imp of imports) if (!imp.spec.startsWith(".") || !targets.some(t => t.spec === imp.spec && t.layer === "presentation"))
        add("PRESENTATION_IMPORT", shown, imp.line, "Shared DOM helpers must be dependency-free");
      if (/\b(?:browser|messenger|fetch)\b/.test(blank)) add("PRESENTATION_HOST", shown, 0, "Shared DOM helpers cannot access the host or network");
    }

    if (layer === "domain" || layer === "application") {
      // Allow-list, not a deny-list: an unknown area is never importable from the inner layers.
      for (const t of targets) if (t.layer !== "domain" && t.layer !== "application") add("FORBIDDEN_LAYER_IMPORT", shown, t.line, `${layer} imports ${t.rel} (${t.layer}); it may import only the domain${layer === "application" ? " and itself" : ""} (AC-ARCH-1)`);
      if (layer === "domain") for (const t of targets) if (t.layer === "application") add("DOMAIN_IMPORTS_APPLICATION", shown, t.line, `domain imports ${t.rel}; dependencies point from application to domain, never back`);
      for (const imp of imports) if (imp.literal && FORBIDDEN_PACKAGES.some((re) => re.test(imp.spec))) add("FORBIDDEN_PACKAGE_IMPORT", shown, imp.line, `${layer} imports ${imp.spec}; Pi, the MCP SDK, idb and TypeBox belong to adapters (AC-ARCH-1)`);
      for (const m of blank.matchAll(/(?<![\w$.])(?:(?:browser|messenger)\b(?!\s*:)|(?:globalThis|self|window)\b)/g)) add("BROWSER_GLOBAL", shown, lineOf(blank, m.index), `${layer} uses the ${m[0].trim()} global (directly, aliased or by bracket access); reach Thunderbird through a port (AC-ARCH-1)`);
    }

    // AC-ARCH-2: concrete adapters are imported by composition.ts only.
    // The exemption is the one file src/composition.ts, not the area: a src/composition/ directory is UNKNOWN_AREA and gets none.
    if (layer !== "adapters" && !COMPOSITION_ROOT.test(rel) && !ADAPTER_IMPORT_EXEMPT.has(layer)) {
      for (const t of targets) if (t.layer === "adapters") add("ADAPTER_IMPORT_OUTSIDE_COMPOSITION", shown, t.line, `${shown} imports ${t.rel}; only src/composition.ts may import a concrete adapter (AC-ARCH-2)`);
    }

    // AC-PROMPT-5: prompts, schemas and roles are a reference module's (src/reference/<id>/prompts.ts), never a lower layer's.
    if (layer === "adapters" || layer === "application") {
      for (const e of exportedValueNames(blank)) if (PROMPT_NAME.test(e.name)) add("PROMPT_NAMED_EXPORT", shown, e.line, `${shown} exports the value ${e.name}: a name ending in Prompt or PROMPT belongs in src/reference/<id>/prompts.ts, not in ${layer} (AC-PROMPT-5)`);
    }

    if (layer === "reference") {
      // A namespace import (or a star re-export) of the application takes in every export at once, so a privileged name
      // (`ModuleHost`, `createGuardedActions`) never appears in this file for the rules below to see. Name what you use.
      for (const t of targets) if (t.star && t.layer === "application") add("REFERENCE_NAMESPACE_IMPORT", shown, t.line, `${area} takes the whole of ${t.rel} (import * / export *); import the application's public names explicitly`);
      // A module is a leaf: it must not reach the root that assembles it, the event page, the shell, the S2 probe, or the
      // privileged factories (the application internals that mint or host guarded actions). It takes GuardedActions as an
      // argument and the domain's ports, nothing that could build either.
      for (const t of targets) if (REFERENCE_FORBIDDEN_LAYERS.has(t.layer)) add("REFERENCE_FORBIDDEN_IMPORT", shown, t.line, `${area} imports ${t.rel} (${t.layer}); reference modules may import only presentation helpers, the domain and the application's public surface, never the ${t.layer} layer`);
      for (const t of targets) if (PRIVILEGED_APPLICATION_FILE.test(t.rel)) add("REFERENCE_FORBIDDEN_IMPORT", shown, t.line, `${area} imports ${t.rel}; the guarded-actions and module-registration internals are privileged (import types from the application index)`);
      for (const m of blank.matchAll(PRIVILEGED_FACTORY)) add("REFERENCE_FORBIDDEN_IMPORT", shown, lineOf(blank, m.index), `reference modules never name the privileged ${m[0]}: they receive GuardedActions, they cannot create or host them`);
      for (const t of targets) if (t.layer === "reference" && t.area !== area) add("REFERENCE_CROSS_IMPORT", shown, t.line, `${area} imports ${t.area}; reference modules never import each other (go through application services or tools)`);
      const prompt = PROMPT_USE.exec(blank);
      if (prompt && !prompting.has(area)) prompting.set(area, { file: shown, line: lineOf(blank, prompt.index) });
      for (const m of blank.matchAll(/\b(?:MailActions|McpClient)\b/g)) add("REFERENCE_RAW_PORT", shown, lineOf(blank, m.index), `reference modules receive GuardedActions, never ${m[0]} (AC-POL-5)`);
    }

    if (layer === "application") {
      for (const m of blank.matchAll(/\binterface\s+ModuleContext\b[^{]*\{/g)) {
        let d = 1;
        let j = m.index + m[0].length;
        while (j < blank.length && d) d += blank[j] === "{" ? 1 : blank[j] === "}" ? -1 : 0, j++;
        const body = blank.slice(m.index, j);
        const raw2 = /\b(?:MailActions|McpClient)\b/.exec(body);
        if (raw2) add("MODULE_CONTEXT_RAW_PORT", shown, lineOf(blank, m.index + raw2.index), `ModuleContext has a ${raw2[0]} field; modules get GuardedActions only (AC-POL-5)`);
        // Authority is bound at dispatch: a module context that carries GuardedActions or their host lets a module pick the workflow id (or interactive) it acts as.
        const authority = /\bGuardedActions(?:Host)?\b/.exec(body);
        if (authority) add("MODULE_CONTEXT_AUTHORITY", shown, lineOf(blank, m.index + authority.index), `ModuleContext has a ${authority[0]} field; guarded actions reach a module bound, as an argument at dispatch, never fetched by an id the module chooses (AC-POL-5)`);
      }
    }
  }

  // The composition root and its module blocks.
  const compositionFile = ["composition.ts", "composition.js", "composition.mts"].map((n) => join(srcDir, n)).find(existsSync);
  const refDir = join(srcDir, "reference");
  const refIds = existsSync(refDir) ? readdirSync(refDir).filter((n) => statSync(join(refDir, n)).isDirectory()) : [];
  if (!compositionFile) {
    add("COMPOSITION_MISSING", "src/composition.ts", 0, "the composition root does not exist");
  } else {
    const raw = readFileSync(compositionFile, "utf8");
    const blocks = moduleBlocks(raw, add);
    const { kept, blank } = strip(raw);
    const blockAt = (line) => blocks.find((b) => line > b.start && line < b.end);
    for (const m of kept.matchAll(/\breference\/([A-Za-z0-9_-]+)/g)) {
      const line = lineOf(kept, m.index);
      const b = blockAt(line);
      if (!b) add("MODULE_BLOCK_LEAK", "src/composition.ts", line, `reference/${m[1]} is mentioned outside a module block; deleting the module would leave this behind (Decision 10)`);
      else if (b.id !== m[1]) add("MODULE_BLOCK_LEAK", "src/composition.ts", line, `block ${b.id} mentions reference/${m[1]}`);
    }
    for (const b of blocks) {
      const lines = blank.split("\n").slice(b.start, b.end - 1);
      lines.forEach((text, k) => {
        const m = /\b(?:MailActions|McpClient)\b|\braw[A-Z]\w*/.exec(text);
        if (m) add("MODULE_BLOCK_RAW_PORT", "src/composition.ts", b.start + 1 + k, `module block ${b.id} names ${m[0]}; a module receives GuardedActions only (AC-POL-5)`);
      });
    }
    for (const id of refIds) if (!blocks.some((b) => b.id === id)) add("MODULE_BLOCK_MISSING", "src/composition.ts", 0, `src/reference/${id}/ has no // <module:${id}> block in the composition root`);
    for (const [area, at] of prompting) {
      const id = area.slice("reference/".length);
      if (blocks.some((b) => b.id === id) && !existsSync(join(refDir, id, "prompts.ts"))) add("PROMPT_MODULE_WITHOUT_PROMPTS", at.file, at.line, `module ${id} issues model prompts but has no src/reference/${id}/prompts.ts, where its templates, schemas and roles belong (AC-PROMPT-6)`);
    }
  }
  checkNormativeGuide(root, add);
  return violations;
}

/** The normative part of docs/architecture.md, from its heading up to the defect checklist. */
export const NORMATIVE_START = "## Normative guide";
export const NORMATIVE_END = "## Defect checklist";
export const NORMATIVE_MAX_LINES = 300;

// AC-CONS-8: the normative part of docs/architecture.md stays within NORMATIVE_MAX_LINES (its heading line counted, the checklist heading not).
// A tree without docs/architecture.md (a seeded tree) is not checked; one without both headings is a violation, so the budget cannot lapse unseen.
function checkNormativeGuide(root, add) {
  const path = join(root, "docs", "architecture.md");
  if (!existsSync(path)) return;
  const lines = readFileSync(path, "utf8").split("\n");
  const start = lines.indexOf(NORMATIVE_START);
  const end = lines.indexOf(NORMATIVE_END);
  if (start < 0 || end <= start) {
    add("DOC_NORMATIVE_SIZE", "docs/architecture.md", 0, `the normative part must start at "${NORMATIVE_START}" and end before "${NORMATIVE_END}" (AC-CONS-8)`);
    return;
  }
  const count = end - start;
  if (count > NORMATIVE_MAX_LINES) add("DOC_NORMATIVE_SIZE", "docs/architecture.md", start + NORMATIVE_MAX_LINES + 1, `the normative part has ${count} lines (maximum ${NORMATIVE_MAX_LINES}, AC-CONS-8)`);
}

function main(argv) {
  const args = argv.slice(2);
  const rootIdx = args.indexOf("--root");
  const root = resolve(rootIdx >= 0 ? args[rootIdx + 1] : REPO_ROOT);
  const violations = checkDeps(root);
  for (const v of violations) console.error(`check-deps: ${v.code}: ${v.file}${v.line ? `:${v.line}` : ""}: ${v.message}`);
  if (!violations.length) console.log("check-deps: OK");
  return violations.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv));
