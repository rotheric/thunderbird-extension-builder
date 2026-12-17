#!/usr/bin/env node
// check:docs — the agent-facing documents say what the repository is (AC-DOC-1..6, AC-DOC-8; spec sections 11.2 and 12).
//   Markers      a marker counts only when it is a heading (outside fenced code) whose own section, up to the next heading of any
//                level, has at least MARKER_MIN_WORDS words, and names the marker's required terms. MARKERS is the table: each entry
//                has a seeded negative with an empty section in tests/build/check-docs.test.ts. A second heading that matches the same
//                marker is a violation too, so an emptied section is never satisfied by another one.
//   AC-DOC-1     AGENTS.md's command table (under "Build and test commands") lists exactly the package.json scripts, every reference module under src/reference/,
//                a pointer to each skill's SKILL.md, the phrase "may restructure, replace and remove", the ports, the reference modules
//                and the Thunderbird API documentation.
//   AC-DOC-3     skills/ holds the seven skills of section 12, each SKILL.md with frontmatter `name` (its directory) and `description`.
//                The frontmatter is parsed as strict YAML of single-line `key: scalar` pairs: a plain scalar with ": " or " #", an
//                unclosed or unescaped quote, or any other line is malformed (a YAML parser would reject or misread it).
//   AC-DOC-4     docs/ui-catalog.md has one entry per section 12.2 integration, each with Location, Rendering (native or extension-owned),
//                Permissions, Limitations and "Changes mail metadata" (yes or no), and an image. Every image is in docs/assets/ and is
//                captioned "Screenshot" (a raster file) or "Conceptual illustration" on the line after it. Host chrome and the optional
//                privileged integration may be conceptual only while MV-3 is pending; the extension-owned pages need a screenshot.
//   Citations    in every checked document, each `npm run X` is a package.json script, and each backticked repository path and relative
//                link exists. A path with a placeholder (<, *, {, $) is not checked; a `#symbol` or `:line` suffix is dropped.
//   Scope        check:docs verifies presence and facts (the markers, commands, paths, skills and images exist and agree with the
//                repository), not whether the safety prose is correct, complete or wise (the destructive-operation, privacy and
//                Experiment guidance): a reviewer must read those sections whenever they or the behaviour they describe change.
//   node scripts/check-docs.mjs [--root <project dir>]   (default: this repository)
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const MARKER_MIN_WORDS = 40;

/** The seven skills of spec section 12, in its order. */
export const REQUIRED_SKILLS = ["requirements-interview", "create-filter", "create-classifier", "create-workflow", "create-view", "connect-provider-or-mcp", "build-and-verify"];

/** Documents that must exist (AC-DOC-8 and the ones the markers live in). */
const REQUIRED_DOCS = ["AGENTS.md", "docs/architecture.md", "docs/capabilities.md", "docs/customization.md", "docs/provider-and-mcp-auth.md", "docs/privacy-and-safety.md", "docs/ui-catalog.md", "docs/experiments.md", "docs/build-and-distribution.md"];

const INTERVIEW = "skills/requirements-interview/SKILL.md";
const CATALOG = "docs/ui-catalog.md";

/** The section 11.2 deletion instructions and the mass-move / external-sharing marker (AC-DOC-2), required in two documents. */
const DESTRUCTIVE = [
  { id: "affected-messages", heading: /^affected messages\b/i, terms: [/sync/i, /irreversib/i] },
  { id: "permanent-deletion", heading: /^permanent deletion versus\b/i, terms: [/trash/i, /archiv/i, /\btag/i] },
  { id: "dry-run", heading: /\bdry-run alternative\b/i, terms: [/review/i, /scope/i] },
  { id: "explicit-approval", heading: /^explicit approval of scope\b/i, terms: [/scope/i, /trigger/i, /exclusion/i, /perman/i] },
  { id: "deterministic-guards", heading: /^deterministic guards\b/i, terms: [/\btest/i, /identity/i] },
  { id: "mass-moves", heading: /^mass moves and external sharing\b/i, terms: [/\bmov/i, /shar/i] },
];

/** The section 12.2 integrations. `conceptual: true` may be illustrated conceptually only (host chrome while MV-3 is pending, or not built). */
const CATALOG_ENTRIES = [
  { id: "catalog-space", heading: /^spaces toolbar and a custom space\b/i, conceptual: true },
  { id: "catalog-toolbar-menu", heading: /^message toolbar action and context menu\b/i, conceptual: true },
  { id: "catalog-tags", heading: /^native tags, tag folders and saved searches\b/i, conceptual: true },
  { id: "catalog-inline", heading: /^inline message panel\b/i, conceptual: true },
  { id: "catalog-results", heading: /^extension-owned results list\b/i, conceptual: false },
  { id: "catalog-settings", heading: /^onboarding and settings\b/i, conceptual: false },
  { id: "catalog-sidebar", heading: /^illustrative docked sidebar and native custom column\b/i, conceptual: true },
];

const m = (ac, file, id, heading, terms) => ({ id, ac, file, heading, ...(terms ? { terms } : {}) });

/** Every marker: id, the AC it serves, its document, its heading pattern and the terms its section must name. */
export const MARKERS = [
  m("AC-DOC-1", "AGENTS.md", "agents-commands", /^build and test commands\b/i, [/npm test/]),
  m("AC-DOC-1", "AGENTS.md", "agents-ports", /^ports\b/i, [/src\/domain\//]),
  m("AC-DOC-1", "AGENTS.md", "agents-reference-modules", /^reference modules\b/i, [/src\/reference\//]),
  m("AC-DOC-1", "AGENTS.md", "agents-api-docs", /^thunderbird api documentation\b/i, [/webextension-api\.thunderbird\.net\/en\/mv3/, /developer\.thunderbird\.net/]),
  ...DESTRUCTIVE.map((d) => m("AC-DOC-2", "AGENTS.md", `agents-${d.id}`, d.heading, d.terms)),
  ...DESTRUCTIVE.map((d) => m("AC-DOC-2", "docs/privacy-and-safety.md", `privacy-${d.id}`, d.heading, d.terms)),
  m("AC-DOC-3", INTERVIEW, "interview-one-question", /^one question at a time\b/i),
  m("AC-DOC-3", INTERVIEW, "interview-summarize", /^summari[sz]e decisions\b/i, [/re-ask/i]),
  m("AC-DOC-3", INTERVIEW, "interview-outcome", /^outcome, examples and counterexamples\b/i, [/counterexample/i]),
  m("AC-DOC-3", INTERVIEW, "interview-catalog", /^show the ui catalogue\b/i, [/docs\/ui-catalog\.md/, /alternative/i]),
  m("AC-DOC-3", INTERVIEW, "interview-presentation", /^presentation, triggers, autonomy\b/i, [/data scope/i, /provider/i, /\bMCP\b/]),
  m("AC-DOC-3", INTERVIEW, "interview-runtime", /^runtime-configurable versus fixed\b/i, [/settings/i, /source/i]),
  m("AC-DOC-3", INTERVIEW, "interview-tradeoffs", /^tradeoffs\b/i, [/cloud/i, /\bIMAP\b/, /delet/i, /upload/i, /Experiment/, /lifetime/i, /update/i]),
  m("AC-DOC-3", INTERVIEW, "interview-simplest", /^the simplest design\b/i, [/remove/i]),
  m("AC-DOC-3", INTERVIEW, "interview-verified", /^possible versus verified\b/i, [/verified/i]),
  m("AC-DOC-3", INTERVIEW, "interview-approval", /^approval for destructive automation\b/i, [/Experiment/, /delet/i]),
  m("AC-DOC-3", INTERVIEW, "interview-delivery", /^xpi delivery\b/i, [/install/i, /limitation/i]),
  ...CATALOG_ENTRIES.map((e) => m("AC-DOC-4", CATALOG, e.id, e.heading)),
  m("AC-DOC-5", "docs/experiments.md", "experiments-permissions", /^unrestricted permissions\b/i, [/permission/i]),
  m("AC-DOC-5", "docs/experiments.md", "experiments-maintenance", /^maintenance risk\b/i),
  m("AC-DOC-5", "docs/experiments.md", "experiments-alternatives", /^supported alternatives\b/i, [/space/i]),
  m("AC-DOC-5", "docs/experiments.md", "experiments-approval", /^explicit approval\b/i, [/approv/i]),
  m("AC-DOC-6", "docs/build-and-distribution.md", "build-temporary", /^temporary loading\b/i, [/debug/i]),
  m("AC-DOC-6", "docs/build-and-distribution.md", "build-install-file", /^install from file\b/i, [/Install Add-on From File/]),
  m("AC-DOC-6", "docs/build-and-distribution.md", "build-atn", /^optional atn unlisted signing\b/i, [/unlisted/i]),
  m("AC-DOC-6", "docs/build-and-distribution.md", "build-gecko-id", /^a distinct gecko\.id for forks\b/i, [/gecko/i]),
  m("AC-DOC-6", "docs/build-and-distribution.md", "build-versioning", /^versioning\b/i, [/version/i]),
  m("AC-DOC-8", "docs/architecture.md", "architecture-ports", /^ports\b/i, [/src\/domain\//]),
  m("AC-DOC-8", "docs/architecture.md", "architecture-composition", /^composition\b/i, [/src\/composition\.ts/]),
  m("AC-DOC-8", "docs/architecture.md", "architecture-registration", /^module registration\b/i, [/ModuleRegistration/]),
  m("AC-DOC-8", "docs/customization.md", "customization-prompt", /^change a prompt\b/i, [/prompts\.ts/]),
  m("AC-DOC-8", "docs/customization.md", "customization-tool", /^add a tool\b/i, [/tools/]),
  m("AC-DOC-8", "docs/customization.md", "customization-workflow", /^add a workflow\b/i, [/workflows/]),
  m("AC-DOC-8", "docs/customization.md", "customization-view", /^add a view\b/i, [/views/]),
  m("AC-DOC-8", "docs/customization.md", "customization-remove", /^remove a module\b/i, [/check:deps/]),
  m("AC-DOC-8", "docs/provider-and-mcp-auth.md", "provider-api-keys", /^api keys\b/i, [/storage\.local/]),
  m("AC-DOC-8", "docs/provider-and-mcp-auth.md", "provider-oauth", /^oauth and pkce\b/i, [/launchWebAuthFlow/, /PKCE/]),
  m("AC-DOC-8", "docs/provider-and-mcp-auth.md", "provider-verified", /^verified servers\b/i, [/MV-5/]),
  m("AC-DOC-8", "docs/provider-and-mcp-auth.md", "provider-ollama", /^ollama\b/i, [/OLLAMA_ORIGINS=moz-extension:\/\/\*/]),
];

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Tracks fenced code line by line (CommonMark): a fence opens with three or more backticks or tildes and closes only on a line of
 * the same character, at least as long, with nothing after it. So a four-backtick fence can show a triple-backtick block.
 * The returned function returns true when the line is a fence delimiter or inside a fence.
 */
function fenceTracker() {
  let open; // the opening delimiter run while inside a fence
  return (line) => {
    const match = FENCE.exec(line);
    if (open === undefined) {
      if (!match || (match[1][0] === "`" && match[2].includes("`"))) return false;
      open = match[1];
      return true;
    }
    if (match && match[1][0] === open[0] && match[1].length >= open.length && match[2].trim() === "") open = undefined;
    return true;
  };
}
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;

/** Headings outside fenced code, each with its own section (to the next heading of any level) and the words outside code in it. */
export function sections(markdown) {
  const lines = markdown.split("\n");
  const found = [];
  const inFence = fenceTracker();
  let current;
  lines.forEach((line, index) => {
    if (inFence(line)) {
      if (current) current.body.push(line);
      return;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      current = { level: heading[1].length, heading: heading[2], line: index + 1, body: [], prose: [] };
      found.push(current);
    } else if (current) {
      current.body.push(line);
      current.prose.push(line);
    }
  });
  return found.map(({ prose, body, ...s }) => ({ ...s, body: body.join("\n"), words: countWords(prose.join("\n")) }));
}

const countWords = (text) => text.split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token)).length;

/** Every documentation file whose commands and paths are checked: AGENTS.md, README.md, docs/ (not the history or ADRs) and the rest. */
function checkedDocs(root, files) {
  const set = new Set(["AGENTS.md", "README.md"]);
  for (const dir of ["docs", "skills", "examples", "fixtures"]) {
    for (const name of listFiles(root, dir, files)) if (name.endsWith(".md")) set.add(name);
  }
  for (const [name, text] of Object.entries(files)) if (text !== null && name.endsWith(".md") && !name.includes("/adr/")) set.add(name);
  set.delete("docs/architecture-history.md");
  for (const name of [...set]) if (name.startsWith("docs/adr/")) set.delete(name);
  return [...set].filter((name) => readText(root, files, name) !== undefined).sort();
}

/** The files under `dir`, on disk and in the overrides (an override of null removes a file). */
function listFiles(root, dir, files = {}) {
  const base = join(root, dir);
  const onDisk = existsSync(base) ? readdirSync(base, { recursive: true }).map((name) => posix.join(dir, String(name).replaceAll("\\", "/"))).filter((name) => statSync(join(root, name)).isFile()) : [];
  const added = Object.keys(files).filter((name) => name.startsWith(dir + "/") && files[name] !== null);
  return [...new Set([...onDisk, ...added])].filter((name) => !(Object.hasOwn(files, name) && files[name] === null)).sort();
}

/** A document's text with CRLF and CR line endings normalized to LF, so a file saved on Windows parses like any other. */
function readText(root, files, name) {
  const path = join(root, name);
  const raw = Object.hasOwn(files, name) ? (files[name] ?? undefined) : existsSync(path) && statSync(path).isFile() ? readFileSync(path, "utf8") : undefined;
  return raw?.replace(/\r\n?/g, "\n");
}

function pathExists(root, files, name) {
  const clean = name.replace(/\/+$/, "");
  if (Object.hasOwn(files, clean)) return files[clean] !== null;
  if (Object.entries(files).some(([key, text]) => text !== null && key.startsWith(clean + "/"))) return true;
  return existsSync(join(root, clean));
}

const ROOT_FILES = new Set(["package.json", "package-lock.json", "manifest.json", "vite.config.ts", "tsconfig.json", "AGENTS.md", "README.md", "LICENSE", "THIRD-PARTY-NOTICES.txt"]);
const REPO_PATH = /^(?:src|docs|scripts|skills|tests|examples|fixtures|licenses)\/[^\s`]*$/;
const PLACEHOLDER = /[<>*{}$]|\.\.\./;

/** The repository paths a document cites in inline code, outside fenced code, with their 1-based lines. */
function citedPaths(text) {
  const out = [];
  const inFence = fenceTracker();
  text.split("\n").forEach((line, index) => {
    if (inFence(line)) return;
    for (const match of line.matchAll(/`([^`\n]+)`/g)) {
      const token = match[1].trim().replace(/[#:][\w.$-]*$/, "");
      if ((REPO_PATH.test(token) || ROOT_FILES.has(token)) && !PLACEHOLDER.test(token)) out.push({ path: token, line: index + 1 });
    }
  });
  return out;
}

/** Relative links and images outside fenced code: `[text](target)` and `![alt](target)`. */
function links(text) {
  const out = [];
  const inFence = fenceTracker();
  text.split("\n").forEach((line, index) => {
    if (inFence(line)) return;
    const prose = line.replace(/`[^`\n]*`/g, "");
    for (const match of prose.matchAll(/(!?)\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      out.push({ image: match[1] === "!", alt: match[2], target: match[3], line: index + 1 });
    }
  });
  return out;
}

const isExternal = (target) => /^(?:[a-z][a-z0-9+.-]*:|#)/i.test(target);

/** `npm run X` and `npm test` in a document (fenced code included), with their 1-based lines. */
function commands(text) {
  const out = [];
  text.split("\n").forEach((line, index) => {
    for (const match of line.matchAll(/\bnpm\s+run\s+(?:-s\s+)?([A-Za-z0-9:_.-]+)/g)) out.push({ name: match[1].replace(/[.:]+$/, ""), line: index + 1 });
    if (/\bnpm\s+test\b/.test(line)) out.push({ name: "test", line: index + 1 });
  });
  return out;
}

/**
 * One YAML scalar on one line, strictly: a double-quoted string (escapes \" and \\ only), a single-quoted string ('' for a quote), or a plain
 * scalar that does not start with an indicator and contains no ": " or " #". Anything else is undefined (malformed).
 */
function yamlScalar(raw) {
  const value = raw.trim();
  if (value.startsWith('"')) {
    const m = /^"((?:[^"\\]|\\["\\])*)"$/.exec(value);
    return m ? m[1].replace(/\\(["\\])/g, "$1") : undefined;
  }
  if (value.startsWith("'")) {
    const m = /^'((?:[^']|'')*)'$/.exec(value);
    return m ? m[1].replaceAll("''", "'") : undefined;
  }
  if (/^[-?:,[\]{}#&*!|>%@`]/.test(value) || /:(\s|$)| #/.test(value)) return undefined;
  return value;
}

/** The frontmatter fields, or undefined when there is none or any line is not a valid single-line `key: scalar`. */
function frontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) return undefined;
  const fields = {};
  for (const line of match[1].split("\n")) {
    if (line.trim() === "") continue;
    const field = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s+(.*))?$/.exec(line);
    if (!field || Object.hasOwn(fields, field[1])) return undefined;
    const value = yamlScalar(field[2] ?? "");
    if (value === undefined) return undefined;
    fields[field[1]] = value;
  }
  return fields;
}

/** All violations of the tree at `root`. `files` overrides contents by repository-relative path (null: the file is absent). */
export function checkDocs(root, options = {}) {
  const files = options.files ?? {};
  const violations = [];
  // `path` (PATH_MISSING only): the repository path that is missing, so a caller can tell a removed module's citation from any other.
  const add = (code, file, line, message, path) => violations.push(path === undefined ? { code, file, line, message } : { code, file, line, message, path });
  const read = (name) => readText(root, files, name);

  for (const name of REQUIRED_DOCS) if (read(name) === undefined) add("DOC_MISSING", name, 0, "this document is required (AC-DOC-1..8)");

  // Markers. A missing document is reported once above; its markers are not repeated.
  const found = new Map();
  for (const marker of MARKERS) {
    const text = read(marker.file);
    if (text === undefined) continue;
    const matches = sections(text).filter((s) => marker.heading.test(s.heading));
    if (matches.length === 0) {
      add("MARKER_MISSING", marker.file, 0, `${marker.id} (${marker.ac}): no heading matches ${marker.heading}`);
      continue;
    }
    if (matches.length > 1) add("MARKER_DUPLICATE", marker.file, matches[1].line, `${marker.id} (${marker.ac}): ${matches.length} headings match ${marker.heading}; keep one`);
    const section = matches[0];
    found.set(marker.id, section);
    if (section.words < MARKER_MIN_WORDS) {
      add("MARKER_THIN", marker.file, section.line, `${marker.id} (${marker.ac}): "${section.heading}" has ${section.words} words, at least ${MARKER_MIN_WORDS} needed`);
      continue;
    }
    const absent = (marker.terms ?? []).filter((term) => !term.test(section.body));
    if (absent.length) add("MARKER_TERMS", marker.file, section.line, `${marker.id} (${marker.ac}): "${section.heading}" does not name ${absent.map(String).join(", ")}`);
  }

  // AC-DOC-1: commands, modules, skills, the phrase.
  const pkgText = read("package.json");
  const scripts = new Set(Object.keys(pkgText ? (JSON.parse(pkgText).scripts ?? {}) : {}));
  const agents = read("AGENTS.md");
  if (agents !== undefined) {
    // The table under "Build and test commands" is the inventory; prose elsewhere does not count. Its unknown rows are COMMAND_UNKNOWN below.
    const table = found.get("agents-commands")?.body ?? "";
    const rows = new Set(table.split("\n").flatMap((line) => {
      const row = /^\|\s*`npm (?:run ([A-Za-z0-9:_.-]+)|(test))(?=[\s`])[^`]*`/.exec(line);
      return row ? [row[1] ?? row[2]] : [];
    }));
    for (const script of scripts) if (!rows.has(script)) add("COMMAND_UNDOCUMENTED", "AGENTS.md", 0, `package.json script "${script}" has no row in the command table of AGENTS.md ("Build and test commands")`);
    if (!agents.includes("may restructure, replace and remove")) add("PHRASE_MISSING", "AGENTS.md", 0, 'AGENTS.md must say the agent "may restructure, replace and remove" components (spec section 12)');
    // A module is a directory: only a file at least one level below src/reference/<id>/ names one, so a stray .DS_Store or README there does not.
    for (const id of listFiles(root, "src/reference", files).map((name) => name.split("/")).filter((parts) => parts.length > 3).map((parts) => parts[2]).filter((id, i, all) => all.indexOf(id) === i)) {
      if (!agents.includes(`src/reference/${id}/`)) add("MODULE_UNDOCUMENTED", "AGENTS.md", 0, `the reference module src/reference/${id}/ is not named in AGENTS.md`);
    }
    for (const skill of REQUIRED_SKILLS) if (!agents.includes(`skills/${skill}/SKILL.md`)) add("SKILL_POINTER_MISSING", "AGENTS.md", 0, `AGENTS.md does not point to skills/${skill}/SKILL.md`);
  }

  // AC-DOC-3: the seven skills and their frontmatter.
  for (const skill of REQUIRED_SKILLS) {
    const name = `skills/${skill}/SKILL.md`;
    const text = read(name);
    if (text === undefined) {
      add("SKILL_MISSING", name, 0, `the skill ${skill} of spec section 12 is missing`);
      continue;
    }
    const fields = frontmatter(text);
    if (!fields || fields.name !== skill || !fields.description) add("SKILL_FRONTMATTER", name, 1, `SKILL.md needs frontmatter with name: ${skill} and a non-empty description`);
  }

  // AC-DOC-4: the catalogue's fields and images.
  const catalog = read(CATALOG);
  if (catalog !== undefined) {
    for (const entry of CATALOG_ENTRIES) {
      const section = found.get(entry.id);
      if (!section || section.words < MARKER_MIN_WORDS) continue;
      const fields = [
        ["Location", /^- \*\*Location:\*\* \S/m],
        ["Rendering (native or extension-owned)", /^- \*\*Rendering:\*\* (?:native|extension-owned)\b/im],
        ["Permissions", /^- \*\*Permissions:\*\* \S/m],
        ["Limitations", /^- \*\*Limitations:\*\* \S/m],
        ["Changes mail metadata (yes or no)", /^- \*\*Changes mail metadata:\*\* (?:yes|no)\b/im],
      ];
      for (const [label, pattern] of fields) if (!pattern.test(section.body)) add("CATALOG_FIELD", CATALOG, section.line, `${entry.id}: "${section.heading}" does not state ${label}`);
      const images = links(section.body).filter((l) => l.image);
      if (images.length === 0) add("CATALOG_IMAGE", CATALOG, section.line, `${entry.id}: "${section.heading}" shows no image`);
      // A screenshot is ONE image whose own caption (the next non-empty line) says Screenshot and whose target is a raster file in docs/assets/.
      const bodyLines = section.body.split("\n");
      const isScreenshot = (image) => {
        const caption = bodyLines.slice(image.line).find((line) => line.trim() !== "") ?? "";
        const target = posix.normalize(posix.join("docs", image.target.split("#")[0]));
        return /^\*Screenshot\b/.test(caption.trim()) && !isExternal(image.target) && /\.(?:png|jpe?g|webp)$/i.test(target) && target.startsWith("docs/assets/") && pathExists(root, files, target);
      };
      if (!entry.conceptual && !images.some(isScreenshot)) add("CATALOG_SCREENSHOT", CATALOG, section.line, `${entry.id}: an extension-owned page needs a screenshot (an image captioned "Screenshot" with a raster file in docs/assets/), not only a conceptual illustration`);
    }
    const lines = catalog.split("\n");
    for (const image of links(catalog).filter((l) => l.image)) {
      if (isExternal(image.target)) {
        add("IMAGE_EXTERNAL", CATALOG, image.line, `${image.target}: catalogue images must be files in docs/assets/, not external addresses`);
        continue;
      }
      const target = posix.normalize(posix.join("docs", image.target.split("#")[0]));
      if (!target.startsWith("docs/assets/") || !pathExists(root, files, target)) add("IMAGE_MISSING", CATALOG, image.line, `${image.target} is not a file in docs/assets/`);
      const caption = lines.slice(image.line).find((line) => line.trim() !== "") ?? "";
      const kind = /^\*(Screenshot|Conceptual illustration)\b/.exec(caption.trim());
      if (!kind) add("IMAGE_CAPTION", CATALOG, image.line, `${image.target}: the line after the image must be a caption starting "*Screenshot" or "*Conceptual illustration"`);
      else if (kind[1] === "Screenshot" && !/\.(?:png|jpe?g|webp)$/i.test(target)) add("SCREENSHOT_NOT_RASTER", CATALOG, image.line, `${image.target}: a screenshot is a raster image; a drawing is a conceptual illustration`);
    }
  }

  // Citations in every checked document.
  for (const name of checkedDocs(root, files)) {
    const text = read(name);
    for (const command of commands(text)) if (!scripts.has(command.name)) add("COMMAND_UNKNOWN", name, command.line, `npm run ${command.name} is not a package.json script`);
    for (const cited of citedPaths(text)) if (!pathExists(root, files, cited.path)) add("PATH_MISSING", name, cited.line, `${cited.path} does not exist`, cited.path);
    for (const link of links(text)) {
      if (isExternal(link.target) || name === CATALOG && link.image) continue;
      const target = posix.normalize(posix.join(posix.dirname(name), decodeURI(link.target.split("#")[0])));
      if (target.startsWith("..") || !pathExists(root, files, target)) add("PATH_MISSING", name, link.line, `link target ${link.target} does not exist`, target);
    }
  }
  return violations;
}

function main(argv) {
  const args = argv.slice(2);
  const rootIdx = args.indexOf("--root");
  const root = resolve(rootIdx >= 0 ? args[rootIdx + 1] : REPO_ROOT);
  const violations = checkDocs(root);
  for (const v of violations) console.error(`check-docs: ${v.code}: ${v.file}${v.line ? `:${v.line}` : ""}: ${v.message}`);
  if (!violations.length) console.log("check-docs: OK");
  return violations.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv));

