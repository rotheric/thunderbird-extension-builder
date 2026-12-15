// AC-MCP-1: the shipping McpClient against a mock MCP server (the official server package's low-level Server, 127.0.0.1),
// in JSON and in SSE response mode, with the session header: initialize, list tools across cursor pages, call a tool.
import { afterEach, describe, expect, it } from "vitest";
import { McpError } from "../../../src/domain";
import { startMockMcp, type MockMcp } from "../../mock-mcp-server";
import { addServer, harness } from "./harness";

const open: MockMcp[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((m) => m.close()));
});
const mock = async (o: Parameters<typeof startMockMcp>[0]) => {
  const m = await startMockMcp(o);
  open.push(m);
  return m;
};

const TOOLS = ["alpha", "beta", "gamma", "delta", "epsilon"].map((name) => ({ name, description: `the ${name} tool`, inputSchema: { type: "object", properties: { text: { type: "string", pattern: "^[a-z]+$" }, n: { type: "integer", minimum: 1 } }, required: ["text"], additionalProperties: false, "x-custom": { kept: true } } }));

describe.each(["json", "sse"] as const)("McpClient against the mock server, %s response mode (AC-MCP-1)", (mode) => {
  it("initializes and negotiates capabilities, with the session header on every later request", async () => {
    const m = await mock({ mode, tools: TOOLS });
    const h = harness();
    await addServer(h, "files", m);
    const info = await h.connector.connect("files");
    expect(info).toMatchObject({ name: "tbas-mock-mcp", version: "0.0.1" });
    expect(info.capabilities).toContain("tools");
    expect(info.protocolVersion).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const init = m.requests.find((r) => r.rpc === "initialize")!;
    expect(init.sessionId).toBeNull();
    const later = m.requests.filter((r) => r.path === "/mcp" && r.rpc !== "initialize" && r.method === "POST");
    expect(later.length).toBeGreaterThan(0); // notifications/initialized at least
    for (const r of later) expect(r.sessionId, `${r.rpc}`).toMatch(/^[0-9a-f-]{36}$/);
    await h.connector.close("files");
  });

  it("lists tools across at least two cursor pages, in server order, with the server's JSON Schema unchanged", async () => {
    const m = await mock({ mode, tools: TOOLS, pageSize: 2 });
    const h = harness();
    await addServer(h, "files", m);
    const tools = await h.connector.listTools("files");
    expect(tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
    expect(tools.every((t) => t.server === "files")).toBe(true);
    expect(tools[0]!.description).toBe("the alpha tool");
    expect(tools[0]!.inputSchema).toEqual(TOOLS[0]!.inputSchema);
    const lists = m.requests.filter((r) => r.rpc === "tools/list");
    expect(lists.length).toBeGreaterThanOrEqual(2);
    expect(lists.some((r) => r.cursor !== null)).toBe(true);
    await h.connector.close("files");
  });

  it("invokes a tool and returns its result", async () => {
    const m = await mock({ mode, tools: [{ name: "echo", call: (a) => ({ text: `echo:${String(a.text)}` }) }] });
    const h = harness();
    await addServer(h, "files", m);
    await expect(h.connector.callTool({ server: "files", tool: "echo", args: { text: "hi" } })).resolves.toEqual({ text: "echo:hi" });
    expect(m.calls).toEqual([{ tool: "echo", args: { text: "hi" } }]);
    await h.connector.close("files");
  });

  it("ends the session on close (DELETE with the session id) and starts a new one afterwards", async () => {
    const m = await mock({ mode });
    const h = harness();
    await addServer(h, "files", m);
    await h.connector.connect("files");
    const first = m.requests.find((r) => r.rpc === "notifications/initialized")!.sessionId;
    await h.connector.close("files");
    expect(m.requests.some((r) => r.method === "DELETE" && r.sessionId === first)).toBe(true);
    await h.connector.connect("files");
    expect(m.requests.filter((r) => r.rpc === "initialize")).toHaveLength(2);
    await h.connector.close("files");
  });

  it("works against a server without sessions (no header issued, none sent)", async () => {
    const m = await mock({ mode, sessions: false, tools: [{ name: "echo", call: () => ({ text: "ok" }) }] });
    const h = harness();
    await addServer(h, "files", m);
    expect((await h.connector.callTool({ server: "files", tool: "echo", args: {} })).text).toBe("ok");
    expect(m.requests.every((r) => r.sessionId === null)).toBe(true);
    await h.connector.close("files");
  });
});

describe("failure kinds and unknown servers (AC-MCP-7 basics)", () => {
  it("an unconfigured server id is connect_failed, with nothing sent", async () => {
    const h = harness();
    const error = (await h.connector.listTools("nope").catch((e: unknown) => e)) as McpError;
    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({ kind: "connect_failed", code: "unknown_server", delivery: "no" });
  });
});
