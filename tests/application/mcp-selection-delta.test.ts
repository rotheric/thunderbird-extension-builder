// MCP selection authority (docs/architecture.md): tool enablement is changed per tool, as an atomic delta applied under the per-server `#serial` against the
// CURRENT stored set; the revision guards that the tools named exist in the displayed discovery, and the answer carries the persisted set and the new revision.
// And the destructive controls of the settings page (Remove model, Remove server, Disconnect) are bound to what the page displayed: a stale tab is refused.
import { afterEach, describe, expect, it } from "vitest";
import { modelSignature } from "../../src/application";
import type { McpServerConfig, ModelConfig } from "../../src/domain";
import { startMockMcp, type MockMcp } from "../mock-mcp-server";
import { GEN_KEY, GEN_URL, world } from "./onboarding-rig";

const LOCAL = "http://127.0.0.1/*";
const open: MockMcp[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((m) => m.close()));
});
const endpoint = (op: string, extra: Record<string, unknown>) => ({ type: "tbas.setup.endpoint", op, ...extra });
const server = (url: string): McpServerConfig => ({ id: "s", name: "S", url, auth: { kind: "bearer" }, enabledTools: [] });
const credentialKeys = (w: ReturnType<typeof world>): string[] => [...w.storage.data.keys()].filter((k) => k.startsWith("tbas.credentials.mcp."));

async function connected(tools: Array<{ name: string }>) {
  const w = world();
  w.origins.granted.add(LOCAL);
  const m = await startMockMcp({ tools });
  open.push(m);
  const background = w.startBackground();
  expect(await background.handleSetupMessage(endpoint("mcp-save", { config: server(m.url), secrets: { bearer: "tbas-bearer-SENTINEL" } }), true)).toMatchObject({ ok: true, result: { status: "saved" } });
  expect(await background.handleSetupMessage(endpoint("mcp-discover", { config: server(m.url) }), true)).toMatchObject({ ok: true, result: { status: "ok" } });
  const enabled = async () => (await background.mcp.list())[0]?.enabledTools;
  const select = (enable: string[], disable: string[], revision: string) => background.handleSetupMessage(endpoint("mcp-tools", { id: "s", enable, disable, revision }), true);
  return { w, m, background, enabled, select };
}

describe("a tool selection is a per-tool delta on the stored set", () => {
  it("two stale tabs: tab 1 disables A, tab 2 enables B, both on the revision they displayed: A is disabled AND B is enabled", async () => {
    const { background, enabled, select } = await connected([{ name: "A" }, { name: "B" }, { name: "C" }]);
    const start = (await background.mcp.snapshot("s"))!;
    expect((await select(["A", "C"], [], start.revision)) as unknown).toMatchObject({ ok: true, result: { status: "saved" } });
    // Both tabs display the server as it is now: A and C on.
    const shown = (await background.mcp.snapshot("s"))!.revision;
    const tab1 = await select([], ["A"], shown);
    const tab2 = await select(["B"], [], shown); // tab 2 never saw tab 1's change
    expect(tab1).toMatchObject({ ok: true, result: { status: "saved", enabled: ["C"] } });
    expect(tab2).toMatchObject({ ok: true, result: { status: "saved", enabled: ["B", "C"] } });
    expect(await enabled()).toEqual(["B", "C"]);
    // The answer carries the new revision, which is the current one: a page that adopts it is current.
    expect((tab2 as { result: { revision: string } }).result.revision).toBe((await background.mcp.snapshot("s"))!.revision);
    expect(background.registry.list().map((t) => t.name).sort()).toEqual(expect.arrayContaining([expect.stringContaining("B"), expect.stringContaining("C")]));
    expect(background.registry.list().some((t) => t.name.endsWith("A"))).toBe(false);
  });

  it("a delta naming a tool that is not in the current discovery is refused as stale and stores nothing", async () => {
    const { background, enabled, select } = await connected([{ name: "A" }, { name: "B" }]);
    const shown = (await background.mcp.snapshot("s"))!.revision;
    expect(await select(["ghost"], [], shown)).toMatchObject({ ok: true, result: { status: "stale" } });
    expect(await select(["A"], ["ghost"], shown)).toMatchObject({ ok: true, result: { status: "stale" } });
    expect(await enabled()).toEqual([]);
  });

  it("a delta made on another discovery is refused as stale, even when the tools it names are still offered", async () => {
    const { w, background, enabled, select } = await connected([{ name: "A" }, { name: "B" }]);
    const shown = (await background.mcp.snapshot("s"))!.revision;
    w.clock.advanceMinutes(1);
    await background.mcp.discover("s"); // another tab rediscovered
    expect(await select(["A"], [], shown)).toMatchObject({ ok: true, result: { status: "stale" } });
    expect(await enabled()).toEqual([]);
  });

  it("the message boundary takes deltas only: a whole set (`enabled`) is invalid", async () => {
    const { background, enabled } = await connected([{ name: "A" }]);
    const shown = (await background.mcp.snapshot("s"))!.revision;
    expect(await background.handleSetupMessage(endpoint("mcp-tools", { id: "s", enabled: ["A"], revision: shown }), true)).toEqual({ ok: false, error: "invalid_request" });
    expect(await background.handleSetupMessage(endpoint("mcp-tools", { id: "s", enable: ["A"], disable: [], enabled: ["A"], revision: shown }), true)).toEqual({ ok: false, error: "invalid_request" });
    expect(await enabled()).toEqual([]);
  });
});

describe("Remove server and Disconnect are bound to the displayed revision", () => {
  it("Remove server from a tab that displayed the server before another tab changed its tools: stale, the server stays", async () => {
    const { background, select } = await connected([{ name: "A" }]);
    const shown = (await background.mcp.snapshot("s"))!.revision;
    expect(await select(["A"], [], shown)).toMatchObject({ ok: true, result: { status: "saved" } }); // the other tab
    expect(await background.handleSetupMessage(endpoint("mcp-remove", { id: "s", revision: shown }), true)).toMatchObject({ ok: true, result: { status: "stale" } });
    expect((await background.mcp.list()).map((s) => s.id)).toEqual(["s"]);
    const current = (await background.mcp.snapshot("s"))!.revision;
    expect(await background.handleSetupMessage(endpoint("mcp-remove", { id: "s", revision: current }), true)).toMatchObject({ ok: true, result: { status: "removed" } });
    expect(await background.mcp.list()).toEqual([]);
  });

  it("Disconnect from a tab that displayed the server before another tab gave it new credentials: stale, the newer credentials stay", async () => {
    const { w, m, background } = await connected([{ name: "A" }]);
    const shown = (await background.mcp.snapshot("s"))!.revision;
    // The other tab saves the server with a new token: nothing it shows differs except the credentials.
    expect(await background.handleSetupMessage(endpoint("mcp-save", { config: server(m.url), secrets: { bearer: "tbas-bearer-NEWER" } }), true)).toMatchObject({ ok: true, result: { status: "saved" } });
    expect(await background.handleSetupMessage(endpoint("mcp-disconnect", { id: "s", revision: shown }), true)).toMatchObject({ ok: true, result: { status: "stale" } });
    expect(credentialKeys(w).map((k) => JSON.stringify(w.storage.data.get(k)))).toEqual([JSON.stringify({ bearer: "tbas-bearer-NEWER" })]);
    const current = (await background.mcp.snapshot("s"))!.revision;
    expect(await background.handleSetupMessage(endpoint("mcp-disconnect", { id: "s", revision: current }), true)).toMatchObject({ ok: true, result: { status: "removed" } });
    expect(credentialKeys(w)).toEqual([]);
  });

  it("there is no Disconnect or Remove without a revision", async () => {
    const { background } = await connected([{ name: "A" }]);
    for (const op of ["mcp-disconnect", "mcp-remove"]) expect(await background.handleSetupMessage(endpoint(op, { id: "s" }), true)).toEqual({ ok: false, error: "invalid_request" });
    expect((await background.mcp.list()).map((s) => s.id)).toEqual(["s"]);
  });
});

describe("Remove model is bound to the displayed signature (provider, model, endpoint)", () => {
  const generative: ModelConfig = { provider: "openai-compatible", baseUrl: GEN_URL, model: "gen-1", apiKey: GEN_KEY };

  it("a tab that displayed gen-1 removes nothing after another tab saved gen-2; with the current signature it removes", async () => {
    const w = world();
    w.startBackground();
    const page = w.startPage();
    expect(await page.setup.saveModel("generative", generative)).toMatchObject({ status: "saved" });
    const shown = modelSignature(generative);
    expect(await page.setup.saveModel("generative", { ...generative, model: "gen-2" })).toMatchObject({ status: "saved" }); // the other tab
    expect(await page.setup.removeModel("generative", shown)).toMatchObject({ status: "stale" });
    expect(await w.background()!.models.settings.get("generative")).toMatchObject({ model: "gen-2" });
    expect(w.origins.removed).toEqual([]);
    // Another endpoint is another signature too.
    expect(await page.setup.removeModel("generative", { ...modelSignature({ ...generative, model: "gen-2" }), endpoint: "https://other.example.test/v1" })).toMatchObject({ status: "stale" });
    expect(await page.setup.removeModel("generative", modelSignature({ ...generative, model: "gen-2" }))).toMatchObject({ status: "removed" });
    expect(await w.background()!.models.settings.get("generative")).toBeUndefined();
  });

  it("the message boundary refuses a Remove without a signature", async () => {
    const w = world();
    const background = w.startBackground();
    expect(await background.handleSetupMessage(endpoint("model-remove", { role: "generative" }), true)).toEqual({ ok: false, error: "invalid_request" });
    expect(await background.handleSetupMessage(endpoint("model-remove", { role: "generative", expected: { provider: "nope", model: "m", endpoint: null } }), true)).toEqual({ ok: false, error: "invalid_request" });
  });
});
