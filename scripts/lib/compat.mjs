// Reads the machine-read sections of docs/compatibility.md. Each section is a markdown
// table under a fixed `## ` heading; prose around the tables is free-form.

/** Rows (arrays of trimmed cells) of the first table under `## <heading>`. */
function tableRows(markdown, heading) {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading}`.toLowerCase());
  if (start < 0) return null;
  const rows = [];
  let inTable = false;
  for (let i = start + 1; i < lines.length && !/^##\s/.test(lines[i]); i++) {
    const line = lines[i].trim();
    if (!line.startsWith("|")) {
      if (inTable) break; // first table ended; later tables and prose are ignored
      continue;
    }
    inTable = true;
    const cells = line.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
    if (cells.every((c) => /^:?-{3,}:?$/.test(c))) continue; // separator row
    rows.push(cells);
  }
  return rows.slice(1); // drop header row
}

/** Compare dotted numeric versions ("153.0" vs "153.9.0esr"); suffixes are ignored. */
export function compareVersions(a, b) {
  const nums = (v) => (v.match(/^\d+(?:\.\d+)*/)?.[0] ?? "0").split(".").map(Number);
  const [x, y] = [nums(a), nums(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

const unquote = (cell) => cell.replace(/`/g, "").trim();
const isHostPattern = (t) => /^<all_urls>$|^[a-z*]+:\/\//i.test(t);

/** Namespace paths named in an API cell (see permissionRow). */
function apiCalls(cell) {
  const calls = [];
  for (const [, token] of cell.matchAll(/`([^`]+)`/g)) {
    const m = /^(?:browser|messenger)\.([\w$.]+(?:\/[\w$]+)*(?:\.\*)?)$/.exec(token.trim());
    if (!m) continue;
    const path = m[1];
    const cut = path.lastIndexOf(".", path.indexOf("/") < 0 ? path.length : path.indexOf("/"));
    const head = path.slice(0, cut + 1);
    for (const last of path.slice(cut + 1).split("/")) calls.push(head + last);
  }
  return calls;
}

/**
 * One permission-table row. The "Permission" cell lists permission names and/or host match
 * patterns separated by "+" or ","; "none" (or "-") means the API needs no permission.
 * "Required or optional" is `required` (listed in `permissions`), `optional` (only ever in
 * `optional_permissions` / `optional_host_permissions`) or `never` (must not be requested).
 * "Can be optional" records what the platform allows (from the Thunderbird schemas).
 * `calls` are the API cell's backticked `browser.` / `messenger.` tokens as namespace paths without the root
 * (`browser.mailTabs.update/create/query` -> mailTabs.update, mailTabs.create, mailTabs.query; a trailing `.*`
 * stays as a wildcard). Prose and other backticked words in the cell are not calls.
 * @returns {{api: string, calls: string[], permissions: string[], hosts: string[], mode: string, canBeOptional: string}}
 */
function permissionRow(r) {
  const tokens = unquote(r[1] ?? "")
    .replace(/\([^)]*\)/g, "") // annotations such as "(v122)"
    .split(/\s*[+,]\s*/)
    .map((t) => t.trim())
    .filter((t) => t && !/^(none|-)$/i.test(t));
  return {
    api: unquote(r[0] ?? ""),
    calls: apiCalls(r[0] ?? ""),
    permissions: tokens.filter((t) => !isHostPattern(t)),
    hosts: tokens.filter(isHostPattern),
    mode: unquote(r[2] ?? "").toLowerCase(),
    canBeOptional: unquote(r[3] ?? "").toLowerCase(),
  };
}

/**
 * @returns {{targetEsr: string|null, strictMinVersion: string|null,
 *   testedVersions: string[], evalAllowlist: {pkg: string, reason: string}[],
 *   permissionTable: ReturnType<typeof permissionRow>[],
 *   toolNameConstraints: {provider: string, pattern: string, maxLength: number}[]}}
 */
export function parseCompatibility(markdown) {
  const target = tableRows(markdown, "Target ESR")?.[0];
  return {
    // "Tool name constraints": Provider | Pattern | Max length | Source (AC-ARCH-6, machine-read by tests).
    toolNameConstraints: (tableRows(markdown, "Tool name constraints") ?? [])
      .filter((r) => r[0])
      .map((r) => ({ provider: unquote(r[0]), pattern: unquote(r[1] ?? ""), maxLength: Number.parseInt(unquote(r[2] ?? ""), 10) })),
    permissionTable: (tableRows(markdown, "Permission table") ?? []).filter((r) => r[0]).map(permissionRow),
    targetEsr: target?.[0] || null,
    strictMinVersion: target?.[1] || null,
    testedVersions: (tableRows(markdown, "Tested versions") ?? []).map((r) => r[0]).filter(Boolean),
    evalAllowlist: (tableRows(markdown, "Eval allowlist") ?? [])
      .filter((r) => r[0])
      .map((r) => ({ pkg: r[0], reason: r[1] ?? "" })),
  };
}
