import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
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
