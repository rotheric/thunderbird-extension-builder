// @vitest-environment jsdom
// AC-HARD-3 on the settings page (E3'): a sign-in that needs the authorization server's origin says which origin and why, and offers a button that names it.
// Its click requests exactly that origin, inside the click's gesture, before anything awaits, and then sends the sign-in.
import { describe, expect, it } from "vitest";
import { MCP_AUTHORIZATION_CHANGED_TEXT } from "../../src/ui/settings-mcp";
import { redrawSettings } from "../../src/ui/settings-view";
import { world } from "../application/onboarding-rig";
import { buttonByText, click, createSettingsActions, flush, setValue, trackGesture } from "./ui-rig";

const MCP = "https://mcp.example.test";
const AUTH = "https://auth.example.test";

/** An MCP server that wants OAuth from an authorization server on another origin; that origin never answers (nothing past the refusal is under test). */
function fakeNetwork() {
  const authHits: string[] = [];
  const fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.origin === MCP) {
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return new Response(JSON.stringify({ resource: `${MCP}/mcp`, authorization_servers: [AUTH] }), { status: 200, headers: { "content-type": "application/json" } });
      if (url.pathname === "/mcp") return new Response("", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${MCP}/.well-known/oauth-protected-resource/mcp"` } });
      return new Response("", { status: 404 });
    }
    authHits.push(url.href);
    throw new TypeError("fetch failed");
  }) as typeof globalThis.fetch;
  return { fetch, authHits };
}

describe("AC-HARD-3: the settings page names the authorization server's origin and requests it in the click", () => {
  it("Sign in → the message and the button name the origin; the button's click requests exactly it in the gesture, and the unused grant goes back", async () => {
    const net = fakeNetwork();
    const w = world();
    trackGesture(document, w);
    w.startBackground({ mcpFetch: net.fetch, webAuth: { redirectUrl: () => "https://tbas.test/redirect", launch: async () => Promise.reject(new Error("no browser in this test")) } });
    const app = w.startPage();
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    let redraws = 0;
    const actions = createSettingsActions(app, {
      openOnboarding: async () => {},
      refresh: (affected, notice) => void app.loadSettings().then((model) => (redrawSettings(document, container, model, actions, affected, notice), redraws++)),
    });
    expect(await app.setup.saveMcp({ id: "docs", name: "Docs", url: `${MCP}/mcp`, auth: { kind: "oauth" }, enabledTools: [] })).toMatchObject({ status: "saved" });
    w.origins.requests.length = 0;
    redrawSettings(document, container, await app.loadSettings(), actions);

    click(buttonByText(container.querySelector<HTMLElement>('[data-server="docs"]')!, "Sign in"));
    await flush(40);

    expect(w.origins.requests).toEqual([{ origin: `${MCP}/*`, inGesture: true }]);
    expect(net.authHits).toEqual([]);
    expect(redraws).toBe(1); // the save committed: the server is drawn from storage
    const server = container.querySelector<HTMLElement>('[data-server="docs"]')!;
    expect(container.querySelector("#section-mcp")!.textContent).toContain(`authorization server ${AUTH}`);
    const allow = buttonByText(server, `Allow ${AUTH} and sign in`);

    click(allow);
    // Requested synchronously in the click, before any await, and only that origin.
    expect(w.origins.requests).toEqual([{ origin: `${MCP}/*`, inGesture: true }, { origin: `${AUTH}/*`, inGesture: true }]);
    await flush(40);

    expect(net.authHits.length).toBeGreaterThan(0); // allowed now: the sign-in went to it (and failed at the network)
    expect(w.origins.removed).toEqual([`${AUTH}/*`]); // nothing stored uses it after that failure, so the grant was given back
  });
});

describe("the Allow prompt belongs to the configuration its sign-in was made for", () => {
  /** The server after a Sign in whose authorization server's origin is not allowed: the Allow prompt is drawn. */
  async function promptShown() {
    const w = world();
    w.startBackground({ mcpFetch: fakeNetwork().fetch, webAuth: { redirectUrl: () => "https://tbas.test/redirect", launch: async () => Promise.reject(new Error("no browser in this test")) } });
    const app = w.startPage();
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const actions = createSettingsActions(app, { openOnboarding: async () => {}, refresh: (affected, notice) => void app.loadSettings().then((model) => redrawSettings(document, container, model, actions, affected, notice)) });
    await app.setup.saveMcp({ id: "docs", name: "Docs", url: `${MCP}/mcp`, auth: { kind: "oauth" }, enabledTools: [] });
    redrawSettings(document, container, await app.loadSettings(), actions);
    const server = () => container.querySelector<HTMLElement>('[data-server="docs"]');
    click(buttonByText(server()!, "Sign in"));
    await flush(40);
    expect(server()!.querySelector(".mcp-authorization")).not.toBeNull();
    const redraw = async () => redrawSettings(document, container, await app.loadSettings(), actions);
    return { w, app, server, redraw };
  }

  it("a redraw of the same configuration keeps it", async () => {
    const { server, redraw } = await promptShown();
    await redraw();
    expect(buttonByText(server()!, `Allow ${AUTH} and sign in`)).toBeDefined();
  });

  it("a Save of a changed configuration discards it, also once the configuration is saved back", async () => {
    const { app, server, redraw } = await promptShown();
    setValue(server()!, "scope", "other-scope");
    click(buttonByText(server()!, "Save"));
    await flush(40);
    expect(server()!.querySelector(".mcp-authorization")).toBeNull();
    await app.setup.saveMcp({ id: "docs", name: "Docs", url: `${MCP}/mcp`, auth: { kind: "oauth" }, enabledTools: [] });
    await redraw();
    expect(server()!.querySelector(".mcp-authorization")).toBeNull();
  });

  it.each(["Disconnect", "Remove server"] as const)("%s discards it, also once the same configuration is saved again", async (label) => {
    const { app, server, redraw } = await promptShown();
    click(buttonByText(server()!, label));
    await flush(40);
    expect(server()?.querySelector(".mcp-authorization") ?? null).toBeNull();
    await app.setup.saveMcp({ id: "docs", name: "Docs", url: `${MCP}/mcp`, auth: { kind: "oauth" }, enabledTools: [] });
    await redraw();
    expect(server()!.querySelector(".mcp-authorization")).toBeNull();
  });

  it.each([
    ["the address", "url", "https://other.example.test/mcp"],
    ["the id", "id", "elsewhere"],
    ["the scope", "scope", "other-scope"],
  ] as const)("Allow after an unsaved change of %s refuses: no origin is requested, nothing is saved, and the prompt goes away", async (_label, name, edited) => {
    const { w, app, server } = await promptShown();
    w.origins.requests.length = 0;
    setValue(server()!, name, edited);
    click(buttonByText(server()!, `Allow ${AUTH} and sign in`));
    await flush(40);
    expect(w.origins.requests).toEqual([]);
    expect((await app.loadSettings()).mcp.map((s) => [s.id, s.url, s.auth])).toEqual([["docs", `${MCP}/mcp`, { kind: "oauth" }]]);
    expect(server()!.querySelector(".mcp-authorization")).toBeNull();
    expect(server()!.textContent).toContain(MCP_AUTHORIZATION_CHANGED_TEXT);
    expect((server()!.querySelector<HTMLInputElement>(`[name="${name}"]`))!.value).toBe(edited); // the edit is kept
  });
});
