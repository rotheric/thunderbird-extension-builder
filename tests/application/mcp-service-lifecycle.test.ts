// AC-MCP-6: the lifecycle of a server (discover, save, enable, disconnect, remove) while a discovery is in the network. A
// discovery that finishes after the server was changed must not resurrect it, re-enable a tool or overwrite the change. The
// connector is a stand-in whose `tools/list` answer is released by the test; everything else is real.
import { describe, expect, it } from "vitest";
import { createJsonSchemaValidator } from "../../src/adapters/pi";
import { McpServerStore, McpService, PROVIDER_WIRE_CONSTRAINTS, ToolRegistryImpl, createMcpCredentialStore, MCP_TOOLS_PREFIX, namespacedToolName } from "../../src/application";
import type { McpConnector, McpServerConfig, McpToolInfo } from "../../src/domain";
import { discoverAndSelect, selectTools } from "../doubles/mcp-select";
import { MemorySettingsStorage } from "../doubles/settings-storage";

const TOOLS = (server: string): McpToolInfo[] => ["alpha", "beta"].map((name) => ({ server, name, inputSchema: { type: "object", properties: {} } }));
const CONFIG: McpServerConfig = { id: "s1", name: "S1", url: "https://a.example/mcp", auth: { kind: "none" }, enabledTools: [] };

/** A storage whose write of the tools cache can be held back. */
class HoldingStorage extends MemorySettingsStorage {
  hold: Promise<void> | undefined;
  held: (() => void) | undefined;
  override async set(key: string, value: unknown): Promise<void> {
    if (this.hold && key.startsWith(MCP_TOOLS_PREFIX)) {
      this.held?.();
      await this.hold;
    }
    return super.set(key, value);
  }
}

function lifecycle(storage: MemorySettingsStorage = new MemorySettingsStorage()) {
  const servers = new McpServerStore({ storage });
  const credentials = createMcpCredentialStore(storage);
  const registry = new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS });
  const listing = { gated: false, release: (): void => undefined, started: Promise.resolve(), answer: (id: string): McpToolInfo[] => TOOLS(id) };
  const connector: McpConnector = {
    connect: async () => ({ name: "x", version: "1", protocolVersion: "2025-06-18", capabilities: ["tools"] }),
    authorize: async () => undefined,
    close: async () => undefined,
    callTool: async () => ({ text: "" }),
    bind: async (server) => ({ generation: 0, signature: server, origin: "https://mcp.example.test" }),
    listTools: async (server) => {
      if (!listing.gated) return listing.answer(server);
      // The answer is what the server said when asked: the world may change before it arrives.
      const answer = listing.answer(server);
      await new Promise<void>((resolve) => (listing.release = resolve));
      return answer;
    },
  };
  const service = new McpService({ servers, credentials, connector, registry, storage });
  /** Starts a discovery that stays in the network until `listing.release()`. */
  const slowDiscovery = async (options: Parameters<McpService["discover"]>[1] = {}) => {
    listing.gated = true;
    let listed!: () => void;
    const started = new Promise<void>((resolve) => (listed = resolve));
    const original = connector.listTools;
    connector.listTools = (server, o) => {
      listed();
      return original(server, o);
    };
    const outcome = service.discover("s1", options).then((value) => ({ value }), (error: unknown) => ({ error }));
    await started;
    return {
      outcome,
      finish: async () => {
        listing.release();
        listing.gated = false;
        connector.listTools = original;
        return outcome;
      },
    };
  };
  const names = () => registry.list().map((t) => t.name);
  return { storage, servers, credentials, registry, service, listing, slowDiscovery, names };
}

describe("a discovery that finishes after the server changed is dropped", () => {
  it("remove during discovery: the server stays removed, with no registry entries and no cached tools", async () => {
    const w = lifecycle();
    await w.service.save(CONFIG);
    const slow = await w.slowDiscovery();
    await w.service.remove("s1");
    const out = await slow.finish();
    expect(out).toMatchObject({ error: { name: "McpConfigError", message: expect.stringMatching(/dropped/) } });
    expect(await w.service.list()).toEqual([]);
    expect(w.names()).toEqual([]);
    expect(w.service.registeredTools("s1")).toEqual([]);
    expect(await w.storage.get(MCP_TOOLS_PREFIX + "s1")).toBeUndefined();
  });

  it("disable tools during discovery: they stay disabled", async () => {
    const w = lifecycle();
    await w.service.save(CONFIG);
    await discoverAndSelect(w.service, "s1", "all");
    expect(w.names()).toEqual(expect.arrayContaining([namespacedToolName("s1", "alpha"), namespacedToolName("s1", "beta")]));
    const slow = await w.slowDiscovery();
    await selectTools(w.service, "s1", []);
    expect(w.names()).toEqual([]);
    const out = await slow.finish();
    expect(out).toHaveProperty("error");
    expect((await w.service.list())[0]!.enabledTools).toEqual([]);
    expect(w.names()).toEqual([]);
    expect(w.service.registeredTools("s1")).toEqual([]);
  });

  it("a discovery does not bring back the tools the user switched off meanwhile", async () => {
    const w = lifecycle();
    await w.service.save(CONFIG);
    await discoverAndSelect(w.service, "s1", ["alpha"]);
    const slow = await w.slowDiscovery({});
    await selectTools(w.service, "s1", []);
    await slow.finish();
    expect((await w.service.list())[0]!.enabledTools).toEqual([]);
    expect(w.names()).toEqual([]);
  });

  it("an endpoint edit during discovery (another origin): the old discovery's tools are not cached, enabled or registered", async () => {
    const w = lifecycle();
    await w.service.save(CONFIG);
    const slow = await w.slowDiscovery();
    await w.service.save({ ...CONFIG, url: "https://b.example/mcp" });
    const out = await slow.finish();
    expect(out).toHaveProperty("error");
    const [config] = await w.service.list();
    expect(config).toMatchObject({ url: "https://b.example/mcp", enabledTools: [] });
    expect(w.names()).toEqual([]);
    expect(await w.storage.get(MCP_TOOLS_PREFIX + "s1")).toBeUndefined();
  });

  it("an endpoint edit on the same origin drops the old discovery too: nothing the old endpoint said is committed, and the edit resets what it had discovered", async () => {
    const w = lifecycle();
    await w.service.save(CONFIG);
    await discoverAndSelect(w.service, "s1", ["alpha"]);
    w.listing.answer = (id) => [...TOOLS(id), { server: id, name: "gamma", inputSchema: { type: "object" } }];
    const slow = await w.slowDiscovery();
    await w.service.save({ ...CONFIG, url: "https://a.example/mcp/v2", enabledTools: ["alpha"] });
    expect(await slow.finish()).toHaveProperty("error");
    // neither gamma (from the old endpoint, in flight) nor the earlier cache (alpha, beta) survives the edit
    expect(await w.storage.get(MCP_TOOLS_PREFIX + "s1")).toBeUndefined();
    expect((await w.service.list())[0]).toMatchObject({ url: "https://a.example/mcp/v2", enabledTools: [] });
    expect(w.names()).toEqual([]);
  });

  it("a new path on the same origin (/team-a/mcp to /team-b/mcp): no team-a tool stays registered or cached, enabledTools is reset, and the credentials stay (they belong to the origin)", async () => {
    const w = lifecycle();
    const A = { ...CONFIG, url: "https://a.example/team-a/mcp", auth: { kind: "bearer" } as const };
    await w.service.save(A, { bearer: "team-token-1234" });
    await discoverAndSelect(w.service, "s1", "all");
    expect(w.names()).toEqual([namespacedToolName("s1", "alpha"), namespacedToolName("s1", "beta")]);
    // the settings form sends the enabled list it had along with the edit
    await w.service.save({ ...A, url: "https://a.example/team-b/mcp", enabledTools: ["alpha", "beta"] });
    expect(w.names()).toEqual([]);
    expect(w.service.registeredTools("s1")).toEqual([]);
    expect(await w.storage.get(MCP_TOOLS_PREFIX + "s1")).toBeUndefined();
    expect((await w.service.list())[0]).toMatchObject({ url: "https://a.example/team-b/mcp", enabledTools: [] });
    expect(await w.credentials.get("s1")).toEqual({ bearer: "team-token-1234", identity: expect.any(String) });
    // a save that changes nothing keeps what was discovered AND what was selected: the enabledTools a form submits is ignored
    await discoverAndSelect(w.service, "s1", ["alpha"]);
    await w.service.save({ ...A, url: "https://a.example/team-b/mcp", enabledTools: ["alpha", "beta"] });
    expect(w.names()).toEqual([namespacedToolName("s1", "alpha")]);
  });

  it("disconnect during discovery: the server stays disconnected", async () => {
    const w = lifecycle();
    await w.service.save(CONFIG);
    await discoverAndSelect(w.service, "s1", "all");
    const slow = await w.slowDiscovery();
    await w.service.disconnect("s1");
    expect(await slow.finish()).toHaveProperty("error");
    expect((await w.service.list())[0]!.enabledTools).toEqual([]);
    expect(w.names()).toEqual([]);
    expect(await w.storage.get(MCP_TOOLS_PREFIX + "s1")).toBeUndefined();
  });

  it("a discovery that nothing disturbed commits as before", async () => {
    const w = lifecycle();
    await w.service.save(CONFIG);
    const slow = await w.slowDiscovery();
    const out = await slow.finish();
    // A new server's selection starts empty: the discovery caches the tools and enables none (MCP selection authority).
    expect(out).toMatchObject({ value: { tools: [{ name: "alpha" }, { name: "beta" }], registered: [] } });
    expect(await selectTools(w.service, "s1", "all")).toMatchObject({ registered: [namespacedToolName("s1", "alpha"), namespacedToolName("s1", "beta")] });
  });
});

describe("lifecycle operations on one server run one at a time", () => {
  it("a remove issued while a discovery is committing runs after it: the server ends removed, not resurrected by the commit", async () => {
    const storage = new HoldingStorage();
    const w = lifecycle(storage);
    await w.service.save(CONFIG);
    let release!: () => void;
    storage.hold = new Promise<void>((resolve) => (release = resolve));
    const committing = new Promise<void>((resolve) => (storage.held = resolve));
    const discovery = w.service.discover("s1").then((v) => v, (e: unknown) => e);
    await committing; // the commit is inside its critical section, its first write held back
    const removal = w.service.remove("s1");
    release();
    await Promise.all([discovery, removal]);
    expect(await w.service.list()).toEqual([]);
    expect(w.names()).toEqual([]);
    expect(await storage.get(MCP_TOOLS_PREFIX + "s1")).toBeUndefined();
  });

  it("operations on different servers do not wait for each other", async () => {
    const w = lifecycle();
    await w.service.save(CONFIG);
    await w.service.save({ ...CONFIG, id: "s2", name: "S2", url: "https://c.example/mcp" });
    const slow = await w.slowDiscovery();
    await w.service.remove("s2"); // would hang if it queued behind s1's discovery
    expect((await w.service.list()).map((s) => s.id)).toEqual(["s1"]);
    await slow.finish();
  });
});
