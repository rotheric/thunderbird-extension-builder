// AC-MCP-5: the OAuth client against a local authorization server, with an injectable launchWebAuthFlow.
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpError, type Logger } from "../../../src/domain";
import { capturingLogger } from "../../doubles/projection";
import { startMockMcp } from "../../mock-mcp-server";
import { browserFlow, startMockAs, type MockAs } from "../../mock-mcp-server/oauth";
import { harness, type Harness } from "./harness";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

async function world(auth: { clientId?: string; scope?: string } = {}, as?: Partial<MockAs["behave"]>, logger?: Logger) {
  const as_ = await startMockAs();
  Object.assign(as_.behave, as);
  const mcp = await startMockMcp({ tools: [{ name: "echo", call: () => ({ text: "ok" }) }], bearer: { accept: (t) => as_.accepts(t), authorizationServers: () => [as_.issuer] } });
  closers.push(() => mcp.close(), () => as_.close());
  const flow = browserFlow();
  const h = harness({ webAuth: flow, ...(logger ? { logger } : {}) });
  await h.servers.save({ id: "docs", name: "Docs", url: mcp.url, auth: { kind: "oauth", ...auth }, enabledTools: [] });
  return { as: as_, mcp, flow, h };
}

const stored = async (h: Harness) => (await h.credentials.get("docs"))?.oauth as { tokens?: Record<string, unknown>; clientInformation?: Record<string, unknown> } | undefined;

describe("OAuth authorization code + PKCE against a mock authorization server (AC-MCP-5)", () => {
  it("discovers from the 401, registers dynamically, authorizes with PKCE S256 and the resource parameter, exchanges the code with the verifier and stores tokens carrying the issuer", async () => {
    const { as, mcp, flow, h } = await world();
    await h.connector.authorize("docs");

    // 1. discovery started from a 401 on the MCP endpoint, then protected-resource metadata, then AS metadata
    const order = [...mcp.requests.map((r, i) => ({ i, what: r.path === "/mcp" ? `mcp:${r.authorization ? "auth" : "anon"}` : r.path })), ...[]];
    expect(order[0]!.what).toBe("mcp:anon");
    expect(mcp.requests.some((r) => r.path.startsWith("/.well-known/oauth-protected-resource"))).toBe(true);
    expect(as.requests.some((r) => r.path === "/.well-known/oauth-authorization-server")).toBe(true);

    // 2. client_id by dynamic registration (RFC 7591), with the redirect URI the identity API gave
    const reg = as.requests.find((r) => r.path === "/register")!;
    expect(reg.json!.redirect_uris).toEqual(["https://tbas-redirect.test/cb"]);

    // 3. authorization request: code + PKCE S256 + resource + state
    const authz = new URL(flow.launched[0]!);
    expect(authz.origin).toBe(as.issuer);
    expect(authz.searchParams.get("response_type")).toBe("code");
    expect(authz.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authz.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(authz.searchParams.get("resource")).toBe(mcp.url);
    expect(authz.searchParams.get("state")).toMatch(/^[0-9a-f]{32}$/);
    expect(authz.searchParams.get("redirect_uri")).toBe("https://tbas-redirect.test/cb");

    // 4. the code was exchanged with the verifier (the mock checks S256) and the resource
    const token = as.requests.find((r) => r.path === "/token")!;
    expect(token.params).toMatchObject({ grant_type: "authorization_code", resource: mcp.url });
    expect(token.params.code_verifier).toMatch(/^[A-Za-z0-9_.~-]{43,128}$/);

    // 5. tokens are stored in the credential namespace, each carrying the issuer; the connection works with them
    const oauth = await stored(h);
    expect(oauth!.tokens).toMatchObject({ access_token: as.issued.access[0], refresh_token: as.issued.refresh[0], issuer: as.issuer });
    expect(oauth!.clientInformation).toMatchObject({ issuer: as.issuer });
    expect(await h.connector.callTool({ server: "docs", tool: "echo", args: {} })).toEqual({ text: "ok" });
    expect(mcp.requests.at(-1)!.authorization).toBe(`Bearer ${as.issued.access[0]}`);
    await h.connector.close("docs");
  });

  it("uses a configured client_id and does not register", async () => {
    const { as, flow, h } = await world({ clientId: "static-docs-client" });
    await h.connector.authorize("docs");
    expect(as.requests.some((r) => r.path === "/register")).toBe(false);
    expect(new URL(flow.launched[0]!).searchParams.get("client_id")).toBe("static-docs-client");
    expect(as.requests.find((r) => r.path === "/token")!.params.client_id).toBe("static-docs-client");
    await h.connector.close("docs");
  });

  it.each([
    ["a different state", { tamperState: true }],
    ["no state at all", { omitState: true }],
  ])("rejects a callback with %s: unauthorized, the code is never exchanged, no token is stored", async (_n, behave) => {
    const { as, h } = await world({}, behave);
    const error = (await h.connector.authorize("docs").catch((e: unknown) => e)) as McpError;
    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({ kind: "unauthorized", code: "state_mismatch" });
    expect(as.requests.some((r) => r.path === "/token")).toBe(false);
    expect((await stored(h))?.tokens).toBeUndefined();
  });

  it("reports a denied or cancelled sign-in as unauthorized", async () => {
    const denied = await world({}, { denyAuthorize: true });
    const e1 = (await denied.h.connector.authorize("docs").catch((e: unknown) => e)) as McpError;
    expect(e1).toMatchObject({ kind: "unauthorized" });
    const { h } = await world();
    const cancelling = harness({ webAuth: { redirectUrl: () => "https://tbas-redirect.test/cb", launch: async () => { throw new Error("user closed the window"); } } });
    await cancelling.servers.save((await h.servers.get("docs"))!);
    const e2 = (await cancelling.connector.authorize("docs").catch((e: unknown) => e)) as McpError;
    expect(e2).toMatchObject({ kind: "unauthorized", code: "authorization_cancelled" });
  });

  it("a sign-in that is abandoned stops waiting for the consent window at once; an answer that arrives later is discarded: no code is exchanged, no token is stored", async () => {
    const { as, flow, h } = await world();
    let answer!: (url: string) => void;
    let launchedUrl: string | undefined;
    const waiting = harness({
      webAuth: {
        redirectUrl: () => "https://tbas-redirect.test/cb",
        // The browser cannot close the window and `launchWebAuthFlow` takes no signal: the promise simply stays pending.
        launch: (url) => {
          launchedUrl = url;
          return new Promise<string>((resolve) => (answer = resolve));
        },
      },
    });
    await waiting.servers.save((await h.servers.get("docs"))!);
    const abandon = new AbortController();
    const signIn = waiting.connector.authorize("docs", { signal: abandon.signal }).catch((e: unknown) => e);
    for (let i = 0; i < 200 && launchedUrl === undefined; i++) await new Promise((r) => setTimeout(r, 5));
    expect(launchedUrl).toBeDefined();

    abandon.abort("cancelled");
    const error = (await signIn) as McpError;
    expect(error).toMatchObject({ kind: "unauthorized", code: "authorization_cancelled" });

    // The user finishes the consent screen afterwards: the callback is valid, and nothing uses it.
    answer(await flow.launch(launchedUrl!, { interactive: true }));
    await new Promise((r) => setTimeout(r, 50));
    expect(as.requests.some((r) => r.path === "/token")).toBe(false);
    expect((await stored(waiting))?.tokens).toBeUndefined();
  });

  it("a sign-in whose timeout fires during the token exchange (finishAuth) stores no token and the sign-in fails", async () => {
    const { as, h } = await world();
    const abandon = new AbortController();
    as.behave.beforeToken = async () => {
      abandon.abort(new Error("sign-in timed out")); // the deadline passes while the code exchange is in flight
      await new Promise((r) => setTimeout(r, 30));
    };
    const error = (await h.connector.authorize("docs", { signal: abandon.signal }).catch((e: unknown) => e)) as McpError;
    expect(error).toBeInstanceOf(Error);
    await new Promise((r) => setTimeout(r, 50));
    expect(as.requests.some((r) => r.path === "/token")).toBe(true); // the exchange really was in flight
    expect((await stored(h))?.tokens).toBeUndefined();
  });

  it("never opens the browser from a background call: without tokens a call is unauthorized and no consent leg runs", async () => {
    const { flow, h } = await world();
    const error = (await h.connector.listTools("docs").catch((e: unknown) => e)) as McpError;
    expect(error).toMatchObject({ kind: "unauthorized", code: "authorization_required" });
    expect(flow.launched).toEqual([]);
  });

  it("refreshes an expired access token once and retries the request", async () => {
    const { as, mcp, h } = await world();
    await h.connector.authorize("docs");
    const first = as.issued.access[0]!;
    as.expire(first);
    expect(await h.connector.callTool({ server: "docs", tool: "echo", args: {} })).toEqual({ text: "ok" });
    const refreshes = as.requests.filter((r) => r.path === "/token" && r.params.grant_type === "refresh_token");
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]!.params.refresh_token).toBe(as.issued.refresh[0]);
    expect(refreshes[0]!.params.resource).toBe(mcp.url);
    expect(as.issued.access).toHaveLength(2);
    expect(mcp.requests.at(-1)!.authorization).toBe(`Bearer ${as.issued.access[1]}`);
    expect((await stored(h))!.tokens).toMatchObject({ access_token: as.issued.access[1], issuer: as.issuer });
    await h.connector.close("docs");
  });

  it("a refresh that fails is unauthorized (one attempt, no consent leg in the background)", async () => {
    const { as, flow, h } = await world();
    await h.connector.authorize("docs");
    as.behave.failRefresh = true;
    as.expire(as.issued.access[0]!);
    const before = as.requests.filter((r) => r.path === "/token").length;
    const error = (await h.connector.callTool({ server: "docs", tool: "echo", args: {} }).catch((e: unknown) => e)) as McpError;
    expect(error).toMatchObject({ kind: "unauthorized" });
    expect(as.requests.filter((r) => r.path === "/token").length - before).toBe(1);
    expect(flow.launched).toHaveLength(1); // only the original authorization
    await h.connector.close("docs");
  });

  it("authorize() on tokens that already work keeps a background connection: a later 401 that needs consent is authorization_required and the browser never opens", async () => {
    const { as, flow, h } = await world();
    await h.connector.authorize("docs"); // the consent leg: one browser window
    expect(flow.launched).toHaveLength(1);
    await h.connector.authorize("docs"); // valid tokens: connects straight away, nothing to ask
    expect(flow.launched).toHaveLength(1);
    // the access token stops working and cannot be refreshed: the server now needs the user again
    as.behave.failRefresh = true;
    as.expire(as.issued.access[0]!);
    const error = (await h.connector.callTool({ server: "docs", tool: "echo", args: {} }).catch((e: unknown) => e)) as McpError;
    expect(error).toMatchObject({ kind: "unauthorized", code: "authorization_required" });
    expect(flow.launched).toHaveLength(1);
    await h.connector.close("docs");
  });

  it("an access token that is refused again after the refresh is unauthorized, and no second refresh is tried", async () => {
    const { as, mcp, h } = await world();
    await h.connector.authorize("docs");
    mcp.options.bearer!.accept = () => false;
    const error = (await h.connector.callTool({ server: "docs", tool: "echo", args: {} }).catch((e: unknown) => e)) as McpError;
    expect(error).toMatchObject({ kind: "unauthorized" });
    expect(as.requests.filter((r) => r.path === "/token" && r.params.grant_type === "refresh_token")).toHaveLength(1);
    await h.connector.close("docs");
  });

  it("tokens stay out of error messages", async () => {
    const { as, mcp, h } = await world();
    await h.connector.authorize("docs");
    mcp.options.bearer!.accept = () => false;
    const error = (await h.connector.callTool({ server: "docs", tool: "echo", args: {} }).catch((e: unknown) => e)) as McpError;
    const text = JSON.stringify({ m: error.message, h: error.hint, c: String(error.cause) });
    for (const t of [...as.issued.access, ...as.issued.refresh]) expect(text).not.toContain(t);
    await h.connector.close("docs");
  });

  it("tokens, the code and the verifier never reach the logger, through sign-in, refresh and failure", async () => {
    const cap = capturingLogger();
    const { as, mcp, flow, h } = await world({}, {}, cap.logger);
    await h.connector.authorize("docs");
    as.expire(as.issued.access[0]!);
    await h.connector.callTool({ server: "docs", tool: "echo", args: { secret: "ARGUMENT-SENTINEL" } });
    mcp.options.bearer!.accept = () => false;
    await h.connector.callTool({ server: "docs", tool: "echo", args: {} }).catch(() => undefined);
    const secrets = [...as.issued.access, ...as.issued.refresh, ...as.requests.map((r) => r.params.code ?? ""), ...as.requests.map((r) => r.params.code_verifier ?? ""), new URL(flow.launched[0]!).searchParams.get("state")!, "ARGUMENT-SENTINEL"].filter((s) => s.length >= 8);
    expect(secrets.length).toBeGreaterThan(4);
    const all = cap.lines.join("\n");
    for (const s of secrets) expect(all).not.toContain(s);
    await h.connector.close("docs");
  });
});

describe("an exchange error that echoes the authorization code and the PKCE verifier in flight", () => {
  it("carries neither in the error the sign-in fails with, its cause or the log", async () => {
    const cap = capturingLogger();
    const { as, h } = await world({}, { echoExchange: true }, cap.logger);
    const error = (await h.connector.authorize("docs").catch((e: unknown) => e)) as McpError;
    expect(error).toBeInstanceOf(McpError);
    const token = as.requests.find((r) => r.path === "/token")!;
    const inFlight = [token.params.code!, token.params.code_verifier!];
    expect(inFlight.every((s) => s.length >= 8)).toBe(true);
    const text = JSON.stringify({ m: error.message, h: error.hint, c: String(error.cause), cm: (error.cause as Error | undefined)?.message });
    // The echo did reach the client (otherwise this would prove nothing): the rest of its text survives.
    expect(text).toContain("rejected code=");
    const logged = cap.lines.join("\n");
    for (const s of inFlight) {
      expect(text).not.toContain(s);
      expect(logged).not.toContain(s);
    }
    await h.connector.close("docs");
  });
});

describe("what a failure means for delivery (AC-MCP-7)", () => {
  it("a call whose own tools/call POST is answered 401, again after the refresh, was rejected before processing: unauthorized, delivery no", async () => {
    const { mcp, h } = await world();
    await h.connector.authorize("docs");
    mcp.options.bearer!.accept = () => false;
    const error = (await h.connector.callTool({ server: "docs", tool: "echo", args: {} }).catch((e: unknown) => e)) as McpError;
    expect(error).toMatchObject({ kind: "unauthorized", delivery: "no" });
    expect(mcp.requests.filter((r) => r.rpc === "tools/call").length).toBeGreaterThanOrEqual(1);
    await h.connector.close("docs");
  });

  it("a sign-in that failed for an earlier request of the connection is not what a later call that times out is reported as", async () => {
    const { mcp, h } = await world();
    await h.connector.authorize("docs");
    const creds = (await h.credentials.get("docs"))!;
    delete (creds.oauth as { tokens: Record<string, unknown> }).tokens.refresh_token;
    await h.credentials.set("docs", creds);
    await h.connector.close("docs");
    // The standalone stream of the connection is answered 401 at once: the sign-in it needs is refused, before any call.
    mcp.options.intercept = (r) => (r.method === "GET" && r.path === "/mcp" ? { status: 401 } : r.rpc === "tools/call" ? { hang: true } : undefined);
    const short = harness({ webAuth: browserFlow(), requestTimeoutMs: 400 });
    await short.servers.save((await h.servers.get("docs"))!);
    await short.credentials.set("docs", (await h.credentials.get("docs"))!);
    await short.connector.connect("docs");
    await vi.waitFor(() => expect(mcp.requests.some((r) => r.method === "GET")).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 150));
    const error = (await short.connector.callTool({ server: "docs", tool: "echo", args: {} }).catch((e: unknown) => e)) as McpError;
    expect(error).toMatchObject({ kind: "connect_failed", code: "timeout", delivery: "maybe" });
    await short.connector.close("docs");
  });

  it("a 401 on the response stream after the tools/call was handed to the network says nothing about the call: delivery maybe", async () => {
    const { mcp, h } = await world();
    await h.connector.authorize("docs");
    // No refresh token: a 401 cannot be repaired in the background, so the sign-in it needs is refused (authorization_required).
    const creds = (await h.credentials.get("docs"))!;
    const tokens = (creds.oauth as { tokens: Record<string, unknown> }).tokens;
    delete tokens.refresh_token;
    await h.credentials.set("docs", creds);
    await h.connector.close("docs");
    // The call is answered by nobody. The standalone stream is answered 401, but only once the call has gone out.
    let dispatched!: () => void;
    const afterDispatch = new Promise<void>((resolve) => (dispatched = resolve));
    mcp.options.intercept = async (r) => {
      if (r.rpc === "tools/call") {
        dispatched();
        return { hang: true };
      }
      if (r.method === "GET" && r.path === "/mcp") {
        await afterDispatch;
        return { status: 401 };
      }
      return undefined;
    };
    const short = harness({ webAuth: browserFlow(), requestTimeoutMs: 400 });
    await short.servers.save((await h.servers.get("docs"))!);
    await short.credentials.set("docs", (await h.credentials.get("docs"))!);
    const error = (await short.connector.callTool({ server: "docs", tool: "echo", args: {} }).catch((e: unknown) => e)) as McpError;
    // the sign-in the stream's 401 asked for is what failed, and it landed after the request had gone out
    expect(error).toMatchObject({ kind: "unauthorized", code: "authorization_required", delivery: "maybe" });
    expect(mcp.calls.length + mcp.requests.filter((r) => r.rpc === "tools/call").length).toBeGreaterThan(0);
    await short.connector.close("docs");
  });
});

