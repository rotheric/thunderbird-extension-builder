// AC-MCP-6: overlapping discoveries of one server. Each takes a ticket when it starts; only the latest started may commit, so an
// older answer that finishes last never replaces the newer one.
import { describe, expect, it } from "vitest";
import { createJsonSchemaValidator } from "../../src/adapters/pi";
import { McpServerStore, McpService, PROVIDER_WIRE_CONSTRAINTS, ToolRegistryImpl, createMcpCredentialStore, MCP_TOOLS_PREFIX, namespacedToolName } from "../../src/application";
import type { McpConnector, McpServerConfig, McpToolInfo } from "../../src/domain";
import { selectTools } from "../doubles/mcp-select";
import { MemorySettingsStorage } from "../doubles/settings-storage";

const CONFIG: McpServerConfig = { id: "s1", name: "S1", url: "https://a.example/mcp", auth: { kind: "none" }, enabledTools: [] };
const tools = (...names: string[]): McpToolInfo[] => names.map((name) => ({ server: "s1", name, inputSchema: { type: "object", properties: {} } }));

/** A connector whose n-th `tools/list` is answered by the test, whenever the test likes. */
function world() {
  const storage = new MemorySettingsStorage();
  const answers: Array<(value: McpToolInfo[]) => void> = [];
  const started: Array<() => void> = [];
  const connector: McpConnector = {
    connect: async () => ({ name: "x", version: "1", protocolVersion: "2025-06-18", capabilities: ["tools"] }),
    authorize: async () => undefined,
    close: async () => undefined,
    callTool: async () => ({ text: "" }),
    bind: async (server) => ({ generation: 0, signature: server, origin: "https://a.example" }),
    listTools: () =>
      new Promise<McpToolInfo[]>((resolve) => {
        answers.push(resolve);
        started.shift()?.();
      }),
  };
  const registry = new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS });
  const service = new McpService({ servers: new McpServerStore({ storage }), credentials: createMcpCredentialStore(storage), connector, registry, storage });
  /** Starts a discovery and resolves once its `tools/list` is in the network. */
  const discover = async () => {
    const listing = new Promise<void>((resolve) => started.push(resolve));
    const outcome = service.discover("s1").then((value) => ({ value }), (error: unknown) => ({ error }));
    await listing;
    return { outcome }; // wrapped: returning the promise itself would make the caller wait for the discovery to finish
  };
  /**
   * A first discovery that finds `names`, and the user enabling all of them (a discovery never enables a tool: MCP selection authority). The races below then
   * show which answer committed by what is cached and registered: a wrongly committed answer would narrow the selection to ITS names.
   */
  const seed = async (...names: string[]) => {
    const { outcome } = await discover();
    answers.pop()!(tools(...names));
    await outcome;
    await selectTools(service, "s1", "all");
  };
  return { storage, service, registry, answers, discover, seed };
}

describe("two discoveries of one server in the network at once", () => {
  it("finishing out of order: the newer discovery's result is stored and registered; the older one is dropped, however late it arrives", async () => {
    const w = world();
    await w.service.save(CONFIG);
    await w.seed("fresh-one", "fresh-two", "stale");
    const { outcome: older } = await w.discover(); // started first; it will answer last
    const { outcome: newer } = await w.discover();
    w.answers[1]!(tools("fresh-one", "fresh-two")); // the newer answers first ...
    expect(await newer).toMatchObject({ value: { registered: [namespacedToolName("s1", "fresh-one"), namespacedToolName("s1", "fresh-two")] } });
    w.answers[0]!(tools("stale")); // ... then the older one
    expect(await older).toMatchObject({ error: { name: "McpConfigError", message: expect.stringMatching(/newer discovery/) } });
    expect((await w.storage.get(MCP_TOOLS_PREFIX + "s1") as McpToolInfo[]).map((t) => t.name)).toEqual(["fresh-one", "fresh-two"]);
    expect(w.registry.list().map((t) => t.name).sort()).toEqual([namespacedToolName("s1", "fresh-one"), namespacedToolName("s1", "fresh-two")].sort());
    expect((await w.service.list())[0]!.enabledTools).toEqual(["fresh-one", "fresh-two"]);
  });

  it("the older one finishing FIRST is dropped as well: only the latest started discovery commits", async () => {
    const w = world();
    await w.service.save(CONFIG);
    await w.seed("fresh", "stale", "seeded");
    const { outcome: older } = await w.discover();
    const { outcome: newer } = await w.discover();
    w.answers[0]!(tools("stale"));
    expect(await older).toMatchObject({ error: { name: "McpConfigError" } });
    // the dropped answer changed nothing: the seeded discovery and selection are what is cached and registered
    expect(w.registry.list().map((t) => t.name).sort()).toEqual([namespacedToolName("s1", "fresh"), namespacedToolName("s1", "seeded"), namespacedToolName("s1", "stale")].sort());
    expect((await w.storage.get(MCP_TOOLS_PREFIX + "s1") as McpToolInfo[]).map((t) => t.name)).toEqual(["fresh", "stale", "seeded"]);
    w.answers[1]!(tools("fresh"));
    expect(await newer).toMatchObject({ value: { registered: [namespacedToolName("s1", "fresh")] } });
    expect((await w.storage.get(MCP_TOOLS_PREFIX + "s1") as McpToolInfo[]).map((t) => t.name)).toEqual(["fresh"]);
  });

  it("a discovery of an unknown server does not take the ticket of a running one", async () => {
    const w = world();
    await w.service.save(CONFIG);
    await w.seed("kept");
    const { outcome: running } = await w.discover();
    await expect(w.service.discover("nope")).rejects.toMatchObject({ code: "unknown_server" });
    w.answers[0]!(tools("kept"));
    expect(await running).toMatchObject({ value: { registered: [namespacedToolName("s1", "kept")] } });
  });
});
