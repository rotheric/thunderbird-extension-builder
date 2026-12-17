// AC-ARCH-1, AC-ARCH-2, AC-POL-5, AC-SEC-3, Decision 10: check:deps passes the real tree and rejects every
// seeded negative (tests/seeded/deps/*.json: a file tree plus the violation codes it must produce).
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { checkDeps, exportedValueNames, findImports, strip } from "../../scripts/check-deps.mjs";
import { REFERENCE_MODULES } from "../../scripts/lib/reference-modules.mjs";
import { REPO } from "./helpers";
import { installed } from "../installed-modules";

interface Seed {
  description: string;
  expect: string | null;
  files: Record<string, string | null>;
  also?: string[];
}
const SEEDS = join(REPO, "tests/seeded/deps");
const seeds = readdirSync(SEEDS).filter((f) => f.endsWith(".json")).map((f) => [f.replace(/\.json$/, ""), JSON.parse(readFileSync(join(SEEDS, f), "utf8")) as Seed] as const);
seeds.push(["oversize-source", { description: "a source file exceeds the 600-line budget", expect: "SOURCE_SIZE", files: { "src/domain/oversize.ts": "// line\n".repeat(601) } }]);
/** docs/architecture.md with a normative part of `lines` lines (its heading included). */
const architectureDoc = (lines: number) => `# Extension architecture\n\n## Normative guide\n${"rule\n".repeat(lines - 1)}## Defect checklist\n\n- (i) ...\n`;
seeds.push(["oversize-normative-guide", { description: "the normative part of docs/architecture.md exceeds 300 lines", expect: "DOC_NORMATIVE_SIZE", files: { "docs/architecture.md": architectureDoc(301) } }]);
seeds.push(["normative-guide-at-budget", { description: "a normative part of exactly 300 lines", expect: null, files: { "docs/architecture.md": architectureDoc(300) } }]);
seeds.push(["normative-guide-unmarked", { description: "docs/architecture.md without the defect checklist heading", expect: "DOC_NORMATIVE_SIZE", files: { "docs/architecture.md": "## Normative guide\nrule\n" } }]);

/** Materializes a seed. A tree without src/composition.ts gets an empty one, unless the seed sets it to null (absent). */
function materialize(seed: Seed): string {
  const root = mkdtempSync(join(tmpdir(), "tbas-deps-"));
  const files = { "src/composition.ts": "export {};\n", ...seed.files };
  for (const [path, text] of Object.entries(files)) {
    if (text === null) continue;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  if (Object.keys(seed.files).length === 0) return join(root, "nowhere");
  return root;
}

describe("check:deps on the real tree", () => {
  it("passes (AC-ARCH-1/2, Decision 10, AC-SEC-3)", () => {
    expect(checkDeps(REPO)).toEqual([]);
  });

  it("CLI exits 0 and prints OK", () => {
    const r = spawnSync(process.execPath, [join(REPO, "scripts/check-deps.mjs")], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("check-deps: OK");
  });

  it("is wired into npm run check:deps and into the package chain", () => {
    const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
    expect(pkg.scripts["check:deps"]).toBe("node scripts/check-deps.mjs");
    expect(readFileSync(join(REPO, "scripts/package.mjs"), "utf8")).toMatch(/"check-deps\.mjs"/);
  });

  it("the composition root has one delimited block per installed reference module id and none for a removed one (Decision 10)", () => {
    const text = readFileSync(join(REPO, "src/composition.ts"), "utf8");
    for (const id of REFERENCE_MODULES) {
      const count = installed(id) ? 1 : 0;
      expect(text.match(new RegExp(`^// <module:${id}>$`, "gm")) ?? [], id).toHaveLength(count);
      expect(text.match(new RegExp(`^// </module:${id}>$`, "gm")) ?? [], id).toHaveLength(count);
    }
  });
});

describe("check:deps seeded trees", () => {
  it("covers every rule code the script can emit", () => {
    const source = readFileSync(join(REPO, "scripts/check-deps.mjs"), "utf8");
    const emitted = new Set([...source.matchAll(/"([A-Z][A-Z_]{5,})"/g)].map((m) => m[1]!).filter((c) => /^(?:FORBIDDEN_|DOMAIN_|BROWSER_|ADAPTER_|REFERENCE_|MODULE_|COMPOSITION_|SRC_|SOURCE_|PROMPT_|DOC_)/.test(c)));
    const covered = new Set(seeds.flatMap(([, s]) => (s.expect ? [s.expect, ...(s.also ?? [])] : [])));
    expect([...emitted].filter((c) => !covered.has(c))).toEqual([]);
    expect(emitted.size).toBeGreaterThanOrEqual(15);
  });

  it("has seeded positives as well as negatives", () => {
    expect(seeds.filter(([, s]) => s.expect === null).length).toBeGreaterThanOrEqual(5);
    expect(seeds.filter(([, s]) => s.expect !== null).length).toBeGreaterThanOrEqual(40);
  });

  for (const [name, seed] of seeds) {
    it(`${seed.expect === null ? "accepts" : "rejects"}: ${name} (${seed.description})`, () => {
      const codes = [...new Set(checkDeps(materialize(seed)).map((v) => v.code))].sort();
      expect(codes).toEqual(seed.expect === null ? [] : [...new Set([seed.expect, ...(seed.also ?? [])])].sort());
    });
  }

  it("the CLI exits 1 and names the code and the file for a seeded negative", () => {
    const [, seed] = seeds.find(([n]) => n === "domain-imports-adapter")!;
    const r = spawnSync(process.execPath, [join(REPO, "scripts/check-deps.mjs"), "--root", materialize(seed)], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/check-deps: FORBIDDEN_LAYER_IMPORT: src\/domain\/x\.ts:1:/);
  });
});

describe("strip", () => {
  it("keeps line numbers and blanks comments, strings, templates and regexes", () => {
    const src = 'a(); // c\n/* x\ny */ b("eval(1)");\nconst t = `q ${eval("z")} r`;\nconst r = /ev"al/g;\n';
    const { kept, blank } = strip(src);
    expect(kept.split("\n")).toHaveLength(src.split("\n").length);
    expect(blank.split("\n")).toHaveLength(src.split("\n").length);
    expect(kept).toContain('"eval(1)"');
    expect(blank).not.toContain("eval(1)");
    expect(blank).toContain("eval(");
    expect(blank).not.toContain("ev\"al");
  });
});

describe("findImports: an import()/require() argument is a literal only when it is exactly one plain string", () => {
  const parse = (code: string) => {
    const { kept, blank } = strip(code);
    return findImports(kept, blank);
  };
  const LITERAL: [string, string][] = [
    ['import("./a")', "./a"],
    ["import('./a')", "./a"],
    ["import(`./a`)", "./a"],
    ['import(  "./a"  )', "./a"],
    ['import(/* c */ "./a")', "./a"],
    ['import("./a", { with: { type: "json" } })', "./a"],
    ['require("./a")', "./a"],
    ["require( './a' )", "./a"],
    ["require(`./a`)", "./a"],
  ];
  const COMPUTED = [
    'import("./" + file)',
    'import("./a" + ".ts")',
    'import(/* c */ "./" + file)',
    'import("./a" || b)',
    'import(c ? "./a" : "./b")',
    'import(("./a"))',
    'import("./a".concat(x))',
    "import(`./${file}`)",
    "import(`${file}`)",
    "import(`./a` + b)",
    "import(file)",
    "import()",
    'require("./" + file)',
    'require("./a" + ".ts")',
    "require(`./${file}`)",
    "require(file)",
    'require(c ? "./a" : "./b")',
    'require("./a", extra)',
  ];
  it.each(LITERAL)("%s is literal", (code, spec) => {
    expect(parse(code)).toEqual([expect.objectContaining({ literal: true, spec })]);
  });
  it.each(COMPUTED)("%s is non-literal", (code) => {
    expect(parse(code)).toEqual([expect.objectContaining({ literal: false })]);
  });
  it("does not mistake identifiers that merely contain the word, or prose, for a call", () => {
    expect(parse("const requireProvider = (n) => n; #requireProvider(x); // import(x) require(y)\nconst s = 'a';")).toEqual([]);
  });
  it("does not take import/require words inside a string or a template for a statement", () => {
    expect(parse('const a = "Please import (optional) data";')).toEqual([]);
    expect(parse("const b = `Then require (x) and import ('z') later`;")).toEqual([]);
    expect(parse("const c = 'export { q } from \"../adapters/pi\"';")).toEqual([]);
    expect(parse("const d = 'import \"../adapters/pi\"';")).toEqual([]);
    // and still reads the specifier of a real one that follows such prose, with its line
    expect(parse('const a = "import (x)";\nimport("./real");\nimport { z } from "./also";')).toEqual([
      expect.objectContaining({ spec: "./also", kind: "static", line: 3 }),
      expect.objectContaining({ spec: "./real", kind: "dynamic", line: 2, literal: true }),
    ]);
  });
});

describe("exportedValueNames (AC-PROMPT-5 scanner)", () => {
  const ident = fc.stringMatching(/^[a-z][A-Za-z0-9]{0,8}$/).filter((n) => !["as", "from", "type", "export", "const", "let", "var", "function", "class", "enum", "default", "async", "declare", "module", "namespace", "abstract", "of", "in", "is", "new", "if", "do", "for", "get", "set"].includes(n));
  const forms: [string, (n: string) => string][] = [
    ["const", (n) => `export const ${n} = 1;`],
    ["const with a generic call", (n) => `export const ${n} = make<A, B>(1, 2);`],
    ["const with a type annotation", (n) => `export const ${n}: Record<string, number> = {};`],
    ["function", (n) => `export function ${n}() {}`],
    ["async function", (n) => `export async function ${n}() {}`],
    ["class", (n) => `export class ${n} {}`],
    ["enum", (n) => `export enum ${n} { A }`],
    ["list", (n) => `export { ${n} };`],
    ["renaming list", (n) => `export { other as ${n} };`],
    ["re-export", (n) => `export { ${n} } from "./x";`],
    ["namespace re-export", (n) => `export * as ${n} from "./x";`],
    ["default function", (n) => `export default function ${n}() {}`],
  ];
  it("property: every value-export form yields exactly the exported name, and type-only exports yield none", () => {
    fc.assert(
      fc.property(ident, fc.constantFrom(...forms), (name, [, form]) => {
        const names = exportedValueNames(form(name)).map((e) => e.name);
        return names.includes(name) && names.every((n) => n === name || n === "other");
      }),
    );
    fc.assert(
      fc.property(ident, (name) => exportedValueNames(`export type ${name} = string;\nexport interface ${name}2 { a: 1 }\nexport type { ${name}3 } from "./x";\nexport { type ${name}4 };`).length === 0),
    );
  });
});

it("enforces the 600-line budget outside the composition root", () => {
  const sized = (lines: number) => "// comment\n".repeat(lines);
  const root = materialize({ description: "source budget", expect: "SOURCE_SIZE", files: {
    "src/composition.ts": sized(601),
    "src/application/boundary.ts": sized(600),
    "src/domain/oversize.ts": sized(601),
  } });
  expect(checkDeps(root).filter((problem) => problem.code === "SOURCE_SIZE")).toEqual([
    expect.objectContaining({ file: "src/domain/oversize.ts", line: 601 }),
  ]);
});

it("enforces the 300-line budget of the normative part of docs/architecture.md (AC-CONS-8)", () => {
  const sizeOf = (lines: number) => checkDeps(materialize({ description: "normative budget", expect: null, files: { "docs/architecture.md": architectureDoc(lines) } })).filter((p) => p.code === "DOC_NORMATIVE_SIZE");
  expect(sizeOf(300)).toEqual([]);
  expect(sizeOf(301)).toEqual([expect.objectContaining({ file: "docs/architecture.md", line: 303, message: expect.stringContaining("301 lines") })]);
  // The real document: counted the same way (heading line included, the checklist heading not).
  const real = readFileSync(join(REPO, "docs/architecture.md"), "utf8").split("\n");
  expect(real.indexOf("## Defect checklist") - real.indexOf("## Normative guide")).toBeLessThanOrEqual(300);
});

it("AC-PROMPT-6: on a copy of the real tree, each prompting module without its prompts.ts fails, and semantic search (no prompts) needs none", () => {
  const root = mkdtempSync(join(tmpdir(), "tbas-deps-prompts-"));
  cpSync(join(REPO, "src"), join(root, "src"), { recursive: true });
  expect(checkDeps(root)).toEqual([]);
  // Only the modules this tree has: the removal matrix (AC-REL-1) runs this suite with each one removed.
  const present = (id: string) => existsSync(join(root, "src/reference", id));
  for (const id of ["semantic-search"].filter(present)) expect(existsSync(join(root, "src/reference", id, "prompts.ts")), id).toBe(false);
  for (const id of ["chat", "filter", "classification", "briefing"].filter(present)) {
    const prompts = join(root, "src/reference", id, "prompts.ts");
    const text = readFileSync(prompts, "utf8");
    rmSync(prompts);
    expect(checkDeps(root).filter((v) => v.code === "PROMPT_MODULE_WITHOUT_PROMPTS").map((v) => v.message), id).toEqual([expect.stringContaining(`module ${id} issues model prompts`)]);
    writeFileSync(prompts, text);
  }
});
