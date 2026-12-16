// @vitest-environment jsdom
// The destructive controls of the settings page are bound to what the page displays (MCP selection authority; class xx): Remove model carries the displayed
// signature (provider, model, endpoint), Remove server and Disconnect the displayed revision (the snapshot's, then each saved selection's). A `stale` answer
// changes nothing and redraws the section from storage, with the outcome carried into the redraw. And an action's redraw names the server id the form was
// SUBMITTED under, captured when the click starts.
import { describe, expect, it } from "vitest";
import type { McpServerModel, ModelSectionModel } from "../../src/application";
import { mcpServerToken, renderMcpSection, renderModelSection, type RefreshNotice, type SettingsActions } from "../../src/ui/settings-view";
import { buttonByText, click, flush, setValue } from "./ui-rig";
/** The server state the fixture forms display (xxiii): a saved selection or a Retry carrying it is bound to the form. */
const SHOWN = { name: "S", url: "https://m.test/mcp", auth: { kind: "none" as const }, credentials: 0 };

const noop = async () => {};
/** A job control the background applied. */
const applied = async () => "applied" as const;
const actionsWith = (over: Partial<SettingsActions> = {}): SettingsActions => ({
  saveModel: async () => ({ status: "saved", origin: "o", message: "Saved." }),
  testModel: async () => ({ status: "ok", origin: "o", message: "ok" }),
  removeModel: async () => ({ status: "removed", message: "Removed." }),
  resetModelOverrides: async () => ({ status: "removed", message: "Reset." }),
  saveMcp: async () => ({ status: "saved", origin: "o", message: "Saved." }),
  testMcp: async () => ({ status: "ok", origin: "o", message: "ok" }),
  discoverMcp: async () => ({ status: "ok", origin: "o", message: "ok" }),
  authorizeMcp: async () => ({ status: "ok", origin: "o", message: "ok" }),
  setMcpTools: async () => ({ status: "saved", message: "Saved.", enabled: [], revision: "rev-next", shown: SHOWN }),
  disconnectMcp: async () => ({ status: "removed", message: "Disconnected." }),
  removeMcp: async () => ({ status: "removed", message: "Removed." }),
  pauseJob: applied,
  resumeJob: applied,
  cancelJob: applied,
  rebuildJob: applied,
  clearIndex: noop,
  removeOldIndex: async () => 0,
  clearAll: async () => ({ status: "cleared", tagsLeft: 0 }) as never,
  rerunOnboarding: noop,
  loadMcpTools: async () => undefined,
  allowMail: async () => ({ granted: true, message: "ok" }),
  refresh: () => {},
  ...over,
});
const server = (over: Partial<McpServerModel> = {}): McpServerModel => ({ id: "s1", name: "S", url: "https://m.test/mcp", originGranted: true, auth: { kind: "none" }, revision: "rev-1", shown: SHOWN, tools: [{ name: "a", enabled: false }], ...over });
const STALE = { status: "stale" as const, message: "This was changed after the page showed it." };

describe("Remove model", () => {
  const model: ModelSectionModel = { role: "generative", options: ["openai-compatible"], config: { provider: "openai-compatible", model: "gen-1", baseUrl: "https://gen.test/v1", hasApiKey: true } };

  it("carries the displayed signature; a stale answer redraws the section and says why", async () => {
    const sent: unknown[] = [];
    const refreshed: Array<{ affected: readonly string[] | undefined; notice: RefreshNotice | undefined }> = [];
    const root = renderModelSection(document, model, actionsWith({ removeModel: async (role, expected) => (sent.push([role, expected]), STALE), refresh: (affected, notice) => void refreshed.push({ affected, notice }) }));
    click(buttonByText(root, "Remove"));
    await flush();
    expect(sent).toEqual([["generative", { provider: "openai-compatible", model: "gen-1", endpoint: "https://gen.test/v1" }]]);
    expect(refreshed).toEqual([{ affected: ["section-generative"], notice: { text: STALE.message, kind: "error", section: "section-generative" } }]);
    expect(root.textContent).toContain(STALE.message);
  });
});

describe.each(["Disconnect", "Remove server"] as const)("%s", (label) => {
  const act = (over: Partial<SettingsActions>) => (label === "Disconnect" ? { disconnectMcp: over.disconnectMcp! } : { removeMcp: over.disconnectMcp! });

  it("carries the displayed revision; a stale answer redraws the server and says why", async () => {
    const sent: unknown[] = [];
    const refreshed: Array<{ affected: readonly string[] | undefined; notice: RefreshNotice | undefined }> = [];
    const root = renderMcpSection(document, [server()], actionsWith({ ...act({ disconnectMcp: async (id, revision) => (sent.push([id, revision]), STALE) }), refresh: (affected, notice) => void refreshed.push({ affected, notice }) }));
    const own = root.querySelector<HTMLElement>('[data-server="s1"]')!;
    click(buttonByText(own, label));
    await flush();
    expect(sent).toEqual([["s1", "rev-1"]]);
    expect(refreshed).toEqual([{ affected: [mcpServerToken("s1")], notice: { text: STALE.message, kind: "error", section: "section-mcp" } }]);
    expect(own.textContent).toContain(STALE.message);
  });

  it("carries the revision a saved selection returned (the page adopts it)", async () => {
    const sent: unknown[] = [];
    const root = renderMcpSection(document, [server()], actionsWith({ setMcpTools: async () => ({ status: "saved", message: "Saved.", enabled: ["a"], revision: "rev-2", shown: SHOWN }), ...act({ disconnectMcp: async (id, revision) => (sent.push([id, revision]), { status: "removed", message: "Done." }) }) }));
    const own = root.querySelector<HTMLElement>('[data-server="s1"]')!;
    const box = own.querySelector<HTMLInputElement>('input[name="tool"][value="a"]')!;
    box.checked = true;
    box.dispatchEvent(new Event("change"));
    await flush();
    click(buttonByText(own, label));
    await flush();
    expect(sent).toEqual([["s1", "rev-2"]]);
  });

  it("with no revision known nothing is sent", async () => {
    const sent: unknown[] = [];
    const unavailable = server({ toolsUnavailable: true });
    delete unavailable.revision;
    const root = renderMcpSection(document, [unavailable], actionsWith(act({ disconnectMcp: async (id, revision) => (sent.push([id, revision]), { status: "removed", message: "Done." }) })));
    const own = root.querySelector<HTMLElement>('[data-server="s1"]')!;
    click(buttonByText(own, label));
    await flush();
    expect(sent).toEqual([]);
    expect(own.textContent).toContain("could not be read, so nothing was changed");
  });
});

describe("an action's redraw names the server id the form was submitted under", () => {
  it.each(["Save", "Test connection", "Discover tools"] as const)("%s: the id is taken when the click starts, not when the answer comes", async (label) => {
    const refreshed: Array<readonly string[] | undefined> = [];
    let answer: () => void = () => {};
    const held = <T>(value: T) => new Promise<T>((resolve) => void (answer = () => resolve(value)));
    const root = renderMcpSection(document, [], actionsWith({
      saveMcp: () => held({ status: "saved", origin: "o", message: "Saved." }),
      testMcp: () => held({ status: "ok", origin: "o", message: "ok", saved: true }),
      discoverMcp: () => held({ status: "ok", origin: "o", message: "ok", saved: true }),
      refresh: (affected) => void refreshed.push(affected),
    }));
    const form = root.querySelector<HTMLElement>('[data-server=""]')!;
    setValue(form, "id", "submitted");
    setValue(form, "url", "https://m.test/mcp");
    click(buttonByText(form, label));
    setValue(form, "id", "typed-later"); // edited while the answer is on its way
    answer();
    await flush();
    expect(refreshed).toEqual([[mcpServerToken(""), mcpServerToken("submitted")]]);
  });
});
