// S10: AC-ONB-2 (configure and test each endpoint independently), AC-PERM-1 (the permission request is the first synchronous
// act of the click), AC-PERM-2 (denial, removal gives the origin up), and the carry-overs from S8 (config errors, server_changed, origin shown).
import { describe, expect, it } from "vitest";
import { EndpointOps, EndpointSetup, OLLAMA_ORIGINS_SETTING, describeConfirmation, describeDenial, describeMcpFailure, mcpFromForm, modelConfigFromForm, modelOrigin, modelSignature, scrubForDisplay, McpConfigError, type McpService } from "../../src/application";
import { McpError, type ModelConfig } from "../../src/domain";
import { EMB_KEY, EMB_URL, GEN_KEY, GEN_URL, world, type World } from "./onboarding-rig";

const embCfg: ModelConfig = { provider: "openai-compatible", baseUrl: EMB_URL, model: "emb-1", apiKey: EMB_KEY, dimensions: 4 };
const genCfg: ModelConfig = { provider: "openai-compatible", baseUrl: GEN_URL, model: "gen-1", apiKey: GEN_KEY };
const requestsTo = (w: World, path: string) => w.fetchDouble.requests.filter((r) => new URL(r.url).pathname.endsWith(path));

describe("AC-PERM-1: the origin is requested synchronously, once per click, and only for the endpoint's origin", () => {
  it.each([
    ["save a model", (c: ReturnType<World["startPage"]>) => c.setup.saveModel("embedding", embCfg)],
    ["test a model", (c: ReturnType<World["startPage"]>) => c.setup.testModel("embedding", embCfg)],
  ])("%s: exactly one request, issued before the first await, for scheme://host/*", async (_name, click) => {
    const w = world();
    const c = w.startPage();
    const pending = click(c);
    expect(w.origins.requests).toEqual([{ origin: "https://emb.example.test/*", inGesture: true }]); // already made, nothing awaited yet
    await pending;
    expect(w.origins.requests).toHaveLength(1);
  });

  it("the port is not part of the pattern (match patterns have none) and loopback hosts keep http", () => {
    expect(modelOrigin({ provider: "ollama" })).toBe("http://localhost/*");
    expect(modelOrigin({ provider: "openai-compatible", baseUrl: "http://127.0.0.1:8080/v1" })).toBe("http://127.0.0.1/*");
    expect(modelOrigin({ provider: "openai-compatible", baseUrl: "http://[::1]:9/v1" })).toBe("http://[::1]/*");
    expect(modelOrigin({ provider: "openai-compatible", baseUrl: "https://api.example.test:8443/v1" })).toBe("https://api.example.test/*");
    expect(modelOrigin({ provider: "openai-compatible", baseUrl: "http://remote.example.test/v1" })).toBeUndefined(); // plain http to a remote host is refused
  });

  it("an invalid endpoint requests nothing", async () => {
    const w = world();
    const c = w.startPage();
    expect(await c.setup.saveModel("generative", { provider: "openai-compatible", model: "m" })).toMatchObject({ status: "invalid" });
    expect(await c.setup.saveModel("generative", { provider: "openai-compatible", baseUrl: "http://remote.example.test/v1", model: "m" })).toMatchObject({ status: "invalid" });
    expect(w.origins.requests).toEqual([]);
  });

  it("a request that throws synchronously or rejects is a denial", async () => {
    const w = world();
    w.origins.request = () => {
      throw new Error("no permissions API");
    };
    const c = w.startPage();
    expect(await c.setup.saveModel("embedding", embCfg)).toMatchObject({ status: "permission_denied" });
  });
});

describe("AC-PERM-2: a denied request fails the operation with permission_denied and a message", () => {
  it("saving stores nothing and testing sends nothing", async () => {
    const w = world();
    w.storage.data.clear(); // Start without any saved preferences.
    w.origins.allow = false;
    const c = w.startPage();
    const saved = await c.setup.saveModel("embedding", embCfg);
    expect(saved).toMatchObject({ status: "permission_denied", origin: "https://emb.example.test/*" });
    expect(saved.message).toMatch(/was not granted/);
    expect([...w.storage.data.keys()]).toEqual([]);
    const tested = await c.setup.testModel("embedding", embCfg);
    expect(tested.status).toBe("permission_denied");
    expect(w.fetchDouble.requests).toEqual([]);
  });

  it("removing an endpoint gives its origin up only when no other configuration uses it", async () => {
    const w = world();
    const c = w.startPage();
    // generative and embedding share one origin
    const shared = "https://shared.example.test/v1";
    await c.setup.saveModel("generative", { ...genCfg, baseUrl: shared });
    await c.setup.saveModel("embedding", { ...embCfg, baseUrl: shared });
    expect(await c.setup.removeModel("embedding", modelSignature({ ...embCfg, baseUrl: shared }))).toMatchObject({ status: "removed" });
    expect(w.origins.removed).toEqual([]); // still used by the generative model
    expect(await c.setup.removeModel("generative", modelSignature({ ...genCfg, baseUrl: shared }))).toMatchObject({ status: "removed" });
    expect(w.origins.removed).toEqual(["https://shared.example.test/*"]);
  });

  it("moving an endpoint to another origin gives the old one up", async () => {
    const w = world();
    const c = w.startPage();
    await c.setup.saveModel("embedding", embCfg);
    await c.setup.saveModel("embedding", { ...embCfg, baseUrl: "https://emb2.example.test/v1" });
    expect(w.origins.removed).toEqual(["https://emb.example.test/*"]);
  });

  it("a server's origin is given up when the server is removed and no model uses it", async () => {
    const w = world();
    const c = w.startPage();
    w.startBackground();
    const saved = await c.setup.saveMcp({ id: "srv", name: "S", url: "https://mcp.example.test/mcp", auth: { kind: "none" }, enabledTools: [] });
    expect(saved).toMatchObject({ status: "saved", origin: "https://mcp.example.test/*" });
    expect(await c.setup.removeMcp("srv", (await c.setup.mcpSnapshot("srv"))!.revision)).toMatchObject({ status: "removed" });
    expect(w.origins.removed).toEqual(["https://mcp.example.test/*"]);
  });
});

describe("AC-ONB-2: each endpoint is tested on its own, with one request to its own origin", () => {
  it("a generative test reaches only the generative origin, an embedding test only the embedding origin, one request each", async () => {
    const w = world();
    const c = w.startPage();
    expect(await c.setup.testModel("generative", genCfg)).toMatchObject({ status: "ok" });
    expect(w.fetchDouble.requests).toHaveLength(1);
    expect(new URL(w.fetchDouble.requests[0]!.url).origin).toBe("https://gen.example.test");
    expect(await c.setup.testModel("embedding", embCfg)).toMatchObject({ status: "ok" });
    expect(w.fetchDouble.requests).toHaveLength(2);
    expect(new URL(w.fetchDouble.requests[1]!.url).origin).toBe("https://emb.example.test");
    expect(requestsTo(w, "/embeddings")).toHaveLength(1);
  });

  it("a rate-limited endpoint is asked once, not retried", async () => {
    const w = world({ fetchRoutes: { "https://emb.example.test": new Response("slow down", { status: 429, headers: { "retry-after": "0" } }) } });
    const outcome = await w.startPage().setup.testModel("embedding", embCfg);
    expect(outcome).toMatchObject({ status: "failed", kind: "rate_limited" });
    expect(w.fetchDouble.requests).toHaveLength(1);
  });

  it("an error reply that echoes the key is scrubbed from what is shown", async () => {
    const w = world({ fetchRoutes: { "https://emb.example.test": () => new Response(`bad key ${EMB_KEY} Bearer abcdef0123456789abcdef`, { status: 401 }) } });
    const outcome = await w.startPage().setup.testModel("embedding", embCfg);
    expect(outcome.status).toBe("failed");
    const shown = JSON.stringify(outcome);
    expect(shown).not.toContain(EMB_KEY);
    expect(shown).not.toContain("abcdef0123456789abcdef");
  });

  it("a failed Ollama test names OLLAMA_ORIGINS=moz-extension://* (403, network error and unknown failures alike)", async () => {
    for (const reply of [() => new Response("forbidden", { status: 403 }), () => { throw new TypeError("fetch failed"); }, () => new Response("oops", { status: 500 })]) {
      const w = world({ fetchRoutes: { "http://localhost:11434": reply } });
      const outcome = await w.startPage().setup.testModel("embedding", { provider: "ollama", model: "nomic-embed-text" });
      expect(outcome.status).toBe("failed");
      expect(outcome.status === "failed" ? outcome.hint : "").toContain(OLLAMA_ORIGINS_SETTING);
      expect(w.origins.requests.map((r) => r.origin)).toEqual(["http://localhost/*"]);
    }
  });

  it("a hint that is not about Ollama is not shown for another provider", async () => {
    const w = world({ fetchRoutes: { "https://emb.example.test": () => new Response("no", { status: 500 }) } });
    const outcome = await w.startPage().setup.testModel("embedding", embCfg);
    expect(outcome.status === "failed" ? (outcome.hint ?? "") : "").not.toContain("OLLAMA");
  });

  it("a redirect is not followed and the hint says to set the final address", async () => {
    const w = world({ fetchRoutes: { "https://emb.example.test": () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.test/v1/embeddings" } }) } });
    const outcome = await w.startPage().setup.testModel("embedding", embCfg);
    expect(outcome).toMatchObject({ status: "failed" });
    expect(outcome.status === "failed" ? outcome.hint : "").toMatch(/redirect|base URL/i);
    expect(w.fetchDouble.requests).toHaveLength(1); // the target was never contacted
  });

  it("a form that leaves the key empty keeps the stored key for the same endpoint, and not for another one", async () => {
    const w = world();
    const c = w.startPage();
    await c.setup.saveModel("embedding", embCfg);
    await c.setup.saveModel("embedding", { ...embCfg, apiKey: undefined, model: "emb-2" });
    expect((await c.models.settings.get("embedding"))?.apiKey).toBe(EMB_KEY);
    await c.setup.saveModel("embedding", { ...embCfg, apiKey: undefined, baseUrl: "https://emb2.example.test/v1" });
    expect((await c.models.settings.get("embedding"))?.apiKey).toBeUndefined();
  });
});

describe("form parsing", () => {
  it("builds configurations from text fields", () => {
    expect(modelConfigFromForm({ provider: "ollama", model: " m ", dimensions: "384", baseUrl: "", apiKey: "" })).toEqual({ ok: true, config: { provider: "ollama", model: "m", dimensions: 384 } });
    expect(modelConfigFromForm({ provider: "ollama", model: "m", dimensions: "0" })).toMatchObject({ ok: false });
    expect(modelConfigFromForm({ provider: "ollama", model: "m", dimensions: "1.5" })).toMatchObject({ ok: false });
    expect(mcpFromForm({ id: "s", name: "", url: "https://x.test/mcp", auth: "header", headerName: "X-Api-Key", headerValue: "k" })).toEqual({ config: { id: "s", name: "s", url: "https://x.test/mcp", auth: { kind: "header", headerNames: ["X-Api-Key"] }, enabledTools: [] }, secrets: { headers: { "X-Api-Key": "k" } } });
    expect(mcpFromForm({ id: "s", name: "S", url: "u", auth: "oauth", clientId: " c " }).config.auth).toEqual({ kind: "oauth", clientId: "c" });
  });

  it("scrubForDisplay removes a configured secret of any length (1 to 3 characters too), longest first, without touching the marker", () => {
    expect(scrubForDisplay("refused key Q (got Q)", ["Q"])).toBe("refused key [redacted] (got [redacted])");
    expect(scrubForDisplay("bad key Q7z", ["Q7z"])).toBe("bad key [redacted]");
    expect(scrubForDisplay("got abcdef and ab", ["ab", "abcdef"])).toBe("got [redacted] and [redacted]");
    expect(scrubForDisplay("bad e", ["e"])).toBe("bad [redacted]");
    expect(scrubForDisplay("plain text", ["", undefined])).toBe("plain text");
  });

  it("scrubForDisplay removes the given secrets and credential shapes", () => {
    expect(scrubForDisplay("key=hunter2secret and Bearer abcdefghijklmnop0123", ["hunter2secret"])).not.toMatch(/hunter2secret|abcdefghijklmnop0123/);
  });
});

describe("MCP messaging carry-overs", () => {
  it("shows the origin in the MCP confirmation and every field the approval covers", () => {
    const text = describeConfirmation({ kind: "mcp", server: "crm", tool: "lookup", args: { q: "x" }, origin: "https://crm.example.test" });
    const all = text.lines.join("\n");
    expect(all).toContain("https://crm.example.test");
    expect(all).toContain("crm");
    expect(all).toContain("lookup");
    expect(all).toContain('"q": "x"');
    expect(describeConfirmation({ kind: "mcp", server: "crm", tool: "t", args: {} }).lines.join("\n")).toContain("not configured");
  });

  it("server_changed is told as such, whatever the carrier", () => {
    const err = new McpError({ kind: "connect_failed", server: "crm", code: "server_changed", message: "changed" });
    expect(describeMcpFailure(err, "https://crm.example.test/*")).toMatchObject({ code: "server_changed", message: expect.stringMatching(/configuration changed/) });
    expect(describeDenial({ status: "denied", reason: "server_changed", action: "mcp" as never, stage: "post_confirm" } as never)).toMatch(/configuration changed/);
  });

  it("a dropped discovery (McpConfigError) is reported as not updated, with nothing stored", async () => {
    const w = world();
    const mcp = {
      save: async () => undefined,
      list: async () => [],
      discover: async () => {
        throw new McpConfigError("the MCP server was changed or removed while its tools were being listed; the result was dropped");
      },
    } as unknown as McpService;
    const ops = new EndpointOps({ models: world().startBackground().models.settings, mcp, origins: w.origins, createClient: () => { throw new Error("unused"); } });
    const setup = new EndpointSetup({ origins: w.origins, backend: ops });
    const outcome = await setup.discoverMcp({ id: "srv", name: "S", url: "https://mcp.example.test/mcp", auth: { kind: "none" }, enabledTools: [] });
    expect(outcome).toMatchObject({ status: "failed", kind: "config" });
    expect(outcome.status === "failed" ? outcome.message : "").toMatch(/tool list was not updated/);
  });
});

describe("ProjectionService busy", () => {
  it("is told as a wait, not an error, and every other status keeps the service's own words", async () => {
    const { describeProjectOutcome } = await import("../../src/application");
    expect(describeProjectOutcome({ status: "busy", message: "A projection is already running." })).toMatchObject({ kind: "info", text: expect.stringMatching(/already in progress/) });
    expect(describeProjectOutcome({ status: "failed", message: "boom" })).toEqual({ text: "boom", kind: "error" });
    expect(describeProjectOutcome({ status: "notice_required", message: "read the notice" })).toEqual({ text: "read the notice", kind: "info" });
  });
});

it.each(["saveMcp", "saveAndTestMcp"] as const)("%s requests the configured origin before storage or transport", async (action) => {
  const w = world();
  w.storage.data.clear(); // Start without any saved preferences.
  w.origins.allow = false;
  const c = w.startPage();
  const result = c.setup[action]({ id: "srv", name: "S", url: "https://mcp.example.test/mcp", auth: { kind: "none" }, enabledTools: [] });
  expect(w.origins.requests).toEqual([{ origin: "https://mcp.example.test/*", inGesture: true }]);
  expect(await result).toMatchObject({ status: "permission_denied" });
  expect(w.storage.data.size).toBe(0);
  expect(w.fetchDouble.requests).toHaveLength(0);
});
