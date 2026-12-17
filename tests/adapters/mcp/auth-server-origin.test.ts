// AC-HARD-3: an MCP server whose OAuth authorization server is on ANOTHER host-permission origin. The server's own grant does not cover it: discovery,
// registration, the code exchange and every refresh go there only under that origin's own grant, checked per request (E1), and a refusal names it.
import { afterEach, describe, expect, it } from "vitest";
import { McpError } from "../../../src/domain";
import { startMockMcp } from "../../mock-mcp-server";
import { browserFlow, startMockAs } from "../../mock-mcp-server/oauth";
import { harness } from "./harness";

const SERVER = "http://127.0.0.1/*";
const AUTH = "http://localhost/*";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

/** The authorization server names itself `localhost` (another pattern than the MCP server's 127.0.0.1) and is reached on 127.0.0.1. */
const toLoopback = (url: string): string => url.replace("//localhost:", "//127.0.0.1:");

async function world(granted: string[]) {
  const as = await startMockAs({ issuerHost: "localhost" });
  const mcp = await startMockMcp({ tools: [{ name: "echo", call: () => ({ text: "ok" }) }], bearer: { accept: (t) => as.accepts(t), authorizationServers: () => [as.issuer] } });
  closers.push(() => mcp.close(), () => as.close());
  const grants = new Set(granted);
  const browser = browserFlow();
  const flow = { ...browser, launch: (url: string, o: { interactive: boolean }) => browser.launch(toLoopback(url), o) };
  const fetch = ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(toLoopback(typeof input === "string" ? input : input instanceof URL ? input.href : input.url), init)) as typeof globalThis.fetch;
  const h = harness({ webAuth: flow, fetch, origins: { has: async (pattern) => grants.has(pattern) } });
  await h.servers.save({ id: "docs", name: "Docs", url: mcp.url, auth: { kind: "oauth" }, enabledTools: [] });
  return { as, mcp, h, grants, launched: browser.launched };
}

describe("AC-HARD-3: the authorization server's origin needs its own host permission", () => {
  it("with only the server granted, the sign-in sends nothing to the authorization server and the refusal names its origin", async () => {
    const { as, h, launched } = await world([SERVER]);

    const error = (await h.connector.authorize("docs").catch((e: unknown) => e)) as McpError;

    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({ kind: "connect_failed", code: "permission_denied", delivery: "no", refusedOrigin: { pattern: AUTH, role: "authorization_server" } });
    expect(error.message).toContain("http://localhost");
    expect(as.requests).toEqual([]); // no metadata discovery, no registration, no token request
    expect(launched).toEqual([]); // and no consent window
    expect((await h.credentials.get("docs"))?.oauth?.tokens).toBeUndefined();
  });

  it("with the authorization server granted too, the sign-in succeeds and the tools are reachable", async () => {
    const { as, h } = await world([SERVER, AUTH]);
    await h.connector.authorize("docs");
    expect(as.requests.map((r) => r.path)).toEqual(expect.arrayContaining(["/.well-known/oauth-authorization-server", "/register", "/token"]));
    expect(await h.connector.callTool({ server: "docs", tool: "echo", args: {} })).toEqual({ text: "ok" });
    await h.connector.close("docs");
  });

  it("a refresh after the authorization server's permission was removed sends nothing there and names the origin", async () => {
    const { as, h, grants } = await world([SERVER, AUTH]);
    await h.connector.authorize("docs");
    as.expire(as.issued.access[0]!);
    grants.delete(AUTH);
    const before = as.requests.length;

    const error = (await h.connector.callTool({ server: "docs", tool: "echo", args: {} }).catch((e: unknown) => e)) as McpError;

    expect(error).toMatchObject({ code: "permission_denied", refusedOrigin: { pattern: AUTH, role: "authorization_server" } });
    expect(as.requests.length).toBe(before); // the refresh token never left
    await h.connector.close("docs");
  });

  it("a refusal of the server's own origin says so (role server)", async () => {
    const { mcp, h } = await world([AUTH]);
    const error = (await h.connector.connect("docs").catch((e: unknown) => e)) as McpError;
    expect(error).toMatchObject({ code: "permission_denied", refusedOrigin: { pattern: SERVER, role: "server" } });
    expect(mcp.requests).toEqual([]);
  });
});
