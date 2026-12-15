// Invariant E3' (docs/architecture.md, "Egress and consent invariants"): a page performs no endpoint network I/O and no credential or
// configuration storage write. It makes the synchronous `permissions.request` and sends one trusted `tbas.setup.endpoint` message;
// the background (`EndpointOps`) saves, tests, discovers, signs in, disconnects and removes, on the configuration the form
// SUBMITTED, and releases the origins nothing uses any more after every save path.
// (The race with a refresh in flight is in mcp-lifecycle-owner.test.ts, the `clearing` refusal in clear-all-latch.test.ts.)
import { afterEach, describe, expect, it } from "vitest";
import { PageForbiddenError, keepStoredKey } from "../../src/application";
import { ModelError, type McpServerConfig, type ModelConfig } from "../../src/domain";
import { PROVIDERS } from "../adapters/models/providers";
import { startMockMcp, type MockMcp } from "../mock-mcp-server";
import { world } from "./onboarding-rig";

const LOCAL = "http://127.0.0.1/*";
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

const mcpConfig = (url: string, id = "srv"): McpServerConfig => ({ id, name: "Server", url, auth: { kind: "none" }, enabledTools: [] });

describe("E3' (c): discovery contacts the origin of the SUBMITTED address, never the stored one", () => {
  it("an edited, unsaved URL: only the new server is contacted, and it is the one that is saved", async () => {
    const stored: MockMcp = await startMockMcp({ tools: [{ name: "old-tool" }] });
    const edited: MockMcp = await startMockMcp({ tools: [{ name: "new-tool" }] });
    closers.push(() => stored.close(), () => edited.close());
    const w = world();
    w.origins.granted.add(LOCAL);
    const background = w.startBackground();
    const page = w.startPage();
    expect(await page.setup.saveMcp(mcpConfig(stored.url))).toMatchObject({ status: "saved" });
    const before = stored.requests.length;

    const outcome = await page.setup.discoverMcp(mcpConfig(edited.url));

    expect(outcome).toMatchObject({ status: "ok", tools: 1 });
    expect(edited.requests.length).toBeGreaterThan(0);
    expect(stored.requests.length).toBe(before); // the address that was in the store before the click is never contacted
    expect((await background.mcp.list()).map((s) => s.url)).toEqual([edited.url]);
  });
});

describe("E3' (d): every save path gives up the origin it moved away from", () => {
  const operations = {
    save: (page: ReturnType<ReturnType<typeof world>["startPage"]>, config: McpServerConfig) => page.setup.saveMcp(config),
    "save and test": (page: ReturnType<ReturnType<typeof world>["startPage"]>, config: McpServerConfig) => page.setup.saveAndTestMcp(config),
    discover: (page: ReturnType<ReturnType<typeof world>["startPage"]>, config: McpServerConfig) => page.setup.discoverMcp(config),
    authorize: (page: ReturnType<ReturnType<typeof world>["startPage"]>, config: McpServerConfig) => page.setup.authorizeMcp({ ...config, auth: { kind: "oauth" } }),
  } as const;

  it.each(Object.keys(operations) as Array<keyof typeof operations>)("%s with a changed URL releases the old origin, and only the old one", async (name) => {
    const w = world();
    // The servers do not exist: every request fails at the network, which is not what is under test.
    w.startBackground({ mcpFetch: async () => Promise.reject(new TypeError("fetch failed")) });
    const page = w.startPage();
    const first = mcpConfig("https://a.example.test/mcp");
    const moved = mcpConfig("https://b.example.test/mcp");
    expect(await page.setup.saveMcp(first)).toMatchObject({ status: "saved", origin: "https://a.example.test/*" });
    expect(w.origins.removed).toEqual([]);

    await operations[name](page, moved);

    expect(w.origins.removed).toEqual(["https://a.example.test/*"]);
    expect(w.origins.granted.has("https://a.example.test/*")).toBe(false);
    expect(w.origins.granted.has("https://b.example.test/*")).toBe(true); // the new origin was requested in the click and stays
  });

  it("a change that keeps the origin releases nothing", async () => {
    const w = world();
    w.startBackground({ mcpFetch: async () => Promise.reject(new TypeError("fetch failed")) });
    const page = w.startPage();
    await page.setup.saveMcp(mcpConfig("https://a.example.test/mcp"));
    await page.setup.saveAndTestMcp(mcpConfig("https://a.example.test/other"));
    expect(w.origins.removed).toEqual([]);
  });
});

describe("E3' (f): an operation that saves first says whether the save committed when the network step fails", () => {
  const unreachable = { mcpFetch: async () => Promise.reject(new TypeError("fetch failed")) };
  const operations = {
    "save and test": (page: ReturnType<ReturnType<typeof world>["startPage"]>, config: McpServerConfig) => page.setup.saveAndTestMcp(config),
    discover: (page: ReturnType<ReturnType<typeof world>["startPage"]>, config: McpServerConfig) => page.setup.discoverMcp(config),
    authorize: (page: ReturnType<ReturnType<typeof world>["startPage"]>, config: McpServerConfig) => page.setup.authorizeMcp({ ...config, auth: { kind: "oauth" } }),
  } as const;

  it.each(Object.keys(operations) as Array<keyof typeof operations>)("%s against an unreachable server: failed, saved: true, the message says so, and the server is stored", async (name) => {
    const w = world();
    const background = w.startBackground(unreachable);
    const page = w.startPage();
    const outcome = await operations[name](page, mcpConfig("https://a.example.test/mcp"));
    expect(outcome).toMatchObject({ status: "failed", saved: true });
    expect(outcome.message).toMatch(/saved/i);
    expect((await background.mcp.list()).map((s) => s.url)).toEqual(["https://a.example.test/mcp"]);
  });

  it("a refused configuration stores nothing and does not claim a save", async () => {
    const w = world();
    const background = w.startBackground(unreachable);
    const page = w.startPage();
    const outcome = await page.setup.discoverMcp(mcpConfig("ftp://a.example.test/mcp"));
    expect(outcome.status).toBe("invalid");
    expect((outcome as { saved?: boolean }).saved).toBeUndefined();
    expect(await background.mcp.list()).toEqual([]);
  });

  it("a successful network step says saved: true too", async () => {
    const server: MockMcp = await startMockMcp({ tools: [{ name: "t" }] });
    closers.push(() => server.close());
    const w = world();
    w.origins.granted.add(LOCAL);
    w.startBackground();
    const outcome = await w.startPage().setup.discoverMcp(mcpConfig(server.url));
    expect(outcome).toMatchObject({ status: "ok", saved: true });
  });
});

describe("E3' (e): the page composition holds no credential or configuration writer and no transport", () => {
  it("every write through it rejects, every request through it is refused, and nothing changes", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.origins.granted.add("https://gen.example.test/*").add("https://emb.example.test/*").add(LOCAL);
    w.startBackground();
    const page = w.startPage();
    const before = JSON.stringify([...w.storage.data.entries()]);
    const embedding: ModelConfig = { ...w.defaultEmbedding, model: "other" };

    await expect(page.storage.set("tbas.model.embedding", embedding)).rejects.toBeInstanceOf(PageForbiddenError);
    await expect(page.storage.remove("tbas.model.embedding")).rejects.toBeInstanceOf(PageForbiddenError);
    await expect(page.models.settings.set("embedding", embedding)).rejects.toBeInstanceOf(PageForbiddenError);
    await expect(page.models.settings.clear("generative")).rejects.toBeInstanceOf(PageForbiddenError);
    await expect(page.mcp.save(mcpConfig("https://a.example.test/mcp"), { bearer: "tbas-bearer-SENTINEL" })).rejects.toBeDefined();
    await expect(page.onboarding.complete({ at: 1 })).rejects.toBeInstanceOf(PageForbiddenError);

    // No endpoint network I/O either, even with the origin granted: the page's transports refuse.
    const error = await page.models.createClient(w.defaultEmbedding).embed({ input: ["x"] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModelError);
    expect(w.fetchDouble.requests).toEqual([]);

    expect(JSON.stringify([...w.storage.data.entries()])).toBe(before);
    // A page composition does not answer setup messages (only the background has the listener).
    expect(await page.handleSetupMessage({ type: "tbas.setup.endpoint", op: "model-remove", role: "embedding" }, true)).toMatchObject({ ok: false, error: "forbidden" });
    expect(w.storage.data.has("tbas.model.embedding")).toBe(true);
  });

  it("what the page asks for is done by the background, in the background's own services", async () => {
    const w = world();
    const background = w.startBackground();
    const page = w.startPage();
    expect(await page.setup.saveModel("embedding", w.defaultEmbedding)).toMatchObject({ status: "saved" });
    expect(await background.models.settings.get("embedding")).toMatchObject({ model: "emb-1" });
    expect(w.fetchDouble.requests).toEqual([]); // saving sends nothing
    expect(await page.setup.testModel("embedding", w.defaultEmbedding)).toMatchObject({ status: "ok" });
    expect(w.fetchDouble.requests).toHaveLength(1);
  });
});

describe("Fix 1: a stored key follows the FULL origin, port included", () => {
  const stored: ModelConfig = { provider: "openai-compatible", baseUrl: "http://localhost:8000/v1", model: "m", apiKey: "sk-test-SENTINEL-port-0003" };

  it("keepStoredKey: the same origin keeps the key, another port, scheme or host does not", () => {
    const form = { provider: "openai-compatible", model: "m" } as const;
    expect(keepStoredKey(stored, { ...form, baseUrl: "http://localhost:8000/other" }).apiKey).toBe(stored.apiKey);
    expect(keepStoredKey(stored, { ...form, baseUrl: "http://localhost:9000/v1" }).apiKey).toBeUndefined();
    expect(keepStoredKey(stored, { ...form, baseUrl: "http://localhost/v1" }).apiKey).toBeUndefined();
    expect(keepStoredKey(stored, { ...form, baseUrl: "https://localhost:8000/v1" }).apiKey).toBeUndefined();
  });

  it("localhost:8000 changed to localhost:9000 with an empty key field: no Authorization header reaches the new server", async () => {
    const ok = () => PROVIDERS.find((p) => p.name === "openai-compatible")!.chat();
    const w = world({ fetchRoutes: { "http://localhost:8000": ok, "http://localhost:9000": ok } });
    w.storage.data.set("tbas.model.generative", stored);
    w.startBackground();
    const page = w.startPage();
    const edited: ModelConfig = { provider: "openai-compatible", baseUrl: "http://localhost:9000/v1", model: "m" };

    expect(await page.setup.testModel("generative", edited)).toMatchObject({ status: "ok" });
    const sent = w.fetchDouble.requests.filter((r) => new URL(r.url).port === "9000");
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0]!.headers)).not.toContain(stored.apiKey!);
    expect(sent[0]!.headers.authorization ?? "").not.toContain(stored.apiKey!);

    // The same click, saved: the new endpoint did not inherit the key either.
    expect(await page.setup.saveModel("generative", edited)).toMatchObject({ status: "saved" });
    expect(w.storage.data.get("tbas.model.generative")).not.toHaveProperty("apiKey", stored.apiKey);

    // Control: the same origin with an empty field does send the stored key.
    w.storage.data.set("tbas.model.generative", stored);
    expect(await page.setup.testModel("generative", { ...edited, baseUrl: "http://localhost:8000/v1" })).toMatchObject({ status: "ok" });
    const same = w.fetchDouble.requests.filter((r) => new URL(r.url).port === "8000");
    expect(JSON.stringify(same[0]!.headers)).toContain(stored.apiKey!);
  });
});

describe("the page's own failure text never claims that nothing was changed when the background may have stored it", () => {
  it("an operation whose background does not answer says it is not known whether the change was made", async () => {
    const w = world();
    w.startBackground({ mcpFetch: async () => Promise.reject(new TypeError("fetch failed")) });
    const page = w.startPage({ send: async () => { throw new Error("the background was suspended"); } });
    for (const outcome of [await page.setup.discoverMcp(mcpConfig("https://a.example.test/mcp")), await page.setup.saveMcp(mcpConfig("https://a.example.test/mcp")), await page.setup.saveModel("embedding", w.defaultEmbedding)]) {
      expect(outcome).toMatchObject({ status: "failed", kind: "unreachable" });
      expect(outcome.message).toMatch(/not known whether/);
      expect(outcome.message).not.toMatch(/nothing was changed/);
    }
  });
});

describe("a wildcard host is refused at the setup boundary: no permission is requested, nothing is stored or contacted", () => {
  const WILD = ["https://*/v1", "https://*.example.com/", "https://a*b.com/"];
  it.each(WILD)("MCP server %s", async (url) => {
    const w = world();
    const background = w.startBackground({ mcpFetch: async () => Promise.reject(new Error("must not be contacted")) });
    const page = w.startPage();
    const outcomes = [await page.setup.saveMcp(mcpConfig(url)), await page.setup.saveAndTestMcp(mcpConfig(url)), await page.setup.discoverMcp(mcpConfig(url)), await page.setup.authorizeMcp(mcpConfig(url))];
    for (const outcome of outcomes) expect(outcome).toMatchObject({ status: "invalid" });
    expect(await background.mcp.list()).toEqual([]);
    expect(w.origins.granted.size).toBe(0);
  });
  it.each(WILD)("model endpoint %s", async (url) => {
    const w = world();
    w.startBackground();
    const page = w.startPage();
    for (const role of ["generative", "embedding"] as const) {
      expect(await page.setup.saveModel(role, { provider: "openai-compatible", model: "m", baseUrl: url })).toMatchObject({ status: "invalid" });
    }
    expect(w.origins.granted.size).toBe(0);
  });
});

describe("the background refuses a wildcard host in a raw setup message (a page that skipped its own check)", () => {
  it.each(["https://*/v1", "https://*.example.com/", "https://a*b.com/"])("%s: model-save, model-test, mcp-* are refused before anything is stored", async (url) => {
    const w = world();
    const background = w.startBackground({ mcpFetch: async () => Promise.reject(new Error("must not be contacted")) });
    const before = JSON.stringify([...w.storage.data.entries()]);
    const config = { provider: "openai-compatible", model: "m", baseUrl: url };
    for (const op of ["model-save", "model-test"]) {
      for (const role of ["generative", "embedding"]) {
        expect(await background.handleSetupMessage({ type: "tbas.setup.endpoint", op, role, config }, true), `${op} ${role}`).toMatchObject({ ok: false, error: "invalid_request" });
      }
    }
    for (const op of ["mcp-save", "mcp-save-test", "mcp-discover", "mcp-authorize"]) {
      expect(await background.handleSetupMessage({ type: "tbas.setup.endpoint", op, config: mcpConfig(url) }, true), op).toMatchObject({ ok: false, error: "invalid_request" });
    }
    expect(JSON.stringify([...w.storage.data.entries()])).toBe(before);
    expect(w.origins.granted.size).toBe(0);
    expect(await background.mcp.list()).toEqual([]);
  });
});
