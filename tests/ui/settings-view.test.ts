// @vitest-environment jsdom
// S10 in a DOM: AC-SET-1 (the render functions), AC-PERM-1 (the click is the gesture), AC-PERM-2 (labels), AC-SEC-5 (the clear-all button).
import { describe, expect, it } from "vitest";
import type { ClearOutcome, SettingsModel } from "../../src/application";
/** A step of the clear, as a failed outcome names it. */
type ClearStep = Extract<ClearOutcome, { status: "failed" }>["failedStep"];
import { createDialogConfirmation } from "../../src/ui/confirm-dialog";
import { redrawSettings, renderClearAllSection, renderIndexingSection, renderMcpSection, renderModelSection, renderSettings, type SettingsActions } from "../../src/ui/settings-view";
import { folder, settle, world, EMB_KEY, EMB_URL, confirmFlow } from "../application/onboarding-rig";
import { buttonByText, click, createSettingsActions, flush, setValue, trackGesture } from "./ui-rig";
/** The server state the fixture forms display (xxiii): a saved selection or a Retry carrying it is bound to the form. */
const CRM = { name: "CRM", url: "https://crm.example.test/mcp", auth: { kind: "oauth" as const }, credentials: 0 };
const SHOWN = { name: "S", url: "https://m.test/mcp", auth: { kind: "none" as const }, credentials: 0 };

const noop = async () => {};
/** A job control the background applied. */
const applied = async () => "applied" as const;
const stubActions = (over: Partial<SettingsActions> = {}): SettingsActions => ({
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
  clearAll: async () => ({ status: "cleared", steps: [], cleanup: { removed: 0, missing: 0, ambiguous: 0, failed: 0, remaining: 0 } as never, tagsLeft: 0, permissionsKept: [] }),
  rerunOnboarding: noop,
  loadMcpTools: async () => undefined,
  allowMail: async () => ({ granted: true, message: "ok" }),
  refresh: () => {},
  ...over,
});

const model = (over: Partial<SettingsModel> = {}): SettingsModel => ({
  generative: { role: "generative", options: ["ollama", "openai-compatible", "openai", "anthropic"] },
  embedding: { role: "embedding", options: ["ollama", "openai-compatible", "openai"] },
  mcp: [],
  indexing: { jobs: [], future: { enabled: false, folders: [], epoch: 0 }, futureLabel: "Off: new mail is not indexed.", mailGranted: true },
  onboarding: { completed: true },
  tags: { granted: true },
  watched: [],
  ...over,
});

const headings = (root: ParentNode) => [...root.querySelectorAll("section > h2")].map((h) => h.textContent);

describe("AC-SET-1: the settings render as labelled sections", () => {
  it("has the seven sections, each labelled by its heading", () => {
    const root = renderSettings(document, model({ mcp: [{ id: "crm", name: "CRM", url: "https://crm.example.test/mcp", origin: "https://crm.example.test/*", originGranted: true, auth: { kind: "bearer" }, tools: [{ name: "lookup", enabled: true }, { name: "wipe", enabled: false }] }] }), stubActions());
    expect(headings(root)).toEqual(["Mail accounts", "Generative model", "Embedding model", "MCP servers", "Indexing", "Setup", "Clear all local data"]);
    for (const section of root.querySelectorAll("section")) {
      const label = root.querySelector(`#${section.getAttribute("aria-labelledby")}`);
      expect(label?.textContent).toBeTruthy();
    }
    // every form control has an accessible name from a real <label for>
    for (const control of root.querySelectorAll("input:not([type=hidden]), select")) {
      const labelled = control.id && root.querySelector(`label[for="${control.id}"]`);
      expect(labelled, `${control.getAttribute("name") ?? control.id} has a label`).toBeTruthy();
    }
  });

  it("offers only providers with an embedding API as embedding options", () => {
    const w = world();
    const app = w.startPage();
    const section = (role: "generative" | "embedding") => renderModelSection(document, { role, options: (["ollama", "openai-compatible", "openai", "anthropic"] as const).filter((p) => role === "generative" || app.models.capabilitiesOf(p).embeddings) }, stubActions());
    const options = (el: HTMLElement) => [...el.querySelectorAll<HTMLOptionElement>("select[name=provider] option")].map((o) => o.value);
    expect(options(section("generative"))).toContain("anthropic");
    expect(options(section("embedding"))).not.toContain("anthropic");
    expect(options(section("embedding"))).toEqual(expect.arrayContaining(["ollama", "openai"]));
  });

  it("loads the real model: embedding options exclude Anthropic, keys are never shown", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.origins.granted.add("https://emb.example.test/*");
    const app = w.startPage();
    const loaded = await app.loadSettings();
    expect(loaded.embedding.options).not.toContain("anthropic");
    expect(loaded.generative.options).toContain("anthropic");
    expect(loaded.embedding.config).toMatchObject({ hasApiKey: true, model: "emb-1" });
    expect(JSON.stringify(loaded)).not.toContain(EMB_KEY);
    const root = renderSettings(document, loaded, stubActions());
    expect(root.outerHTML).not.toContain(EMB_KEY);
    expect(loaded.generative.disabled).toMatch(/not allowed/); // gen origin was not granted: labelled
    expect(loaded.embedding.disabled).toBeUndefined();
  });

  it("the MCP section has endpoint, auth, test, discovery, per-tool enable and disconnect", async () => {
    const calls: string[] = [];
    const root = renderMcpSection(document, [{ id: "crm", name: "CRM", url: "https://crm.example.test/mcp", origin: "https://crm.example.test/*", originGranted: true, auth: { kind: "oauth" }, revision: "rev-1", shown: CRM, tools: [{ name: "lookup", enabled: true }, { name: "wipe", enabled: false }] }], stubActions({ setMcpTools: async (_id, change) => (calls.push(`tools +${change.enable.join(",")} -${change.disable.join(",")}`), { status: "saved", message: "Saved.", enabled: ["lookup", "wipe"], revision: "rev-2", shown: CRM }), disconnectMcp: async (id, revision) => (calls.push(`disconnect ${id} ${revision}`), { status: "removed", message: "Disconnected." }) }));
    const server = root.querySelector<HTMLElement>("[data-server=crm]")!;
    for (const name of ["id", "name", "url", "auth"]) expect(server.querySelector(`[name=${name}]`)).toBeTruthy();
    for (const label of ["Save", "Test connection", "Discover tools", "Sign in", "Disconnect", "Remove server"]) expect(buttonByText(server, label)).toBeTruthy();
    const boxes = [...server.querySelectorAll<HTMLInputElement>("input[name=tool]")];
    expect(boxes.map((b) => [b.value, b.checked])).toEqual([["lookup", true], ["wipe", false]]);
    boxes[1]!.checked = true;
    boxes[1]!.dispatchEvent(new Event("change"));
    await flush();
    click(buttonByText(server, "Disconnect"));
    await flush();
    // the selection is a per-tool delta; the Disconnect carries the revision the saved selection returned (the page adopts it)
    expect(calls).toEqual(["tools +wipe -", "disconnect crm rev-2"]);
  });

  it("the MCP test shows the AC-MCP-7 kind and hint of a failure", async () => {
    const root = renderMcpSection(document, [], stubActions({ testMcp: async () => ({ status: "failed", origin: "o", kind: "unauthorized", message: "The server wants credentials.", hint: "Sign in again." }) }));
    const server = root.querySelector<HTMLElement>(".mcp-server")!;
    setValue(server, "id", "x");
    click(buttonByText(server, "Test connection"));
    await flush();
    expect(server.querySelector(".status")!.textContent).toContain("The server wants credentials.");
    expect(server.querySelector(".status")!.textContent).toContain("Sign in again.");
    expect(server.querySelector(".status")!.getAttribute("role")).toBe("alert");
  });

  it("the indexing section shows status, offers pause, resume, rebuild and clear, and labels what is disabled", async () => {
    const calls: string[] = [];
    const root = renderIndexingSection(
      document,
      { jobs: [{ id: "j1", kind: "index", status: "running", counts: { total: 10, processed: 4, embedded: 4, reused: 0, skipped: 0 }, createdAt: 1, updatedAt: 2 }, { id: "j2", kind: "index", status: "paused", counts: { total: 3, processed: 1, embedded: 1, reused: 0, skipped: 0 }, createdAt: 1, updatedAt: 2 }], future: { enabled: false, folders: [], epoch: 0, disabled: { reason: "mail_permission_removed", at: 1 } }, futureLabel: "Off: the permission to read mail was removed.", disabled: "Disabled: reading mail is not allowed.", mailGranted: false },
      stubActions({ pauseJob: async (id) => (calls.push(`pause ${id}`), "applied" as const), resumeJob: async (id) => (calls.push(`resume ${id}`), "applied" as const), clearIndex: async () => void calls.push("clear") }),
    );
    expect(root.textContent).toContain("running, 4 of 10 processed");
    expect(root.textContent).toContain("Disabled: reading mail is not allowed.");
    expect(root.querySelector("#future-indexing")!.textContent).toContain("permission to read mail was removed");
    click(buttonByText(root, "Pause"));
    click(buttonByText(root, "Resume"));
    click(buttonByText(root, "Clear index"));
    expect(buttonByText(root, "Allow reading mail")).toBeTruthy();
    await flush();
    expect(calls).toEqual(["pause j1", "resume j2", "clear"]);
  });

  it("Cancel is offered for a queued, running or paused job (never for a finished one) and calls the cancel action with that job", async () => {
    const calls: string[] = [];
    const view = (id: string, status: string) => ({ id, kind: "index", status, counts: { total: 10, processed: 4, embedded: 4, reused: 0, skipped: 0 }, createdAt: 1, updatedAt: 2 });
    const root = renderIndexingSection(
      document,
      { jobs: [view("q", "queued"), view("r", "running"), view("p", "paused"), view("d", "done"), view("f", "failed"), view("c", "cancelled")] as never, future: { enabled: false, folders: [], epoch: 0 }, futureLabel: "Off", mailGranted: true },
      stubActions({ cancelJob: async (id) => (calls.push(`cancel ${id}`), "applied" as const) }),
    );
    const cancelsOf = (job: string) => [...root.querySelectorAll(`[data-job="${job}"] button`)].filter((b) => b.textContent === "Cancel");
    expect(["q", "r", "p"].map((j) => cancelsOf(j).length)).toEqual([1, 1, 1]);
    expect(["d", "f", "c"].map((j) => cancelsOf(j).length)).toEqual([0, 0, 0]);
    for (const j of ["q", "r", "p"]) click(cancelsOf(j)[0]);
    await flush();
    expect(calls).toEqual(["cancel q", "cancel r", "cancel p"]);
  });

  it("the page's Cancel goes through the existing job messages to the background: the running job is cancelled and keeps its checkpoint", async () => {
    const hang = () => new Promise<Response>(() => undefined);
    const w = world({ fetchRoutes: { "https://emb.example.test": [hang] } });
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.mailPermissions.grantRead();
    w.origins.granted.add("https://emb.example.test/*");
    const bg = w.startBackground();
    const page = w.startPage();
    const started = await bg.indexing.start({ scope: { folders: [folder("acct", "/Inbox")] } }, bg.guarded.interactive());
    if (started.status !== "started") throw new Error("not started");
    for (let i = 0; i < 100 && (await bg.jobs.get(started.job.id))?.status !== "running"; i++) await new Promise((r) => setTimeout(r, 10));
    const views = await page.link.listJobs();
    const root = renderIndexingSection(document, { jobs: views, future: { enabled: false, folders: [], epoch: 0 }, futureLabel: "Off", mailGranted: true }, createSettingsActions(page, { openOnboarding: noop, refresh: () => {} }));
    click(buttonByText(root, "Cancel"));
    await flush(30);
    expect(await bg.jobs.get(started.job.id)).toMatchObject({ status: "cancelled" });
  });

  it("clear all asks to tick the box first, then offers to go on when result tags could not be removed", async () => {
    const calls: boolean[] = [];
    const root = renderClearAllSection(document, stubActions({ clearAll: async ({ force }) => (calls.push(force), force ? { status: "cleared", steps: [], cleanup: {} as never, tagsLeft: 2, permissionsKept: [] } : { status: "cleanup_incomplete", steps: [], cleanup: {} as never, message: "2 result tag(s) could not be removed." }) }));
    expect(root.textContent).toContain("Uninstalling the extension without clearing can leave result tags on messages");
    click(buttonByText(root, "Clear all local data"));
    await flush();
    expect(calls).toEqual([]);
    root.querySelector<HTMLInputElement>("#clear-all-confirm")!.checked = true;
    click(buttonByText(root, "Clear all local data"));
    await flush();
    expect(root.textContent).toContain("2 result tag(s) could not be removed.");
    root.querySelector<HTMLInputElement>("#clear-all-confirm")!.checked = true; // every way on needs the box ticked again
    click(buttonByText(root, "Clear anyway and leave the tags"));
    await flush();
    expect(calls).toEqual([false, true]);
    expect(root.textContent).toContain("2 result tag(s) stay on messages");
  });
});

describe("clear all: the page refreshes only after a clear that happened", () => {
  it("cleanup_incomplete keeps the message and the \"Clear anyway\" button on screen (no refresh redraws them away); the forced clear then refreshes once", async () => {
    let refreshed = 0;
    const root = renderClearAllSection(
      document,
      stubActions({
        refresh: () => void refreshed++,
        clearAll: async ({ force }) => (force ? { status: "cleared", steps: [], cleanup: {} as never, tagsLeft: 2, permissionsKept: [] } : { status: "cleanup_incomplete", steps: [], cleanup: {} as never, message: "2 result tag(s) could not be removed." }),
      }),
    );
    root.querySelector<HTMLInputElement>("#clear-all-confirm")!.checked = true;
    click(buttonByText(root, "Clear all local data"));
    await flush();
    expect(refreshed).toBe(0);
    expect(root.textContent).toContain("2 result tag(s) could not be removed.");
    expect(buttonByText(root, "Clear anyway and leave the tags")).toBeTruthy();

    root.querySelector<HTMLInputElement>("#clear-all-confirm")!.checked = true; // every way on needs the box ticked again
    click(buttonByText(root, "Clear anyway and leave the tags"));
    await flush();
    expect(refreshed).toBe(1);
  });
});

describe("clear all: background work that had not stopped", () => {
  it("work_running shows the message with a plain \"Try again\" (an unforced clear) and never \"Clear anyway\"; nothing is refreshed", async () => {
    const calls: boolean[] = [];
    let refreshed = 0;
    const root = renderClearAllSection(
      document,
      stubActions({
        refresh: () => void refreshed++,
        clearAll: async ({ force }) => (calls.push(force), { status: "work_running", steps: [], message: "Background work had not stopped yet." }),
      }),
    );
    root.querySelector<HTMLInputElement>("#clear-all-confirm")!.checked = true;
    click(buttonByText(root, "Clear all local data"));
    await flush();
    expect(root.textContent).toContain("Background work had not stopped yet.");
    expect(root.textContent).not.toContain("Clear anyway");
    root.querySelector<HTMLInputElement>("#clear-all-confirm")!.checked = true; // every way on needs the box ticked again
    click(buttonByText(root, "Try again"));
    await flush();
    expect(calls).toEqual([false, false]);
    expect(refreshed).toBe(0);
  });
});

describe("clear all: a tag cleanup cut off by the deadline", () => {
  const CUT = "Removing the result tags took longer than allowed; nothing was deleted.";
  it("cleanup_cut_off offers \"Try again\" and a confirmed \"Clear anyway and leave the remaining tags\", which asks to leave the tags; its outcome says the tags left are unknown", async () => {
    const calls: Array<{ force: boolean; leaveTags?: true }> = [];
    let refreshed = 0;
    const root = renderClearAllSection(
      document,
      stubActions({
        refresh: () => void refreshed++,
        clearAll: async (options) => (calls.push({ force: options.force, ...(options.leaveTags ? { leaveTags: options.leaveTags } : {}) }), options.leaveTags ? { status: "cleared", steps: [], cleanup: {} as never, tagsLeft: "unknown", permissionsKept: [] } : { status: "cleanup_cut_off", steps: [], message: CUT }),
      }),
    );
    root.querySelector<HTMLInputElement>("#clear-all-confirm")!.checked = true;
    click(buttonByText(root, "Clear all local data"));
    await flush();
    expect(root.textContent).toContain(CUT);
    expect(buttonByText(root, "Try again")).toBeTruthy();
    expect(refreshed).toBe(0);
    // Without a fresh tick the way on clears nothing.
    click(buttonByText(root, "Clear anyway and leave the remaining tags"));
    await flush();
    expect(calls).toHaveLength(1);
    expect(root.textContent).toContain("Tick the box to confirm first.");
    root.querySelector<HTMLInputElement>("#clear-all-confirm")!.checked = true;
    click(buttonByText(root, "Clear anyway and leave the remaining tags"));
    await flush();
    expect(calls).toEqual([{ force: false }, { force: true, leaveTags: true }]);
    expect(refreshed).toBe(1);
    expect(root.textContent).toContain("Everything was cleared.");
    expect(root.textContent).toMatch(/Some result tags may stay on messages/);
  });
});

describe("clear all: everything deleted, but not everything confirmed", () => {
  it("cleared_unconfirmed redraws the other sections (their data is gone), keeps its own message and offers a plain \"Try again\"", async () => {
    const refreshes: Array<readonly string[] | undefined> = [];
    const root = renderClearAllSection(
      document,
      stubActions({
        refresh: (affected) => void refreshes.push(affected),
        clearAll: async () => ({ status: "cleared_unconfirmed", steps: [], cleanup: {} as never, tagsLeft: 0, permissionsKept: [], message: "Everything was deleted, but some background work had not stopped." }),
      }),
    );
    root.querySelector<HTMLInputElement>("#clear-all-confirm")!.checked = true;
    click(buttonByText(root, "Clear all local data"));
    await flush();
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]).toEqual(expect.arrayContaining(["section-generative", "section-embedding", "section-mcp", "section-indexing", "section-onboarding"]));
    expect(refreshes[0]).not.toContain("section-clear-all");
    expect(root.textContent).toContain("Everything was deleted, but some background work had not stopped.");
    expect(buttonByText(root, "Try again")).toBeTruthy();
  });

  it("a cleared outcome that kept host permissions says how many, as an error line", async () => {
    const root = renderClearAllSection(document, stubActions({ clearAll: async () => ({ status: "cleared", steps: [], cleanup: {} as never, tagsLeft: 0, permissionsKept: ["https://a.example.test/*"] }) }));
    root.querySelector<HTMLInputElement>("#clear-all-confirm")!.checked = true;
    click(buttonByText(root, "Clear all local data"));
    await flush();
    expect(root.textContent).toContain("Everything was cleared. 1 site permission(s) of this extension were not given up");
    expect(root.querySelector(".status")?.classList.contains("error")).toBe(true);
  });

  it("a cleared outcome whose permission cleanup could not be confirmed says so, how to check, as an error line that survives a redraw", async () => {
    const actions = stubActions({ clearAll: async () => ({ status: "cleared", steps: [], cleanup: {} as never, tagsLeft: 0, permissionsKept: [], permissionsUnknown: true }) });
    const root = renderClearAllSection(document, actions);
    root.querySelector<HTMLInputElement>("#clear-all-confirm")!.checked = true;
    click(buttonByText(root, "Clear all local data"));
    await flush();
    const line = root.querySelector(".status");
    expect(line?.textContent).toContain("could not confirm which site permissions");
    expect(line?.textContent).toContain("Add-ons Manager");
    expect(line?.classList.contains("error")).toBe(true);
    expect(renderClearAllSection(document, actions).querySelector(".status")?.textContent).toContain("could not confirm which site permissions");
  });

  it("cleared_unconfirmed that also kept host permissions shows both, as an error line, with \"Try again\"", async () => {
    const root = renderClearAllSection(document, stubActions({ clearAll: async () => ({ status: "cleared_unconfirmed", steps: [], cleanup: {} as never, tagsLeft: 0, permissionsKept: ["https://a.example.test/*", "https://b.example.test/*"], message: "Everything was deleted, but some background work had not stopped." }) }));
    root.querySelector<HTMLInputElement>("#clear-all-confirm")!.checked = true;
    click(buttonByText(root, "Clear all local data"));
    await flush();
    expect(root.querySelector(".status")?.textContent).toBe("Everything was deleted, but some background work had not stopped. 2 site permission(s) of this extension were not given up; you can remove them in Thunderbird's add-on settings, or run Clear all again.");
    expect(root.querySelector(".status")?.classList.contains("error")).toBe(true);
    expect(buttonByText(root, "Try again")).toBeTruthy();
  });
});

describe("clear all: the outcome that still asks something of the user survives the settings redraw", () => {
  const KEPT = "1 site permission(s) of this extension were not given up";
  const UNCONFIRMED = "Everything was deleted, but some background work had not stopped.";
  const kept = ["https://a.example.test/*"];
  /** A page whose `refresh` redraws it (as the settings page does, without its 1.5 s batching), over a scripted sequence of clear outcomes. */
  const page = (outcomes: Array<Awaited<ReturnType<SettingsActions["clearAll"]>>>) => {
    const container = document.createElement("div");
    const calls: boolean[] = [];
    const actions: SettingsActions = stubActions({
      clearAll: async ({ force }) => (calls.push(force), outcomes.shift()!),
      refresh: (affected) => void redrawSettings(document, container, model(), actions, affected),
    });
    redrawSettings(document, container, model(), actions);
    const section = () => container.querySelector<HTMLElement>("#section-clear-all")!;
    const line = () => section().querySelector(".status");
    const clearNow = async () => {
      section().querySelector<HTMLInputElement>("#clear-all-confirm")!.checked = true;
      click(buttonByText(section(), "Clear all local data"));
      await flush();
    };
    /** Ticks the confirmation box of the section as it is drawn now. */
    const confirm = () => void (section().querySelector<HTMLInputElement>("#clear-all-confirm")!.checked = true);
    /** Another redraw of the page (a storage change, another section's save). */
    const redraw = (affected?: readonly string[]) => redrawSettings(document, container, model(), actions, affected);
    return { container, calls, section, line, clearNow, redraw, confirm };
  };

  it.each<[string, Awaited<ReturnType<SettingsActions["clearAll"]>>, string[]]>([
    ["cleared_unconfirmed", { status: "cleared_unconfirmed", steps: [], cleanup: {} as never, tagsLeft: 0, permissionsKept: [], message: UNCONFIRMED }, [UNCONFIRMED]],
    ["cleared_unconfirmed with permissions kept", { status: "cleared_unconfirmed", steps: [], cleanup: {} as never, tagsLeft: 0, permissionsKept: kept, message: UNCONFIRMED }, [UNCONFIRMED, KEPT]],
  ])("%s: the post-clear redraw and a later one still show the warning and \"Try again\", which clears again", async (_name, outcome, texts) => {
    const p = page([outcome, { status: "cleared", steps: [], cleanup: {} as never, tagsLeft: 0, permissionsKept: [] }]);
    const before = p.section();
    await p.clearNow();
    // The clear's own redraw replaced the section.
    expect(p.section()).not.toBe(before);
    for (const redraw of [() => undefined, () => p.redraw(["section-generative"]), () => p.redraw()]) {
      redraw();
      for (const text of texts) expect(p.line()?.textContent).toContain(text);
      expect(p.line()?.classList.contains("error")).toBe(true);
      expect(buttonByText(p.section(), "Try again")).toBeTruthy();
    }
    p.confirm();
    click(buttonByText(p.section(), "Try again"));
    await flush();
    expect(p.calls).toEqual([false, false]);
    // The retry cleared everything: the warning is gone, also after a further redraw.
    p.redraw();
    expect(p.section().textContent).not.toContain(UNCONFIRMED);
    expect(p.section().textContent).not.toContain("Try again");
  });

  // D3 (b): a way on that the page carried across redraws (a retry, a forced clear) is destructive, so it needs the confirmation of the page as
  // it is drawn now. After cleared_unconfirmed the user saves a new configuration (another section's save redraws the page): "Try again" with
  // the box unticked deletes nothing.
  it.each<[string, Awaited<ReturnType<SettingsActions["clearAll"]>>, string]>([
    ["cleared_unconfirmed, then \"Try again\"", { status: "cleared_unconfirmed", steps: [], cleanup: {} as never, tagsLeft: 0, permissionsKept: [], message: UNCONFIRMED }, "Try again"],
    ["cleanup_incomplete, then the forced clear", { status: "cleanup_incomplete", steps: [], cleanup: {} as never, message: "Some result tags could not be removed." }, "Clear anyway and leave the tags"],
  ])("%s after a save elsewhere, with the box unticked, clears nothing; ticked, it clears", async (_name, outcome, label) => {
    const p = page([outcome, { status: "cleared", steps: [], cleanup: {} as never, tagsLeft: 0, permissionsKept: [] }]);
    await p.clearNow();
    p.redraw(["section-generative"]);
    click(buttonByText(p.section(), label));
    await flush();
    expect(p.calls).toHaveLength(1);
    expect(p.line()?.textContent).toBe("Tick the box to confirm first.");
    p.confirm();
    click(buttonByText(p.section(), label));
    await flush();
    expect(p.calls).toEqual([false, label !== "Try again"]);
  });

  it("a clear that failed after it began deleting redraws the other sections and keeps its failure across later redraws", async () => {
    const message = 'Clearing stopped at the step "delete stores". Something may be left; try again.';
    const refreshes: Array<readonly string[] | undefined> = [];
    const container = document.createElement("div");
    const actions: SettingsActions = stubActions({
      clearAll: async () => ({ status: "failed", steps: [], failedStep: "delete_stores", message }),
      refresh: (affected) => (refreshes.push(affected), void redrawSettings(document, container, model(), actions, affected)),
    });
    redrawSettings(document, container, model(), actions);
    container.querySelector<HTMLInputElement>("#clear-all-confirm")!.checked = true;
    click(buttonByText(container.querySelector("#section-clear-all")!, "Clear all local data"));
    await flush();
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]).toEqual(expect.arrayContaining(["section-generative", "section-embedding", "section-mcp", "section-indexing", "section-onboarding"]));
    redrawSettings(document, container, model(), actions, ["section-mcp"]);
    expect(container.querySelector("#section-clear-all .status")?.textContent).toBe(message);
    expect(container.querySelector("#section-clear-all .status")?.classList.contains("error")).toBe(true);
  });

  // A failure before any stored setting could have gone (the stop of the work, the tag cleanup, the ledger no section shows) leaves every form as the
  // user left it: an unsaved API key and model are still typed in. Once a step that deletes the stores or the settings may have run, the page is drawn
  // from what is stored (the typed key is gone, as for every redraw of an affected section). The failure line is the same either way.
  it.each<[ClearStep, boolean]>([
    ["cancel_jobs", false],
    ["projection_cleanup", false],
    ["delete_ledger", false],
    ["delete_stores", true],
    ["delete_storage", true],
  ])("a clear that failed at %s redraws the forms whose stored data may be gone, and only those (redrawn: %s)", async (failedStep, redrawn) => {
    const message = `Clearing stopped at the step "${failedStep.replaceAll("_", " ")}".`;
    const container = document.createElement("div");
    const actions: SettingsActions = stubActions({
      clearAll: async () => ({ status: "failed", steps: [], failedStep, message }),
      refresh: (affected) => void redrawSettings(document, container, model(), actions, affected),
    });
    redrawSettings(document, container, model(), actions);
    const generative = () => container.querySelector("#section-generative")!;
    setValue(generative(), "model", "llama3");
    setValue(generative(), "apiKey", "sk-unsaved");
    container.querySelector<HTMLInputElement>("#clear-all-confirm")!.checked = true;
    click(buttonByText(container.querySelector("#section-clear-all")!, "Clear all local data"));
    await flush();
    const typed = (name: string) => generative().querySelector<HTMLInputElement>(`[name="${name}"]`)!.value;
    expect([typed("model"), typed("apiKey")]).toEqual(redrawn ? ["", ""] : ["llama3", "sk-unsaved"]);
    expect(container.querySelector("#section-clear-all .status")?.textContent).toBe(message);
    expect(container.querySelector("#section-clear-all .status")?.classList.contains("error")).toBe(true);
  });

  it("a forced clear that left result tags keeps saying so across redraws; cleared_unconfirmed names the tags it left too", async () => {
    const p = page([{ status: "cleared", steps: [], cleanup: {} as never, tagsLeft: 2, permissionsKept: [] }]);
    await p.clearNow();
    p.redraw();
    expect(p.line()?.textContent).toContain("2 result tag(s) stay on messages.");
    const q = page([{ status: "cleared_unconfirmed", steps: [], cleanup: {} as never, tagsLeft: 3, permissionsKept: [], message: UNCONFIRMED }]);
    await q.clearNow();
    q.redraw();
    expect(q.line()?.textContent).toContain(UNCONFIRMED);
    expect(q.line()?.textContent).toContain("3 result tag(s) stay on messages.");
  });

  it("cleared with permissions kept: the full redraw after the clear (and a later one) still shows the kept-permission warning as an error line", async () => {
    const p = page([{ status: "cleared", steps: [], cleanup: {} as never, tagsLeft: 0, permissionsKept: kept }]);
    const before = p.section();
    await p.clearNow();
    expect(p.section()).not.toBe(before);
    for (const redraw of [() => undefined, () => p.redraw()]) {
      redraw();
      expect(p.line()?.textContent).toContain(`Everything was cleared. ${KEPT}`);
      expect(p.line()?.classList.contains("error")).toBe(true);
    }
  });

  it("a new click replaces the carried outcome: one that needs nothing more is not carried", async () => {
    const p = page([{ status: "cleared", steps: [], cleanup: {} as never, tagsLeft: 0, permissionsKept: kept }, { status: "cleared", steps: [], cleanup: {} as never, tagsLeft: 0, permissionsKept: [] }]);
    await p.clearNow();
    await p.clearNow();
    p.redraw();
    expect(p.section().textContent).not.toContain(KEPT);
  });

  it("through the real background: a permission the API did not give up (remove resolved false) is reported, and the warning survives the redraw", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.origins.granted.add("https://emb.example.test/*");
    w.startBackground();
    const app = w.startPage();
    // The permissions API answers that it removed nothing; the permission stays granted.
    w.origins.remove = async () => false;
    const container = document.createElement("div");
    const actions = createSettingsActions(app, { openOnboarding: noop, refresh: (affected) => void app.loadSettings().then((m) => redrawSettings(document, container, m, actions, affected)) });
    redrawSettings(document, container, await app.loadSettings(), actions);
    container.querySelector<HTMLInputElement>("#clear-all-confirm")!.checked = true;
    click(buttonByText(container.querySelector("#section-clear-all")!, "Clear all local data"));
    for (let i = 0; i < 20 && !container.querySelector("#section-clear-all .status.error"); i++) await new Promise((r) => setTimeout(r, 10));
    await flush();
    const line = container.querySelector("#section-clear-all .status");
    expect(line?.textContent).toMatch(/site permission\(s\) of this extension were not given up/);
    expect(line?.classList.contains("error")).toBe(true);
  });
});

describe("AC-PERM-1 through the buttons: the permission request is made inside the click", () => {
  it("Save and Test each make exactly one request for the endpoint's origin, while the click is being dispatched", async () => {
    const w = world();
    trackGesture(document, w);
    const app = w.startPage();
    const actions = createSettingsActions(app, { openOnboarding: noop, refresh: () => {} });
    const root = renderModelSection(document, { role: "embedding", options: ["ollama", "openai-compatible", "openai"] }, actions);
    document.body.replaceChildren(root);
    setValue(root, "provider", "openai-compatible");
    setValue(root, "model", "emb-1");
    setValue(root, "baseUrl", EMB_URL);
    setValue(root, "apiKey", EMB_KEY);
    click(buttonByText(root, "Save"));
    await flush();
    expect(w.origins.requests).toEqual([{ origin: "https://emb.example.test/*", inGesture: true }]);
    click(buttonByText(root, "Test connection"));
    await flush();
    expect(w.origins.requests).toEqual([{ origin: "https://emb.example.test/*", inGesture: true }, { origin: "https://emb.example.test/*", inGesture: true }]);
    expect(root.querySelector(".status")!.textContent).toContain("answered");
  });

  it("a handler that awaited first would lose the gesture (the double detects it)", async () => {
    const w = world();
    trackGesture(document, w);
    const button = document.createElement("button");
    document.body.append(button);
    button.addEventListener("click", async () => {
      await Promise.resolve(); // what a storage read before the request would do
      void w.origins.request("https://x.test/*");
    });
    button.click();
    await flush();
    expect(w.origins.requests).toEqual([{ origin: "https://x.test/*", inGesture: false }]);
  });

  it("a denied click shows permission_denied with a message and sends nothing", async () => {
    const w = world();
    w.origins.allow = false;
    trackGesture(document, w);
    const app = w.startPage();
    const root = renderModelSection(document, { role: "embedding", options: ["openai-compatible"] }, createSettingsActions(app, { openOnboarding: noop, refresh: () => {} }));
    setValue(root, "model", "emb-1");
    setValue(root, "baseUrl", EMB_URL);
    click(buttonByText(root, "Test connection"));
    await flush();
    expect(root.querySelector(".status")!.textContent).toMatch(/was not granted/);
    expect(w.fetchDouble.requests).toEqual([]);
  });

  it("Allow reading mail requests the read permissions inside the click", async () => {
    const w = world();
    trackGesture(document, w);
    const app = w.startPage();
    const root = renderIndexingSection(document, { jobs: [], future: { enabled: false, folders: [], epoch: 0 }, futureLabel: "Off", mailGranted: false }, createSettingsActions(app, { openOnboarding: noop, refresh: () => {} }));
    click(buttonByText(root, "Allow reading mail"));
    await flush();
    expect(w.mailPermissions.requests).toHaveLength(1);
    expect(w.mailPermissions.requests[0]!.sort()).toEqual(["accountsRead", "messagesRead"]);
  });
});

describe("settings against the real services", () => {
  it("job controls and clear-index go to the background and take effect", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.mailPermissions.grantRead();
    w.origins.granted.add("https://emb.example.test/*");
    const bg = w.startBackground();
    const page = w.startPage();
    const flow = bg.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "all" });
    await confirmFlow(flow, bg.guarded.interactive());
    await settle(bg);
    const loaded = await page.loadSettings();
    expect(loaded.indexing.jobs).toHaveLength(1);
    expect(loaded.indexing.jobs[0]).toMatchObject({ status: "done" });
    const actions = createSettingsActions(page, { openOnboarding: noop, refresh: () => {} });
    await actions.clearIndex();
    expect(await bg.jobStore.list()).toEqual([]);
  });
});

describe("the MCP confirmation dialog", () => {
  it("shows the origin and resolves true only on approve", async () => {
    const confirmation = createDialogConfirmation(document);
    (HTMLDialogElement.prototype as { showModal?: () => void }).showModal ??= function (this: HTMLDialogElement) { this.setAttribute("open", ""); };
    (HTMLDialogElement.prototype as { close?: () => void }).close ??= function (this: HTMLDialogElement) { this.removeAttribute("open"); this.dispatchEvent(new Event("close")); };
    const asked = confirmation.confirm({ kind: "mcp", server: "crm", tool: "lookup", args: { q: 1 }, origin: "https://crm.example.test" });
    const dialog = document.querySelector("dialog")!;
    expect(dialog.textContent).toContain("https://crm.example.test");
    click(buttonByText(dialog, "Call the tool"));
    expect(await asked).toBe(true);
    const declined = confirmation.confirm({ kind: "mcp", server: "crm", tool: "lookup", args: {} });
    click(buttonByText(document.querySelector("dialog")!, "Cancel"));
    expect(await declined).toBe(false);
    expect(document.querySelector("dialog")).toBeNull();
  });
});

describe("module-contributed settings sections", () => {
  it("mounts each in its own labelled section, survives a module that throws, and unmounts them all", async () => {
    const { mountModuleSections } = await import("../../src/ui/settings-view");
    const log: string[] = [];
    const parent = document.createElement("div");
    const unmount = mountModuleSections(document, parent, [
      { id: "a", title: "Module A", mount: (t) => { t.textContent = "A body"; return () => void log.push("unmount a"); } },
      { id: "bad", title: "Module Bad", mount: () => { throw new Error("boom"); } },
      { id: "b", title: "Module B", mount: () => undefined },
    ]);
    expect([...parent.querySelectorAll("section > h2")].map((h) => h.textContent)).toEqual(["Module A", "Module Bad", "Module B"]);
    expect(parent.textContent).toContain("A body");
    expect(parent.querySelector("#section-module-bad")!.textContent).toContain("could not be shown");
    unmount();
    expect(log).toEqual(["unmount a"]);
  });
});
