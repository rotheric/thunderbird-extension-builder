// @vitest-environment jsdom
// The copyable module in examples/ (docs/customization.md) registers with the real module host, mounts, and answers its request; copied into
// src/reference/ with its composition block as the docs describe, it passes check:exports and check:deps.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createJsonSchemaValidator } from "../../src/adapters/pi";
import { DefaultExecutionPolicy, ModuleHost, PROVIDER_WIRE_CONSTRAINTS, ToolRegistryImpl, type ModuleContext, type ModuleRequestContext } from "../../src/application";
import { wordCountModule } from "../../examples/word-count";

/** The example's input limit (not exported there: a copied module exports only its factory, or check:exports fails). */
const MAX_TEXT_CHARS = 100_000;
import { hostDeps } from "../doubles/ports";
import { REPO } from "./helpers";

const setup = () => {
  const registry = new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS });
  const policy = new DefaultExecutionPolicy();
  const deps = hostDeps(policy);
  const host = new ModuleHost({ registry, workflows: policy, guarded: deps.guarded, scheduler: deps.scheduler });
  const sent: unknown[] = [];
  const context = { background: { request: async (type: string, payload: unknown) => (sent.push({ type, payload }), { ok: true, words: 3 }) } } as unknown as ModuleContext;
  const registration = wordCountModule(context);
  host.register(registration);
  return { host, registration, sent };
};
/** A temp project: a copy of src/ (so it can be changed) and links to the rest. */
function treeWithSrc(): string {
  const root = mkdtempSync(join(tmpdir(), "tbas-example-"));
  cpSync(join(REPO, "src"), join(root, "src"), { recursive: true });
  for (const dir of ["tests", "scripts", "docs", "node_modules"]) symlinkSync(join(REPO, dir), join(root, dir));
  return root;
}

/** Installs the example as module `id`: its directory under src/reference/ and its block after the last module block, as the docs describe. */
function installAs(root: string, id: string): void {
  mkdirSync(join(root, "src/reference", id));
  const example = readFileSync(join(REPO, "examples/word-count/index.ts"), "utf8").replace('from "../../src/application"', 'from "../../application"');
  writeFileSync(join(root, "src/reference", id, "index.ts"), example);
  const composition = readFileSync(join(root, "src/composition.ts"), "utf8");
  const last = composition.lastIndexOf("// </module:");
  expect(last).toBeGreaterThan(0);
  const end = composition.indexOf("\n", last) + 1;
  const name = `example${id.replace(/[^A-Za-z0-9]/g, "")}`;
  const block = `\n// <module:${id}>\nimport { wordCountModule as ${name} } from "./reference/${id}";\nmoduleFactories.push(${name});\n// </module:${id}>\n`;
  writeFileSync(join(root, "src/composition.ts"), composition.slice(0, end) + block + composition.slice(end));
}

/** The copy under test, under an id no real module uses, so a tree that already has the example installed is not disturbed. */
const copyExample = (root: string) => installAs(root, `zz-example-copy-${process.pid}-${Date.now().toString(36)}`);

function runChecks(root: string): void {
  for (const script of ["check-exports.mjs", "check-deps.mjs"]) {
    const run = spawnSync(process.execPath, [join(REPO, "scripts", script), "--root", root], { encoding: "utf8" });
    expect(run.stderr + run.stdout, script).toMatch(/OK/);
    expect(run.status, `${script}: ${run.stderr}`).toBe(0);
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("examples/word-count", () => {
  it("registers a view and a request handler, and counts words in the background", async () => {
    const { host, registration, sent } = setup();
    expect(host.views().map((v) => v.id)).toEqual(["word-count"]);
    const ctx = {} as ModuleRequestContext;
    expect(await registration.requests!.handle({ type: "count", text: "one two  three" }, ctx)).toEqual({ ok: true, words: 3 });
    expect(await registration.requests!.handle({ type: "count", text: " - " }, ctx)).toEqual({ ok: true, words: 0 });
    expect(await registration.requests!.handle({ type: "count", text: 42 }, ctx)).toEqual({ ok: false, error: "invalid" });

    const target = document.createElement("main");
    const unmount = host.views()[0]!.mount(target);
    target.querySelector("textarea")!.value = "a b c";
    target.querySelector("button")!.click();
    await tick();
    expect(sent).toEqual([{ type: "count", payload: { text: "a b c" } }]);
    expect(target.querySelector("[role=status]")!.textContent).toBe("3 words");
    if (typeof unmount === "function") unmount();
    expect(target.childElementCount).toBe(0);
  });

  it("an oversized text is refused distinguishably: the handler answers too_long and the view sends nothing and says so", async () => {
    const { host, registration, sent } = setup();
    const long = "a".repeat(MAX_TEXT_CHARS + 1);
    expect(await registration.requests!.handle({ type: "count", text: long }, {} as ModuleRequestContext)).toEqual({ ok: false, error: "too_long" });
    const target = document.createElement("main");
    host.views()[0]!.mount(target);
    // No maxLength: a browser would cut pasted text to it silently, before the explicit check could refuse it.
    expect(target.querySelector("textarea")!.hasAttribute("maxlength")).toBe(false);
    target.querySelector("textarea")!.value = long;
    target.querySelector("button")!.click();
    await tick();
    expect(sent).toEqual([]);
    expect(target.querySelector("[role=status]")!.textContent).toMatch(/too long/i);
  });

  it("a superseded reply never overwrites a newer result, including a newer refusal of oversized text", async () => {
    const registry = new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS });
    const policy = new DefaultExecutionPolicy();
    const deps = hostDeps(policy);
    const host = new ModuleHost({ registry, workflows: policy, guarded: deps.guarded, scheduler: deps.scheduler });
    const pending: Array<(value: unknown) => void> = [];
    const context = { background: { request: () => new Promise((resolve) => pending.push(resolve)) } } as unknown as ModuleContext;
    host.register(wordCountModule(context));
    const target = document.createElement("main");
    host.views()[0]!.mount(target);
    const textarea = target.querySelector("textarea")!;
    const button = target.querySelector("button")!;
    const status = () => target.querySelector("[role=status]")!.textContent;

    textarea.value = "one";
    button.click(); // A
    textarea.value = "one two";
    button.click(); // B
    pending[1]!({ ok: true, words: 2 });
    await tick();
    expect(status()).toBe("2 words");
    pending[0]!({ ok: true, words: 1 }); // A answers late
    await tick();
    expect(status()).toBe("2 words");

    textarea.value = "x";
    button.click(); // C
    textarea.value = "a".repeat(MAX_TEXT_CHARS + 1);
    button.click(); // refused locally
    expect(status()).toMatch(/too long/i);
    pending[2]!({ ok: true, words: 1 }); // C answers after the refusal
    await tick();
    expect(status()).toMatch(/too long/i);
  });

  it("copied into src/reference/ with its composition block, as docs/customization.md describes, it passes check:exports and check:deps", () => {
    const root = treeWithSrc();
    copyExample(root);
    runChecks(root);
  }, 120_000);

  it("the copy check still works in a tree where the user already installed the example as word-count", () => {
    const root = treeWithSrc();
    installAs(root, "word-count");
    copyExample(root);
    runChecks(root);
  }, 120_000);
});
