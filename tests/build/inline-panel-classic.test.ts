// AC-UI-3 (build side): the message display script is registered as a content script, which is never a module. The production build must emit it as
// a self-contained classic script: no import or export statement, and it parses as a plain script (a module-only statement would not).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { DISPLAY_SCRIPT } from "../../src/application";
import { REPO, buildRealProject, readRepo } from "./helpers";

const MODULE_STATEMENT = /^\s*(import|export)\b[\s{*"'a-zA-Z]/m;

/** Parsing as a classic script: `new Function` rejects `import`/`export` declarations (SyntaxError) and never runs the body. */
const parsesAsClassicScript = (source: string) => {
  new Function(source);
  return true;
};

describe("the inline panel's built script", () => {
  let built: string;
  beforeAll(async () => {
    const { buildDir } = await buildRealProject();
    built = readFileSync(join(buildDir, DISPLAY_SCRIPT.file), "utf8");
  }, 300_000);

  it("the source has no top-level import or export", () => {
    expect(readRepo("src/ui/message-display/panel.ts")).not.toMatch(MODULE_STATEMENT);
  });

  it("is emitted at the path the background registers, with no import or export statement, and parses as a classic script", () => {
    expect(built).toContain("tbas-inline-panel");
    expect(built).not.toMatch(MODULE_STATEMENT);
    expect(built).not.toMatch(/\bimport\s*\(/); // nor a dynamic import of a chunk
    expect(parsesAsClassicScript(built)).toBe(true);
  });

  it("the check would catch a module: an import or export statement does not parse as a classic script", () => {
    expect(() => parsesAsClassicScript(`import { a } from "./chunks/a.js";\na();`)).toThrow(SyntaxError);
    expect(() => parsesAsClassicScript(`export const a = 1;`)).toThrow(SyntaxError);
    expect(`import { a } from "./x.js";`).toMatch(MODULE_STATEMENT);
  });

  it("a build/ left in the repo carries the same classic script (when one exists)", () => {
    const local = join(REPO, "build", DISPLAY_SCRIPT.file);
    if (!existsSync(local)) return;
    const source = readFileSync(local, "utf8");
    expect(source).not.toMatch(MODULE_STATEMENT);
    expect(parsesAsClassicScript(source)).toBe(true);
  });
});
