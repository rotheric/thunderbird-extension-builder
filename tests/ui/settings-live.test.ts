// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type SettingsModel, type JobView } from "../../src/application";
import { JOB_GONE_TEXT, JOB_STALE_TEXT, OLD_INDEX_STALE_TEXT, createIndexingPoller, refreshSections, renderIndexingSection, renderMcpSection, renderSettings, type SettingsActions, createSettingsRenderer, mcpServerToken, redrawSettings, type RefreshNotice } from "../../src/ui/settings-view";
import { world } from "../application/onboarding-rig";
import { buttonByText, click, flush, setValue } from "./ui-rig";

describe("Live job and tool state", () => {
  // The settings page tells the truth about the background (class viii) and reconciles optimistic state on failure (class ix):
  // the indexing section follows the jobs while one is active (and only that section is redrawn), an unreadable job list is "unavailable" with a retry,
  // and a failed tool selection puts the checkboxes back to what is stored.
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
  const job = (status: JobView["status"], processed = 0): JobView => ({ id: "j1", kind: "index", status, counts: { total: 10, processed, embedded: processed, skipped: 0, failed: 0 } as never, createdAt: 1, updatedAt: 1 });
  const model = (jobs: JobView[], extra: Partial<SettingsModel["indexing"]> = {}): SettingsModel => ({
    generative: { role: "generative", options: ["openai-compatible"] },
    embedding: { role: "embedding", options: ["openai-compatible"] },
    mcp: [],
    indexing: { jobs, future: { enabled: false, folders: [], epoch: 0 }, futureLabel: "Off: new mail is not indexed.", mailGranted: true, ...extra },
    onboarding: { completed: true },
    tags: { granted: true },
    watched: [],
  });

  it.each([
    ["indexing", "Pause", JOB_STALE_TEXT],
    ["indexing", "Cancel", JOB_GONE_TEXT],
    ["indexing", "Remove old index", OLD_INDEX_STALE_TEXT],
    ["indexing", "Clear index", "The index was cleared."],
    ["indexing", "Allow reading mail", "ok"],
    ["generative", "Save", "Saved."],
    ["mcp", "Save", "Saved."],
  ])("retains the %s outcome after %s redraws the page", async (section, verb, message) => {
    const container = document.createElement("div");
    const m = model([job("running")], { mailGranted: false, otherSpaceVectors: 1, oldIndexActive: "key" });
    const actions: SettingsActions = actionsWith({
      pauseJob: async () => "stale",
      cancelJob: async () => "gone",
      removeOldIndex: async () => "stale",
      refresh: (affected, notice) => { redrawSettings(document, container, m, actions, affected, notice); },
    });
    const previous = redrawSettings(document, container, m, actions);
    click(buttonByText(previous.querySelector<HTMLElement>(`#section-${section}`)!, verb));
    await flush();
    expect(container.firstElementChild).not.toBe(previous);
    expect(container.querySelector(`#section-${section} .status`)?.textContent).toBe(message);
    refreshSections(document, container, m, actions, ["section-indexing"]);
    expect(container.querySelector(`#section-${section} .status`)?.textContent).toBe(message);
  });

  describe("an unreadable job list is unavailable, with a retry (never 'No indexing jobs')", () => {
    it("shows the unavailable state and a Retry that refreshes the indexing section", () => {
      const refreshed: Array<readonly string[] | undefined> = [];
      const section = renderIndexingSection(document, model([], { jobsUnavailable: true }).indexing, actionsWith({ refresh: (affected) => void refreshed.push(affected) }));
      expect(section.textContent).not.toContain("No indexing jobs");
      expect(section.textContent).toContain("unavailable");
      click(buttonByText(section, "Retry"));
      expect(refreshed).toEqual([["section-indexing"]]);
    });
    it("a readable empty list still says there are no jobs", () => {
      expect(renderIndexingSection(document, model([]).indexing, actionsWith()).textContent).toContain("No indexing jobs.");
    });
  });

  describe("the real model marks a job list the background did not give", () => {
    it("loadSettings: a failing link is jobsUnavailable (not an empty list), a working one is a list", async () => {
      const w = world();
      const broken = await w.startPage({ send: async () => { throw new Error("no background"); } }).loadSettings();
      expect(broken.indexing.jobsUnavailable).toBe(true);
      expect(broken.indexing.jobs).toEqual([]);
      expect(renderSettings(document, broken, actionsWith()).textContent).not.toContain("No indexing jobs");
      const fine = await world().startPage().loadSettings();
      expect(fine.indexing.jobsUnavailable).toBeUndefined();
    });
  });

  describe("the indexing section follows active jobs", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    function rig(initial: JobView[]) {
      let jobs = initial;
      let hidden = false;
      let epoch = 0;
      let duringRead: (() => void) | undefined;
      const loads: number[] = [];
      const container = document.createElement("div");
      document.body.append(container);
      const actions = actionsWith();
      container.append(renderSettings(document, model(jobs), actions));
      const poller = createIndexingPoller({
        load: async () => {
          loads.push(1);
          const m = model(jobs);
          duringRead?.();
          return m;
        },
        apply: (m) => void refreshSections(document, container, m, actions, ["section-indexing"]),
        hidden: () => hidden,
        epoch: () => epoch,
      });
      poller.update(model(jobs));
      return { container, poller, loads, setJobs: (j: JobView[]) => (jobs = j), setHidden: (h: boolean) => (hidden = h), bump: () => epoch++, onRead: (f: () => void) => (duringRead = f) };
    }

    it("polls about every 2 s while a job is running, redraws only the indexing section, and stops once nothing is active", async () => {
      const { container, loads, setJobs, poller } = rig([job("running", 1)]);
      const typed = container.querySelector<HTMLInputElement>('#section-embedding [name="model"]')!;
      typed.value = "half-typed";
      typed.focus();
      expect(container.querySelector("#section-indexing")!.textContent).toContain("1 of 10");

      setJobs([job("running", 4)]);
      await vi.advanceTimersByTimeAsync(2100);
      expect(loads.length).toBe(1);
      expect(container.querySelector("#section-indexing")!.textContent).toContain("4 of 10");
      expect(container.querySelector('#section-embedding [name="model"]')).toBe(typed); // the very same node: never touched
      expect(typed.value).toBe("half-typed");
      expect(document.activeElement).toBe(typed);

      setJobs([job("done", 10)]);
      await vi.advanceTimersByTimeAsync(2100);
      expect(container.querySelector("#section-indexing")!.textContent).toContain("10 of 10");
      expect(loads.length).toBe(2);
      await vi.advanceTimersByTimeAsync(10_000); // idle: no more polling
      expect(loads.length).toBe(2);
      poller.stop();
    });

    it("no polling while nothing is active", async () => {
      const { loads, poller } = rig([job("done", 10)]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(loads.length).toBe(0);
      poller.stop();
    });

    it("stops while the page is hidden and refreshes at once when it is visible again", async () => {
      const { container, loads, setJobs, setHidden, poller } = rig([job("running", 1)]);
      setHidden(true);
      poller.visibilityChanged();
      setJobs([job("running", 7)]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(loads.length).toBe(0);
      setHidden(false);
      poller.visibilityChanged();
      await vi.advanceTimersByTimeAsync(0);
      expect(loads.length).toBe(1);
      expect(container.querySelector("#section-indexing")!.textContent).toContain("7 of 10");
      poller.stop();
    });

    it("a poll that is in flight when the page is hidden does not schedule another", async () => {
      const { loads, setHidden, onRead, poller } = rig([job("running", 1)]);
      onRead(() => setHidden(true)); // the tab was hidden while the read was in flight
      await vi.advanceTimersByTimeAsync(2100);
      expect(loads.length).toBe(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(loads.length).toBe(1);
      poller.stop();
    });

    it("a result read while a full redraw happened is dropped", async () => {
      const { container, loads, setJobs, bump, onRead, poller } = rig([job("running", 1)]);
      const before = container.querySelector("#section-indexing")!;
      setJobs([job("running", 5)]);
      onRead(bump); // a full redraw happened (its epoch moved) while the poll's read was in flight
      await vi.advanceTimersByTimeAsync(2100);
      expect(loads.length).toBe(1);
      expect(container.querySelector("#section-indexing")).toBe(before);
      poller.stop();
    });
  });

  describe("a failed MCP tool selection is reconciled with what is stored", () => {
    const server = { id: "s1", name: "S", url: "https://m.test/mcp", originGranted: true, auth: { kind: "none" as const }, revision: "rev-1", shown: SHOWN, tools: [{ name: "a", enabled: true }, { name: "b", enabled: false }] };
    const box = (root: ParentNode, name: string) => root.querySelector<HTMLInputElement>(`input[name="tool"][value="${name}"]`)!;
    const toggle = (el: HTMLInputElement) => {
      el.checked = !el.checked;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };

    it("a save that fails puts the checkbox back; one that gets no answer reads the list again from storage", async () => {
      const calls: unknown[] = [];
      let outcome: "failed" | "rejected" | "saved" = "failed";
      const stored = new Set(["a"]);
      const loads: string[] = [];
      const root = renderMcpSection(document, [server], actionsWith({
        setMcpTools: async (_id, change) => {
          calls.push(change);
          if (outcome === "rejected") throw new Error("link down");
          if (outcome === "failed") return { status: "failed", message: "Could not save." };
          for (const n of change.disable) stored.delete(n);
          for (const n of change.enable) stored.add(n);
          return { status: "saved", message: "Saved.", enabled: [...stored], revision: "rev-2", shown: SHOWN };
        },
        loadMcpTools: async (id) => (loads.push(id), { revision: "rev-1", shown: SHOWN, tools: ["a", "b"].map((name) => ({ name, enabled: stored.has(name) })) }),
      }));
      toggle(box(root, "b"));
      expect(box(root, "b").checked).toBe(true); // optimistic
      await flush();
      expect(box(root, "b").checked).toBe(false); // reconciled: storage still has [a]
      outcome = "rejected";
      toggle(box(root, "a"));
      await flush();
      expect(loads).toEqual(["s1"]); // unknown outcome: the list is read again, not guessed
      expect(box(root, "a").checked).toBe(true);
      outcome = "saved";
      toggle(box(root, "b"));
      await flush();
      expect(box(root, "b").checked).toBe(true);
      // every request is the delta of ONE change against what is stored, never a whole set computed from a failed toggle
      expect(calls).toEqual([{ enable: ["b"], disable: [] }, { enable: [], disable: ["a"] }, { enable: ["b"], disable: [] }]);
    });

    describe("checkbox changes of one server are serialized: one in flight, the latest intent queued, and the display equals storage once the queue settles", () => {
      /** A background that stores deltas, with each answer held until the test gives it. */
      function rig() {
        const stored = new Set(["a"]);
        const pending: Array<{ change: { enable: readonly string[]; disable: readonly string[] }; answer: (status: "saved" | "failed") => void }> = [];
        const root = renderMcpSection(document, [server], actionsWith({
          setMcpTools: (_id, change) => new Promise((resolve) => void pending.push({ change, answer: (status) => {
            if (status === "failed") return resolve({ status: "failed", message: "Could not save." });
            for (const n of change.disable) stored.delete(n);
            for (const n of change.enable) stored.add(n);
            resolve({ status: "saved", message: "Saved.", enabled: [...stored], revision: `rev-${pending.length + 1}`, shown: SHOWN });
          } })),
        }));
        const shown = () => new Set(["a", "b"].filter((n) => box(root, n).checked));
        return { stored, pending, root, shown };
      }

      it("the newer change is not sent while the older is in flight, so it cannot fail before the older succeeds; when it fails after it, the display is what is stored", async () => {
        const { stored, pending, root, shown } = rig();
        toggle(box(root, "b")); // older: enable b
        toggle(box(root, "a")); // newer: disable a
        expect(pending.map((p) => p.change)).toEqual([{ enable: ["b"], disable: [] }]); // one in flight, the newer queued
        pending[0]!.answer("saved");
        await flush();
        expect(pending.map((p) => p.change)).toEqual([{ enable: ["b"], disable: [] }, { enable: [], disable: ["a"] }]); // the queued intent, as a delta on the new persisted set
        pending[1]!.answer("failed");
        await flush();
        expect(stored).toEqual(new Set(["a", "b"]));
        expect(shown()).toEqual(stored);
      });

      it("an older failure does not take back a newer change of another tool, which is still sent", async () => {
        const { stored, pending, root, shown } = rig();
        toggle(box(root, "b")); // older: enable b
        toggle(box(root, "a")); // newer: disable a
        pending[0]!.answer("failed");
        await flush();
        expect(box(root, "a").checked).toBe(false); // the newer intent stands while it is on its way
        expect(pending.map((p) => p.change)).toEqual([{ enable: ["b"], disable: [] }, { enable: [], disable: ["a"] }]);
        pending[1]!.answer("saved");
        await flush();
        expect(stored).toEqual(new Set());
        expect(shown()).toEqual(stored);
      });

      it("a tool switched on and off again while the first change is in flight ends as stored", async () => {
        const { stored, pending, root, shown } = rig();
        toggle(box(root, "b"));
        toggle(box(root, "b"));
        pending[0]!.answer("saved");
        await flush();
        expect(pending.map((p) => p.change)).toEqual([{ enable: ["b"], disable: [] }, { enable: [], disable: ["b"] }]);
        pending[1]!.answer("saved");
        await flush();
        expect(stored).toEqual(new Set(["a"]));
        expect(shown()).toEqual(stored);
      });
    });
  });

  describe("a poll does not wipe the line of an action that is pending or has failed", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    function pollingPage(actions: SettingsActions, initial: JobView[]) {
      let jobs = initial;
      const container = document.createElement("div");
      document.body.append(container);
      container.append(renderSettings(document, model(jobs), actions));
      const poller = createIndexingPoller({
        load: async () => model(jobs),
        apply: (m) => void refreshSections(document, container, m, actions, ["section-indexing"]),
        hidden: () => false,
        epoch: () => 0,
      });
      poller.update(model(jobs));
      const line = () => container.querySelector("#section-indexing .status")!;
      const buttons = () => [...container.querySelectorAll<HTMLButtonElement>("#section-indexing button")];
      return { container, poller, line, buttons, setJobs: (j: JobView[]) => (jobs = j) };
    }
    const drain = () => vi.advanceTimersByTimeAsync(0);

    it("an action fails while a job runs, the poll ticks, and the error line is still shown", async () => {
      const page = pollingPage(actionsWith({ pauseJob: async () => Promise.reject(new Error("link down")) }), [job("running", 1)]);
      click(buttonByText(page.container.querySelector("#section-indexing")!, "Pause"));
      await drain();
      expect(page.line().textContent).toBe("That did not work. Try again.");
      expect(page.line().getAttribute("role")).toBe("alert");

      page.setJobs([job("running", 6)]);
      await vi.advanceTimersByTimeAsync(2100);
      expect(page.container.querySelector("#section-indexing")!.textContent).toContain("6 of 10"); // the poll did draw the section ...
      expect(page.line().textContent).toBe("That did not work. Try again."); // ... around the same line
      expect(page.line().getAttribute("role")).toBe("alert");
      page.poller.stop();
    });

    it("a pending 'Working...' survives the poll, the section offers no duplicate of the pending action, and the outcome still lands on the line", async () => {
      let finish!: (value: "applied") => void;
      const calls: string[] = [];
      const page = pollingPage(
        actionsWith({
          pauseJob: () => {
            calls.push("pause");
            return new Promise<"applied">((resolve) => (finish = resolve));
          },
          cancelJob: async () => {
            calls.push("cancel");
            return "applied" as const;
          },
        }),
        [job("running", 1)],
      );
      click(buttonByText(page.container.querySelector("#section-indexing")!, "Pause"));
      expect(page.line().textContent).toBe("Working...");

      page.setJobs([job("running", 5)]);
      await vi.advanceTimersByTimeAsync(2100);
      expect(page.container.querySelector("#section-indexing")!.textContent).toContain("5 of 10");
      expect(page.line().textContent).toBe("Working...");
      const section = () => page.container.querySelector("#section-indexing")!;
      expect(buttonByText(section(), "Pause").disabled).toBe(true); // no duplicate of the action in flight, also in the section the poll drew again
      expect(buttonByText(section(), "Cancel").disabled).toBe(false); // the others stay usable
      click(buttonByText(section(), "Pause"));
      expect(calls).toEqual(["pause"]);

      finish("applied");
      await drain();
      expect(page.line().textContent).toBe("Done.");
      expect(buttonByText(section(), "Pause").disabled).toBe(false); // released: the user can act again
      page.poller.stop();
    });
  });
});

describe("Page visibility and unsaved edits", () => {
  // Round 9: becoming visible always reads once; an MCP change redraws THAT server only; a notice is shown in the section it came from.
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
});
