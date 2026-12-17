import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkXpi } from "../../scripts/check-xpi.mjs";
import { apiCallCoverage, readApiSources } from "../../scripts/lib/api-calls.mjs";
import { parseCompatibility } from "../../scripts/lib/compat.mjs";
import { readXpiEntries } from "../../scripts/lib/xpi.mjs";
import { REPO, goodFiles, readRepo, seededXpi } from "./helpers";

// AC-FEAS-6: every browser.* / messenger.* call in src/adapters/thunderbird and src/background has a row in the
// docs/compatibility.md Permission table, and check-xpi fails when one does not.
const realTable = () => parseCompatibility(readRepo("docs/compatibility.md")).permissionTable;
const table = (...apis: string[]) =>
  parseCompatibility(`## Permission table\n\n| API call | Permission | Required or optional | Can be optional |\n|---|---|---|---|\n${apis.map((a) => `| ${a} | none | n/a | n/a |`).join("\n")}\n`).permissionTable;
const uncovered = (source: string, t = realTable(), path = "src/background/index.ts") => apiCallCoverage(new Map([[path, source]]), t);

describe("permission table calls (compat.mjs)", () => {
  it("reads the backticked browser./messenger. tokens of the API cell, expanding a slash list and keeping .* wildcards", () => {
    const [row] = table("`browser.mailTabs.update/create/query`, `messenger.storage.local.*`, `browser.messages.update` (tags, read and `flagged` state), `optional_host_permissions`");
    expect(row!.calls).toEqual(["mailTabs.update", "mailTabs.create", "mailTabs.query", "storage.local.*", "messages.update"]);
  });
});

describe("apiCallCoverage (AC-FEAS-6)", () => {
  it("seeded negative: an unlisted call fails with its file and line, in the browser and messenger forms and through optional chaining", () => {
    for (const src of ["browser.compose.beginNew();", "messenger.compose.beginNew();", "browser?.compose?.beginNew?.();", "(globalThis as any).browser?.compose.beginNew();"]) {
      const v = uncovered(`const a = 1;\n${src}\n`);
      expect(v.map((x) => x.code), src).toEqual(["API_CALL_NOT_IN_TABLE"]);
      expect(v[0]!.message, src).toContain("src/background/index.ts:2");
      expect(v[0]!.message, src).toContain("compose.beginNew");
    }
  });

  it("covers a call under a wildcard row, a slash-list entry, an event under its namespace or event row, and a bare namespace handed on as an object", () => {
    const t = table("`browser.runtime.*`", "`browser.mailTabs.update/create/query`", "`browser.messages.onNewMailReceived`", "`browser.alarms.create`");
    expect(uncovered("browser.runtime.onMessage.addListener(f); browser.runtime.getURL('x');", t)).toEqual([]);
    expect(uncovered("browser.mailTabs.create({}); messenger.mailTabs.query({});", t)).toEqual([]);
    expect(uncovered("browser.messages.onNewMailReceived.addListener(f);", t)).toEqual([]);
    expect(uncovered("createBrowserAlarms(browser.alarms); use(browser.messages);", t)).toEqual([]);
    expect(uncovered("browser.mailTabs.getSelectedMessages();", t).map((x) => x.code)).toEqual(["API_CALL_NOT_IN_TABLE"]);
    expect(uncovered("browser.messages.list();", t).map((x) => x.code)).toEqual(["API_CALL_NOT_IN_TABLE"]);
    expect(uncovered("createCompose(browser.compose);", t).map((x) => x.code)).toEqual(["API_CALL_NOT_IN_TABLE"]);
  });

  it("does not flag a call spelled in a comment, a string or a template literal, nor a property that is merely named browser", () => {
    const src = [
      "// browser.compose.beginNew()",
      "/* messenger.compose.beginNew() */",
      'const s = "browser.compose.beginNew()";',
      "const t = `browser.compose.beginNew() ${1}`;",
      "const o = settings.browser.compose;",
    ].join("\n");
    expect(uncovered(src)).toEqual([]);
  });

  it("an unlisted call stays flagged whatever code surrounds it (property)", () => {
    const filler = fc.constantFrom("const a = 1;", "// browser.runtime.id", "f(browser.runtime.getURL('x'));", "const s = 'messenger.x.y';", "");
    fc.assert(
      fc.property(fc.array(filler, { maxLength: 6 }), fc.array(filler, { maxLength: 6 }), (before, after) => {
        const v = uncovered([...before, "browser.compose.beginNew();", ...after].join("\n"));
        expect(v.map((x) => x.message)).toEqual([expect.stringContaining(`src/background/index.ts:${before.length + 1}`)]);
      }),
    );
  });

  it("the real tree is covered by the real docs/compatibility.md", () => {
    const sources = readApiSources(REPO);
    expect([...sources.keys()]).toEqual(expect.arrayContaining(["src/background/index.ts", "src/adapters/thunderbird/alarms.ts"]));
    expect([...sources.keys()].every((p) => !p.endsWith(".d.ts"))).toBe(true);
    expect(apiCallCoverage(sources, realTable())).toEqual([]);
  });
});

describe("check-xpi runs the call-coverage rule", () => {
  it("checkXpi reports API_CALL_NOT_IN_TABLE only when sources are given", () => {
    const entries = readXpiEntries(seededXpi(goodFiles()));
    const compat = readRepo("docs/compatibility.md");
    const sources = new Map([["src/adapters/thunderbird/compose.ts", "export const open = () => browser.compose.beginNew();\n"]]);
    expect(checkXpi(entries, compat).map((v) => v.code)).toEqual([]);
    expect(checkXpi(entries, compat, { sources }).map((v) => v.code)).toEqual(["API_CALL_NOT_IN_TABLE"]);
  });

  it("the CLI reads the sources under --root and fails for an unlisted call there", () => {
    const dir = mkdtempSync(join(tmpdir(), "tbas-apicalls-"));
    writeFileSync(join(dir, "x.xpi"), seededXpi(goodFiles()));
    writeFileSync(join(dir, "map.json"), JSON.stringify({ version: 1, files: {} }));
    const cli = (root: string) =>
      spawnSync(process.execPath, [join(REPO, "scripts/check-xpi.mjs"), join(dir, "x.xpi"), "--chunk-map", join(dir, "map.json"), "--root", root], { encoding: "utf8" });
    const root = join(dir, "root");
    mkdirSync(join(root, "src/background"), { recursive: true });
    writeFileSync(join(root, "src/background/index.js"), "browser.runtime.onStartup.addListener(() => {});\n");
    expect(cli(root).status, cli(root).stderr).toBe(0);
    writeFileSync(join(root, "src/background/index.js"), "browser.compose.beginNew();\n");
    const r = cli(root);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("API_CALL_NOT_IN_TABLE");
    expect(r.stderr).toContain("src/background/index.js:1");
    const real = cli(REPO);
    expect(real.status, real.stderr).toBe(0);
  });

  it("package passes its own root to check-xpi, so a temp copy checks that copy's sources", () => {
    expect(readRepo("scripts/package.mjs")).toMatch(/\["check-xpi\.mjs", \[[^\]]*"--root", root/);
  });
});

// AC-FEAS-6 through structural aliases: an adapter reaches most of the API through an object it was handed (`api.messages.query(...)`,
// `host().menus.create(...)`), typed by a structural interface (`ThunderbirdMailApi`, `UiApis`, ...). The interface is what such an alias
// can call, so every method path it declares needs a row, and an API interface the rule does not know (no namespace mapped) fails too.
describe("apiCallCoverage: the structural API interfaces (AC-FEAS-6)", () => {
  const api = (body: string, name = "ThunderbirdMailApi") => `export interface ${name} {\n${body}\n}\n`;

  it("seeded negative: a method declared in ThunderbirdMailApi with no row fails, nested and optional members included", () => {
    const t = table("`browser.messages.query`");
    const v = uncovered(api("  messages: {\n    query(q: unknown): Promise<unknown>;\n    tags: { create?(key: string): Promise<string> };\n  };\n  compose?: { beginNew(): Promise<void> };"), t, "src/adapters/thunderbird/api.ts");
    expect(v.map((x) => x.code)).toEqual(["API_CALL_NOT_IN_TABLE", "API_CALL_NOT_IN_TABLE"]);
    expect(v.map((x) => x.message).join("\n")).toMatch(/messages\.tags\.create[\s\S]*compose\.beginNew/);
    expect(v[0]!.message).toContain("src/adapters/thunderbird/api.ts:4");
  });

  it("an interface of one namespace (AlarmsApi) has its paths under that namespace; a function-typed property is a method", () => {
    const src = api("  get(name: string): Promise<unknown>;\n  onAlarm: { addListener(l: () => void): void };\n  openOptionsPage?: () => Promise<void>;", "AlarmsApi");
    expect(uncovered(src, table("`browser.alarms.*`"), "src/adapters/thunderbird/alarms.ts")).toEqual([]);
    expect(uncovered(src, table("`browser.alarms.get`"), "src/adapters/thunderbird/alarms.ts").map((x) => x.message.match(/uses (\S+)/)?.[1])).toEqual(["browser.alarms.onAlarm.addListener", "browser.alarms.openOptionsPage"]);
  });

  it("seeded negative: an API interface the rule does not know fails with API_INTERFACE_UNMAPPED", () => {
    expect(uncovered(api("  compose?: { beginNew(): Promise<void> };", "ComposeApi"), table("`browser.compose.*`"), "src/adapters/thunderbird/compose.ts").map((x) => x.code)).toEqual(["API_INTERFACE_UNMAPPED"]);
  });

  it("property and data types are not calls: a field typed by a name or a literal is ignored", () => {
    expect(uncovered(api("  id: string;\n  tabs?: { query(q: unknown): Promise<Array<{ id?: number }>> };"), table("`browser.tabs.query`"), "src/adapters/thunderbird/api.ts")).toEqual([]);
  });

  it("the real tree declares no method without a row", () => {
    expect(apiCallCoverage(readApiSources(REPO), realTable())).toEqual([]);
  });
});
