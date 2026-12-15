// @vitest-environment jsdom
// Class (xxiii): a displayed token is never refreshed apart from the content it vouches for. The revision Disconnect and Remove server are bound to is set
// ONLY together with the configuration it was fetched with: a revision fetched later (the Retry of an unavailable tool list, a saved selection) is bound only
// when the server state it was computed from (name, address, authentication, credentials counter) is the one the form displays; otherwise the form is stale.
// Wired end to end: a page composition and a background composition over one storage, the real McpService, a mock MCP server.
import { afterEach, describe, expect, it } from "vitest";
import type { McpServerConfig } from "../../src/domain";
import { createSettingsActions } from "../../src/ui/page-actions";
import { MCP_SERVER_CHANGED_TEXT, MCP_SERVER_UNCONFIRMED_TEXT, renderMcpSection, type SettingsActions } from "../../src/ui/settings-view";
import { startMockMcp, type MockMcp } from "../mock-mcp-server";
import { world } from "../application/onboarding-rig";
import { buttonByText, click, flush } from "./ui-rig";

const LOCAL = "http://127.0.0.1/*";
const open: MockMcp[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((m) => m.close()));
});
const endpoint = (op: string, extra: Record<string, unknown>) => ({ type: "tbas.setup.endpoint", op, ...extra });
const config = (url: string, name = "S"): McpServerConfig => ({ id: "s", name, url, auth: { kind: "bearer" }, enabledTools: [] });

async function setup() {
  const w = world();
  w.origins.granted.add(LOCAL);
  const m1 = await startMockMcp({ tools: [{ name: "A" }] });
  const m2 = await startMockMcp({ tools: [{ name: "A" }, { name: "B" }] });
  open.push(m1, m2);
  const background = w.startBackground();
  const handle = async (message: unknown) => (await background.handleJobMessage(message, true)) ?? (await background.handleSetupMessage(message, true));
  expect(await handle(endpoint("mcp-save", { config: config(m1.url), secrets: { bearer: "tbas-bearer-ONE" } }))).toMatchObject({ ok: true, result: { status: "saved" } });
  expect(await handle(endpoint("mcp-discover", { config: config(m1.url) }))).toMatchObject({ ok: true, result: { status: "ok" } });
  /** While set, the page's snapshot read gets no answer (the background did not answer): the tool list is unavailable. */
  let snapshotFails = false;
  const app = w.startPage({
    send: async (message) => {
      if (snapshotFails && (message as { op?: string }).op === "mcp-snapshot") throw new Error("no answer");
      return handle(message);
    },
  });
  const credentials = () => [...w.storage.data.entries()].filter(([k]) => k.startsWith("tbas.credentials.mcp."));
  /** Another tab: the same background, a message of its own. */
  const otherTab = handle;
  return { w, m1, m2, background, app, credentials, otherTab, setSnapshotFails: (v: boolean) => void (snapshotFails = v) };
}

const mount = async (app: Parameters<typeof createSettingsActions>[0], over: Partial<SettingsActions> = {}) => {
  const model = await app.loadSettings();
  const actions = { ...createSettingsActions(app, { openOnboarding: async () => {}, refresh: () => {} }), ...over };
  const root = renderMcpSection(document, model.mcp, actions);
  document.body.replaceChildren(root);
  return { root, own: root.querySelector<HTMLElement>('[data-server="s"]')!, model };
};

describe("Retry of an unavailable tool list never binds Disconnect or Remove to a server the form does not display", () => {
  it.each(["Disconnect", "Remove server"] as const)("another tab replaces the server, this tab clicks Retry, then %s: refused as stale, nothing is deleted", async (label) => {
    const { m1, m2, background, app, credentials, otherTab, setSnapshotFails } = await setup();
    setSnapshotFails(true);
    const { own, model } = await mount(app);
    expect(model.mcp[0]).toMatchObject({ url: m1.url, toolsUnavailable: true });
    expect(model.mcp[0]!.revision).toBeUndefined();
    // Another tab replaces server s: a new address and new credentials.
    expect(await otherTab(endpoint("mcp-save", { config: config(m2.url, "S2"), secrets: { bearer: "tbas-bearer-TWO" } }))).toMatchObject({ ok: true, result: { status: "saved" } });
    expect(await otherTab(endpoint("mcp-discover", { config: config(m2.url, "S2") }))).toMatchObject({ ok: true, result: { status: "ok" } });
    const stored = credentials();
    expect(stored.length).toBeGreaterThan(0);
    setSnapshotFails(false);
    click(buttonByText(own, "Retry"));
    await flush();
    expect(own.textContent).toContain(MCP_SERVER_CHANGED_TEXT);
    expect(buttonByText(own, label).disabled).toBe(true);
    // A click that reaches the handler anyway (the button re-enabled by script, say) is refused by the page: nothing is sent.
    buttonByText(own, label).disabled = false;
    click(buttonByText(own, label));
    await flush();
    expect(credentials()).toEqual(stored);
    expect((await background.mcp.list()).map((s) => s.url)).toEqual([m2.url]);
    // The tools drawn are not selectable: a revision of the replaced server is never paired with this form.
    expect([...own.querySelectorAll<HTMLInputElement>('input[name="tool"]')].every((b) => b.disabled)).toBe(true);
  });

  it("Retry for an UNCHANGED server binds the retried revision: Disconnect works", async () => {
    const { app, credentials, setSnapshotFails } = await setup();
    setSnapshotFails(true);
    const { own } = await mount(app);
    setSnapshotFails(false);
    click(buttonByText(own, "Retry"));
    await flush();
    expect(own.textContent).toContain("Tool list loaded.");
    click(buttonByText(own, "Disconnect"));
    await flush();
    expect(credentials()).toEqual([]);
  });

  it("credentials given in another tab between this tab's counter read and the Retry: stale (the counter is part of what the form vouches for)", async () => {
    const { m1, app, credentials, otherTab, setSnapshotFails } = await setup();
    setSnapshotFails(true);
    const { own } = await mount(app);
    expect(await otherTab(endpoint("mcp-save", { config: config(m1.url), secrets: { bearer: "tbas-bearer-NEWER" } }))).toMatchObject({ ok: true, result: { status: "saved" } });
    const stored = credentials();
    setSnapshotFails(false);
    click(buttonByText(own, "Retry"));
    await flush();
    expect(own.textContent).toContain(MCP_SERVER_CHANGED_TEXT);
    buttonByText(own, "Disconnect").disabled = false;
    click(buttonByText(own, "Disconnect"));
    await flush();
    expect(credentials()).toEqual(stored);
  });

  it("a form whose displayed state could not be read says so, and binds nothing a Retry fetched", async () => {
    const { app, credentials, setSnapshotFails } = await setup();
    setSnapshotFails(true);
    const model = await app.loadSettings();
    const { shown: _unknown, ...withoutShown } = model.mcp[0]!;
    const actions = createSettingsActions(app, { openOnboarding: async () => {}, refresh: () => {} });
    const own = renderMcpSection(document, [withoutShown], actions).querySelector<HTMLElement>('[data-server="s"]')!;
    setSnapshotFails(false);
    click(buttonByText(own, "Retry"));
    await flush();
    expect(own.textContent).toContain(MCP_SERVER_UNCONFIRMED_TEXT);
    buttonByText(own, "Disconnect").disabled = false;
    click(buttonByText(own, "Disconnect"));
    await flush();
    expect(credentials().length).toBeGreaterThan(0);
  });
});

describe("a saved tool selection binds its revision only when it is of the displayed server state", () => {
  it("another tab gives the server credentials; this tab saves a selection, then clicks Disconnect: refused, the newer credentials stay", async () => {
    const { m1, app, credentials, otherTab } = await setup();
    const { own, model } = await mount(app);
    expect(model.mcp[0]!.revision).toBeDefined();
    expect(await otherTab(endpoint("mcp-save", { config: config(m1.url), secrets: { bearer: "tbas-bearer-NEWER" } }))).toMatchObject({ ok: true, result: { status: "saved" } });
    const stored = credentials();
    const box = own.querySelector<HTMLInputElement>('input[name="tool"][value="A"]')!;
    box.checked = true;
    box.dispatchEvent(new Event("change"));
    await flush();
    // The selection is stored (a delta needs only the discovery to be the displayed one) ...
    expect(own.textContent).toContain(MCP_SERVER_CHANGED_TEXT);
    // ... but its revision vouches for credentials this form never displayed.
    buttonByText(own, "Disconnect").disabled = false;
    click(buttonByText(own, "Disconnect"));
    await flush();
    expect(credentials()).toEqual(stored);
  });

  it("without another tab, the saved selection's revision is bound: Disconnect works", async () => {
    const { app, credentials } = await setup();
    const { own } = await mount(app);
    const box = own.querySelector<HTMLInputElement>('input[name="tool"][value="A"]')!;
    box.checked = true;
    box.dispatchEvent(new Event("change"));
    await flush();
    expect(own.textContent).not.toContain(MCP_SERVER_CHANGED_TEXT);
    click(buttonByText(own, "Disconnect"));
    await flush();
    expect(credentials()).toEqual([]);
  });
});
