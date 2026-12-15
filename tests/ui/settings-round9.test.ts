// @vitest-environment jsdom
// Round 9: becoming visible always reads once; an MCP change redraws THAT server only; a notice is shown in the section it came from.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsModel, JobView } from "../../src/application";
import { createIndexingPoller, createSettingsRenderer, mcpServerToken, redrawSettings, renderSettings, refreshSections, type RefreshNotice, type SettingsActions } from "../../src/ui/settings-view";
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
const server = (id: string) => ({ id, name: `Server ${id}`, url: `https://${id}.example.test/mcp`, originGranted: true, auth: { kind: "none" as const }, tools: [] });
const job = (status: JobView["status"]): JobView => ({ id: "j1", kind: "index", status, counts: { total: 10, processed: 1, embedded: 1, skipped: 0, failed: 0 } as never, createdAt: 1, updatedAt: 1 });
const model = (jobs: JobView[] = [], servers: string[] = []): SettingsModel => ({
  generative: { role: "generative", options: ["openai-compatible"] },
  embedding: { role: "embedding", options: ["openai-compatible"] },
  mcp: servers.map(server),
  indexing: { jobs, future: { enabled: false, folders: [], epoch: 0 }, futureLabel: "Off", mailGranted: true },
  onboarding: { completed: true },
  tags: { granted: true },
  watched: [],
}) as unknown as SettingsModel;

describe("becoming visible always reads once", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("a page that was idle when it was hidden reads on becoming visible (a job started elsewhere), and polling goes on because that read shows an active job", async () => {
    let jobs: JobView[] = [job("done")];
    let hidden = false;
    const loads: number[] = [];
    const container = document.createElement("div");
    document.body.append(container);
    const actions = actionsWith();
    container.append(renderSettings(document, model(jobs), actions));
    const poller = createIndexingPoller({
      load: async () => (loads.push(1), model(jobs)),
      apply: (m) => void refreshSections(document, container, m, actions, ["section-indexing"]),
      hidden: () => hidden,
      epoch: () => 0,
    });
    poller.update(model(jobs)); // nothing active
    hidden = true;
    poller.visibilityChanged();
    jobs = [job("running")]; // started in another tab meanwhile
    hidden = false;
    poller.visibilityChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect(loads.length).toBe(1);
    expect(container.querySelector("#section-indexing")!.textContent).toContain("1 of 10");
    await vi.advanceTimersByTimeAsync(2100);
    expect(loads.length).toBe(2); // the read showed an active job: polling goes on
    jobs = [job("done")];
    await vi.advanceTimersByTimeAsync(2100);
    const after = loads.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(loads.length).toBe(after); // and ends when nothing is active
    poller.stop();
  });
});

describe("an MCP change redraws that server only", () => {
  function mount(servers: string[], over: Partial<SettingsActions> = {}) {
    const container = document.createElement("div");
    document.body.append(container);
    const refreshes: Array<readonly string[] | undefined> = [];
    const actions: SettingsActions = actionsWith({ refresh: (affected) => { refreshes.push(affected); void redrawSettings(document, container, model([], servers), actions, affected); }, ...over });
    redrawSettings(document, container, model([], servers), actions);
    const forms = () => [...container.querySelectorAll<HTMLElement>("#section-mcp [data-server]")];
    const form = (id: string) => forms().find((f) => f.getAttribute("data-server") === id)!;
    return { container, form, refreshes };
  }

  it("saving server a keeps the typed edits (and the typed credential) of server b and of the new-server form; a is drawn from stored values", async () => {
    const { container, form, refreshes } = mount(["a", "b"]);
    setValue(form("a"), "url", "https://typed-a.example.test/mcp");
    setValue(form("a"), "bearer", "secret-a");
    setValue(form("b"), "url", "https://typed-b.example.test/mcp");
    setValue(form("b"), "headerValue", "secret-b");
    setValue(form(""), "url", "https://typed-new.example.test/mcp");
    click(buttonByText(form("a"), "Save"));
    await flush();
    expect(refreshes).toEqual([[mcpServerToken("a")]]);
    expect(form("a").querySelector<HTMLInputElement>('[name="url"]')!.value).toBe("https://a.example.test/mcp");
    expect(form("a").querySelector<HTMLInputElement>('[name="bearer"]')!.value).toBe("");
    expect(form("b").querySelector<HTMLInputElement>('[name="url"]')!.value).toBe("https://typed-b.example.test/mcp");
    expect(form("b").querySelector<HTMLInputElement>('[name="headerValue"]')!.value).toBe("secret-b");
    expect(form("").querySelector<HTMLInputElement>('[name="url"]')!.value).toBe("https://typed-new.example.test/mcp");
    container.remove();
  });

  it("saving the new-server form draws it empty and keeps the edits of the existing servers", async () => {
    const { container, form } = mount(["a"]);
    setValue(form("a"), "bearer", "secret-a");
    setValue(form(""), "id", "c");
    setValue(form(""), "url", "https://c.example.test/mcp");
    click(buttonByText(form(""), "Save"));
    await flush();
    expect(form("").querySelector<HTMLInputElement>('[name="url"]')!.value).toBe("");
    expect(form("a").querySelector<HTMLInputElement>('[name="bearer"]')!.value).toBe("secret-a");
    container.remove();
  });

  it("removing server a keeps what is typed in server b", async () => {
    const { container, form } = mount(["a", "b"]);
    setValue(form("b"), "bearer", "secret-b");
    click(buttonByText(form("a"), "Remove server"));
    await flush();
    expect(form("b").querySelector<HTMLInputElement>('[name="bearer"]')!.value).toBe("secret-b");
    container.remove();
  });
});

describe("a notice is shown in the section it came from", () => {
  it("an MCP outcome travels with a redraw that names the indexing section first: it is shown in the MCP section, not the indexing one", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const notice: RefreshNotice = { text: "Could not connect. Your changes to this server were saved.", kind: "error", section: "section-mcp" };
    redrawSettings(document, container, model(), actionsWith(), ["section-indexing", mcpServerToken("")], notice);
    expect(container.querySelector("#section-mcp .status.error")!.textContent).toContain("were saved");
    expect(container.querySelector("#section-indexing .status.error")).toBeNull();
    container.remove();
  });

  it("two superseded requests keep one notice each, each in its own section", async () => {
    const drawn: Array<unknown> = [];
    const draw = createSettingsRenderer(async () => model(), (_m, _a, notice) => void drawn.push(notice));
    const a: RefreshNotice = { text: "mcp outcome", kind: "error", section: "section-mcp" };
    const b: RefreshNotice = { text: "indexing outcome", kind: "error", section: "section-indexing" };
    void draw(["section-mcp"], a);
    await draw(["section-indexing"], b);
    expect(drawn).toEqual([[a, b]]);
    const container = document.createElement("div");
    document.body.append(container);
    redrawSettings(document, container, model(), actionsWith(), ["section-mcp", "section-indexing"], drawn[0] as RefreshNotice[]);
    expect(container.querySelector("#section-mcp .status.error")!.textContent).toContain("mcp outcome");
    expect(container.querySelector("#section-indexing .status.error")!.textContent).toContain("indexing outcome");
    container.remove();
  });
});
