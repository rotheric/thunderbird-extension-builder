// @vitest-environment jsdom
import { describe, expect, it, afterEach, beforeEach, vi } from "vitest";
import { type ReviewModel, type SettingsModel, mcpFromForm, type JobView, type McpForm, type McpServerModel } from "../../src/application";
import { renderReview } from "../../src/ui/onboarding-view";
import { renderMcpSection, renderSettings, type SettingsActions, createIndexingPoller, redrawSettings } from "../../src/ui/settings-view";
import { flush, buttonByText, click, setValue } from "./ui-rig";
import { type PageComposition } from "../../src/composition";
import { createSettingsActions } from "../../src/ui/page-actions";

describe("Tool selection revisions", () => {
  // (xvii, xviii) The settings page carries the server revision it displays with every tool selection and, when the background says the server is another by now,
  // puts the checkbox back, says so and redraws the MCP section; it shows the whole address requests go to, never a credential; the wizard's review lists the destination.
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
    clearAll: async () => {
      throw new Error("unused");
    },
    rerunOnboarding: noop,
    loadMcpTools: async () => undefined,
    allowMail: async () => ({ granted: true, message: "ok" }),
    refresh: () => {},
    ...over,
  });
  const server = { id: "s1", name: "S", url: "https://m.test/mcp?token=SECRETSECRETSECRETSECRET", origin: "https://m.test/*", address: "https://m.test/mcp?token=[redacted]", revision: "rev-1", originGranted: true, auth: { kind: "none" as const }, tools: [{ name: "a", enabled: false }] };

  describe("an MCP tool selection carries the revision it was made for", () => {
    it("sends the displayed revision; a stale answer puts the checkbox back, says why and redraws the MCP section", async () => {
      const calls: Array<{ enable: readonly string[]; disable: readonly string[]; revision: string | undefined }> = [];
      const refreshed: Array<readonly string[] | undefined> = [];
      const root = renderMcpSection(document, [server], actionsWith({
        setMcpTools: async (_id, change, revision) => {
          calls.push({ ...change, revision });
          return { status: "stale", message: "This server changed after its tools were shown." };
        },
        refresh: (affected) => void refreshed.push(affected),
      }));
      const box = root.querySelector<HTMLInputElement>('input[name="tool"][value="a"]')!;
      box.checked = true;
      box.dispatchEvent(new Event("change", { bubbles: true }));
      await flush();
      expect(calls).toEqual([{ enable: ["a"], disable: [], revision: "rev-1" }]);
      expect(box.checked).toBe(false); // nothing was stored
      expect(root.textContent).toContain("This server changed after its tools were shown.");
      expect(refreshed.length).toBe(1);
    });

    it("shows the address with credential-like query values redacted, never the stored one", () => {
      const root = renderMcpSection(document, [server], actionsWith());
      expect(root.textContent).toContain("Calls go to https://m.test/mcp?token=[redacted].");
      expect(root.textContent).not.toContain("Calls go to https://m.test/*");
    });
  });

  describe("the model sections say where requests go, with port and path", () => {
    it("shows the whole address, not the host-permission pattern", () => {
      const model: SettingsModel = {
        generative: { role: "generative", options: ["openai-compatible"] },
        embedding: { role: "embedding", options: ["openai-compatible"], config: { provider: "openai-compatible", model: "m", baseUrl: "https://e.test:8443/v1", hasApiKey: false }, origin: "https://e.test/*", address: "https://e.test:8443/v1", originGranted: true },
        mcp: [],
        indexing: { jobs: [], future: { enabled: false, folders: [], epoch: 0 }, futureLabel: "Off", mailGranted: true },
        onboarding: { completed: true },
        tags: { granted: true },
        watched: [],
      };
      expect(renderSettings(document, model, actionsWith()).textContent).toContain("Requests go to https://e.test:8443/v1.");
    });
  });

  describe("the review step lists the embedding destination", () => {
    it("renders every destination line", () => {
      const review = {
        scope: [],
        initial: { kind: "all", text: "Index all." },
        future: { enabled: false, text: "No." },
        embedding: { configured: true, local: false, destinationLines: ["Provider: OpenAI (openai)", 'Model: "m"', "Server: https://e.test:8443", "Path: /v1", "Query: none"] },
        emailLeavesComputer: true,
        egress: "sent",
        problems: [],
      } as unknown as ReviewModel;
      const root = renderReview(document, review);
      expect([...root.querySelectorAll("#review-destination li")].map((li) => li.textContent)).toEqual(review.embedding.destinationLines);
    });
  });
});

describe("Tool selection recovery", () => {
  // The settings page under MCP selection authority (no revision: no selection; the server form carries no selection), the auto-saved tool checkboxes are never a
  // restored draft, the poller keeps its active state through a transient job-status failure, and the job controls carry the status the page displayed (class xx).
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
  const server = (over: Partial<McpServerModel> = {}): McpServerModel => ({ id: "s1", name: "S", url: "https://m.test/mcp", originGranted: true, auth: { kind: "none" }, revision: "rev-1", shown: SHOWN, tools: [{ name: "a", enabled: false }, { name: "b", enabled: true }], ...over });
  const model = (mcp: McpServerModel[], jobs: JobView[] = [], extra: Partial<SettingsModel["indexing"]> = {}): SettingsModel => ({
    generative: { role: "generative", options: ["openai-compatible"] },
    embedding: { role: "embedding", options: ["openai-compatible"] },
    mcp,
    indexing: { jobs, future: { enabled: false, folders: [], epoch: 0 }, futureLabel: "Off: new mail is not indexed.", mailGranted: true, ...extra },
    onboarding: { completed: true },
    tags: { granted: true },
    watched: [],
  });
  const box = (root: ParentNode, name: string) => root.querySelector<HTMLInputElement>(`input[name="tool"][value="${name}"]`)!;
  const toggle = (el: HTMLInputElement) => {
    el.checked = !el.checked;
    el.dispatchEvent(new Event("change"));
  };

  describe("no revision, no selection", () => {
    it("a server whose snapshot could not be read: the checkboxes are disabled, the page says the list is unavailable with a retry, and a change sends nothing", async () => {
      const calls: unknown[][] = [];
      const refreshed: Array<readonly string[] | undefined> = [];
      const unavailable = server({ toolsUnavailable: true });
      delete unavailable.revision;
      const root = renderMcpSection(document, [unavailable], actionsWith({ setMcpTools: async (...args) => (calls.push(args), { status: "saved", message: "Saved.", enabled: [], revision: "rev-next", shown: SHOWN }), refresh: (affected) => void refreshed.push(affected) }));
      const own = root.querySelector('[data-server="s1"]')!;
      expect([box(own, "a").disabled, box(own, "b").disabled]).toEqual([true, true]);
      expect(own.textContent).toContain("Tool list unavailable; retry.");
      toggle(box(own, "a"));
      await flush();
      expect(calls).toEqual([]);
      expect(box(own, "a").checked).toBe(false); // put back: nothing was chosen
      click(buttonByText(own, "Retry"));
      expect(refreshed).toEqual([]); // the Retry does not redraw the server (see the next test)
    });

    it("Retry reads only the tool list: an unsaved edit in the server's form survives, and the tools become selectable with the new revision", async () => {
      const refreshed: Array<readonly string[] | undefined> = [];
      const loads: string[] = [];
      const calls: unknown[][] = [];
      const unavailable = server({ toolsUnavailable: true, tools: [] });
      delete unavailable.revision;
      const root = renderMcpSection(document, [unavailable], actionsWith({
        refresh: (affected) => void refreshed.push(affected),
        loadMcpTools: async (id) => (loads.push(id), { revision: "rev-9", shown: SHOWN, tools: [{ name: "a", enabled: false }, { name: "b", enabled: true }] }),
        setMcpTools: async (...args) => (calls.push(args), { status: "saved", message: "Saved.", enabled: ["b", "a"], revision: "rev-10", shown: SHOWN }),
      }));
      const own = root.querySelector<HTMLElement>('[data-server="s1"]')!;
      setValue(own, "name", "Typed, not saved");
      setValue(own, "url", "https://typed.test/mcp");
      setValue(own, "bearer", "secret-typed");
      const nameField = own.querySelector<HTMLInputElement>('[name="name"]')!;
      click(buttonByText(own, "Retry"));
      await flush();
      expect(loads).toEqual(["s1"]);
      expect(refreshed).toEqual([]);
      expect(own.querySelector('[name="name"]')).toBe(nameField); // the very same node: the form was not drawn again
      expect([nameField.value, own.querySelector<HTMLInputElement>('[name="url"]')!.value, own.querySelector<HTMLInputElement>('[name="bearer"]')!.value]).toEqual(["Typed, not saved", "https://typed.test/mcp", "secret-typed"]);
      expect(own.textContent).not.toContain("Tool list unavailable");
      expect([box(own, "a").disabled, box(own, "b").disabled, box(own, "b").checked]).toEqual([false, false, true]);
      toggle(box(own, "a"));
      await flush();
      expect(calls).toEqual([["s1", { enable: ["a"], disable: [] }, "rev-9"]]); // a per-tool delta, on the revision of the ONE snapshot the Retry read
    });

    it("Retry that still finds no snapshot keeps the list unavailable and disabled, with no revision", async () => {
      const unavailable = server({ toolsUnavailable: true, tools: [{ name: "a", enabled: false }] });
      delete unavailable.revision;
      const calls: unknown[][] = [];
      const root = renderMcpSection(document, [unavailable], actionsWith({ loadMcpTools: async () => Promise.reject(new Error("no answer")), setMcpTools: async (...args) => (calls.push(args), { status: "saved", message: "Saved.", enabled: [], revision: "rev-next", shown: SHOWN }) }));
      const own = root.querySelector('[data-server="s1"]')!;
      click(buttonByText(own, "Retry"));
      await flush();
      expect(own.textContent).toContain("Tool list unavailable; retry.");
      toggle(box(own, "a"));
      await flush();
      expect(calls).toEqual([]);
    });

    it("with a revision the selection carries it", async () => {
      const calls: unknown[][] = [];
      const root = renderMcpSection(document, [server()], actionsWith({ setMcpTools: async (...args) => (calls.push(args), { status: "saved", message: "Saved.", enabled: [], revision: "rev-next", shown: SHOWN }) }));
      toggle(box(root, "a"));
      await flush();
      expect(calls).toEqual([["s1", { enable: ["a"], disable: [] }, "rev-1"]]);
    });
  });

  describe("the server form carries no tool selection", () => {
    it.each(["Save", "Test connection", "Discover tools"])("%s sends the form without the checkboxes' state", async (label) => {
      const forms: McpForm[] = [];
      const record = async (form: McpForm) => (forms.push(form), { status: "ok" as const, origin: "o", message: "ok" });
      const root = renderMcpSection(document, [server()], actionsWith({ saveMcp: async (form) => (forms.push(form), { status: "saved", origin: "o", message: "Saved." }), testMcp: record, discoverMcp: record }));
      const own = root.querySelector('[data-server="s1"]')!;
      click(buttonByText(own, label));
      await flush();
      expect(forms).toHaveLength(1);
      expect(forms[0]).not.toHaveProperty("enabledTools");
      expect(mcpFromForm(forms[0]!).config.enabledTools).toEqual([]);
    });
  });

  describe("the auto-saved tool checkboxes always show what is stored", () => {
    it("enable in tab 1, disable in tab 2, then a model save in tab 1: the checkbox shows disabled", async () => {
      const container = document.createElement("div");
      const actions = actionsWith();
      redrawSettings(document, container, model([server()]), actions);
      toggle(box(container, "a")); // tab 1 enables `a` (saved)
      await flush();
      setValue(container.querySelector('[data-server="s1"]')!, "name", "Renamed, not saved"); // a real draft elsewhere
      // Tab 2 disabled `a` again; tab 1 then saves its generative model, which redraws that section only and keeps the drafts of the others.
      redrawSettings(document, container, model([server({ revision: "rev-2", tools: [{ name: "a", enabled: false }, { name: "b", enabled: true }] })]), actions, ["section-generative"]);
      expect(box(container, "a").checked).toBe(false);
      expect(box(container, "b").checked).toBe(true);
      expect(container.querySelector<HTMLInputElement>('[data-server="s1"] [name="name"]')!.value).toBe("Renamed, not saved"); // drafts are still kept
    });
  });

  describe("a transient job-status failure keeps the poll going, and recovery resumes the display", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());
    const job = (processed: number, status: JobView["status"] = "running"): JobView => ({ id: "j1", kind: "index", status, counts: { total: 10, processed, embedded: processed, skipped: 0, failed: 0 } as never, createdAt: 1, updatedAt: 1 });

    it("poll: unavailable, then a failed read, then the job again: the display resumes", async () => {
      const answers: Array<() => Promise<SettingsModel>> = [async () => model([], [], { jobsUnavailable: true }), async () => Promise.reject(new Error("no answer")), async () => model([], [job(7)]), async () => model([], [job(10, "done")])];
      const applied: string[] = [];
      let reads = 0;
      const poller = createIndexingPoller({
        load: () => (reads++, answers.shift()!()),
        apply: (m) => void applied.push(m.indexing.jobsUnavailable ? "unavailable" : m.indexing.jobs.map((j) => `${j.status}:${j.counts.processed}`).join()),
        hidden: () => false,
        epoch: () => 0,
      });
      poller.update(model([], [job(1)]));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(applied).toEqual(["unavailable", "running:7", "done:10"]);
      expect(reads).toBe(4);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(reads).toBe(4); // done: polling stopped
      poller.stop();
    });

    it("update() with a model whose job status is unavailable keeps the previous active state", async () => {
      let reads = 0;
      const poller = createIndexingPoller({ load: async () => (reads++, model([], [job(2)])), apply: () => {}, hidden: () => false, epoch: () => 0 });
      poller.update(model([], [job(1)]));
      poller.update(model([], [], { jobsUnavailable: true })); // a full redraw whose job read failed
      await vi.advanceTimersByTimeAsync(2_100);
      expect(reads).toBe(1);
      poller.stop();
    });
  });

  describe("class (xx): the job controls carry the status the page displayed", () => {
    it("each control sends the job's displayed status to the background", async () => {
      const sent: unknown[][] = [];
      const app = { link: { jobAction: async (...args: unknown[]) => (sent.push(args), { outcome: "applied", job: null }) } } as unknown as PageComposition;
      const actions = createSettingsActions(app, { openOnboarding: noop, refresh: () => {} });
      expect(await actions.pauseJob("j1", "running")).toBe("applied");
      await actions.resumeJob("j1", "paused");
      await actions.cancelJob("j1", "queued");
      await actions.rebuildJob("j1", "done");
      expect(sent).toEqual([["pause", "j1", "running"], ["resume", "j1", "paused"], ["cancel", "j1", "queued"], ["rebuild", "j1", "done"]]);
    });
  });
});
