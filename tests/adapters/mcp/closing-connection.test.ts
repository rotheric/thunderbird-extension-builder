// AC-MCP-5 / AC-MCP-6: a connection that is being closed may READ the credentials (its bounded session DELETE carries them) but
// never WRITE them and never send anything else: a refresh that was under way when the user disconnected must not store the
// tokens it obtained, and the request that failed with a 401 must not be sent again.
import { afterEach, describe, expect, it } from "vitest";
import { TbasOAuthProvider } from "../../../src/adapters/mcp/oauth";
import { createBoundFetch, createTrace } from "../../../src/adapters/mcp/bound-fetch";
import { createMcpCredentialStore } from "../../../src/application";
import { McpError, type McpServerConfig } from "../../../src/domain";
import { allowAllOrigins } from "../../doubles/origins";
import { MemorySettingsStorage } from "../../doubles/settings-storage";
import { startMockMcp } from "../../mock-mcp-server";
import { browserFlow, startMockAs } from "../../mock-mcp-server/oauth";
import { harness, noWebAuth } from "./harness";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};
const outcome = <T>(p: Promise<T>): Promise<T | McpError> => p.then((v) => v, (e: unknown) => e as McpError);

describe("a call whose token refresh is still under way when the user disconnects", () => {
  it("stores nothing: the credentials stay deleted, the call is not re-sent and the next connect needs authorization", async () => {
    const as = await startMockAs();
    const mcp = await startMockMcp({ tools: [{ name: "echo", call: () => ({ text: "ok" }) }], bearer: { accept: (t) => as.accepts(t), authorizationServers: () => [as.issuer] } });
    closers.push(() => mcp.close(), () => as.close());
    // The token endpoint answers a refresh grant only when released: the refresh is "pending" at the authorization server.
    const refreshReached = deferred();
    const refreshRelease = deferred();
    let hold = false;
    const heldFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (hold && url.endsWith("/token") && String(init?.body).includes("refresh_token")) {
        refreshReached.resolve();
        await refreshRelease.promise;
      }
      return fetch(input, init);
    }) as typeof fetch;
    const h = harness({ webAuth: browserFlow(), fetch: heldFetch, requestTimeoutMs: 10_000 });
    await h.servers.save({ id: "docs", name: "Docs", url: mcp.url, auth: { kind: "oauth" }, enabledTools: [] });
    await h.connector.authorize("docs");
    expect((await h.credentials.get("docs"))?.oauth?.tokens).toBeDefined();
    as.expire(as.issued.access[0]!);
    hold = true;

    const call = outcome(h.connector.callTool({ server: "docs", tool: "echo", args: {} })); // 401 -> refresh, pending
    await refreshReached.promise;
    // Disconnect: the connection's generation ends first, then the credentials are deleted.
    const closing = h.connector.close("docs");
    await h.credentials.delete("docs");
    refreshRelease.resolve(); // the refresh completes after the Disconnect
    expect(await call).toBeInstanceOf(McpError);
    await closing;
    await new Promise((resolve) => setTimeout(resolve, 150)); // anything it still tried to store has been stored by now

    expect(await h.credentials.get("docs")).toBeUndefined();
    expect(mcp.calls).toEqual([]); // the 401'd tools/call was never repeated against the server
    hold = false;
    expect(await outcome(h.connector.callTool({ server: "docs", tool: "echo", args: {} }))).toMatchObject({ kind: "unauthorized", code: "authorization_required" });
    expect(mcp.calls).toEqual([]);
    // The new connection may record what it discovered while it found out that it needs the user; it holds no token.
    expect((await h.credentials.get("docs"))?.oauth?.tokens).toBeUndefined();
  });
});

describe("a call that is refused with a 401 while its connection is being closed", () => {
  it("starts no token refresh and no second tools/call: only the session DELETE leaves a closing connection", async () => {
    const as = await startMockAs();
    const answering = deferred();
    const release = deferred();
    let hold = false;
    const mcp = await startMockMcp({
      tools: [{ name: "echo", call: () => ({ text: "ok" }) }],
      bearer: { accept: (t) => as.accepts(t), authorizationServers: () => [as.issuer] },
      intercept: async (r) => {
        if (hold && r.rpc === "tools/call") {
          answering.resolve();
          await release.promise;
          return { status: 401 }; // the credential the call carried is refused, after the user disconnected
        }
        return undefined;
      },
    });
    closers.push(() => mcp.close(), () => as.close());
    const h = harness({ webAuth: browserFlow(), requestTimeoutMs: 10_000 });
    await h.servers.save({ id: "docs", name: "Docs", url: mcp.url, auth: { kind: "oauth" }, enabledTools: [] });
    await h.connector.authorize("docs");
    const refreshesBefore = as.requests.filter((r) => r.path === "/token" && r.params.grant_type === "refresh_token").length;
    hold = true;
    const call = outcome(h.connector.callTool({ server: "docs", tool: "echo", args: {} }));
    await answering.promise; // the tools/call POST is at the server
    const storedBefore = await h.credentials.get("docs");
    const closing = h.connector.close("docs"); // as before an edit of the same server: the credentials stay, the refresh token is still there to be spent
    release.resolve();
    expect(await call).toBeInstanceOf(McpError);
    await closing;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(as.requests.filter((r) => r.path === "/token" && r.params.grant_type === "refresh_token")).toHaveLength(refreshesBefore);
    expect(mcp.requests.filter((r) => r.rpc === "tools/call")).toHaveLength(1);
    expect((await h.credentials.get("docs"))?.oauth?.tokens).toEqual(storedBefore?.oauth?.tokens);
  });
});

describe("what a closing connection may do", () => {
  const CONFIG: McpServerConfig = { id: "a", name: "A", url: "https://a.example/mcp", auth: { kind: "oauth" }, enabledTools: [] };
  const refused = () => Promise.reject(new McpError({ kind: "connect_failed", server: "a", code: "superseded", delivery: "no", message: "closing" }));

  it("its OAuth provider reads the stored record but writes none of it (tokens, client information, discovery state, code verifier, invalidation)", async () => {
    const credentials = createMcpCredentialStore(new MemorySettingsStorage());
    const before = { oauth: { tokens: { access_token: "old-access-token", token_type: "Bearer" }, clientInformation: { client_id: "c1" } } };
    await credentials.set("a", before);
    const provider = new TbasOAuthProvider({ config: CONFIG, credentials, webAuth: noWebAuth, redirectUrl: "https://tbas.test/redirect", interactive: false, assertCurrent: refused, assertReadable: async () => undefined });
    expect(await provider.tokens()).toMatchObject({ access_token: "old-access-token" });
    await expect(provider.saveTokens({ access_token: "fresh-access-token", token_type: "Bearer" })).rejects.toMatchObject({ code: "superseded" });
    await expect(provider.saveClientInformation({ client_id: "c2" })).rejects.toMatchObject({ code: "superseded" });
    await expect(provider.saveDiscoveryState({ authorizationServerUrl: "https://as.example" })).rejects.toMatchObject({ code: "superseded" });
    await expect(provider.saveCodeVerifier("verifier-1234567890")).rejects.toMatchObject({ code: "superseded" });
    await expect(provider.invalidateCredentials("tokens")).rejects.toMatchObject({ code: "superseded" });
    expect(() => provider.codeVerifier()).toThrow(/no PKCE verifier/);
    expect(await credentials.get("a")).toEqual(before);
  });

  it("the bound fetch tells the credential source each request's method, so a closing connection can be held to its DELETE", async () => {
    const seen: string[] = [];
    const fetched: string[] = [];
    const bound = createBoundFetch({
      server: "a",
      serverUrl: "https://a.example/mcp",
      origins: allowAllOrigins,
      fetch: () => (async (_input: RequestInfo | URL, init?: RequestInit) => (fetched.push(String(init?.method)), new Response("{}", { status: 200 }))) as typeof fetch,
      credentials: async ({ method }) => {
        seen.push(method);
        if (method !== "DELETE") throw new McpError({ kind: "connect_failed", server: "a", code: "superseded", delivery: "no", message: "closing" });
        return { headers: {}, secrets: [] };
      },
      trace: createTrace(),
    });
    await bound("https://a.example/mcp", { method: "DELETE" });
    await expect(bound("https://a.example/mcp", { method: "POST", body: JSON.stringify({ method: "tools/call" }) })).rejects.toMatchObject({ code: "superseded" });
    await expect(bound("https://a.example/mcp")).rejects.toMatchObject({ code: "superseded" });
    expect(seen).toEqual(["DELETE", "POST", "GET"]);
    expect(fetched).toEqual(["DELETE"]);
  });
});
