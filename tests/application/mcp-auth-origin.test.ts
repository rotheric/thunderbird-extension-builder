// AC-HARD-3 through the setup flow (E3'): a sign-in refused for the authorization server's origin is `permission_needed` naming THAT origin; the click that allows
// it requests exactly it, in the gesture; the origin counts as in use while the server's sign-in state names it, and is given back on Disconnect, Remove and when
// nothing stored uses it.
import { afterEach, describe, expect, it } from "vitest";
import type { McpServerConfig } from "../../src/domain";
import { startMockMcp } from "../mock-mcp-server";
import { browserFlow, startMockAs } from "../mock-mcp-server/oauth";
import { world } from "./onboarding-rig";

const SERVER = "http://127.0.0.1/*";
const AUTH = "http://localhost/*";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

const toLoopback = (url: string): string => url.replace("//localhost:", "//127.0.0.1:").replace("//[::1]:", "//127.0.0.1:");

async function setup(endpointHost?: string) {
  const as = await startMockAs({ issuerHost: "localhost" });
  if (endpointHost !== undefined) as.behave.endpointHost = endpointHost;
  const mcp = await startMockMcp({ tools: [{ name: "echo", call: () => ({ text: "ok" }) }], bearer: { accept: (t) => as.accepts(t), authorizationServers: () => [as.issuer] } });
  closers.push(() => mcp.close(), () => as.close());
  const browser = browserFlow();
  const webAuth = { redirectUrl: browser.redirectUrl, launch: (url: string, o: { interactive: boolean }) => browser.launch(toLoopback(url), o) };
  const mcpFetch = ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(toLoopback(typeof input === "string" ? input : input instanceof URL ? input.href : input.url), init)) as typeof globalThis.fetch;
  const w = world();
  const background = w.startBackground({ mcpFetch, webAuth });
  const page = w.startPage();
  const config: McpServerConfig = { id: "docs", name: "Docs", url: mcp.url, auth: { kind: "oauth" }, enabledTools: [] };
  return { as, mcp, w, background, page, config };
}

describe("AC-HARD-3: the sign-in asks for the authorization server's origin", () => {
  it("a sign-in with only the server allowed is permission_needed for the authorization server, which received nothing", async () => {
    const { as, w, page, config } = await setup();
    const outcome = await page.setup.authorizeMcp(config);
    expect(outcome).toMatchObject({ status: "permission_needed", origin: AUTH, authorizationServer: true, saved: true });
    expect(outcome.message).toContain("http://localhost");
    expect(outcome.message).toContain("authorization server");
    expect(as.requests).toEqual([]);
    expect(w.origins.requests.map((r) => r.origin)).toEqual([SERVER]);
  });

  it("the follow-up click requests exactly the authorization server's origin and signs in; the origin is then in use, Disconnect gives it back and keeps the server's", async () => {
    const { w, background, page, config } = await setup();
    await page.setup.authorizeMcp(config);

    const outcome = await page.setup.authorizeMcp(config, undefined, { authorizationServer: AUTH });

    expect(outcome).toMatchObject({ status: "ok", saved: true });
    expect(w.origins.requests.map((r) => r.origin)).toEqual([SERVER, AUTH]);
    // In use: the start-up orphan sweep (which gives up every granted origin nothing uses) keeps it.
    await background.startupSweep();
    expect(w.origins.removed).toEqual([]);

    const revision = (await page.setup.mcpSnapshot("docs"))!.revision!;
    expect(await page.setup.disconnectMcp("docs", revision)).toMatchObject({ status: "removed" });
    expect(w.origins.removed).toEqual([AUTH]);
    expect(w.origins.granted.has(SERVER)).toBe(true);
  });

  it("Remove gives up the authorization server's origin with the server's", async () => {
    const { w, page, config } = await setup();
    await page.setup.authorizeMcp(config);
    await page.setup.authorizeMcp(config, undefined, { authorizationServer: AUTH });
    const revision = (await page.setup.mcpSnapshot("docs"))!.revision!;
    expect(await page.setup.removeMcp("docs", revision)).toMatchObject({ status: "removed" });
    expect([...w.origins.removed].sort()).toEqual([SERVER, AUTH].sort());
  });

  it("a save that moves the server to another origin gives up the authorization server's origin with the old server's (its sign-in state goes with them)", async () => {
    const { w, page, config } = await setup();
    await page.setup.authorizeMcp(config);
    await page.setup.authorizeMcp(config, undefined, { authorizationServer: AUTH });
    const moved = "https://moved.example.test/*";
    expect(await page.setup.saveMcp({ ...config, url: "https://moved.example.test/mcp" })).toMatchObject({ status: "saved", origin: moved });
    expect([...w.origins.removed].sort()).toEqual([SERVER, AUTH].sort());
    expect(w.origins.granted.has(moved)).toBe(true);
  });

  it.each<[string, (c: McpServerConfig) => McpServerConfig]>([
    ["the sign-in is replaced by a bearer token at the same address", (c) => ({ ...c, auth: { kind: "bearer" } })],
    ["the sign-in is replaced by no authentication at the same address", (c) => ({ ...c, auth: { kind: "none" } })],
    ["only the port changes (the same origin pattern; the sign-in state does not follow)", (c) => { const u = new URL(c.url); u.port = String(Number(u.port) === 65535 ? 65534 : Number(u.port) + 1); return { ...c, url: u.href }; }],
  ])("a save after which %s gives up the authorization server's origin and keeps the server's", async (_name, change) => {
    const { w, page, config } = await setup();
    await page.setup.authorizeMcp(config);
    await page.setup.authorizeMcp(config, undefined, { authorizationServer: AUTH });
    const secrets = change(config).auth.kind === "bearer" ? { bearer: "token" } : undefined;
    expect(await page.setup.saveMcp(change(config), secrets)).toMatchObject({ status: "saved", origin: SERVER });
    expect(w.origins.removed).toEqual([AUTH]);
    expect(w.origins.granted.has(SERVER)).toBe(true);
  });

  it("a save that keeps the sign-in (same address and authentication) keeps the authorization server's origin", async () => {
    const { w, page, config } = await setup();
    await page.setup.authorizeMcp(config);
    await page.setup.authorizeMcp(config, undefined, { authorizationServer: AUTH });
    expect(await page.setup.saveMcp({ ...config, name: "Renamed" })).toMatchObject({ status: "saved" });
    expect(w.origins.removed).toEqual([]);
  });

  it("an authorization-server origin the click was granted and that nothing stored uses is given back", async () => {
    const { w, page, config } = await setup();
    const other = "https://elsewhere.example.test/*";
    await page.setup.authorizeMcp(config); // grants the server's origin; needs AUTH
    const outcome = await page.setup.authorizeMcp(config, undefined, { authorizationServer: other });
    // Not the origin the sign-in needs: it is still refused for AUTH, and the unused grant goes back.
    expect(outcome).toMatchObject({ status: "permission_needed", origin: AUTH });
    expect(w.origins.removed).toEqual([other]);
  });

  it("registration and token endpoints on a third origin are asked for next, one origin at a time, and the first grant is kept meanwhile", async () => {
    const { as, w, page, config } = await setup("[::1]");
    const THIRD = "http://[::1]/*";
    await page.setup.authorizeMcp(config);
    const second = await page.setup.authorizeMcp(config, undefined, { authorizationServer: AUTH });
    expect(second).toMatchObject({ status: "permission_needed", origin: THIRD, authorizationServer: true });
    expect(as.requests.map((r) => r.path)).toEqual(["/.well-known/oauth-authorization-server"]); // nothing reached the third origin
    expect(w.origins.removed).toEqual([]); // AUTH is named by the stored discovery state: kept for the next click

    expect(await page.setup.authorizeMcp(config, undefined, { authorizationServer: THIRD })).toMatchObject({ status: "ok" });
    expect(w.origins.requests.map((r) => r.origin)).toEqual([SERVER, AUTH, THIRD]);
    expect(w.origins.removed).toEqual([]);
  });

  it("an authorization-server origin that is not a single-host endpoint pattern is refused before anything is requested", async () => {
    const { w, page, config } = await setup();
    expect(await page.setup.authorizeMcp(config, undefined, { authorizationServer: "<all_urls>" })).toMatchObject({ status: "invalid" });
    expect(w.origins.requests).toEqual([]);
  });
});
