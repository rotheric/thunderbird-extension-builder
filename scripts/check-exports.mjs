// Follow named imports through barrels. Only a consumer establishes usage.
// Rolldown's TypeScript parser is already part of the Vite toolchain.
import { parseSync } from "rolldown/utils";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { REFERENCE_MODULES } from "./lib/reference-modules.mjs";

const root = process.argv[2] === "--root" ? resolve(process.argv[3]) : fileURLToPath(new URL("../", import.meta.url));
const documented = readFileSync(resolve(root, "docs/extension-api.md"), "utf8");
const entryPoints = new Set(Array.from(documented.matchAll(/^\| `(src\/[^` ]+#\w+)` \|/gm), (row) => row[1]));
const modules = new Map();
for (const area of ["src", "tests", "scripts"]) {
  for (const name of readdirSync(resolve(root, area), { recursive: true })) {
    if (!/\.(?:ts|mjs)$/.test(name) || name.endsWith(".d.ts")) continue;
    const path = resolve(root, area, name);
    const text = readFileSync(path, "utf8");
    const result = parseSync(path, text);
    if (result.errors.length) throw new Error(`Cannot parse ${path}: ${result.errors[0].message}`);
    const entries = result.module.staticExports.flatMap((statement) => statement.entries);
    modules.set(path, { entries, imports: result.module.staticImports, text });
  }
}

function target(path, specifier) {
  if (!specifier.startsWith(".")) return;
  const file = resolve(dirname(path), specifier);
  return [file, file + ".ts", resolve(file, "index.ts")].find((candidate) => modules.has(candidate));
}

const binding = (name) => name.kind === "Default" ? "default" : name.name;
const used = new Set();
function use(path, name) {
  if (!path || !name || used.has(path + "#" + name)) return;
  used.add(path + "#" + name);
  for (const entry of modules.get(path).entries) {
    if (!entry.moduleRequest) continue;
    const from = target(path, entry.moduleRequest.value);
    if (entry.importName.kind === "AllButDefault" && name !== "default") use(from, name);
    if (binding(entry.exportName) === name) use(from, binding(entry.importName));
  }
}

for (const [path, { imports, text }] of modules) {
  for (const statement of imports) {
    const from = target(path, statement.moduleRequest.value);
    for (const entry of statement.entries) use(from, binding(entry.importName));
  }
  // Tests load some adapters lazily. Include destructuring and inline type imports.
  for (const [, fields, spec] of text.matchAll(/\bconst\s*\{([^{}]+)\}\s*=\s*await import\("([^"]+)"\)/g)) {
    for (const field of fields.split(",")) use(target(path, spec), field.split(":")[0].trim());
  }
  for (const [, spec, type] of text.matchAll(/import\("([^"]+)"\)\.(\w+)/g)) use(target(path, spec), type);
}
for (const [path, { entries }] of modules) {
  const name = relative(root, path).replaceAll("\\", "/");
  if (!name.startsWith("src/")) continue;
  for (const entry of entries) {
    const key = binding(entry.exportName);
    if (key && !entryPoints.delete(name + "#" + key) && !used.has(path + "#" + key)) {
      console.error("Unused export", name + "#" + key);
      process.exitCode = 1;
    }
  }
}
// A removed reference module's rows are stale citations (check:docs reports them), not missing exports (AC-REL-1).
const removed = (entry) => REFERENCE_MODULES.some((id) => entry.startsWith(`src/reference/${id}/`) && !existsSync(resolve(root, "src/reference", id)));
for (const missing of entryPoints) {
  if (removed(missing)) continue;
  console.error("Documented entry point missing", missing);
  process.exitCode = 1;
}
if (!process.exitCode) console.log("check-exports: OK");
