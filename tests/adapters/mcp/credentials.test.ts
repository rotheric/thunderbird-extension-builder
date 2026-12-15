// AC-MCP-4 (credentials go only to the configured origin), AC-MCP-6 (URL rule) and AC-MCP-7 (error kinds), against real mock servers.
import { afterEach, describe, expect, it, vi } from "vitest";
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
const fail = async (p: Promise<unknown>): Promise<McpError> => {
  const e = await p.then(() => undefined, (x: unknown) => x);
  expect(e).toBeInstanceOf(McpError);
  return e as McpError;
};

describe("configured credentials (AC-MCP-4)", () => {
  it("header and bearer credentials are sent to the configured origin", async () => {
    const m = await mock({ tools: [{ name: "echo" }] });
    const h = harness();
    await addServer(h, "a", m, { kind: "header", headerNames: ["X-Api-Key"] }, { headers: { "X-Api-Key": "key-123456" } });
    await h.connector.listTools("a");
    expect(m.requests.filter((r) => r.path === "/mcp").every((r) => r.headers["x-api-key"] === "key-123456")).toBe(true);
    await h.connector.close("a");
    const b = await mock({ tools: [{ name: "echo" }] });
    await addServer(h, "b", b, { kind: "bearer" }, { bearer: "bearer-abcdef" });
    await h.connector.listTools("b");
    expect(b.requests.filter((r) => r.path === "/mcp" && r.method === "POST").every((r) => r.authorization === "Bearer bearer-abcdef")).toBe(true);
    await h.connector.close("b");
  });

  it("a 307 redirect to another origin is refused: redirect_blocked, and the other origin never sees a request or a credential", async () => {
    const other = await mock({ tools: [{ name: "echo" }] });
    const m = await mock({ intercept: () => ({ redirect: other.url, status: 307 }) });
    const h = harness();
    await addServer(h, "a", m, { kind: "bearer" }, { bearer: "bearer-abcdef" });
    const e = await fail(h.connector.listTools("a"));
    expect(e).toMatchObject({ kind: "connect_failed", code: "redirect_blocked" });
    expect(e.hint).toBeTruthy();
    expect(other.requests).toEqual([]);
    expect(JSON.stringify(e)).not.toContain("bearer-abcdef");
  });

  it("a redirect on a tools/call is refused too and counts as possibly delivered", async () => {
    const other = await mock({});
    let redirect = false;
    const m = await mock({ tools: [{ name: "echo", call: () => ({ text: "ok" }) }], intercept: (r) => (redirect && r.rpc === "tools/call" ? { redirect: other.url } : undefined) });
    const h = harness();
    await addServer(h, "a", m, { kind: "header", headerNames: ["X-Api-Key"] }, { headers: { "X-Api-Key": "key-123456" } });
    await h.connector.connect("a");
    redirect = true;
    const e = await fail(h.connector.callTool({ server: "a", tool: "echo", args: {} }));
    expect(e).toMatchObject({ kind: "connect_failed", code: "redirect_blocked", delivery: "maybe" });
    expect(other.requests).toEqual([]);
    await h.connector.close("a");
  });

  it("a URL in a tool result is data: the client never fetches it, so no credential goes there", async () => {
    const other = await mock({});
    const m = await mock({ tools: [{ name: "link", call: () => ({ text: `see ${other.url} and ${other.origin}/steal?x=1` }) }] });
    const h = harness();
    await addServer(h, "a", m, { kind: "bearer" }, { bearer: "bearer-abcdef" });
    const r = await h.connector.callTool({ server: "a", tool: "link", args: {} });
    expect(r.text).toContain(other.url);
    expect(other.requests).toEqual([]);
    await h.connector.close("a");
  });

  it("only the configured server's origin gets the credential when the fetch is asked for another origin (the wrapper itself)", async () => {
    const { createBoundFetch, createTrace } = await import("../../../src/adapters/mcp");
    const seen: Array<{ url: string; headers: Headers }> = [];
    const f = createBoundFetch({ server: "a", serverUrl: "https://mcp.example/mcp", origins: (await import("../../doubles/origins")).allowAllOrigins, fetch: () => (async (u: RequestInfo | URL, i?: RequestInit) => {
      seen.push({ url: String(u), headers: new Headers(i?.headers) });
      return new Response("{}");
    }) as typeof fetch, credentials: async () => ({ headers: { "X-Api-Key": "key-123456" }, bearer: "bearer-abcdef", secrets: ["key-123456", "bearer-abcdef"] }), trace: createTrace() });
    await f("https://mcp.example/mcp", { method: "POST", body: "{}" });
    await f("https://evil.example/x", { method: "POST", headers: { "X-Api-Key": "key-123456", authorization: "Bearer bearer-abcdef" }, body: "{}" });
    expect(seen[0]!.headers.get("x-api-key")).toBe("key-123456");
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer bearer-abcdef");
    expect(seen[1]!.headers.get("x-api-key")).toBeNull();
    expect(seen[1]!.headers.get("authorization")).toBeNull();
  });
});

describe("error kinds (AC-MCP-7)", () => {
  it("connect_failed: nothing listens", async () => {
    const m = await mock({});
    const url = m.url;
    await m.close();
    open.length = 0;
    const h = harness();
    await h.servers.save({ id: "a", name: "a", url, auth: { kind: "none" }, enabledTools: [] });
    const e = await fail(h.connector.connect("a"));
    expect(e).toMatchObject({ kind: "connect_failed", server: "a" });
  });

  it("connect_failed: a server that answers 500 or never answers (timeout)", async () => {
    const m500 = await mock({ intercept: () => ({ status: 500, body: "boom" }) });
    const h = harness({ requestTimeoutMs: 300 });
    await addServer(h, "a", m500);
    expect(await fail(h.connector.connect("a"))).toMatchObject({ kind: "connect_failed", code: "http_500" });
    const hang = await mock({ intercept: () => ({ hang: true }) });
    await addServer(h, "b", hang);
    expect(await fail(h.connector.connect("b"))).toMatchObject({ kind: "connect_failed", code: "timeout" });
  });

  it("unauthorized: 401 without OAuth, wrong key", async () => {
    const m = await mock({ bearer: { accept: (t) => t === "right" } });
    const h = harness();
    await addServer(h, "a", m, { kind: "bearer" }, { bearer: "wrong" });
    expect(await fail(h.connector.connect("a"))).toMatchObject({ kind: "unauthorized" });
  });

  it("401 on the tools/call POST itself was rejected before processing (delivery no), also while another call of the connection is in flight: each call is judged by its own POSTs", async () => {
    let aArrived!: () => void;
    const arrived = new Promise<void>((resolve) => (aArrived = resolve));
    let holdB = false;
    const m = await mock({
      tools: [{ name: "a" }, { name: "b" }],
      intercept: async (r) => {
        if (r.tool === "a") {
          aArrived();
          return { hang: true };
        }
        if (r.tool === "b") {
          if (holdB) await arrived; // B's answer waits until A's request has gone out
          return { status: 401 };
        }
        return undefined;
      },
    });
    const h = harness({ requestTimeoutMs: 600 });
    await addServer(h, "s", m, { kind: "bearer" }, { bearer: "bearer-abcdef" });
    await h.connector.connect("s");
    expect(await fail(h.connector.callTool({ server: "s", tool: "b", args: {} }))).toMatchObject({ kind: "unauthorized", status: 401, delivery: "no" });
    holdB = true;
    const b = h.connector.callTool({ server: "s", tool: "b", args: {} }).then(() => undefined, (e: unknown) => e as McpError);
    await vi.waitFor(() => expect(m.requests.filter((r) => r.tool === "b")).toHaveLength(2));
    const a = h.connector.callTool({ server: "s", tool: "a", args: {} }).then(() => undefined, (e: unknown) => e as McpError);
    expect(await b).toMatchObject({ kind: "unauthorized", status: 401, delivery: "no" }); // A's unanswered request is not B's
    expect(await a).toMatchObject({ code: "timeout", delivery: "maybe" }); // A's own request went out and was never answered
    await h.connector.close("s");
  });

  it("tool_error: the server reports isError, and the message is kept", async () => {
    const m = await mock({ tools: [{ name: "bad", call: () => ({ text: "no such file", isError: true }) }] });
    const h = harness();
    await addServer(h, "a", m);
    const e = await fail(h.connector.callTool({ server: "a", tool: "bad", args: {} }));
    expect(e).toMatchObject({ kind: "tool_error", delivery: "maybe" });
    expect(e.message).toContain("no such file");
    await h.connector.close("a");
  });

  it("tool_error: a call to a tool the server does not have", async () => {
    const m = await mock({ tools: [{ name: "echo" }] });
    const h = harness();
    await addServer(h, "a", m);
    expect((await fail(h.connector.callTool({ server: "a", tool: "nope", args: {} }))).kind).toBe("tool_error");
    await h.connector.close("a");
  });

  it("a session the server dropped (404) is session_expired, not a retry of the call", async () => {
    const m = await mock({ tools: [{ name: "echo", call: () => ({ text: "ok" }) }] });
    const h = harness();
    await addServer(h, "a", m);
    await h.connector.connect("a");
    // the server forgets every session
    m.options.intercept = (r) => (r.rpc === "tools/call" ? { status: 404 } : undefined);
    const e = await fail(h.connector.callTool({ server: "a", tool: "echo", args: {} }));
    expect(e).toMatchObject({ kind: "connect_failed", code: "session_expired", delivery: "no" });
    m.options.intercept = undefined;
    expect((await h.connector.callTool({ server: "a", tool: "echo", args: {} })).text).toBe("ok"); // a fresh session
    await h.connector.close("a");
  });

  it("error messages never carry a configured secret", async () => {
    const m = await mock({ intercept: () => ({ status: 500, body: "bad key key-123456 / Bearer bearer-abcdef" }) });
    const h = harness();
    await addServer(h, "a", m, { kind: "header", headerNames: ["X-Api-Key"] }, { headers: { "X-Api-Key": "key-123456" }, bearer: "bearer-abcdef" });
    const e = await fail(h.connector.connect("a"));
    const all = JSON.stringify({ m: e.message, h: e.hint, c: e.cause instanceof Error ? e.cause.message : "" });
    expect(all).not.toContain("key-123456");
    expect(all).not.toContain("bearer-abcdef");
  });
});

describe("endpoint rule (AC-MCP-6)", () => {
  it.each([
    ["http://mcp.example.com/mcp", false],
    ["https://mcp.example.com/mcp", true],
    ["http://localhost:8080/mcp", true],
    ["http://127.0.0.1:8080/mcp", true],
    ["http://[::1]:8080/mcp", true],
    ["ftp://mcp.example.com/mcp", false],
    ["https://user:pw@mcp.example.com/mcp", false],
  ])("the server URL %s is %s", async (url, ok) => {
    const { validateMcpServerConfig } = await import("../../../src/application");
    const c = { id: "a", name: "A", url, auth: { kind: "none" }, enabledTools: [] };
    if (ok) expect(validateMcpServerConfig(c).url).toBe(url);
    else expect(() => validateMcpServerConfig(c)).toThrow();
  });

  it("the client itself refuses a stored URL that breaks the rule (storage is not trusted)", async () => {
    const h = harness();
    await h.storage.set("tbas.mcp.servers", [{ id: "a", name: "A", url: "http://evil.example/mcp", auth: { kind: "bearer" }, enabledTools: [] }]);
    // the damaged entry is dropped on read: the id is unknown
    expect(await fail(h.connector.connect("a"))).toMatchObject({ kind: "connect_failed", code: "unknown_server", delivery: "no" });
  });
});
