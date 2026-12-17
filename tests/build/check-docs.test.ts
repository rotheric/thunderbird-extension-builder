// AC-DOC-1..6 and AC-DOC-8: check:docs passes the real tree and rejects every seeded negative. A marker counts only when it is a
// heading followed by a section of at least 40 words, so every marker in MARKERS gets two generated negatives: its section emptied
// (heading kept) and its heading removed. The other rules (commands, paths, skills, the catalogue's images) get one negative each.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { MARKERS, MARKER_MIN_WORDS, REQUIRED_SKILLS, checkDocs, sections } from "../../scripts/check-docs.mjs";
import { REFERENCE_MODULES } from "../../scripts/lib/reference-modules.mjs";
import { REPO, readRepo as readRaw } from "./helpers";

/** LF line endings, as check:docs reads every document: the mutations below are LF patterns, so a CRLF checkout must not defeat them. */
const lf = (text: string) => text.replace(/\r\n?/g, "\n");
const readRepo = (path: string) => lf(readRaw(path));

type Violation = { code: string; file: string; line: number; message: string; path?: string };

/**
 * Decision (S15 round 4): `npm run check:docs` stays strict over the whole tree. The tests inside `npm test` must keep passing after a
 * documented module removal (the AC-REL-1 removal matrix), so here a PATH_MISSING whose path lies under `src/reference/<id>/` or
 * `tests/reference/<id>/` is tolerated, and only when `<id>` is one of the named removable modules (REFERENCE_MODULES, the list
 * AC-REL-1 iterates) and that module is absent from `root`. Any other id (a typo such as `clasification`) and every other violation fail.
 */
const removedModuleOf = (path: string | undefined, root: string): string | undefined => {
  const id = path === undefined ? undefined : /^(?:src|tests)\/reference\/([^/]+)/.exec(path)?.[1];
  return id !== undefined && (REFERENCE_MODULES as readonly string[]).includes(id) && !existsSync(join(root, "src/reference", id)) ? id : undefined;
};
function removalTolerant(violations: Violation[], root: string = REPO): Violation[] {
  return violations.filter((v) => v.code !== "PATH_MISSING" || removedModuleOf(v.path, root) === undefined);
}
const check = (files: Record<string, string | null> = {}): Violation[] => removalTolerant(checkDocs(REPO, { files }));
const codes = (violations: Violation[]) => violations.map((v) => v.code);
const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");

/** Replaces the body of the one section whose heading matches `heading` (up to the next heading of any level). */
function withBody(text: string, heading: RegExp, body: string): string {
  const lines = text.split("\n");
  const found = sections(text).filter((s: { heading: string }) => heading.test(s.heading));
  expect(found).toHaveLength(1);
  const start = found[0].line; // 1-based line of the heading
  let end = start;
  let fence = false;
  while (end < lines.length) {
    const line = lines[end]!;
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    else if (!fence && /^#{1,6}\s/.test(line)) break;
    end++;
  }
  return [...lines.slice(0, start), body, ...lines.slice(end)].join("\n");
}
const withoutHeading = (text: string, heading: RegExp) =>
  text.split("\n").map((line) => (/^#{1,6}\s/.test(line) && heading.test(line.replace(/^#{1,6}\s+/, "").trim()) ? "Plain line." : line)).join("\n");

describe("check:docs on the real tree", () => {
  it("passes", () => {
    expect(check()).toEqual([]);
  });

  it("every marker's heading pattern matches exactly one heading in its document, so each negative below is meaningful", () => {
    for (const marker of MARKERS) {
      const matches = sections(readRepo(marker.file)).filter((s: { heading: string }) => marker.heading.test(s.heading));
      expect(matches, `${marker.id} in ${marker.file}`).toHaveLength(1);
    }
  });
});

describe("markers (a heading followed by at least 40 words)", () => {
  it("a fence closes only on the same delimiter at least as long: a four-backtick fence may contain a triple-backtick block", () => {
    const text = ["# Top", "````md", "```sh", "x", "```", "# not a heading", "See `src/no-such-file.ts` and [x](no-such.md).", "````", "## Real", "y"].join("\n");
    expect(sections(text).map((s: { heading: string }) => s.heading)).toEqual(["Top", "Real"]);
    const guide = readRepo("docs/customization.md");
    expect(check({ "docs/customization.md": `${guide}\n${text.split("\n").slice(1, 8).join("\n")}\n` })).toEqual([]);
    expect(sections(["~~~", "```", "# inside", "~~~", "# after"].join("\n")).map((s: { heading: string }) => s.heading)).toEqual(["after"]);
  });

  it("counts words up to the next heading of any level, ignoring fenced code and headings inside it", () => {
    const text = ["# Top", words(3), "## Marker", words(5), "```sh", "# not a heading", "npm run build", "```", words(2), "### Next", "x"].join("\n");
    const found = sections(text);
    expect(found.map((s: { heading: string }) => s.heading)).toEqual(["Top", "Marker", "Next"]);
    expect(found[1]).toMatchObject({ level: 2, line: 3, words: 7 });
  });

  it.each(MARKERS.map((m) => [m.id, m] as const))("%s: an empty section is MARKER_THIN, a removed heading MARKER_MISSING", (_id, marker) => {
    const text = readRepo(marker.file);
    const thin = check({ [marker.file]: withBody(text, marker.heading, "") });
    expect(thin.filter((v) => v.code === "MARKER_THIN" && v.message.includes(marker.id))).toHaveLength(1);
    const missing = check({ [marker.file]: withoutHeading(text, marker.heading) });
    expect(missing.filter((v) => v.code === "MARKER_MISSING" && v.message.includes(marker.id))).toHaveLength(1);
  });

  it(`a section of ${MARKER_MIN_WORDS - 1} words is thin and one of ${MARKER_MIN_WORDS} is enough (when it names the required terms)`, () => {
    const marker = MARKERS.find((m: { id: string }) => m.id === "experiments-maintenance")!;
    const text = readRepo(marker.file);
    expect(codes(check({ [marker.file]: withBody(text, marker.heading, words(MARKER_MIN_WORDS - 1)) }))).toEqual(["MARKER_THIN"]);
    expect(check({ [marker.file]: withBody(text, marker.heading, words(MARKER_MIN_WORDS)) })).toEqual([]);
  });

  it("a long section that leaves out a required term is MARKER_TERMS", () => {
    const marker = MARKERS.find((m: { id: string }) => m.id === "provider-ollama")!;
    const text = readRepo(marker.file);
    const out = check({ [marker.file]: withBody(text, marker.heading, words(60)) });
    expect(codes(out)).toEqual(["MARKER_TERMS"]);
    expect(out[0]!.message).toMatch(/OLLAMA_ORIGINS/);
  });

  it("a second heading matching a marker is MARKER_DUPLICATE (a negative must not be satisfied elsewhere)", () => {
    const text = readRepo("docs/experiments.md");
    expect(codes(check({ "docs/experiments.md": `${text}\n## Maintenance risk again\n\n${words(50)}\n` }))).toEqual(["MARKER_DUPLICATE"]);
  });

  it("a required document that is missing is DOC_MISSING", () => {
    expect(codes(check({ "docs/capabilities.md": null }))).toContain("DOC_MISSING");
    expect(codes(check({ "docs/customization.md": null }))).toContain("DOC_MISSING");
  });
});

describe("AGENTS.md (AC-DOC-1)", () => {
  const agents = readRepo("AGENTS.md");

  it("a command that is not a package.json script is COMMAND_UNKNOWN, in AGENTS.md and in any other checked document", () => {
    expect(codes(check({ "AGENTS.md": `${agents}\nRun \`npm run check:everything\`.\n` }))).toEqual(["COMMAND_UNKNOWN"]);
    const guide = readRepo("docs/customization.md");
    expect(codes(check({ "docs/customization.md": `${guide}\n\`\`\`sh\nnpm run lint\n\`\`\`\n` }))).toEqual(["COMMAND_UNKNOWN"]);
  });

  it("a package.json script that AGENTS.md does not name is COMMAND_UNDOCUMENTED", () => {
    const pkg = JSON.parse(readRepo("package.json"));
    pkg.scripts["check:new"] = "node scripts/check-new.mjs";
    expect(codes(check({ "package.json": JSON.stringify(pkg) }))).toEqual(["COMMAND_UNDOCUMENTED"]);
  });

  it("a command-table row `npm tests` (no word boundary after test) does not document `npm test`", () => {
    const row = agents.split("\n").find((line) => line.startsWith("| `npm test` |"))!;
    expect(row).toBeDefined();
    const out = check({ "AGENTS.md": agents.replace(row, row.replace("`npm test`", "`npm tests`")) });
    expect(codes(out)).toContain("COMMAND_UNDOCUMENTED");
    expect(out.find((v) => v.code === "COMMAND_UNDOCUMENTED")!.message).toContain('"test"');
    // `npm test -- <path>` still names the script.
    expect(check({ "AGENTS.md": agents.replace(row, row.replace("`npm test`", "`npm test -- tests/build`")) })).toEqual([]);
  });

  it("without the phrase 'may restructure, replace and remove' it is PHRASE_MISSING", () => {
    expect(codes(check({ "AGENTS.md": agents.replaceAll("may restructure, replace and remove", "may change") }))).toEqual(["PHRASE_MISSING"]);
  });

  it("a skill AGENTS.md does not point to is SKILL_POINTER_MISSING", () => {
    expect(codes(check({ "AGENTS.md": agents.replaceAll("skills/create-view/SKILL.md", "skills/") }))).toEqual(["SKILL_POINTER_MISSING"]);
  });

  it("a reference module AGENTS.md does not name is MODULE_UNDOCUMENTED (an existing module, picked from the tree, and a synthetic one)", () => {
    const existing = readdirSync(join(REPO, "src/reference"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)[0]!;
    expect(codes(check({ "AGENTS.md": agents.replaceAll(`src/reference/${existing}/`, "a module") }))).toEqual(["MODULE_UNDOCUMENTED"]);
    const synthetic = check({ "src/reference/zz-synthetic/index.ts": "export {};\n" });
    expect(codes(synthetic)).toEqual(["MODULE_UNDOCUMENTED"]);
    expect(synthetic[0]!.message).toContain("src/reference/zz-synthetic/");
  });

  it("the command table itself must list every package.json script: a row removed while prose still names the command is COMMAND_UNDOCUMENTED", () => {
    const row = agents.split("\n").find((line) => line.startsWith("| `npm run check:docs`"))!;
    expect(row).toBeDefined();
    const trimmed = agents.replace(`${row}\n`, "");
    expect(trimmed).toContain("`npm run check:docs`");
    const out = check({ "AGENTS.md": trimmed });
    expect(codes(out)).toEqual(["COMMAND_UNDOCUMENTED"]);
    expect(out[0]!.message).toContain("check:docs");
  });

  it("says that check:docs checks presence and facts, not whether the safety prose is right, and that a reviewer must read it", () => {
    for (const text of [agents, readRepo("scripts/check-docs.mjs")]) {
      expect(text).toMatch(/not whether the safety (?:prose|guidance) is (?:correct|right)/i);
      expect(text).toMatch(/reviewer must read/i);
    }
  });
});

describe("cited paths", () => {
  it("a backticked repository path or a relative link that does not exist is PATH_MISSING; placeholders are not checked", () => {
    const text = readRepo("docs/customization.md");
    expect(codes(check({ "docs/customization.md": `${text}\nSee \`src/application/no-such-file.ts\`.\n` }))).toEqual(["PATH_MISSING"]);
    expect(codes(check({ "docs/customization.md": `${text}\nSee [the guide](no-such-guide.md).\n` }))).toEqual(["PATH_MISSING"]);
    expect(check({ "docs/customization.md": `${text}\nCreate \`src/reference/<id>/index.ts\` and \`src/adapters/**\` and [web](https://example.invalid/x).\n` })).toEqual([]);
  });

  it("a symbol or line suffix is ignored when the file exists", () => {
    const text = readRepo("docs/customization.md");
    expect(check({ "docs/customization.md": `${text}\nSee \`src/composition.ts#ModelServices\` and \`src/composition.ts:42\`.\n` })).toEqual([]);
  });
});

describe("skills (AC-DOC-3)", () => {
  it("lists the seven skills of spec section 12", () => {
    expect(REQUIRED_SKILLS).toEqual(["requirements-interview", "create-filter", "create-classifier", "create-workflow", "create-view", "connect-provider-or-mcp", "build-and-verify"]);
  });

  it("a missing skill is SKILL_MISSING", () => {
    expect(codes(check({ "skills/create-workflow/SKILL.md": null }))).toContain("SKILL_MISSING");
  });

  it("frontmatter that is not valid YAML (an unquoted ': ' in a plain scalar, an unclosed quote, a line that is not a key) is SKILL_FRONTMATTER", () => {
    const text = readRepo("skills/create-filter/SKILL.md");
    const bad = (description: string) => codes(check({ "skills/create-filter/SKILL.md": text.replace(/^description:.*$/m, `description: ${description}`) }));
    expect(bad("Build a filter for a module: a view and a menu.")).toEqual(["SKILL_FRONTMATTER"]);
    expect(bad('"Build a filter, unclosed')).toEqual(["SKILL_FRONTMATTER"]);
    expect(bad("Build a filter # with a comment")).toEqual(["SKILL_FRONTMATTER"]);
    expect(bad('"Build a filter for a module: a view and a menu."')).toEqual([]);
    expect(bad("'It''s a filter: quoted'")).toEqual([]);
    expect(codes(check({ "skills/create-filter/SKILL.md": text.replace(/^description:/m, "  stray\ndescription:") }))).toEqual(["SKILL_FRONTMATTER"]);
  });

  it("a skill with CRLF line endings passes (line endings are normalized before parsing)", () => {
    const text = readRepo("skills/create-filter/SKILL.md");
    expect(check({ "skills/create-filter/SKILL.md": text.replace(/\r?\n/g, "\r\n") })).toEqual([]);
  });

  it("a SKILL.md without frontmatter name or description, or a name that is not its directory, is SKILL_FRONTMATTER", () => {
    const text = readRepo("skills/create-filter/SKILL.md");
    expect(codes(check({ "skills/create-filter/SKILL.md": text.replace(/^description:.*$/m, "description:") }))).toEqual(["SKILL_FRONTMATTER"]);
    expect(codes(check({ "skills/create-filter/SKILL.md": text.replace(/^name:.*$/m, "name: filter") }))).toEqual(["SKILL_FRONTMATTER"]);
    expect(codes(check({ "skills/create-filter/SKILL.md": text.replace(/^---\n[\s\S]*?\n---\n/, "") }))).toEqual(["SKILL_FRONTMATTER"]);
  });
});

describe("UI catalogue (AC-DOC-4)", () => {
  const catalog = readRepo("docs/ui-catalog.md");

  it("an entry without one of its fields, or with a metadata answer other than yes/no, is CATALOG_FIELD", () => {
    expect(codes(check({ "docs/ui-catalog.md": catalog.replace("- **Permissions:**", "- **Needs:**") }))).toEqual(["CATALOG_FIELD"]);
    expect(codes(check({ "docs/ui-catalog.md": catalog.replace(/- \*\*Changes mail metadata:\*\* no\b/, "- **Changes mail metadata:** maybe") }))).toEqual(["CATALOG_FIELD"]);
    expect(codes(check({ "docs/ui-catalog.md": catalog.replace(/- \*\*Rendering:\*\* [^\n]*/, "- **Rendering:** custom") }))).toEqual(["CATALOG_FIELD"]);
  });

  it("an image that is not in docs/assets/ is IMAGE_MISSING", () => {
    expect(codes(check({ "docs/ui-catalog.md": `${catalog}\n![x](assets/none.png)\n\n*Screenshot: none.*\n` }))).toEqual(["IMAGE_MISSING"]);
    expect(codes(check({ "docs/ui-catalog.md": `${catalog}\n![x](../README.md)\n\n*Conceptual illustration: elsewhere.*\n` }))).toEqual(["IMAGE_MISSING"]);
  });

  it("an external catalogue image is IMAGE_EXTERNAL: every image must be a file in docs/assets/", () => {
    expect(codes(check({ "docs/ui-catalog.md": `${catalog}\n![x](https://example.invalid/shot.png)\n\n*Screenshot: remote.*\n` }))).toEqual(["IMAGE_EXTERNAL"]);
  });

  it("does not claim the classifier discloses IMAP tag sync before its first tag (only the filter does)", () => {
    expect(catalog).not.toMatch(/the extension tells the user before the first tag/);
    expect(catalog).toMatch(/prompt filter tells the user/);
  });

  it("an image without a 'Screenshot' or 'Conceptual illustration' caption is IMAGE_CAPTION", () => {
    const image = /!\[[^\]]*\]\(assets\/[^)]+\)\n\n\*(?:Screenshot|Conceptual illustration)/;
    expect(catalog).toMatch(image);
    const uncaptioned = catalog.replace(/(!\[[^\]]*\]\(assets\/[^)]+\)\n\n)\*(Screenshot|Conceptual illustration)/, "$1*Picture");
    expect(codes(check({ "docs/ui-catalog.md": uncaptioned }))).toEqual(["IMAGE_CAPTION"]);
  });

  it("a 'Screenshot' that is not a raster image is SCREENSHOT_NOT_RASTER", () => {
    const svg = catalog.match(/!\[[^\]]*\]\((assets\/[^)]+\.svg)\)\n\n\*Conceptual illustration/);
    expect(svg).not.toBeNull();
    expect(codes(check({ "docs/ui-catalog.md": catalog.replace(`${svg![1]})\n\n*Conceptual illustration`, `${svg![1]})\n\n*Screenshot`) }))).toEqual(["SCREENSHOT_NOT_RASTER"]);
  });

  it("a screenshot counts only as one image with a Screenshot caption and a raster target: captions without images, or a captioned SVG, are CATALOG_SCREENSHOT", () => {
    const marker = MARKERS.find((m: { id: string }) => m.id === "catalog-results")!;
    const section = sections(catalog).find((s: { heading: string }) => marker.heading.test(s.heading))!;
    const captionsOnly = section.body.split("\n").filter((line: string) => !/^!\[/.test(line)).join("\n");
    expect(captionsOnly).toMatch(/^\*Screenshot/m);
    expect(codes(check({ "docs/ui-catalog.md": withBody(catalog, marker.heading, captionsOnly) }))).toEqual(["CATALOG_IMAGE", "CATALOG_SCREENSHOT"]);
    const svg = section.body.replace(/\(assets\/[^)]+\.png\)/g, "(assets/concept-space.svg)");
    expect(codes(check({ "docs/ui-catalog.md": withBody(catalog, marker.heading, svg) })).sort()).toEqual(["CATALOG_SCREENSHOT", "SCREENSHOT_NOT_RASTER"]);
  });

  it("an entry with no image is CATALOG_IMAGE; an extension-owned page entry with no screenshot is CATALOG_SCREENSHOT", () => {
    const marker = MARKERS.find((m: { id: string }) => m.id === "catalog-results")!;
    const section = sections(catalog).find((s: { heading: string }) => marker.heading.test(s.heading))!;
    const noImages = section.body.split("\n").filter((line: string) => !/^!\[|^\*(Screenshot|Conceptual illustration)/.test(line)).join("\n");
    expect(codes(check({ "docs/ui-catalog.md": withBody(catalog, marker.heading, noImages) }))).toEqual(["CATALOG_IMAGE", "CATALOG_SCREENSHOT"]);
  });
});

describe("the CLI", () => {
  it("exits 0 with OK exactly when the strict check finds nothing, and 1 with one line per violation on a seeded tree", () => {
    const strict = checkDocs(REPO);
    const ok = spawnSync(process.execPath, [join(REPO, "scripts/check-docs.mjs")], { encoding: "utf8" });
    expect(ok.status).toBe(strict.length === 0 ? 0 : 1);
    if (strict.length === 0) expect(ok.stdout).toContain("check-docs: OK");
    else expect(ok.stderr.trim().split("\n")).toHaveLength(strict.length);
    const root = mkdtempSync(join(tmpdir(), "tbas-docs-"));
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
    writeFileSync(join(root, "AGENTS.md"), "# Agents\n");
    const bad = spawnSync(process.execPath, [join(REPO, "scripts/check-docs.mjs"), "--root", root], { encoding: "utf8" });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/^check-docs: DOC_MISSING: docs\/privacy-and-safety\.md/m);
  });
});

describe("docs/customization.md", () => {
  it("'Remove a module' says Clear all also deletes the index, settings, credentials and every other module's data", () => {
    const section = sections(readRepo("docs/customization.md")).find((x: { heading: string }) => /^remove a module/i.test(x.heading))!;
    for (const term of [/index/i, /settings/i, /credentials/i, /every other module/i]) expect(section.body).toMatch(term);
  });
});

describe("skills/create-workflow/SKILL.md (unattended reading)", () => {
  it("says the host enforces the background read scope (active grants' folders, checked again after each read) and no model send without a grant", () => {
    const text = readRepo("skills/create-workflow/SKILL.md");
    expect(text).not.toMatch(/needs no grant/i);
    expect(text).not.toMatch(/does not enforce this/i);
    expect(text).toMatch(/host enforces it/i);
    expect(text).toMatch(/only the folders of your\s+workflows' active grants/i);
    expect(text).toMatch(/again after it/i);
    expect(text).toMatch(/never send[^.]*model[^.]*without a grant/i);
  });
});

describe("module removal (docs/customization.md 'Remove a module'; the AC-REL-1 removal matrix)", () => {
  const present = (root: string) => REFERENCE_MODULES.filter((id: string) => existsSync(join(root, "src/reference", id)));
  const docs = (root: string) =>
    ["AGENTS.md", "README.md", ...["docs", "skills", "examples", "fixtures"].flatMap((dir) => (readdirSync(join(root, dir), { recursive: true }) as string[]).map((n) => `${dir}/${n}`))]
      .filter((name) => name.endsWith(".md"));
  const under = (ids: readonly string[]) => (v: Violation) => v.code === "PATH_MISSING" && ids.some((id) => new RegExp(`^(?:src|tests)/reference/${id}(?:/|$)`).test(v.path ?? ""));

  /** A tree like the repository with `ids` removed as documented: their source directories and tests are gone, the docs are untouched. */
  function withoutModules(ids: readonly string[]): string {
    const root = mkdtempSync(join(tmpdir(), "tbas-removal-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    for (const entry of readdirSync(REPO)) {
      if (entry === ".git" || entry === "node_modules") continue;
      if (entry === "src" || entry === "tests") cpSync(join(REPO, entry), join(root, entry), { recursive: true });
      else symlinkSync(join(REPO, entry), join(root, entry));
    }
    for (const id of ids) for (const dir of [`src/reference/${id}`, `tests/reference/${id}`]) rmSync(join(root, dir), { recursive: true, force: true });
    return root;
  }
  /** The documented next step for `id`: its backticked citations become plain words. */
  function withoutCitations(root: string, id: string, files: Record<string, string> = {}): Record<string, string> {
    const out = { ...files };
    for (const name of docs(root)) {
      const text = out[name] ?? readFileSync(join(root, name), "utf8");
      const cleaned = text.replace(new RegExp(`\`(?:src|tests)/reference/${id}(?:/[^\`]*)?\``, "g"), `the removed ${id} module`);
      if (cleaned !== text) out[name] = cleaned;
    }
    return out;
  }
  /**
   * Removes `id` from a tree where `before` are already gone (citations kept, as the npm test view allows): the strict check fails only on
   * the citations of `id` and of `before`, the tolerant view passes, and once the citations of `id` are removed only those of `before` remain.
   */
  function expectRemoval(id: string, before: readonly string[]) {
    const root = withoutModules([...before, id]);
    const strict = checkDocs(root) as Violation[];
    expect(strict.filter(under([id])).length).toBeGreaterThan(0);
    expect(strict.every(under([id, ...before]))).toBe(true);
    expect(removalTolerant(strict, root)).toEqual([]);
    const remaining = checkDocs(root, { files: withoutCitations(root, id) }) as Violation[];
    expect(remaining.every(under(before))).toBe(true);
    expect(remaining.filter(under([id]))).toEqual([]);
  }

  it("the named list REFERENCE_MODULES covers every module directory and every composition block of the tree", () => {
    const dirs = readdirSync(join(REPO, "src/reference"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    const blocks = [...readRaw("src/composition.ts").matchAll(/^\s*\/\/ <module:([^>]+)>/gm)].map((m) => m[1]);
    for (const id of [...dirs, ...blocks]) expect(REFERENCE_MODULES, `add the module id ${id} to scripts/lib/reference-modules.mjs (docs/customization.md)`).toContain(id);
  });

  it("a citation of a module id that is not on the list (a typo) is never tolerated", () => {
    const guide = readRepo("docs/customization.md");
    expect(codes(check({ "docs/customization.md": `${guide}\nSee \`src/reference/clasification/classifier.ts\`.\n` }))).toEqual(["PATH_MISSING"]);
    expect(codes(check({ "docs/customization.md": `${guide}\nSee \`tests/reference/chatt/\`.\n` }))).toEqual(["PATH_MISSING"]);
  });

  it.each(REFERENCE_MODULES.map((id: string) => [id]))("without %s (and any module already absent): the npm test view passes, strict check:docs fails until its citations are removed", (id: string) => {
    const before = REFERENCE_MODULES.filter((m: string) => !present(REPO).includes(m));
    if (before.includes(id)) return; // already removed from this tree: nothing left to remove
    expectRemoval(id, before);
  });

  it("with one module already removed (its citations still in the docs), removing another still passes and leaves only the earlier citations", () => {
    // Whatever this tree already lacks counts as removed before, so the test holds inside the removal matrix (AC-REL-1) too.
    const absent = REFERENCE_MODULES.filter((m: string) => !present(REPO).includes(m));
    const [first, second] = present(REPO);
    if (first === undefined || second === undefined) return; // fewer than two modules left: nothing to combine
    expectRemoval(second, [...absent, first]);
  });
});

describe("statements that must match the code", () => {
  const section = (doc: string, heading: RegExp) => sections(readRepo(doc)).find((x: { heading: string }) => heading.test(x.heading))!;

  it("customization 'Remove a module' says to remove the module's doc citations, which strict check:docs requires", () => {
    const body = section("docs/customization.md", /^remove a module/i).body.replace(/\s+/g, " ");
    expect(body).toMatch(/remove (?:every|each|all)[^.]*citation/i);
    expect(body).toMatch(/npm test[^.]*(?:tolerat|ignor|skip)/i);
  });

  it("provider-and-mcp-auth: an MCP server's authorization-server requests need that origin's own permission, not the MCP server's (AC-HARD-3)", () => {
    const intro = readRepo("docs/provider-and-mcp-auth.md").split(/^## /m)[0]!.replace(/\s+/g, " ");
    expect(intro).not.toMatch(/every request[^.]*exactly that origin/i);
    expect(intro).toMatch(/authorization server's own origin for the OAuth requests/i);
    expect(intro).toMatch(/granting an MCP server does not let the extension contact its authorization server/i);
    expect(intro).toMatch(/credential[^.]*only to the (?:configured )?(?:MCP )?server's origin/i);
    const boundFetch = readRepo("src/adapters/mcp/bound-fetch.ts");
    expect(boundFetch).not.toMatch(/patternOf: \(\) => serverPattern/);
    expect(boundFetch).toMatch(/role: server \? "server" : "authorization_server"/);
  });

  it("build-and-distribution: the signing steps build before they package", () => {
    const body = section("docs/build-and-distribution.md", /ATN unlisted signing/i).body.replace(/\s+/g, " ");
    expect(body).toMatch(/npm ci`[^.]*`npm run build`[^.]*`npm run package`/);
  });
});

describe("module discovery (MODULE_UNDOCUMENTED)", () => {
  it("only directories under src/reference/ are modules: a stray file there (.DS_Store, a README) is not", () => {
    expect(check({ "src/reference/.DS_Store": "\u0000Bud1" })).toEqual([]);
    expect(check({ "src/reference/README.md": "# Reference modules\n" })).toEqual([]);
    expect(codes(check({ "src/reference/zz-new/index.ts": "export {};\n" }))).toEqual(["MODULE_UNDOCUMENTED"]);
  });
});

describe("mutation tests on a CRLF checkout", () => {
  const crlf = (text: string) => text.replace(/\r?\n/g, "\r\n");
  it("an LF mutation still applies after the input is normalized: CRLF catalogue and skill give the same violation as LF", () => {
    const catalog = readRaw("docs/ui-catalog.md");
    const skill = readRaw("skills/create-filter/SKILL.md");
    const caption = (text: string) => text.replace(/(!\[[^\]]*\]\(assets\/[^)]+\)\n\n)\*(Screenshot|Conceptual illustration)/, "$1*Picture");
    const frontmatter = (text: string) => text.replace(/^---\n[\s\S]*?\n---\n/, "");
    for (const source of [lf(catalog), lf(crlf(catalog))]) expect(codes(check({ "docs/ui-catalog.md": caption(source) }))).toEqual(["IMAGE_CAPTION"]);
    for (const source of [lf(skill), lf(crlf(skill))]) expect(codes(check({ "skills/create-filter/SKILL.md": frontmatter(source) }))).toEqual(["SKILL_FRONTMATTER"]);
    // Without the normalization the CRLF input defeats the pattern: the mutation silently changes nothing.
    expect(caption(crlf(catalog))).toBe(crlf(catalog));
  });
});

describe("onboarding and 'nothing is sent' claims", () => {
  const flat = (text: string) => text.replace(/\s+/g, " ");
  it("ui-catalog scopes the onboarding guarantee to the wizard's own indexing; chat, filter and classifier do not wait for it", () => {
    const entry = flat(sections(readRepo("docs/ui-catalog.md")).find((x: { heading: string }) => /^Onboarding and settings/.test(x.heading))!.body);
    expect(entry).not.toMatch(/No mail is indexed or sent to a model until/i);
    expect(entry).toMatch(/wizard[^.]*(?:index|indexing)[^.]*(?:held|until)[^.]*confirm/i);
    expect(entry).toMatch(/not a (?:global|general) gate/i);
    expect(entry).toMatch(/chat/i);
    expect(entry).toMatch(/prompt filter/i);
    // The code the claim rests on: only the indexing paths check the onboarding completion.
    // The installed ones only: the removal matrix (AC-REL-1) runs this test with each module removed.
    const reading = ["chat", "filter", "classification", "briefing"].filter((id) => existsSync(join(REPO, "src/reference", id))).flatMap((id) => (readdirSync(join(REPO, "src/reference", id), { recursive: true }) as string[]).filter((n) => n.endsWith(".ts")).map((n) => readRaw(`src/reference/${id}/${n}`)));
    for (const text of reading) expect(text).not.toMatch(/onboarding/i);
    expect(readRaw("src/application/new-mail-indexer.ts")).toMatch(/onboarding_incomplete/);
  });

  it("privacy 'What leaves this computer' names the authorization-server permission and the workflow allow-list plus grant rule", () => {
    const body = flat(sections(readRepo("docs/privacy-and-safety.md")).find((x: { heading: string }) => /^What leaves this computer/.test(x.heading))!.body);
    expect(body).not.toMatch(/only after you approve each call/i);
    expect(body).toMatch(/workflow[^.]*without asking only if its allow-list names it and you granted that workflow the server/i);
    expect(body).toMatch(/authorization server[^.]*only after you allow that origin/i);
    expect(body).not.toMatch(/before anything starts/i);
  });
});
