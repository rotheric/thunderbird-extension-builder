// Invariant E1 (docs/architecture.md, "Egress and consent invariants"): every request to a configured origin is preceded by a
// host-permission check for exactly that origin, made once at the transport. With the permission gone the outcome is
// `permission_denied` and ZERO requests, for every kind of origin (generative, agent, embedding with its dimension probe, MCP with
// and without OAuth), and for work that was prepared before the permission went (a paused job that is resumed or rebuilt, a held
// client, an open MCP session). AC-PERM-2 is about the same thing from the user's side: the dependent operation fails with
// `permission_denied` and the settings page says which endpoint is off.
import { afterEach, describe, expect, it } from "vitest";
import { PermissionWatcher } from "../../src/application";
import { McpError, ModelError, type AgentEvent } from "../../src/domain";
import { startMockMcp, type MockMcp } from "../mock-mcp-server";
import { browserFlow, startMockAs, type MockAs } from "../mock-mcp-server/oauth";
import { EMB_KEY, GEN_URL, folder, settle, world, type World } from "./onboarding-rig";
import { fakeVector } from "./index-rig";

const GEN = "https://gen.example.test/*";
const EMB = "https://emb.example.test/*";
const LOCAL = "http://127.0.0.1/*";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

const embedCalls = (w: World): number => w.fetchDouble.requests.filter((r) => new URL(r.url).pathname.endsWith("/embeddings")).length;
const waitFor = async (check: () => boolean | Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 300 && !(await check()); i++) await new Promise((r) => setTimeout(r, 10));
  expect(await check()).toBe(true);
};
const embedReply = (request: { body: any }) =>
  new Response(JSON.stringify({ object: "list", data: (request.body.input as string[]).map((t, i) => ({ object: "embedding", index: i, embedding: fakeVector(t) })) }), { status: 200, headers: { "content-type": "application/json" } });
const hangUntilAborted = (_r: unknown, signal: AbortSignal | undefined) => new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));

describe("E1: the generative model and the agent", () => {
  it("a held client is refused after the origin is revoked: permission_denied, and the endpoint sees nothing more", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.origins.granted.add(GEN);
    const c = w.startBackground();
    const client = await c.models.resolve("generative");
    await client.complete({ messages: [{ role: "user", text: "hello" }] });
    expect(w.fetchDouble.count("https://gen.example.test")).toBe(1); // control: with the permission the request goes

    w.origins.granted.delete(GEN);
    const error = await client.complete({ messages: [{ role: "user", text: "hello again" }] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModelError);
    expect(error).toMatchObject({ kind: "permission_denied", provider: "openai-compatible" });
    expect(w.fetchDouble.count("https://gen.example.test")).toBe(1);
  });

  it("a streamed request is refused the same way", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    const c = w.startBackground(); // nothing granted at all
    const client = await c.models.resolve("generative");
    const error = await (async () => {
      for await (const _event of client.stream({ messages: [{ role: "user", text: "hello" }] })) void _event;
    })().catch((e: unknown) => e);
    expect(error).toMatchObject({ name: "ModelError", kind: "permission_denied" });
    expect(w.fetchDouble.requests).toEqual([]);
  });

  it("an agent run ends in an error event with the permission_denied kind, and nothing was sent", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    const c = w.startBackground();
    const runtime = await c.models.agentRuntime();
    const events: AgentEvent[] = [];
    for await (const event of runtime.run({ prompt: "find my mail", tools: [] }).events) events.push(event);
    expect(events.at(-1)).toMatchObject({ type: "error", failure: { kind: "permission_denied", provider: "openai-compatible" } });
    expect(w.fetchDouble.requests).toEqual([]);
  });

  it("the connection test of an endpoint whose permission was withdrawn after the request reports a denial, not a network error", async () => {
    const w = world();
    const page = w.startPage();
    w.origins.allow = true;
    // The request is granted, then the permission is taken away before the probe is sent (a race the per-request check closes).
    const request = w.origins.request.bind(w.origins);
    w.origins.request = async (origin: string) => {
      const granted = await request(origin);
      w.origins.granted.delete(origin);
      return granted;
    };
    const outcome = await page.setup.testModel("generative", { provider: "openai-compatible", baseUrl: GEN_URL, model: "gen-1" });
    expect(outcome).toMatchObject({ status: "permission_denied", origin: GEN });
    expect(w.fetchDouble.requests).toEqual([]);
  });
});

describe("E1: the embedding endpoint, its dimension probe and the jobs that use it", () => {
  it("the dimension probe is a request like any other: without the permission no probe is sent and the start says permission_denied", async () => {
    const w = world();
    const { dimensions: _dimensions, ...embedding } = w.defaultEmbedding;
    w.configure(w.defaultGenerative, embedding);
    w.mailPermissions.grantRead();
    const c = w.startBackground();
    const start = await c.indexing.start({ scope: { folders: [folder("acct", "/Inbox")] } }, c.guarded.interactive());
    expect(start).toEqual({ status: "permission_denied", what: "embedding" });
    expect(w.fetchDouble.requests).toEqual([]);

    w.origins.granted.add(EMB); // control: granted, the probe goes first and the job starts
    const again = await c.indexing.start({ scope: { folders: [folder("acct", "/Inbox")] } }, c.guarded.interactive());
    expect(again.status).toBe("started");
    await settle(c);
    expect((w.fetchDouble.requests[0]!.body as { input: string[] }).input).toEqual(["dimension probe"]);
  });

  it.each(["resume", "rebuild"] as const)("pause, revoke, %s: the prepared job fails with permission_denied and the endpoint sees no further request", async (action) => {
    const w = world({ fetchRoutes: { "https://emb.example.test": [embedReply, hangUntilAborted] } });
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.mailPermissions.grantRead();
    w.origins.granted.add(EMB);
    const c = w.startBackground({ indexBatchSize: 2 });
    const start = await c.indexing.start({ scope: { folders: [folder("acct", "/Inbox")] } }, c.guarded.interactive());
    if (start.status !== "started") throw new Error(`expected a started job, got ${start.status}`);
    const id = start.job.id;
    await waitFor(() => embedCalls(w) >= 2); // the first batch was embedded, the second is in flight
    await c.jobs.pause(id);
    await c.jobs.idle();
    expect((await c.jobs.get(id))?.status).toBe("paused");
    const sent = w.fetchDouble.requests.length;

    // The permission goes while the job is paused. No `onRemoved` reached this page (it was suspended): only the transport's check is left.
    w.origins.granted.delete(EMB);
    expect(await c.jobs[action](id)).toBeDefined();
    await settle(c);
    expect(await c.jobs.get(id)).toMatchObject({ status: "failed", failure: { kind: "permission_denied" } });
    expect(w.fetchDouble.requests.length).toBe(sent);
  });

  it("a held provider's embed call is refused after the origin is revoked", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.origins.granted.add(EMB);
    const c = w.startBackground();
    const client = await c.models.resolve("embedding");
    await client.embed({ input: ["one"] });
    const before = w.fetchDouble.requests.length;
    w.origins.granted.delete(EMB);
    expect(await client.embed({ input: ["two"] }).catch((e: unknown) => e)).toMatchObject({ kind: "permission_denied" });
    expect(w.fetchDouble.requests.length).toBe(before);
    expect(JSON.stringify(w.log.lines)).not.toContain(EMB_KEY);
  });
});

describe("E1: MCP servers, with and without OAuth", () => {
  const fail = async (p: Promise<unknown>): Promise<McpError> => {
    const e = await p.then(() => undefined, (x: unknown) => x);
    expect(e).toBeInstanceOf(McpError);
    return e as McpError;
  };

  it("an open session is refused after the origin is revoked: permission_denied, and the server sees no request, not even the session end", async () => {
    const mock: MockMcp = await startMockMcp({ tools: [{ name: "echo", call: () => ({ text: "ok" }) }] });
    closers.push(() => mock.close());
    const w = world();
    w.origins.granted.add(LOCAL);
    const c = w.startBackground();
    await c.mcp.save({ id: "crm", name: "CRM", url: mock.url, auth: { kind: "none" }, enabledTools: [] });
    await c.mcp.test("crm"); // control: with the permission it connects and lists
    const before = mock.requests.length;
    expect(before).toBeGreaterThan(0);

    w.origins.granted.delete(LOCAL);
    const error = await fail(c.mcp.test("crm"));
    expect(error).toMatchObject({ kind: "connect_failed", code: "permission_denied", delivery: "no" });
    await c.mcp.closeSessions(["crm"]);
    expect(mock.requests.length).toBe(before);
  });

  it("an OAuth server: with the origin revoked nothing reaches the MCP server or the authorization server, and no token is refreshed", async () => {
    const as: MockAs = await startMockAs();
    const mock: MockMcp = await startMockMcp({ tools: [{ name: "echo", call: () => ({ text: "ok" }) }], bearer: { accept: (t) => as.accepts(t), authorizationServers: () => [as.issuer] } });
    closers.push(() => mock.close(), () => as.close());
    const w = world();
    const webAuth = browserFlow();
    w.origins.granted.add(LOCAL);
    const c = w.startBackground({ webAuth });
    const page = w.startPage();
    const config = { id: "docs", name: "Docs", url: mock.url, auth: { kind: "oauth" as const }, enabledTools: [] };
    expect(await page.setup.saveMcp(config)).toMatchObject({ status: "saved" });
    expect(await page.setup.authorizeMcp(config)).toMatchObject({ status: "ok" });
    expect(as.issued.refresh.length).toBeGreaterThan(0);
    for (const token of as.issued.access) as.expire(token); // the next request needs a refresh

    w.origins.granted.delete(LOCAL);
    const mcpBefore = mock.requests.length;
    const asBefore = as.requests.length;
    const error = await fail(c.mcp.test("docs"));
    expect(error).toMatchObject({ code: "permission_denied" });
    expect(mock.requests.length).toBe(mcpBefore);
    expect(as.requests.length).toBe(asBefore);
    expect(as.requests.filter((r) => r.path === "/token" && r.params.grant_type === "refresh_token")).toHaveLength(0);
  });

  it("the setup page reports that access is needed again (not a denial, not a failure) when the origin went between the request and the save", async () => {
    const mock: MockMcp = await startMockMcp({ tools: [{ name: "echo" }] });
    closers.push(() => mock.close());
    const w = world();
    const page = w.startPage();
    const request = w.origins.request.bind(w.origins);
    w.origins.request = async (origin: string) => {
      const granted = await request(origin);
      w.origins.granted.delete(origin);
      return granted;
    };
    const outcome = await page.setup.saveAndTestMcp({ id: "crm", name: "CRM", url: mock.url, auth: { kind: "none" }, enabledTools: [] });
    expect(outcome).toMatchObject({ status: "permission_needed", origin: LOCAL }); // the save re-checks the grant under the lock: nothing stored, nothing contacted
    expect(mock.requests).toEqual([]);
  });
});

describe("AC-PERM-2: what the removal of a model or MCP origin does, and what the settings page says", () => {
  it("the settings page labels the generative, embedding and MCP endpoints disabled from the live permission state", async () => {
    const mock: MockMcp = await startMockMcp({ tools: [{ name: "echo" }] });
    closers.push(() => mock.close());
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.origins.granted.add(GEN).add(EMB).add(LOCAL);
    const page = w.startPage();
    await w.startBackground().mcp.save({ id: "crm", name: "CRM", url: mock.url, auth: { kind: "none" }, enabledTools: [] });
    let model = await page.loadSettings();
    expect([model.generative.disabled, model.embedding.disabled, model.mcp[0]!.disabled]).toEqual([undefined, undefined, undefined]);

    w.origins.granted.clear();
    model = await page.loadSettings();
    expect(model.generative.disabled).toMatch(/Disabled: access to https:\/\/gen\.example\.test\/\* is not allowed/);
    expect(model.embedding.disabled).toMatch(/Disabled: access to https:\/\/emb\.example\.test\/\* is not allowed/);
    expect(model.mcp[0]!.disabled).toMatch(/Disabled: access to http:\/\/127\.0\.0\.1\/\* is not allowed/);
  });

  const watcher = (calls: string[], origins: { embedding?: string; generative?: string; mcp?: Array<{ id: string; origin: string }> }) =>
    new PermissionWatcher({
      store: { future: async () => ({ enabled: true, folders: [], epoch: 0 }), disableFuture: async (reason: string) => (calls.push(`disableFuture ${reason}`), true) } as never,
      jobs: { failRunning: async (failure: { kind: string }) => (calls.push(`failRunning ${failure.kind}`), 1) },
      embeddingOrigin: async () => origins.embedding,
      generativeOrigin: async () => origins.generative,
      mcpServers: async () => origins.mcp ?? [],
      closeMcp: async (id) => void calls.push(`closeMcp ${id}`),
      clock: { now: () => 1 },
    });

  it("an MCP origin removed closes that server's sessions and leaves the other servers, the jobs and future indexing alone", async () => {
    const calls: string[] = [];
    const outcome = await watcher(calls, { embedding: EMB, generative: GEN, mcp: [{ id: "a", origin: "https://a.example.test/*" }, { id: "b", origin: "https://b.example.test/*" }] }).handleRemoved({ permissions: [], origins: ["https://a.example.test/*"] });
    expect(calls).toEqual(["closeMcp a"]);
    expect(outcome).toMatchObject({ mcpClosed: ["a"], stoppedJobs: 0, futureDisabled: false, generativeOriginRemoved: false, embeddingOriginRemoved: false });
  });

  it("the generative origin removed is reported and stops no job", async () => {
    const calls: string[] = [];
    const outcome = await watcher(calls, { embedding: EMB, generative: GEN }).handleRemoved({ permissions: [], origins: [GEN] });
    expect(calls).toEqual([]);
    expect(outcome).toMatchObject({ generativeOriginRemoved: true, stoppedJobs: 0, futureDisabled: false });
  });

  it("the embedding origin removed fails the running jobs and switches future indexing off, and a covering pattern counts", async () => {
    const calls: string[] = [];
    const outcome = await watcher(calls, { embedding: EMB, generative: GEN, mcp: [{ id: "a", origin: "https://a.example.test/*" }] }).handleRemoved({ permissions: [], origins: ["https://*/*"] });
    expect(calls).toEqual(["closeMcp a", "disableFuture endpoint_permission_removed", "failRunning permission_denied"]);
    expect(outcome).toMatchObject({ embeddingOriginRemoved: true, generativeOriginRemoved: true, mcpClosed: ["a"], stoppedJobs: 1, futureDisabled: true });
  });

  it("through the composition: an onRemoved for the MCP origin closes the session (a later connection initializes again) and fails no job", async () => {
    const mock: MockMcp = await startMockMcp({ tools: [{ name: "echo" }] });
    closers.push(() => mock.close());
    const w = world();
    w.origins.granted.add(LOCAL);
    const c = w.startBackground();
    await c.mcp.save({ id: "crm", name: "CRM", url: mock.url, auth: { kind: "none" }, enabledTools: [] });
    const initializes = () => mock.requests.filter((r) => r.rpc === "initialize").length;
    await c.mcp.test("crm");
    await c.mcp.test("crm");
    expect(initializes()).toBe(1); // control: the session is kept between uses

    w.origins.granted.delete(LOCAL);
    w.events.removed({ origins: [LOCAL] });
    await waitFor(() => w.log.lines.some((l) => l.includes('"mcpClosed":1')));
    w.origins.granted.add(LOCAL); // the user allows the endpoint again
    await c.mcp.test("crm");
    expect(initializes()).toBe(2);
  });
});
