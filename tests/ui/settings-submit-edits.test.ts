// @vitest-environment jsdom
// The redraw after a save draws the saved section from storage, which comes ~1.5 s after the click (the page batches redraws) plus the model read. What
// the user typed into that section AFTER the submit is newer than the save and is kept; a field still holding the submitted value shows what was stored.
import { describe, expect, it } from "vitest";
import type { McpServerModel, SettingsModel } from "../../src/application";
import { mcpServerToken, redrawSettings, type SettingsActions } from "../../src/ui/settings-view";
import { buttonByText, click, flush, setValue } from "./ui-rig";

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
  setMcpTools: async () => ({ status: "failed", message: "unused" }),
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
const server = (over: Partial<McpServerModel> = {}): McpServerModel => ({ id: "s1", name: "S", url: "https://m.test/mcp", originGranted: true, auth: { kind: "bearer" }, revision: "rev-1", shown: { name: "S", url: "https://m.test/mcp", auth: { kind: "bearer" }, credentials: 0 }, tools: [], ...over });
const settings = (generativeModel: string | undefined, mcp: McpServerModel[] = []): SettingsModel => ({
  generative: { role: "generative", options: ["openai-compatible"], ...(generativeModel === undefined ? {} : { config: { provider: "openai-compatible", model: generativeModel, baseUrl: "https://gen.test/v1", hasApiKey: true } }) },
  embedding: { role: "embedding", options: ["openai-compatible"] },
  mcp,
  indexing: { jobs: [], future: { enabled: false, folders: [], epoch: 0 }, futureLabel: "Off: new mail is not indexed.", mailGranted: true },
  onboarding: { completed: true },
  tags: { granted: true },
  watched: [],
});
const field = (root: ParentNode, name: string) => root.querySelector<HTMLInputElement>(`[name="${name}"]`)!;

describe("a save's redraw keeps the edits made after the submit", () => {
  it("model section: save, edit the same section before the redraw: the newer edits survive, the untouched submitted fields show what is stored", async () => {
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const refreshed: Array<readonly string[] | undefined> = [];
    const actions = actionsWith({ refresh: (affected) => void refreshed.push(affected) });
    redrawSettings(document, container, settings("gen-1"), actions);
    const generative = () => container.querySelector<HTMLElement>("#section-generative")!;
    setValue(generative(), "model", "gen-2");
    setValue(generative(), "apiKey", "tbas-key-SUBMITTED");
    click(buttonByText(generative(), "Save"));
    await flush();
    expect(refreshed).toEqual([["section-generative"]]);
    // Within the page's 1.5 s batch: the user goes on typing in the section that was just saved.
    setValue(generative(), "model", "gen-3");
    setValue(generative(), "baseUrl", "https://gen.test/v2");
    // The redraw: storage holds what the save stored (gen-2).
    redrawSettings(document, container, settings("gen-2"), actions, ["section-generative"]);
    expect(field(generative(), "model").value).toBe("gen-3");
    expect(field(generative(), "baseUrl").value).toBe("https://gen.test/v2");
    // Submitted and not touched since: drawn from storage (the key is stored, the field is empty again).
    expect(field(generative(), "apiKey").value).toBe("");
  });

  it("model section: save A, edit to B, Test connection before the redraw: B survives the save's redraw (a test persists nothing, so it is no submit)", async () => {
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const tested: string[] = [];
    const actions = actionsWith({ testModel: async (_role, form) => (tested.push(form.model), { status: "ok", origin: "o", message: "ok" }) });
    redrawSettings(document, container, settings("gen-1"), actions);
    const generative = () => container.querySelector<HTMLElement>("#section-generative")!;
    setValue(generative(), "model", "gen-A");
    click(buttonByText(generative(), "Save"));
    await flush();
    setValue(generative(), "model", "gen-B");
    click(buttonByText(generative(), "Test connection"));
    await flush();
    expect(tested).toEqual(["gen-B"]); // the test read the form as it is now
    // The save's redraw: storage holds A. B was never saved, so it is an edit newer than the save and stays.
    redrawSettings(document, container, settings("gen-A"), actions, ["section-generative"]);
    expect(field(generative(), "model").value).toBe("gen-B");
  });

  it("model section: nothing edited after the submit: the whole section shows what is stored", async () => {
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const actions = actionsWith();
    redrawSettings(document, container, settings("gen-1"), actions);
    const generative = () => container.querySelector<HTMLElement>("#section-generative")!;
    setValue(generative(), "model", "gen-2");
    click(buttonByText(generative(), "Save"));
    await flush();
    redrawSettings(document, container, settings("gen-9"), actions, ["section-generative"]);
    expect(field(generative(), "model").value).toBe("gen-9");
  });

  it("an edit changed back to the value it had when drawn, after another value was submitted, is kept too", async () => {
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const actions = actionsWith();
    redrawSettings(document, container, settings("gen-1"), actions);
    const generative = () => container.querySelector<HTMLElement>("#section-generative")!;
    setValue(generative(), "model", "gen-2");
    click(buttonByText(generative(), "Save"));
    await flush();
    setValue(generative(), "model", "gen-1");
    redrawSettings(document, container, settings("gen-2"), actions, ["section-generative"]);
    expect(field(generative(), "model").value).toBe("gen-1");
  });

  it("MCP server form: save, edit the same server's form before the redraw: the newer edits survive", async () => {
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const actions = actionsWith();
    redrawSettings(document, container, settings(undefined, [server()]), actions);
    const own = () => container.querySelector<HTMLElement>('[data-server="s1"]')!;
    setValue(own(), "name", "S-saved");
    setValue(own(), "bearer", "tbas-bearer-SUBMITTED");
    click(buttonByText(own(), "Save"));
    await flush();
    setValue(own(), "name", "S-newer");
    redrawSettings(document, container, settings(undefined, [server({ name: "S-saved" })]), actions, [mcpServerToken("s1")]);
    expect(field(own(), "name").value).toBe("S-newer");
    expect(field(own(), "bearer").value).toBe("");
  });
});
