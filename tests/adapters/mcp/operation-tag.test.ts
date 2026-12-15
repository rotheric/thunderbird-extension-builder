// The operation tag the client puts on a tools/call (AC-MCP-7 delivery evidence): recorded per request, never sent.
import { describe, expect, it } from "vitest";
import { allowAllOrigins } from "../../doubles/origins";
import { OPERATION_HEADER, createBoundFetch, createTrace } from "../../../src/adapters/mcp/bound-fetch";

function setup() {
  const seen: Array<{ url: string; headers: Headers }> = [];
  const trace = createTrace();
  const fetch = createBoundFetch({
    server: "s",
    serverUrl: "https://a.example/mcp",
    origins: allowAllOrigins,
    trace,
    credentials: async () => ({ headers: {}, secrets: [] }),
    fetch: () => (async (input: RequestInfo | URL, init?: RequestInit) => (seen.push({ url: String(input), headers: new Headers(init?.headers) }), new Response("{}", { status: 200 }))) as typeof globalThis.fetch,
  });
  return { seen, trace, fetch };
}
const body = (method: string) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} });

describe("operation tag on a request", () => {
  it("is recorded on the tools/call trace entry and removed before the request is sent", async () => {
    const w = setup();
    await w.fetch("https://a.example/mcp", { method: "POST", body: body("tools/call"), headers: { [OPERATION_HEADER]: "op-1", "content-type": "application/json" } });
    expect(w.trace.toolCalls).toEqual([{ operation: "op-1", status: 200 }]);
    expect(w.seen[0]!.headers.has(OPERATION_HEADER)).toBe(false);
    expect(w.seen[0]!.headers.get("content-type")).toBe("application/json");
  });

  it("is removed from any other request too, to any origin, and a tools/call without a tag is recorded without an operation (it belongs to no one in particular)", async () => {
    const w = setup();
    await w.fetch("https://a.example/mcp", { method: "POST", body: body("tools/list"), headers: { [OPERATION_HEADER]: "op-2" } });
    await w.fetch("https://auth.example/token", { method: "POST", body: "x=1", headers: { [OPERATION_HEADER]: "op-3" } });
    await w.fetch("https://a.example/mcp", { method: "POST", body: body("tools/call") });
    expect(w.seen.every((r) => !r.headers.has(OPERATION_HEADER))).toBe(true);
    expect(w.trace.toolCalls).toEqual([{ status: 200 }]);
  });
});
