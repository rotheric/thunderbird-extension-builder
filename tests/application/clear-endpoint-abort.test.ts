// Invariant E4, class "an await of a network or extension promise with no cancellation while a latch is held": "Clear all local data" takes the
// latch, aborts every network operation of the endpoint setup (connection tests, discovery, sign-in) and only then waits for the endpoint
// operations to be idle. An endpoint that never answers (a fetch that ignores its signal, a consent window nobody closes) cannot hold the clear,
// and what such an operation would have stored is never stored.
import { describe, expect, it } from "vitest";
import { EndpointOps } from "../../src/application";
import type { McpServerConfig, ModelConfig } from "../../src/domain";
import { EMB_KEY, EMB_URL, world } from "./onboarding-rig";

const NEVER = () => new Promise<Response>(() => {});
const embedding: ModelConfig = { provider: "openai-compatible", baseUrl: EMB_URL, model: "emb-1", apiKey: EMB_KEY, dimensions: 4 };
const tbas = (w: ReturnType<typeof world>) => [...w.storage.data.keys()].filter((k) => k.startsWith("tbas."));

describe("clear-all aborts the endpoint operations that are waiting for a server", () => {
  it("an embedding test against a fetch that never answers (and ignores its signal): the clear completes, the test resolves as aborted, nothing is persisted", async () => {
    const w = world({ fetchRoutes: { "https://emb.example.test": NEVER } });
    w.origins.granted.add("https://emb.example.test/*");
    w.startBackground();
    const page = w.startPage();
    const test = page.setup.testModel("embedding", embedding);
    for (let i = 0; i < 100 && w.fetchDouble.count("https://emb.example.test") === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(w.fetchDouble.count("https://emb.example.test")).toBe(1); // the request is out and nothing will answer it

    const cleared = await Promise.race([page.link.clearAll({ confirmed: true }), new Promise<string>((r) => setTimeout(() => r("hung"), 2000))]);
    expect(cleared).toMatchObject({ status: "cleared" });
    expect(await test).toMatchObject({ status: "failed", kind: "aborted" });
    expect(tbas(w)).toEqual([]);
  });

  it("an MCP connection test against a server that never answers is aborted by the clear", async () => {
    const w = world();
    w.startBackground({ mcpFetch: () => new Promise<Response>(() => {}) });
    const page = w.startPage();
    const server: McpServerConfig = { id: "srv", name: "S", url: "https://mcp.example.test/mcp", auth: { kind: "none" }, enabledTools: [] };
    const test = page.setup.saveAndTestMcp(server);
    for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 5));
    const cleared = await Promise.race([page.link.clearAll({ confirmed: true }), new Promise<string>((r) => setTimeout(() => r("hung"), 3000))]);
    expect(cleared).toMatchObject({ status: "cleared" });
    expect(await test).toMatchObject({ status: "failed" });
    expect(tbas(w)).toEqual([]);
  });
});

describe("a bounded network operation gives up on its own", () => {
  const ops = (client: object, timeouts: { operationMs?: number; signInMs?: number }, latch?: { held(): boolean }) =>
    new EndpointOps({
      models: { get: async () => undefined, set: async () => {}, clear: async () => {} } as never,
      mcp: { list: async () => [] } as never,
      origins: { remove: async () => true },
      createClient: () => client as never,
      timeouts,
      ...(latch ? { latch } : {}),
    });

  it("a model test that never answers times out after the operation bound, without a clear", async () => {
    const hanging = ops({ complete: NEVER, embed: NEVER }, { operationMs: 30 });
    const started = Date.now();
    expect(await hanging.testModel("generative", { provider: "openai-compatible", baseUrl: "https://gen.example.test/v1", model: "m", apiKey: "k" })).toMatchObject({ status: "failed", kind: "timeout" });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("an operation that starts while a clear holds the latch is cancelled before it sends anything", async () => {
    let sent = 0;
    const latched = ops({ complete: async () => void sent++, embed: async () => void sent++ }, {}, { held: () => true });
    expect(await latched.testModel("generative", { provider: "openai-compatible", baseUrl: "https://gen.example.test/v1", model: "m", apiKey: "k" })).toMatchObject({ status: "failed", kind: "aborted" });
    expect(sent).toBe(0);
  });
});

describe("every bounded endpoint operation waits under the keep-alive and still reaches its own bound", () => {
  it("model test, MCP test, discovery and sign-in: the keep-alive is held while each waits and released when its timeout is reported", async () => {
    let held = 0;
    let wraps = 0;
    const ops = new EndpointOps({
      models: { get: async () => undefined, set: async () => {}, clear: async () => {} } as never,
      mcp: { list: async () => [], save: async () => {}, discover: () => new Promise(() => {}), authorize: () => new Promise(() => {}), test: () => new Promise(() => {}) } as never,
      origins: { remove: async () => true },
      createClient: () => ({ complete: NEVER, embed: NEVER }) as never,
      timeouts: { operationMs: 40, signInMs: 40 },
      keepAlive: async (work) => {
        wraps++;
        held++;
        try {
          return await work();
        } finally {
          held--;
        }
      },
    });
    const server: McpServerConfig = { id: "srv", name: "S", url: "https://mcp.example.test/mcp", auth: { kind: "none" }, enabledTools: [] };
    const runs: Array<[string, () => Promise<unknown>]> = [
      ["model test", () => ops.testModel("generative", { provider: "openai-compatible", baseUrl: "https://gen.example.test/v1", model: "m", apiKey: "k" })],
      ["mcp test", () => ops.saveAndTestMcp(server)],
      ["discovery", () => ops.discoverMcp(server)],
      ["sign-in", () => ops.authorizeMcp(server)],
    ];
    for (const [name, start] of runs) {
      const before = wraps;
      const outcome = start();
      await new Promise((r) => setTimeout(r, 10));
      expect({ name, held, wrapped: wraps - before }).toEqual({ name, held: 1, wrapped: 1 }); // waiting, under the keep-alive
      const result = (await outcome) as { status: string; kind: string; message: string };
      expect(result).toMatchObject({ status: "failed", kind: "timeout" }); // and it did reach its own bound
      // what it says is true of what it waited for: the sign-in waited for a person, the others for the endpoint
      if (name === "sign-in") expect(result.message).not.toMatch(/endpoint did not answer/);
      else expect(result.message).toMatch(/endpoint did not answer/);
      expect({ name, held }).toEqual({ name, held: 0 });
    }
  });
});
