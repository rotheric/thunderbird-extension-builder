// AC-REL-1: the module-removal matrix. The full matrix (`npm run check:removal`) copies the tree once per module and runs
// typecheck, the suite, the build and the XPI checks there; it takes many minutes, so this file proves its logic on small fixture
// trees with a fake command runner, and runs only the fast static part (removal + dangling references) on the real tree.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { copyTree, danglingReferences, presentModules, registrationToken, removeModule, runMatrix, testCount } from "../../scripts/check-removal.mjs";
import { REFERENCE_MODULES } from "../../scripts/lib/reference-modules.mjs";
import { REPO } from "./helpers";
import { INSTALLED_MODULES } from "../installed-modules";

const COMPOSITION = [
  "import { host } from \"./application/host\";",
  "const moduleFactories = [];",
  "// <module:asker>",
  "import { askerModule } from \"./reference/asker\";",
  "moduleFactories.push(askerModule);",
  "// </module:asker>",
  "",
  "// <module:finder>",
  "import { finderModule } from \"./reference/finder\";",
  "moduleFactories.push(finderModule);",
  "// </module:finder>",
  "host(moduleFactories);",
  "",
].join("\n");

/** A two-module tree: src/reference/{asker,finder}, their tests, a cross-cutting test and seeded data that names a module. */
function fixture(extra: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "tbas-removal-fixture-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const files: Record<string, string> = {
    "src/composition.ts": COMPOSITION,
    "src/application/host.ts": "export const host = (factories: unknown[]) => factories.length;\n",
    "src/reference/asker/index.ts": "export const askerModule = () => ({ id: \"asker\" });\n",
    "src/reference/finder/index.ts": "export const finderModule = () => ({ id: \"finder\" });\n",
    "tests/reference/asker/asker.test.ts": "import { askerModule } from \"../../../src/reference/asker\";\n",
    "tests/reference/finder/finder.test.ts": "import { finderModule } from \"../../../src/reference/finder\";\n",
    "tests/application/host.test.ts": "import { host } from \"../../src/application/host\";\n",
    // Data, not code: a seeded tree may spell any module path.
    "tests/seeded/deps/cross.json": "{ \"files\": { \"src/reference/asker/x.ts\": \"import '../finder/y';\" } }\n",
    ...extra,
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** A command runner standing in for npm: `build` concatenates src/ into build/bundle.js, `test` reports `count` tests. */
function fakeRunner({ count = 3, fail = "" }: { count?: number; fail?: string } = {}) {
  const calls: string[] = [];
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(join(dir, d.name)) : [join(dir, d.name)]));
  const run = (step: string, cwd: string) => {
    calls.push(step);
    if (step === fail) return { status: 1, output: `${step} failed` };
    if (step === "build") {
      mkdirSync(join(cwd, "build"), { recursive: true });
      writeFileSync(join(cwd, "build/bundle.js"), walk(join(cwd, "src")).map((f) => readFileSync(f, "utf8")).join("\n"));
    }
    if (step === "test") return { status: 0, output: ` Test Files  2 passed (2)\n      Tests  ${count} passed (${count})\n` };
    return { status: 0, output: "" };
  };
  return { run, calls };
}

const quiet = { log: () => {}, error: () => {} } as unknown as Console;

describe("removeModule", () => {
  it("deletes the module directory, its tests and its composition block, and nothing else", () => {
    const root = fixture();
    removeModule(root, "asker");
    expect(existsSync(join(root, "src/reference/asker"))).toBe(false);
    expect(existsSync(join(root, "tests/reference/asker"))).toBe(false);
    expect(existsSync(join(root, "src/reference/finder/index.ts"))).toBe(true);
    expect(existsSync(join(root, "tests/reference/finder/finder.test.ts"))).toBe(true);
    const composition = readFileSync(join(root, "src/composition.ts"), "utf8");
    expect(composition).not.toMatch(/asker/);
    expect(composition).toContain("// <module:finder>");
    expect(composition).toContain("host(moduleFactories);");
  });

  it("refuses a module without a well-formed block", () => {
    const root = fixture({ "src/composition.ts": COMPOSITION.replace("// </module:asker>\n", "") });
    expect(() => removeModule(root, "asker")).toThrow(/block/);
  });
});

describe("danglingReferences (the seeded negative: a module referenced from outside its block)", () => {
  it("is empty after a clean removal; seeded data under tests/seeded/ is not code", () => {
    const root = fixture();
    removeModule(root, "asker");
    expect(danglingReferences(root, "asker")).toEqual([]);
  });

  it("finds an import from another layer, a cross-cutting test and a mention outside the block", () => {
    const root = fixture({
      "src/application/uses-asker.ts": "import { askerModule } from \"../reference/asker/index\";\nexport const x = askerModule;\n",
      "tests/application/asker-too.test.ts": "import { askerModule } from \"../../src/reference/asker\";\n",
      "src/composition.ts": `${COMPOSITION}const again = await import("./reference/asker");\n`,
    });
    removeModule(root, "asker");
    expect(danglingReferences(root, "asker").map((d: { file: string }) => d.file).sort()).toEqual(["src/application/uses-asker.ts", "src/composition.ts", "tests/application/asker-too.test.ts"]);
    // A longer id that merely starts with the removed one is another module.
    const longer = fixture({ "src/application/a.ts": "import \"../reference/askers/x\";\n" });
    removeModule(longer, "asker");
    expect(danglingReferences(longer, "asker")).toEqual([]);
  });
});

describe("registrationToken", () => {
  it("is the factory constant the module's block registers, not the bare id", () => {
    expect(registrationToken(fixture(), "asker")).toBe("askerModule");
    expect(registrationToken(fixture({ "src/composition.ts": COMPOSITION.replace("moduleFactories.push(askerModule);\n", "") }), "asker")).toBeNull();
  });

  it("names a constant for every reference module of the real tree", () => {
    for (const id of presentModules(REPO)) expect(registrationToken(REPO, id), id).toMatch(/^[a-z][A-Za-z0-9]*Module$/);
  });
});

describe("testCount", () => {
  it("reads vitest's summary line, with or without colour codes, and refuses a run that has none", () => {
    expect(testCount("      Tests  4544 passed | 16 skipped (4560)\n")).toBe(4544);
    expect(testCount("\u001b[2m      Tests \u001b[22m \u001b[1m\u001b[32m12 passed\u001b[39m\u001b[22m (12)")).toBe(12);
    expect(testCount("No test files found, exiting with code 1")).toBe(0);
  });
});

describe("copyTree", () => {
  it("gives a tree that is not a git work tree a repository of its own, so the copy's git-backed tests (ignore rules, listed files) work", () => {
    const root = fixture({ ".gitignore": "node_modules/\nbuild/\n" });
    const dir = mkdtempSync(join(tmpdir(), "tbas-removal-copy-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    copyTree(root, dir);
    const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    expect(git("rev-parse", "--show-toplevel").stdout.trim()).toBe(realpathSync(dir));
    expect(git("check-ignore", "-q", "node_modules/x").status).toBe(0);
    expect(git("check-ignore", "-q", "tests/reference/asker/asker.test.ts").status).toBe(1);
    expect(git("ls-files").stdout.split("\n")).toEqual(expect.arrayContaining(["src/composition.ts", "tests/reference/asker/asker.test.ts", ".gitignore"]));
  });
});

describe("runMatrix", () => {
  it("passes a clean fixture: every step runs for every module, the token is in the full build and gone after each removal", () => {
    const root = fixture();
    const { run, calls } = fakeRunner();
    const result = runMatrix({ root, modules: ["asker", "finder"], run, out: quiet });
    expect(result.failures).toEqual([]);
    expect(result.modules.map((m: { id: string; tests: number }) => [m.id, m.tests])).toEqual([["asker", 3], ["finder", 3]]);
    expect(calls).toEqual(["build", "typecheck", "test", "build", "package", "typecheck", "test", "build", "package"]);
    expect(existsSync(join(root, "build"))).toBe(false); // every step ran in a temporary copy
  });

  it("fails on a dangling reference without running the module's commands", () => {
    const root = fixture({ "src/application/uses-asker.ts": "import { askerModule } from \"../reference/asker\";\n" });
    const { run, calls } = fakeRunner();
    const result = runMatrix({ root, modules: ["asker"], run, out: quiet });
    expect(result.failures).toEqual([expect.stringMatching(/^asker: REMOVAL_DANGLING_REFERENCE: src\/application\/uses-asker\.ts:1/)]);
    expect(calls).toEqual(["build"]);
  });

  it("fails when a step fails, when no test is left, and when the token survives the removal or is absent before it", () => {
    expect(runMatrix({ root: fixture(), modules: ["asker"], run: fakeRunner({ fail: "typecheck" }).run, out: quiet }).failures).toEqual([expect.stringMatching(/^asker: REMOVAL_STEP_FAILED: typecheck/)]);
    expect(runMatrix({ root: fixture(), modules: ["asker"], run: fakeRunner({ count: 0 }).run, out: quiet }).failures).toEqual([expect.stringMatching(/^asker: REMOVAL_NO_TESTS/)]);
    const leaky = fixture({ "src/application/name.ts": "export const label = \"askerModule\";\n" });
    expect(runMatrix({ root: leaky, modules: ["asker"], run: fakeRunner().run, out: quiet }).failures).toEqual([expect.stringMatching(/^asker: REMOVAL_TOKEN_IN_BUILD: askerModule in build\/bundle\.js/)]);
    const unbuilt = fixture({ "src/reference/asker/index.ts": "export {};\n", "src/composition.ts": COMPOSITION.replace(/askerModule/g, "askerThing") });
    expect(runMatrix({ root: unbuilt, modules: ["asker"], run: (step: string, cwd: string) => (step === "build" ? (mkdirSync(join(cwd, "build"), { recursive: true }), writeFileSync(join(cwd, "build/x.js"), ""), { status: 0, output: "" }) : fakeRunner().run(step, cwd)), out: quiet }).failures)
      .toEqual([expect.stringMatching(/^asker: REMOVAL_TOKEN_NOT_BUILT: askerThing/)]);
  });

  it("fails a module that is on the list but has no registration constant", () => {
    const root = fixture({ "src/composition.ts": COMPOSITION.replace("moduleFactories.push(askerModule);\n", "") });
    expect(runMatrix({ root, modules: ["asker"], run: fakeRunner().run, out: quiet }).failures).toEqual([expect.stringMatching(/^asker: REMOVAL_TOKEN_MISSING/)]);
  });
});

describe("the real tree (static part of the matrix)", () => {
  it("the matrix covers every module directory under src/reference/: each one is on the named list scripts/lib/reference-modules.mjs", () => {
    const dirs = readdirSync(join(REPO, "src/reference"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    expect(presentModules(REPO)).toEqual(REFERENCE_MODULES.filter((id: string) => dirs.includes(id)));
    expect(dirs.filter((d) => !REFERENCE_MODULES.includes(d))).toEqual([]);
    expect(presentModules(REPO)).toEqual([...INSTALLED_MODULES]);
  });

  it.each(INSTALLED_MODULES.map((id) => [id]))("removing %s leaves no reference to it in src/ or tests/", (id: string) => {
    const root = mkdtempSync(join(tmpdir(), "tbas-removal-real-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    for (const dir of ["src", "tests"]) cpSync(join(REPO, dir), join(root, dir), { recursive: true, filter: (p) => !p.includes("node_modules") });
    removeModule(root, id);
    expect(danglingReferences(root, id)).toEqual([]);
  });

  it("is wired as npm run check:removal", () => {
    expect(JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).scripts["check:removal"]).toBe("node scripts/check-removal.mjs");
  });
});
