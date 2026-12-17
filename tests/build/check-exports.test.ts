import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { REFERENCE_MODULES } from "../../scripts/lib/reference-modules.mjs";
import { REPO } from "./helpers";

it("detects unused defaults and unused aliases even when the underlying symbol is used", () => {
  const root = mkdtempSync(join(tmpdir(), "exports-"));
  for (const dir of ["src", "tests", "scripts", "docs"]) mkdirSync(join(root, dir));
  writeFileSync(join(root, "docs/extension-api.md"), "");
  writeFileSync(join(root, "src/port.ts"), "export const live = 1; export default 2;");
  writeFileSync(join(root, "src/index.ts"), 'export { live, live as alias } from "./port";');
  const use = (text: string) => {
    writeFileSync(join(root, "tests/use.ts"), text);
    return spawnSync(process.execPath, [join(REPO, "scripts/check-exports.mjs"), "--root", root], { encoding: "utf8" });
  };
  const failed = use('import { live } from "../src";');
  expect(failed.status).toBe(1);
  expect(failed.stderr.trim().split("\n").sort()).toEqual(["Unused export src/index.ts#alias", "Unused export src/port.ts#default"]);
  expect(use('import { live, alias } from "../src"; import value from "../src/port";').status).toBe(0);
});

// AC-REL-1: right after a reference module is removed (its directory and block, as `npm run check:removal` does), its rows in
// docs/extension-api.md are stale citations, which `npm run check:docs` reports; they are not missing exports. A row naming a present
// file, or a module that is not on the reference list, still has to resolve.
it("tolerates the documented entry points of a removed reference module, and only those", () => {
  // Two listed ids, one kept in the fixture and one absent from it; the fixture is a tree of its own, not this repository.
  const [kept, gone] = REFERENCE_MODULES as readonly string[];
  const root = mkdtempSync(join(tmpdir(), "exports-"));
  for (const dir of [`src/reference/${kept}`, "tests", "scripts", "docs"]) mkdirSync(join(root, dir), { recursive: true });
  const run = () => spawnSync(process.execPath, [join(REPO, "scripts/check-exports.mjs"), "--root", root], { encoding: "utf8" });
  const rows = (...names: string[]) => writeFileSync(join(root, "docs/extension-api.md"), names.map((n) => `| \`${n}\` | x |\n`).join(""));
  const entry = (id: string) => ["src", "reference", id, "view.ts#Deps"].join("/");
  rows(entry(gone!));
  expect(run().status).toBe(0);
  rows(entry(kept!));
  expect(run().stderr).toContain(`Documented entry point missing ${entry(kept!)}`);
  rows(entry("word-count"));
  expect(run().stderr).toContain(`Documented entry point missing ${entry("word-count")}`);
});
