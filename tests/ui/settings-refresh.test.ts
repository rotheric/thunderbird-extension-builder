// @vitest-environment jsdom
// The page is redrawn (which replaces every form and status line) only when persisted state changed.
import { describe, expect, it } from "vitest";
import type { SettingsModel } from "../../src/application";
import { createSettingsRenderer, redrawSettings, renderIndexingSection, renderMcpSection, renderModelSection, type SettingsActions } from "../../src/ui/settings-view";
import { buttonByText, click, flush, setValue } from "./ui-rig";
/** The server state the fixture forms display (xxiii): a saved selection or a Retry carrying it is bound to the form. */
const SHOWN = { name: "S", url: "https://m.test/mcp", auth: { kind: "none" as const }, credentials: 0 };

const noop = async () => {};
/** A job control the background applied. */
const applied = async () => "applied" as const;
const actionsWith = (over: Partial<SettingsActions>): SettingsActions => ({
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
  clearAll: async () => {
    throw new Error("unused");
  },
  rerunOnboarding: noop,
  loadMcpTools: async () => undefined,
  allowMail: async () => ({ granted: true, message: "ok" }),
  refresh: () => {},
  ...over,
});

describe("a failed save or discovery keeps the user's input and the error (no redraw)", () => {
  it("model save: invalid, permission_denied and failed outcomes never refresh; the typed values and the message stay; a saved one refreshes once", async () => {
    const outcomes: Array<Awaited<ReturnType<SettingsActions["saveModel"]>>> = [
      { status: "invalid", message: "Enter a model name." },
      { status: "permission_denied", origin: "https://x.test/*", message: "Access was not granted." },
      { status: "failed", message: "The background did not answer." },
      { status: "saved", origin: "https://x.test/*", message: "Saved." },
    ];
    let refreshed = 0;
    const root = renderModelSection(document, { role: "embedding", options: ["openai-compatible"] }, actionsWith({ refresh: () => void refreshed++, saveModel: async () => outcomes.shift()! }));
    document.body.append(root);
    setValue(root, "model", "my-typed-model");
    setValue(root, "baseUrl", "https://x.test/v1");
    for (const message of ["Enter a model name.", "Access was not granted.", "The background did not answer."]) {
      click(buttonByText(root, "Save"));
      await flush();
      await new Promise((r) => setTimeout(r, 30)); // longer than any redraw delay in a test is allowed to take
      expect(refreshed).toBe(0);
      expect(root.textContent).toContain(message);
      expect(root.querySelector<HTMLInputElement>('[name="model"]')!.value).toBe("my-typed-model");
      expect(root.querySelector<HTMLInputElement>('[name="baseUrl"]')!.value).toBe("https://x.test/v1");
    }
    click(buttonByText(root, "Save"));
    await flush();
    expect(refreshed).toBe(1);
    root.remove();
  });

  it("MCP save and discover: a refused or failed outcome does not refresh and keeps the form; success does", async () => {
    let refreshed = 0;
    const saves: Array<Awaited<ReturnType<SettingsActions["saveMcp"]>>> = [{ status: "invalid", message: "That address is not allowed." }, { status: "saved", origin: "o", message: "Saved." }];
    const discoveries: Array<Awaited<ReturnType<SettingsActions["discoverMcp"]>>> = [{ status: "failed", origin: "o", kind: "connect_failed", message: "Could not connect." }, { status: "ok", origin: "o", message: "ok" }];
    const root = renderMcpSection(document, [], actionsWith({ refresh: () => void refreshed++, saveMcp: async () => saves.shift()!, discoverMcp: async () => discoveries.shift()! }));
    document.body.append(root);
    setValue(root, "url", "http://typed.example.test/mcp");

    click(buttonByText(root, "Save"));
    await flush();
    expect(refreshed).toBe(0);
    expect(root.textContent).toContain("That address is not allowed.");
    expect(root.querySelector<HTMLInputElement>('[name="url"]')!.value).toBe("http://typed.example.test/mcp");

    click(buttonByText(root, "Discover tools"));
    await flush();
    expect(refreshed).toBe(0);
    expect(root.textContent).toContain("Could not connect.");
    expect(root.querySelector<HTMLInputElement>('[name="url"]')!.value).toBe("http://typed.example.test/mcp");

    click(buttonByText(root, "Save"));
    await flush();
    click(buttonByText(root, "Discover tools"));
    await flush();
    expect(refreshed).toBe(2);
    root.remove();
  });

  it("allowing mail: a denied request keeps its message and does not refresh", async () => {
    let refreshed = 0;
    const root = renderIndexingSection(document, { jobs: [], future: { enabled: false, folders: [], epoch: 0 }, futureLabel: "Off", mailGranted: false }, actionsWith({ refresh: () => void refreshed++, allowMail: async () => ({ granted: false, message: "Not allowed." }) }));
    click(buttonByText(root, "Allow reading mail"));
    await flush();
    expect(refreshed).toBe(0);
    expect(root.textContent).toContain("Not allowed.");
  });
});

// A successful save redraws the page. It must redraw only what changed: what the user typed into another section and has not saved is theirs.
const baseModel = (over: Partial<SettingsModel> = {}): SettingsModel => ({
  generative: { role: "generative", options: ["ollama", "openai-compatible", "openai", "anthropic"] },
  embedding: { role: "embedding", options: ["ollama", "openai-compatible", "openai"] },
  mcp: [],
  indexing: { jobs: [], future: { enabled: false, folders: [], epoch: 0 }, futureLabel: "Off", mailGranted: true },
  onboarding: { completed: true },
  tags: { granted: true },
  watched: [],
  ...over,
});

describe("a redraw after a successful save keeps the unsaved edits of the other sections", () => {
  function mount(model: () => SettingsModel, over: Partial<SettingsActions> = {}) {
    const container = document.createElement("div");
    document.body.append(container);
    const actions: SettingsActions = actionsWith({ refresh: (affected) => void redrawSettings(document, container, model(), actions, affected), ...over });
    redrawSettings(document, container, model(), actions);
    const section = (id: string) => container.querySelector<HTMLElement>(`#${id}`)!;
    return { container, section, redraw: (affected?: readonly string[]) => redrawSettings(document, container, model(), actions, affected) };
  }

  it("saving the generative model redraws that section only: the typed embedding fields, a typed credential and a typed MCP address survive; the saved section shows what is stored", async () => {
    const { container, section } = mount(() => baseModel());
    setValue(section("section-embedding"), "model", "typed-embedding-model");
    setValue(section("section-embedding"), "apiKey", "sk-typed-not-saved");
    setValue(section("section-mcp"), "url", "https://typed.example.test/mcp");
    setValue(section("section-generative"), "model", "gen-saved");
    setValue(section("section-generative"), "apiKey", "sk-generative-typed");

    click(buttonByText(section("section-generative"), "Save"));
    await flush();

    const embedding = section("section-embedding");
    expect(embedding.querySelector<HTMLInputElement>('[name="model"]')!.value).toBe("typed-embedding-model");
    expect(embedding.querySelector<HTMLInputElement>('[name="apiKey"]')!.value).toBe("sk-typed-not-saved");
    expect(section("section-mcp").querySelector<HTMLInputElement>('[name="url"]')!.value).toBe("https://typed.example.test/mcp");
    // The saved section was drawn from scratch: its typed key is gone (the page never keeps a saved credential in a field).
    expect(section("section-generative").querySelector<HTMLInputElement>('[name="apiKey"]')!.value).toBe("");
    container.remove();
  });

  it("an untouched field takes the stored value of the redraw; a clear (nothing affected named) keeps nothing", async () => {
    let embeddingModel = "emb-1";
    const { container, section, redraw } = mount(() => baseModel({ embedding: { role: "embedding", options: ["openai-compatible"], config: { provider: "openai-compatible", model: embeddingModel, hasApiKey: false } } }));
    expect(section("section-embedding").querySelector<HTMLInputElement>('[name="model"]')!.value).toBe("emb-1");
    embeddingModel = "emb-2"; // stored elsewhere
    setValue(section("section-generative"), "model", "typed-generative");
    redraw(["section-mcp"]);
    expect(section("section-embedding").querySelector<HTMLInputElement>('[name="model"]')!.value).toBe("emb-2"); // not edited: shows the stored value
    expect(section("section-generative").querySelector<HTMLInputElement>('[name="model"]')!.value).toBe("typed-generative"); // edited: kept
    redraw(); // everything was cleared
    expect(section("section-generative").querySelector<HTMLInputElement>('[name="model"]')!.value).toBe("");
    container.remove();
  });
});


describe("a failure after a committed save still refreshes the MCP section, and the outcome travels with the redraw", () => {
  const failedAfterSave = { status: "failed" as const, origin: "o", kind: "connect_failed", message: "Could not connect. Your changes to this server were saved.", saved: true };

  it.each([
    ["Test connection", "testMcp"],
    ["Discover tools", "discoverMcp"],
  ] as const)("%s: saved + failed refreshes once with the outcome line; failed without a save does not", async (label, action) => {
    const calls: Array<{ affected: readonly string[] | undefined; notice: unknown }> = [];
    const outcomes = [{ status: "failed" as const, origin: "o", kind: "connect_failed", message: "Could not connect." }, failedAfterSave];
    const root = renderMcpSection(document, [], actionsWith({ refresh: (affected, notice) => void calls.push({ affected, notice }), [action]: async () => outcomes.shift()! }));
    document.body.append(root);
    setValue(root, "url", "http://typed.example.test/mcp");

    click(buttonByText(root, label));
    await flush();
    expect(calls).toEqual([]); // nothing was stored: the typed form and the message stay

    click(buttonByText(root, label));
    await flush();
    expect(calls).toEqual([{ affected: ["section-mcp/"], notice: { text: failedAfterSave.message, kind: "error", section: "section-mcp" } }]);
    root.remove();
  });

  it("the redraw shows the carried outcome at the top of the section it redrew, once the section is drawn from scratch", () => {
    const model = { generative: { role: "generative", options: [] }, embedding: { role: "embedding", options: [] }, mcp: [], indexing: { jobs: [], future: { enabled: false, folders: [], epoch: 0 }, futureLabel: "Off", mailGranted: true }, onboarding: { completed: true }, tags: { granted: true }, watched: [] } as unknown as SettingsModel;
    const container = document.createElement("div");
    document.body.append(container);
    redrawSettings(document, container, model, actionsWith({}), ["section-mcp"], { text: "Could not connect. Your changes to this server were saved.", kind: "error" });
    const section = container.querySelector("#section-mcp")!;
    expect(section.querySelector(".status.error")!.textContent).toContain("were saved");
    expect(container.querySelectorAll(".status.error")).toHaveLength(1);
    container.remove();
  });
});

describe("the settings renderer: a slow read never puts an older state over a newer one", () => {
  const gated = () => {
    const releases: Array<() => void> = [];
    const loads: string[] = [];
    const load = (name: string) => async () => {
      loads.push(name);
      await new Promise<void>((resolve) => releases.push(resolve));
      return { name } as unknown as SettingsModel;
    };
    return { releases, loads, load };
  };

  it("the model of the older request arrives last: it is dropped, and the newer draw also redraws what the older one named", async () => {
    const g = gated();
    const drawn: Array<{ model: unknown; affected: readonly string[] | undefined; notice: unknown }> = [];
    let n = 0;
    const draw = createSettingsRenderer(() => g.load(`model-${++n}`)(), (model, affected, notice) => void drawn.push({ model, affected, notice }));
    const first = draw(["section-mcp"], { text: "carried", kind: "error" });
    const second = draw(["section-indexing"]);
    await flush();
    g.releases[1]!(); // the newer read answers first
    await second;
    g.releases[0]!(); // the older read answers late
    await first;
    expect(drawn).toEqual([{ model: { name: "model-2" }, affected: ["section-mcp", "section-indexing"], notice: { text: "carried", kind: "error" } }]);
  });

  it("the older request answers first: it is dropped as soon as a newer one started, and nothing is lost", async () => {
    const g = gated();
    const drawn: Array<{ model: unknown; affected: readonly string[] | undefined }> = [];
    let n = 0;
    const draw = createSettingsRenderer(() => g.load(`model-${++n}`)(), (model, affected) => void drawn.push({ model, affected }));
    const first = draw(["section-mcp"]);
    const second = draw(undefined); // everything
    await flush();
    g.releases[0]!();
    await first;
    expect(drawn).toEqual([]);
    g.releases[1]!();
    await second;
    expect(drawn).toEqual([{ model: { name: "model-2" }, affected: undefined }]);
  });

  it("a request alone draws what it asked for, and requests after it start from nothing", async () => {
    const g = gated();
    const drawn: Array<readonly string[] | undefined> = [];
    const draw = createSettingsRenderer(g.load("m"), (_m, affected) => void drawn.push(affected));
    const a = draw(["section-mcp"]);
    await flush();
    g.releases[0]!();
    await a;
    const b = draw(["section-indexing"]);
    await flush();
    g.releases[1]!();
    await b;
    expect(drawn).toEqual([["section-mcp"], ["section-indexing"]]);
  });
});

describe("a change of the embedding endpoint redraws the indexing section too (it can switch future indexing off)", () => {
  it.each([
    ["embedding", ["section-embedding", "section-indexing"]],
    ["generative", ["section-generative"]],
  ] as const)("saving or removing the %s model asks for %j", async (role, expected) => {
    const asked: Array<readonly string[] | undefined> = [];
    const root = renderModelSection(
      document,
      { role, options: ["openai-compatible"], config: { provider: "openai-compatible", model: "m", baseUrl: "https://x.test/v1", hasApiKey: false } },
      actionsWith({ refresh: (affected) => void asked.push(affected), saveModel: async () => ({ status: "saved", origin: "https://x.test/*", message: "Saved." }), removeModel: async () => ({ status: "removed", message: "Removed." }) }),
    );
    document.body.append(root);
    click(buttonByText(root, "Save"));
    await flush();
    click(buttonByText(root, "Remove"));
    await flush();
    expect(asked).toEqual([expected, expected]);
    root.remove();
  });
});
