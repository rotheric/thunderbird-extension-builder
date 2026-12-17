// Invariant E3 (docs/architecture.md, "Egress and consent invariants"): operations that destroy credentials, and the lifecycle
// of a server, run in the ONE context that owns the credential lock (the background). A page only makes the synchronous
// `permissions.request` and sends one trusted message (E3'); the sign-in runs in the background too. The credential store's lock is per instance, so a disconnect done in
// a page composition could be undone by a token refresh that finishes in the background afterwards.
import { afterEach, describe, expect, it, vi } from "vitest";
import { startMockMcp, type MockMcp } from "../mock-mcp-server";
import { browserFlow, startMockAs, type MockAs } from "../mock-mcp-server/oauth";
import type { Composition } from "../../src/composition";
import { world, type World } from "./onboarding-rig";

const LOCAL = "http://127.0.0.1/*";
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

const credentialKeys = (w: World): string[] => [...w.storage.data.keys()].filter((k) => k.startsWith("tbas.credentials.mcp."));

/** An MCP `fetch` that holds every request to the token endpoint, once `arm()` was called, until `release()`, and says when one is held. */
function gatedFetch() {
  let armed = false;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const held = new Promise<void>((r) => (reached = r));
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (armed && new URL(url).pathname === "/token") {
      reached();
      await gate;
    }
    return fetch(input, init);
  }) as typeof fetch;
  return { fetch: fetchFn, held, release, arm: () => (armed = true) };
}

async function connected() {
  const as: MockAs = await startMockAs();
  const mock: MockMcp = await startMockMcp({ tools: [{ name: "echo", call: () => ({ text: "ok" }) }], bearer: { accept: (t) => as.accepts(t), authorizationServers: () => [as.issuer] } });
  const second: MockMcp = await startMockMcp({ tools: [{ name: "echo", call: () => ({ text: "ok" }) }] });
  closers.push(() => mock.close(), () => second.close(), () => as.close());
  const w = world();
  w.origins.granted.add(LOCAL);
  const gate = gatedFetch();
  const webAuth = browserFlow();
  const background = w.startBackground({ webAuth, mcpFetch: gate.fetch });
  const page = w.startPage();
  const config = { id: "docs", name: "Docs", url: mock.url, auth: { kind: "oauth" as const }, enabledTools: [] };
  expect(await page.setup.saveMcp(config)).toMatchObject({ status: "saved" });
  expect(await page.setup.authorizeMcp(config)).toMatchObject({ status: "ok" });
  expect(credentialKeys(w)).toHaveLength(1);
  for (const token of as.issued.access) as.expire(token); // the next request needs a refresh
  gate.arm(); // the sign-in above ran in the background too, through the same `fetch`: only the refresh is held
  return { w, as, mock, second, gate, background, page, config };
}

describe("E3: a refresh in flight in the background cannot undo what the page asked for", () => {
  it.each(["disconnect", "remove", "move to another origin"] as const)("%s while a token refresh is in flight: no credential is stored at the end", async (action) => {
    const { w, gate, background, page, config, second } = await connected();
    const refreshing = background.mcp.test("docs").catch(() => undefined);
    await gate.held; // the background holds a refresh request at the token endpoint

    if (action === "disconnect") await page.setup.disconnectMcp("docs", (await background.mcp.revision("docs"))!);
    else if (action === "remove") await page.setup.removeMcp("docs", (await background.mcp.revision("docs"))!);
    else expect(await page.setup.saveMcp({ ...config, url: second.url, auth: { kind: "bearer" } }, { bearer: "tbas-bearer-SENTINEL" })).toMatchObject({ status: "saved" });

    gate.release();
    await refreshing;
    await new Promise((r) => setTimeout(r, 30));
    const stored = credentialKeys(w).map((k) => JSON.stringify(w.storage.data.get(k)));
    if (action === "move to another origin") {
      // only what the user typed for the new server, never the old server's OAuth tokens
      expect(stored.join()).not.toMatch(/access_token|refresh_token/);
    } else {
      expect(stored).toEqual([]);
    }
    expect(w.log.lines.join("\n")).not.toMatch(/refresh_token|access_token/);
  });

  it("the disconnect of an idle server still removes its credentials", async () => {
    const { w, page, background } = await connected();
    expect(await page.setup.disconnectMcp("docs", (await background.mcp.revision("docs"))!)).toMatchObject({ status: "removed" });
    expect(credentialKeys(w)).toEqual([]);
  });
});

describe("E3: the page asks, the background does", () => {
  it.each(["disconnect", "remove", "save"] as const)("%s runs in the background's McpService and never in the page's", async (operation) => {
    const mock: MockMcp = await startMockMcp({ tools: [{ name: "echo" }] });
    const other: MockMcp = await startMockMcp({ tools: [{ name: "echo" }] });
    closers.push(() => mock.close(), () => other.close());
    const w = world();
    w.origins.granted.add(LOCAL);
    const background = w.startBackground();
    const page = w.startPage();
    const config = { id: "crm", name: "CRM", url: mock.url, auth: { kind: "bearer" as const }, enabledTools: [] };
    expect(await page.setup.saveMcp(config, { bearer: "tbas-bearer-SENTINEL" })).toMatchObject({ status: "saved" });
    const ran = { background: vi.spyOn(background.mcp, operation), page: vi.spyOn(page.mcp, operation) };

    if (operation === "disconnect") await page.setup.disconnectMcp("crm", (await background.mcp.revision("crm"))!);
    else if (operation === "remove") await page.setup.removeMcp("crm", (await background.mcp.revision("crm"))!);
    else await page.setup.saveMcp({ ...config, url: other.url }, { bearer: "tbas-bearer-SENTINEL" }); // another origin (another port)

    expect(ran.background).toHaveBeenCalledTimes(1);
    expect(ran.page).not.toHaveBeenCalled();
  });
});

describe("E3': the message that carries the lifecycle", () => {
  const endpoint = (c: Composition, request: Record<string, unknown>, trusted = true) => c.handleSetupMessage({ type: "tbas.setup.endpoint", ...request }, trusted);

  it("only a trusted sender may disconnect, remove or save, and the payload is validated", async () => {
    const w = world();
    const c = w.startBackground();
    for (const op of ["mcp-disconnect", "mcp-remove", "mcp-save", "mcp-authorize"]) expect(await endpoint(c, { op, id: "x", config: {} }, false)).toMatchObject({ ok: false, error: "forbidden" });
    expect(await endpoint(c, { op: "mcp-disconnect", id: "" })).toMatchObject({ ok: false, error: "invalid_request" });
    expect(await endpoint(c, { op: "mcp-remove", id: 5 })).toMatchObject({ ok: false, error: "invalid_request" });
    expect(await endpoint(c, { op: "mcp-save", config: "nope" })).toMatchObject({ ok: false, error: "invalid_request" });
    expect(await endpoint(c, { op: "nonsense" })).toMatchObject({ ok: false, error: "invalid_request" });
    const bearerConfig = { id: "a", name: "A", url: "https://a.example/mcp", auth: { kind: "bearer" }, enabledTools: [] };
    w.origins.granted.add("https://a.example/*"); // what the page's click obtained: a save re-checks the grant at the write
    expect(await endpoint(c, { op: "mcp-save", config: bearerConfig, secrets: { headers: { x: 5 } } })).toMatchObject({ ok: false, error: "invalid_request" });
    // OAuth state is the background's own: a message cannot plant tokens
    expect(await endpoint(c, { op: "mcp-save", config: bearerConfig, secrets: { bearer: "tbas-bearer-SENTINEL", oauth: { tokens: { access_token: "planted" } } } })).toMatchObject({ ok: true, result: { status: "saved" } });
    expect(credentialKeys(w).map((k) => w.storage.data.get(k))).toEqual([{ bearer: "tbas-bearer-SENTINEL", identity: expect.any(String) }]); // plus the host-minted credential identity, nothing else
    expect(await endpoint(c, { op: "mcp-disconnect", id: "a" })).toEqual({ ok: false, error: "invalid_request" }); // bound to a displayed revision: none, no disconnect
    expect(await endpoint(c, { op: "mcp-disconnect", id: "a", revision: (await c.mcp.revision("a"))! })).toMatchObject({ ok: true, result: { status: "removed" } });
    // a configuration the boundary refuses is invalid_request with the reason (the page checks the form first and shows the outcome itself; see setup-boundary.test.ts)
    expect(await endpoint(c, { op: "mcp-save", config: { id: "a", name: "A", url: "not a url", auth: { kind: "none" }, enabledTools: [] } })).toMatchObject({ ok: false, error: "invalid_request", message: expect.any(String) });
    expect(credentialKeys(w)).toEqual([]);
  });
});

describe("E3': the page's own test, discovery and sign-in cannot undo a disconnect in the background", () => {
  // Before E3' the page ran these itself over its own credential store (its own lock): a 401 and refresh it started could store tokens
  // after the background's disconnect had removed them. Now the page asks, and the background runs the operation under its one lock.
  it.each(["test", "discover"] as const)("a page %s that meets a 401 and refreshes while the background disconnects: no credential remains", async (operation) => {
    const { w, gate, background, page, config } = await connected();
    const started = operation === "test" ? page.setup.saveAndTestMcp(config) : page.setup.discoverMcp(config);
    await gate.held; // the background holds the page's refresh request at the token endpoint

    expect(await background.handleSetupMessage({ type: "tbas.setup.endpoint", op: "mcp-disconnect", id: "docs", revision: (await background.mcp.revision("docs"))! }, true)).toMatchObject({ ok: true, result: { status: "removed" } });
    gate.release();
    await started.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 30));
    expect(credentialKeys(w).map((k) => JSON.stringify(w.storage.data.get(k)))).toEqual([]);
    expect(w.log.lines.join("\n")).not.toMatch(/refresh_token|access_token/);
  });
});
