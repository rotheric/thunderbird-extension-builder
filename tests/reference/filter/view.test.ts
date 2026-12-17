// @vitest-environment jsdom
// The prompt filter view in a DOM: AC-FILT-2 (a dry run makes zero GuardedActions calls), AC-FILT-3 (labelled controls
// whose values reach the PromptExecutor request), AC-PERM-3 and AC-TAG-2/5 through the buttons. The view only sends requests (E3'): here they
// reach the filter's own background handler in-process (`localBackground`), over the projection harness; tests/reference/filter/space.test.ts
// drives the same view through a page and a background composition.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserMailApi, createBrowserPermissionGate, createMailSelection } from "../../../src/adapters/thunderbird";
import { ProjectionServiceImpl, PromptExecutorImpl, TAG_PERMISSIONS, requestReadAccess, type GuardedActions, type ProjectionService } from "../../../src/application";
import type { BatchRun, JsonValue, MailSelection, PromptExecutor, PromptRunRequest } from "../../../src/domain";
import { renderFilterView, TAG_SYNC_NOTICE, type FilterViewDeps } from "../../../src/reference/filter";
import { localBackground } from "./local-background";
import { FakeMailbox } from "../../doubles/mailbox";
import { keywordModel } from "../../doubles/filter-model";
import { FakeClock, ScriptedConfirmation } from "../../doubles/ports";
import { FakePermissions, projectionHarness, recordingActions } from "../../doubles/projection";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 14, 12);

function world(options: { permissions?: FakePermissions; confirmation?: ScriptedConfirmation; acknowledged?: boolean } = {}) {
  const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
  const uids: number[] = [];
  for (let i = 0; i < 6; i++) {
    uids.push(
      mailbox.add("acct", "/Inbox", {
        headerMessageId: `m${i}@example.test`,
        date: NOW - (6 - i) * DAY,
        author: "Bob <bob@example.test>",
        subject: i === 1 ? "<img src=x onerror=alert(1)>" : `Subject ${i}`,
        size: 100 + i,
        read: i < 2,
        text: i % 2 === 1 ? "please pay the invoice" : "lunch on friday",
      }),
    );
  }
  const h = projectionHarness({ mailbox, ...options });
  (h.clock as FakeClock).time = NOW;
  const model = keywordModel("invoice");
  const executor = new PromptExecutorImpl({ models: async () => model });
  /** The view's deps: its requests answered by a filter background over the harness (`over` replaces the executor, selection or projection there). */
  const deps = (over: MountOptions = {}, actions: GuardedActions = h.actions): FilterViewDeps => {
    const projection = over.projection ?? h.projection;
    const background = localBackground({ mail: h.mail, selection: over.selection ?? h.selection, projection, executor: over.executor ?? executor, records: h.records, clock: h.clock, actions });
    return { background, requestReadAccess: over.requestReadAccess ?? (() => requestReadAccess(h.permissions)), enableProjection: over.enableProjection ?? (() => projection.enable()) };
  };
  return { ...h, uids, model, executor, deps };
}

interface MountOptions {
  executor?: PromptExecutor;
  selection?: MailSelection;
  projection?: ProjectionService;
  requestReadAccess?: FilterViewDeps["requestReadAccess"];
  enableProjection?: FilterViewDeps["enableProjection"];
}

const $ = <T extends Element>(root: ParentNode, selector: string): T => {
  const found = root.querySelector<T>(selector);
  if (!found) throw new Error(`no element for ${selector}`);
  return found;
};
const labelFor = (root: ParentNode, id: string): string => $(root, `label[for="${id}"]`).textContent!;
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const click = (root: ParentNode, id: string) => $<HTMLElement>(root, `#${id}`).dispatchEvent(new Event("click", { bubbles: true }));
/** Normal user path. Stale and premature click tests dispatch directly. */
async function preview(target: Element) {
  if (!$(target, "#filter-destination").textContent) await settle(0);
  click(target, "filter-run");
}
const setValue = (root: ParentNode, id: string, value: string) => {
  const e = $<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(root, `#${id}`);
  e.value = value;
  e.dispatchEvent(new Event("input", { bubbles: true }));
};

function mount(w: ReturnType<typeof world>, options: MountOptions = {}, actions = w.actions) {
  const target = document.createElement("div");
  document.body.append(target);
  const unmount = renderFilterView(target, w.deps(options, actions));
  return { target, unmount };
}

describe("AC-FILT-3: labelled controls whose values reach the PromptExecutor request", () => {
  it("checks selection on demand without sending or tagging mail", async () => {
    const w = world();
    w.mailbox.selected = [w.mailbox.numericId(w.uids[1]!)];
    const { target, unmount } = mount(w);
    const check = [...target.querySelectorAll("button")].find(b => b.textContent === "Check selection")!;
    check.click();
    await settle();
    expect(target.textContent).toContain("1 selected in /Inbox");
    expect(w.model.requests).toEqual([]);
    expect(w.mailbox.effectCount).toBe(0);
    unmount();
  });

  it("renders labelled controls for the predicate prompt, the scope and the model", () => {
    const w = world();
    const { target } = mount(w);
    expect($(target, "#filter-days").parentElement?.hidden).toBe(true);
    setValue(target, "filter-scope", "lastDays");
    expect($(target, "#filter-days").parentElement?.hidden).toBe(false);
    expect($(target, "#filter-project").parentElement?.hidden).toBe(true);
    expect($(target, "#filter-condition").hasAttribute("data-draft")).toBe(true);
    expect(labelFor(target, "filter-condition")).toMatch(/Condition/);
    expect(labelFor(target, "filter-scope")).toMatch(/Messages to check/);
    expect(labelFor(target, "filter-model")).toMatch(/Model/);
    expect(labelFor(target, "filter-days")).toMatch(/Days/);
    expect($(target, "#filter-condition").tagName).toBe("TEXTAREA");
    const scope = $<HTMLSelectElement>(target, "#filter-scope");
    expect([...scope.options].map((o) => o.textContent)).toEqual(["Selected messages", "Current folder", "Unread messages", "Last N days"]);
    // Every control is reachable through its label (accessible name), and the status region is announced politely.
    for (const id of ["filter-condition", "filter-scope", "filter-days", "filter-model"]) expect((document.getElementById(id) as HTMLInputElement).labels?.length, id).toBe(1);
    expect($(target, "#filter-status").getAttribute("aria-live")).toBe("polite");
  });

  it("the predicate, scope and model typed into the controls are in the request the PromptExecutor receives", async () => {
    const w = world();
    const seen: Array<PromptRunRequest<unknown, unknown>> = [];
    const recording: PromptExecutor = {
      run<TItem, TOut>(request: PromptRunRequest<TItem, TOut>): BatchRun<TOut> {
        seen.push(request as PromptRunRequest<unknown, unknown>);
        return w.executor.run(request);
      },
      runOne: (request) => w.executor.runOne(request),
    };
    const { target } = mount(w, { executor: recording });
    setValue(target, "filter-condition", "mentions an invoice");
    setValue(target, "filter-scope", "lastDays");
    setValue(target, "filter-days", "3");
    setValue(target, "filter-model", "my-model-7");
    await preview(target);
    await settle();
    expect(seen).toHaveLength(1);
    const request = seen[0]!;
    expect(request.instructions).toContain("mentions an invoice");
    expect(request.model).toBe("my-model-7");
    expect(request.role).toBe("generative");
    // Last 3 days: messages 3, 4, 5 (dated NOW-3d, NOW-2d, NOW-1d).
    expect(request.items).toHaveLength(3);
    expect(request.items.map((i) => (i as { summary: { subject: string } }).summary.subject).sort()).toEqual(["Subject 3", "Subject 4", "Subject 5"]);
    // And the same scope "unread" reaches the executor with the unread messages (a different control value, a different request).
    setValue(target, "filter-scope", "unread");
    setValue(target, "filter-model", "");
    await preview(target);
    await settle();
    expect(seen).toHaveLength(2);
    expect(seen[1]!.items).toHaveLength(4);
    expect(seen[1]!.model).toBeUndefined();
  });

  it("the selected-messages and current-folder scopes read what the mail tab shows", async () => {
    const w = world();
    const { target } = mount(w);
    w.mailbox.selected = [w.mailbox.numericId(w.uids[1]!)];
    setValue(target, "filter-condition", "invoice");
    setValue(target, "filter-scope", "selected");
    await preview(target);
    await settle();
    expect($(target, "#filter-matches-title + ul").children).toHaveLength(1);
    expect($(target, "#filter-status").textContent).toMatch(/1 match/);
    setValue(target, "filter-scope", "folder");
    await preview(target);
    await settle();
    expect($(target, "#filter-status").textContent).toMatch(/No folder is displayed/);
  });

  it("an empty condition says so and asks the model nothing", async () => {
    const w = world();
    const { target } = mount(w);
    await preview(target);
    await settle();
    expect($(target, "#filter-status").textContent).toMatch(/Write the condition/);
    expect(w.model.requests).toEqual([]);
  });
});

describe("AC-FILT-2: a dry run makes zero GuardedActions calls", () => {
  it("running the filter, with matches, errors and a cancel, never touches the actions, the mailbox or the user", async () => {
    const w = world();
    const meter = recordingActions(w.actions);
    const { target } = mount(w, {}, meter.actions);
    setValue(target, "filter-condition", "invoice");
    setValue(target, "filter-scope", "lastDays");
    setValue(target, "filter-days", "30");
    await preview(target);
    await settle();
    expect($(target, "#filter-matches-title + ul").children).toHaveLength(3);
    expect($(target, "#filter-status").textContent).toMatch(/Nothing was tagged/);
    expect(meter.calls).toEqual([]);
    expect(w.mailbox.effectCount).toBe(0);
    expect(w.confirmation.requests).toEqual([]);
  });

  it("mail text is shown as text, never as markup", async () => {
    const w = world();
    const { target } = mount(w);
    setValue(target, "filter-condition", "invoice");
    setValue(target, "filter-scope", "lastDays");
    setValue(target, "filter-days", "30");
    await preview(target);
    await settle();
    // Message 1 matches and its subject is markup: it is in the list as literal text, and no element was created from it.
    expect(target.querySelector("img")).toBeNull();
    expect($(target, "#filter-matches-title + ul").textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("errors are listed apart from the matches", async () => {
    const w = world();
    const failing = keywordModel("invoice", { fail: (item) => item.includes("Subject 3") });
    const { target } = mount(w, { executor: new PromptExecutorImpl({ models: async () => failing }) });
    setValue(target, "filter-condition", "invoice");
    setValue(target, "filter-scope", "lastDays");
    setValue(target, "filter-days", "30");
    await preview(target);
    await settle();
    expect($(target, "#filter-matches-title + ul").children).toHaveLength(2);
    expect($(target, "#filter-errors-title + ul").textContent).toMatch(/Subject 3: provider_error/);
  });

  it("Cancel stops a running filter", async () => {
    const w = world();
    const slow = keywordModel("invoice", { delayMs: 200 });
    const { target } = mount(w, { executor: new PromptExecutorImpl({ models: async () => slow }) });
    setValue(target, "filter-condition", "invoice");
    setValue(target, "filter-scope", "lastDays");
    setValue(target, "filter-days", "30");
    await preview(target);
    await settle(30);
    expect($(target, "#filter-cancel").hasAttribute("disabled")).toBe(false);
    click(target, "filter-cancel");
    await settle(30);
    expect($(target, "#filter-status").textContent).toMatch(/Stopped/);
    expect($(target, "#filter-run").hasAttribute("disabled")).toBe(false);
  });

  it("unmounting cancels the run and empties the target", async () => {
    const w = world();
    const slow = keywordModel("invoice", { delayMs: 200 });
    const { target, unmount } = mount(w, { executor: new PromptExecutorImpl({ models: async () => slow }) });
    setValue(target, "filter-condition", "invoice");
    setValue(target, "filter-scope", "lastDays");
    setValue(target, "filter-days", "30");
    await preview(target);
    await settle(30);
    unmount();
    expect(target.childElementCount).toBe(0);
    const calls = slow.requests.length;
    await settle(300);
    expect(slow.requests.length).toBe(calls);
  });
});

describe("AC-PERM-3 through the view", () => {
  it("Allow tagging messages asks the permissions double for the tag permissions inside the click, and reports a denial", async () => {
    const permissions = new FakePermissions(false);
    const w = world({ permissions });
    const { target } = mount(w);
    click(target, "filter-enable");
    expect(permissions.requests).toHaveLength(1); // synchronously: still inside the user gesture
    expect(permissions.requests[0]).toEqual(expect.arrayContaining(["messagesUpdate", "messagesTags", "messagesTagsList", "accountsRead", "messagesRead"]));
    await settle();
    expect($(target, "#filter-projection-status").textContent).toMatch(/not granted/);
    // Projection stays disabled: a run with matches, then "Tag matches", only says to enable it first.
    setValue(target, "filter-condition", "invoice");
    setValue(target, "filter-scope", "lastDays");
    setValue(target, "filter-days", "30");
    await preview(target);
    await settle();
    click(target, "filter-project");
    await settle();
    expect($(target, "#filter-projection-status").textContent).toMatch(/Allow tagging messages first/);
    expect(w.mailbox.effectCount).toBe(0);
    expect(w.confirmation.requests).toEqual([]);
  });

  it("a grant enables it", async () => {
    const permissions = new FakePermissions(true);
    const w = world({ permissions });
    const { target } = mount(w);
    click(target, "filter-enable");
    await settle();
    expect($(target, "#filter-projection-status").textContent).toMatch(/enabled/);
    expect(await w.projection.isEnabled()).toBe(true);
  });

  it("Allow reading mail requests only the read permissions", async () => {
    const permissions = new FakePermissions(true);
    const w = world({ permissions });
    const { target } = mount(w);
    click(target, "filter-allow-read");
    expect(permissions.requests).toEqual([["accountsRead", "messagesRead"]]);
  });
});

describe("AC-PERM-3 through the view with the real browser PermissionGate", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("clicking Allow tagging messages calls browser.permissions.request before the click handler returns, with exactly TAG_PERMISSIONS", () => {
    const requested: string[][] = [];
    // `request` records synchronously and settles later, like the host: the test reads `requested` right after the click.
    (globalThis as unknown as { browser: unknown }).browser = {
      permissions: {
        contains: async () => false,
        request: (p: { permissions: string[] }) => {
          requested.push([...p.permissions]);
          return new Promise<boolean>(() => undefined);
        },
      },
    };
    const w = world();
    const projection = new ProjectionServiceImpl({ records: w.records, resolver: w.resolver, permissions: createBrowserPermissionGate(), clock: w.clock });
    const { target } = mount(w, { enableProjection: () => projection.enable() });
    click(target, "filter-enable");
    expect(requested).toEqual([[...TAG_PERMISSIONS]]);
  });

  it("Allow reading mail requests exactly the read permissions through the same gate, also inside the click", () => {
    const requested: string[][] = [];
    (globalThis as unknown as { browser: unknown }).browser = {
      permissions: { contains: async () => false, request: (p: { permissions: string[] }) => (requested.push([...p.permissions]), new Promise<boolean>(() => undefined)) },
    };
    const w = world();
    const { target } = mount(w, { requestReadAccess: () => requestReadAccess(createBrowserPermissionGate()) });
    click(target, "filter-allow-read");
    expect(requested).toEqual([["accountsRead", "messagesRead"]]);
  });
});

describe("a missing mail API shows the permission hint, not an empty selection", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("with the mailTabs namespace absent, the selected-messages scope tells the user to allow reading mail", async () => {
    (globalThis as unknown as { browser: unknown }).browser = {};
    const w = world();
    const { target } = mount(w, { selection: createMailSelection(createBrowserMailApi()) });
    setValue(target, "filter-condition", "invoice");
    setValue(target, "filter-scope", "selected");
    await preview(target);
    await settle();
    expect($(target, "#filter-status").textContent).toMatch(/Allow reading mail/);
    expect($(target, "#filter-status").textContent).not.toMatch(/No message is selected/);
    expect(w.model.requests).toEqual([]);
  });
});

describe("AC-TAG-2 and AC-TAG-5 through the view", () => {
  async function runWithMatches(_w: ReturnType<typeof world>, target: Element) {
    setValue(target, "filter-condition", "invoice");
    setValue(target, "filter-scope", "lastDays");
    setValue(target, "filter-days", "30");
    await preview(target);
    await settle();
  }

  it("the first projection shows the notice and tags nothing until it is acknowledged; the acknowledgement persists", async () => {
    const permissions = new FakePermissions(true).grantAll();
    const w = world({ permissions, acknowledged: false });
    const { target } = mount(w);
    await runWithMatches(w, target);
    const notice = $(target, "#filter-notice");
    expect(notice.hasAttribute("hidden")).toBe(true);
    click(target, "filter-project");
    await settle();
    expect(notice.hasAttribute("hidden")).toBe(false);
    expect(notice.textContent).toContain(TAG_SYNC_NOTICE);
    expect(w.mailbox.effectCount).toBe(0);
    expect(w.confirmation.requests).toEqual([]);

    // "Not now" closes it; nothing happened.
    click(target, "filter-notice-cancel");
    expect(notice.hasAttribute("hidden")).toBe(true);
    expect(w.mailbox.effectCount).toBe(0);

    click(target, "filter-project");
    await settle();
    click(target, "filter-notice-ack");
    await settle(40);
    expect(notice.hasAttribute("hidden")).toBe(true);
    expect(await w.service().tagSyncAcknowledged()).toBe(true);
    expect(w.mailbox.tagFolderMembers("tbas_result")).toHaveLength(3);
    expect(w.confirmation.requests).toEqual([{ kind: "tag", operation: "add", tagKey: "tbas_result", messageCount: 3 }]);
    // AC-TAG-5: the native tag folder is displayed with displayedFolderId.
    expect(w.mailbox.calls.mailTabsUpdate).toEqual([{ displayedFolderId: "tagfolder:tbas_result" }]);
    expect($(target, "#filter-projection-status").textContent).toMatch(/Tagged 3 message/);

    // A second projection (a fresh mount) shows only the confirmation, no notice.
    const second = mount(w);
    await runWithMatches(w, second.target);
    click(second.target, "filter-project");
    await settle(40);
    expect($(second.target, "#filter-notice").hasAttribute("hidden")).toBe(true);
    expect(w.confirmation.requests).toHaveLength(2);
  });

  it("declining the confirmation tags nothing", async () => {
    const w = world({ permissions: new FakePermissions(true).grantAll(), confirmation: new ScriptedConfirmation(false) });
    const { target } = mount(w);
    await runWithMatches(w, target);
    click(target, "filter-project");
    await settle(40);
    expect($(target, "#filter-projection-status").textContent).toMatch(/declined/);
    expect(w.mailbox.tagFolderMembers("tbas_result")).toEqual([]);
  });

  it("Remove result tags cleans up exactly what the projection tagged, and reports it", async () => {
    const w = world({ permissions: new FakePermissions(true).grantAll() });
    w.mailbox.setTags(w.uids[0]!, ["$label1"]);
    const { target } = mount(w);
    await runWithMatches(w, target);
    click(target, "filter-project");
    await settle(40);
    expect(w.mailbox.tagFolderMembers("tbas_result")).toHaveLength(3);
    click(target, "filter-cleanup");
    await settle(40);
    expect(w.mailbox.tagFolderMembers("tbas_result")).toEqual([]);
    expect($(target, "#filter-projection-status").textContent).toMatch(/Removed the result tag from 3/);
    expect(w.mailbox.tagsOf(w.uids[0]!)).toEqual(["$label1"]);
  });

  it("the result lists the matches that vanished or turned ambiguous, and warns when an earlier run's entries could not be untagged", async () => {
    const w = world({ permissions: new FakePermissions(true).grantAll() });
    const first = mount(w);
    await runWithMatches(w, first.target);
    click(first.target, "filter-project");
    await settle(40);
    expect(w.mailbox.tagFolderMembers("tbas_result")).toHaveLength(3); // messages 1, 3, 5
    first.unmount();

    const second = mount(w);
    await runWithMatches(w, second.target);
    // Before the user tags: an identical copy of message 1 appears (that match, and the earlier ledger entry for it, are now
    // ambiguous and cannot be told apart), and message 5 is gone.
    w.mailbox.copy(w.uids[1]!, "acct", "/Inbox");
    w.mailbox.delete(w.uids[5]!);
    click(second.target, "filter-project");
    await settle(60);
    const text = $(second.target, "#filter-projection-status").textContent!;
    expect(text).toMatch(/Tagged 1 message/);
    expect(text).toMatch(/1 match\(es\) no longer exist/);
    expect(text).toMatch(/1 match\(es\) could not be told apart/);
    expect(text).toMatch(/1 message\(s\) from an earlier run could not be untagged yet/);
    expect(text).toMatch(/tag folder may include earlier results/);
  });

  it("without stale entries the result carries no earlier-results warning", async () => {
    const w = world({ permissions: new FakePermissions(true).grantAll() });
    const { target } = mount(w);
    await runWithMatches(w, target);
    click(target, "filter-project");
    await settle(40);
    expect($(target, "#filter-projection-status").textContent).not.toMatch(/earlier/);
  });

  it("a tag run needs matches: with none, the Tag button stays disabled", async () => {
    const w = world({ permissions: new FakePermissions(true).grantAll() });
    const { target } = mount(w);
    setValue(target, "filter-condition", "invoice");
    setValue(target, "filter-scope", "selected");
    await preview(target);
    await settle();
    expect($(target, "#filter-project").hasAttribute("disabled")).toBe(true);
  });
});


/** The service delegating to `p`, with some methods replaced (a class with private fields cannot be a prototype). */
const wrapProjection = (p: ProjectionService, over: Partial<ProjectionService>): ProjectionService => ({
  isEnabled: () => p.isEnabled(),
  enable: () => p.enable(),
  tagSyncAcknowledged: () => p.tagSyncAcknowledged(),
  acknowledgeTagSync: () => p.acknowledgeTagSync(),
  ledger: () => p.ledger(),
  cleanup: (a, o) => p.cleanup(a, o),
  project: (a, r) => p.project(a, r),
  ...over,
});

describe("overlapping projections through the view", () => {
  async function withMatches(_w: ReturnType<typeof world>, target: Element) {
    setValue(target, "filter-condition", "invoice");
    setValue(target, "filter-scope", "lastDays");
    setValue(target, "filter-days", "30");
    await preview(target);
    await settle();
  }
  const held = () => {
    let release!: (answer: boolean) => void;
    const confirmation = new ScriptedConfirmation(() => new Promise<boolean>((resolve) => (release = resolve)));
    return { confirmation, release: (answer: boolean) => release(answer) };
  };
  const disabled = (target: Element, id: string) => $(target, `#${id}`).hasAttribute("disabled");

  it("a double click on Tag matches causes one confirmation and one projection; the control is off while it is pending and back after", async () => {
    const h = held();
    const w = world({ permissions: new FakePermissions(true).grantAll(), confirmation: h.confirmation });
    const { target } = mount(w);
    await withMatches(w, target);
    expect(disabled(target, "filter-project")).toBe(false);
    click(target, "filter-project");
    click(target, "filter-project"); // the second click lands while the first is pending
    await settle(40);
    expect(w.confirmation.requests).toHaveLength(1);
    expect(disabled(target, "filter-project")).toBe(true);
    expect(disabled(target, "filter-notice-ack")).toBe(true);
    click(target, "filter-project"); // even a click that reaches the handler is ignored
    await settle();
    expect(w.confirmation.requests).toHaveLength(1);
    h.release(true);
    await settle(60);
    expect(w.confirmation.requests).toHaveLength(1);
    expect(w.mailbox.tagFolderMembers("tbas_result")).toHaveLength(3); // the approved tags stay: no second run cleaned them up
    expect((await w.projection.ledger()).length).toBe(3);
    expect($(target, "#filter-projection-status").textContent).toMatch(/Tagged 3 message/);
    expect(disabled(target, "filter-project")).toBe(false);
    expect(disabled(target, "filter-notice-ack")).toBe(false);
  });

  it("the control comes back when the confirmation is declined", async () => {
    const h = held();
    const w = world({ permissions: new FakePermissions(true).grantAll(), confirmation: h.confirmation });
    const { target } = mount(w);
    await withMatches(w, target);
    click(target, "filter-project");
    await settle(40);
    expect(disabled(target, "filter-project")).toBe(true);
    h.release(false);
    await settle(40);
    expect(disabled(target, "filter-project")).toBe(false);
    expect(w.mailbox.tagFolderMembers("tbas_result")).toEqual([]);
  });

  it("the control comes back when the projection throws", async () => {
    const w = world({ permissions: new FakePermissions(true).grantAll() });
    const failing = wrapProjection(w.projection, { project: () => Promise.reject(new Error("boom")) });
    const { target } = mount(w, { projection: failing });
    await withMatches(w, target);
    click(target, "filter-project");
    await settle(40);
    expect($(target, "#filter-projection-status").textContent).toMatch(/Tagging failed/);
    expect(disabled(target, "filter-project")).toBe(false);
  });

  it("the control comes back when the notice is not yet acknowledged (nothing was started)", async () => {
    const w = world({ permissions: new FakePermissions(true).grantAll(), acknowledged: false });
    const { target } = mount(w);
    await withMatches(w, target);
    click(target, "filter-project");
    await settle(40);
    expect($(target, "#filter-notice").hasAttribute("hidden")).toBe(false);
    expect(disabled(target, "filter-project")).toBe(false);
  });

  it("a double click on the acknowledgement acknowledges once and projects once; the control is off while pending", async () => {
    const h = held();
    const w = world({ permissions: new FakePermissions(true).grantAll(), confirmation: h.confirmation, acknowledged: false });
    let acknowledgements = 0;
    const counting = wrapProjection(w.projection, { acknowledgeTagSync: () => (acknowledgements++, w.projection.acknowledgeTagSync()) });
    const { target } = mount(w, { projection: counting });
    await withMatches(w, target);
    click(target, "filter-project");
    await settle(40);
    click(target, "filter-notice-ack");
    click(target, "filter-notice-ack");
    await settle(40);
    expect(acknowledgements).toBe(1);
    expect(w.confirmation.requests).toHaveLength(1);
    expect(disabled(target, "filter-notice-ack")).toBe(true);
    h.release(true);
    await settle(60);
    expect(w.mailbox.tagFolderMembers("tbas_result")).toHaveLength(3);
    expect(disabled(target, "filter-notice-ack")).toBe(false);
  });

  it("the control comes back when saving the acknowledgement fails", async () => {
    const w = world({ permissions: new FakePermissions(true).grantAll(), acknowledged: false });
    const failing = wrapProjection(w.projection, { acknowledgeTagSync: () => Promise.reject(new Error("storage")) });
    const { target } = mount(w, { projection: failing });
    await withMatches(w, target);
    click(target, "filter-project");
    await settle(40);
    click(target, "filter-notice-ack");
    await settle(40);
    expect(disabled(target, "filter-notice-ack")).toBe(false);
    expect($(target, "#filter-projection-status").textContent).toMatch(/could not be saved/);
    expect(w.mailbox.effectCount).toBe(0);
  });
});

describe("the projection is bound to the result shown when Tag matches was clicked", () => {
  async function withMatches(target: Element) {
    setValue(target, "filter-condition", "invoice");
    setValue(target, "filter-scope", "lastDays");
    setValue(target, "filter-days", "30");
    await preview(target);
    await settle();
  }
  const disabled = (target: Element, id: string) => $(target, `#${id}`).hasAttribute("disabled");

  it("a rerun that completes while the tag-sync notice waits drops the pending projection: the new result is never tagged by the old click", async () => {
    const w = world({ permissions: new FakePermissions(true).grantAll(), acknowledged: false });
    const { target } = mount(w);
    await withMatches(target); // matches: messages 1, 3, 5
    click(target, "filter-project");
    await settle(40);
    const notice = $(target, "#filter-notice");
    expect(notice.hasAttribute("hidden")).toBe(false);

    // The user runs the filter again (a narrower scope, one match) while the notice is up.
    w.mailbox.selected = [w.mailbox.numericId(w.uids[3]!)];
    setValue(target, "filter-scope", "selected");
    await preview(target);
    await settle(40);
    expect($(target, "#filter-status").textContent).toMatch(/1 match/);
    expect(notice.hasAttribute("hidden")).toBe(true); // the notice belonged to the old result
    expect(disabled(target, "filter-run")).toBe(false);
    expect(disabled(target, "filter-notice-ack")).toBe(false);
    expect(disabled(target, "filter-project")).toBe(false); // the new result can be tagged by its own click

    // A late acknowledgement click (the notice was open a moment ago) tags nothing: not the new set, and not the old one either.
    click(target, "filter-notice-ack");
    await settle(60);
    expect(w.mailbox.effectCount).toBe(0);
    expect(w.mailbox.tagFolderMembers("tbas_result")).toEqual([]);
    expect(w.confirmation.requests).toEqual([]);

    // Tagging the new result is a fresh, explicit click.
    click(target, "filter-project");
    await settle(40);
    expect(notice.hasAttribute("hidden")).toBe(false);
    click(target, "filter-notice-ack");
    await settle(60);
    expect(w.mailbox.tagFolderMembers("tbas_result")).toEqual([w.uids[3]!]);
  });

  it("an acknowledgement that finishes after a rerun began does not tag the result of that rerun", async () => {
    const w = world({ permissions: new FakePermissions(true).grantAll(), acknowledged: false });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const slow = wrapProjection(w.projection, { acknowledgeTagSync: async () => (await held, w.projection.acknowledgeTagSync()) });
    const { target } = mount(w, { projection: slow });
    await withMatches(target);
    click(target, "filter-project");
    await settle(40);
    click(target, "filter-notice-ack"); // saving the acknowledgement is slow
    await settle(20);
    expect(disabled(target, "filter-run")).toBe(true); // Run stays off for the whole projection flow
    await preview(target); // a click that reaches the handler anyway starts nothing
    await settle(40);
    expect(w.model.requests.length).toBeGreaterThan(0);
    const asked = w.model.requests.length;
    release();
    await settle(80);
    expect(w.model.requests.length).toBe(asked); // no second run happened
    expect(w.mailbox.tagFolderMembers("tbas_result").sort()).toEqual([w.uids[1]!, w.uids[3]!, w.uids[5]!].sort()); // exactly the originally displayed set
    expect(disabled(target, "filter-run")).toBe(false);
  });

  it("a rerun that begins while the permission check is pending is not started, and the original click tags exactly the displayed set", async () => {
    const w = world({ permissions: new FakePermissions(true).grantAll() });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const slow = wrapProjection(w.projection, { isEnabled: async () => (await held, w.projection.isEnabled()) });
    const { target } = mount(w, { projection: slow });
    await withMatches(target);
    const asked = w.model.requests.length;
    click(target, "filter-project");
    await settle(20);
    expect(disabled(target, "filter-run")).toBe(true);
    w.mailbox.selected = [w.mailbox.numericId(w.uids[3]!)];
    setValue(target, "filter-scope", "selected");
    await preview(target);
    await settle(40);
    expect(w.model.requests.length).toBe(asked);
    release();
    await settle(80);
    expect(w.mailbox.tagFolderMembers("tbas_result").sort()).toEqual([w.uids[1]!, w.uids[3]!, w.uids[5]!].sort());
  });

  it("\"Not now\" while the acknowledgement is being saved cancels the projection: nothing is tagged or cleaned", async () => {
    const w = world({ permissions: new FakePermissions(true).grantAll(), acknowledged: false });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const slow = wrapProjection(w.projection, { acknowledgeTagSync: async () => (await held, w.projection.acknowledgeTagSync()) });
    const { target } = mount(w, { projection: slow });
    await withMatches(target);
    click(target, "filter-project");
    await settle(40);
    click(target, "filter-notice-ack"); // saving the acknowledgement is slow
    await settle(20);
    click(target, "filter-notice-cancel"); // the user changes their mind while it is saved
    release();
    await settle(80);
    expect(w.mailbox.effectCount).toBe(0);
    expect(w.mailbox.tagFolderMembers("tbas_result")).toEqual([]);
  });

  it("\"Not now\" drops the pending projection: a later acknowledgement click tags nothing", async () => {
    const w = world({ permissions: new FakePermissions(true).grantAll(), acknowledged: false });
    const { target } = mount(w);
    await withMatches(target);
    click(target, "filter-project");
    await settle(40);
    click(target, "filter-notice-cancel");
    click(target, "filter-notice-ack");
    await settle(60);
    expect(w.mailbox.effectCount).toBe(0);
    expect(await w.service().tagSyncAcknowledged()).toBe(false);
  });
});

describe("the browser.permissions namespace is absent", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("Allow tagging messages and Allow reading mail show the denial message and nothing throws out of the click handler", async () => {
    (globalThis as unknown as { browser: unknown }).browser = {};
    const w = world();
    const gate = createBrowserPermissionGate();
    const projection = new ProjectionServiceImpl({ records: w.records, resolver: w.resolver, permissions: gate, clock: w.clock });
    const { target } = mount(w, { enableProjection: () => projection.enable(), requestReadAccess: () => requestReadAccess(gate) });
    const errors: unknown[] = [];
    const onError = (e: ErrorEvent) => (errors.push(e.error), e.preventDefault());
    window.addEventListener("error", onError);
    try {
      click(target, "filter-enable");
      click(target, "filter-allow-read");
      await settle();
    } finally {
      window.removeEventListener("error", onError);
    }
    expect(errors).toEqual([]);
    expect($(target, "#filter-projection-status").textContent).toMatch(/not granted/);
    expect($(target, "#filter-status").textContent).toMatch(/not allowed/);
  });

  it("a dependency that throws synchronously still ends in a message, not a throw", async () => {
    const w = world();
    const { target } = mount(w, {
      enableProjection: () => {
        throw new Error("no api");
      },
      requestReadAccess: () => {
        throw new Error("no api");
      },
    });
    const errors: unknown[] = [];
    const onError = (e: ErrorEvent) => (errors.push(e.error), e.preventDefault());
    window.addEventListener("error", onError);
    try {
      click(target, "filter-enable");
      click(target, "filter-allow-read");
      await settle();
    } finally {
      window.removeEventListener("error", onError);
    }
    expect(errors).toEqual([]);
    expect($(target, "#filter-projection-status").textContent).toMatch(/could not be requested/);
    expect($(target, "#filter-status").textContent).toMatch(/could not be requested/);
  });
});

describe("partly evaluated messages are shown as such", () => {
  it("the status counts them and the affected match is marked; the unaffected ones are not", async () => {
    const w = world();
    w.mailbox.add("acct", "/Inbox", { headerMessageId: "long@example.test", date: NOW - 60_000, author: "Bob <bob@example.test>", subject: "Very long", size: 99_999, text: `invoice ${"padding ".repeat(2000)}` });
    const { target } = mount(w);
    setValue(target, "filter-condition", "invoice");
    setValue(target, "filter-scope", "lastDays");
    setValue(target, "filter-days", "30");
    await preview(target);
    await settle();
    expect($(target, "#filter-status").textContent).toMatch(/1 message\(s\) were only partly evaluated \(too long\)/);
    const items = [...$(target, "#filter-matches-title + ul").children].map((li) => li.textContent!);
    expect(items.filter((t) => /only partly evaluated/.test(t))).toHaveLength(1);
    expect(items.find((t) => /only partly evaluated/.test(t))).toMatch(/^Very long/);
    expect(items).toHaveLength(4);
  });
});

describe("every background request carries an abort signal, and unmounting aborts the ones in flight", () => {
  type Kind = "status" | "run" | "project" | "cleanup" | "acknowledge";
  /** A background that holds `held` until its signal aborts and answers the rest at once (enough to reach the held step). */
  function holding(held: Kind) {
    const seen: Array<{ type: string; signal: AbortSignal | undefined }> = [];
    const answers: Record<Kind, JsonValue> = {
      status: { ok: true, destination: { signature: { provider: "ollama", model: "m", endpoint: null }, text: "Ollama (m)", permitted: true }, handoff: null },
      run: { ok: true, resultId: "r-1", result: { status: "completed", matches: [{ subject: "S", from: "F", reason: "R", partial: false }], nonMatches: 0, errors: [], truncated: false, partlyEvaluated: 0 }, source: null },
      project: { ok: false, error: "notice_required" },
      cleanup: { ok: true, report: { removed: 0, missing: 0, remaining: 0 } },
      acknowledge: { ok: true },
    };
    const background: FilterViewDeps["background"] = {
      request: (type, _payload, options = {}) => {
        seen.push({ type, signal: options.signal });
        if (type !== held) return Promise.resolve(answers[type as Kind]);
        return new Promise((_, reject) => options.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
      },
    };
    return { seen, background };
  }
  /** The clicks that lead to a `held` request, after the status answered. */
  const steps: Record<Kind, string[]> = { status: [], run: ["filter-run"], project: ["filter-run", "filter-project"], cleanup: ["filter-cleanup"], acknowledge: ["filter-run", "filter-project", "filter-notice-ack"] };

  it.each(Object.keys(steps) as Kind[])("%s", async (held) => {
    const { seen, background } = holding(held);
    const target = document.createElement("div");
    document.body.append(target);
    const unmount = renderFilterView(target, { background, requestReadAccess: async () => ({ granted: true, message: "" }), enableProjection: async () => ({ enabled: true, message: "" }) });
    await settle(5);
    for (const id of steps[held]) {
      click(target, id);
      await settle(5);
    }
    const inFlight = seen.find((s) => s.type === held);
    expect(inFlight, `a ${held} request was sent`).toBeDefined();
    expect(seen.every((s) => s.signal !== undefined)).toBe(true);
    expect(inFlight!.signal!.aborted).toBe(false);
    unmount();
    expect(inFlight!.signal!.aborted).toBe(true);
  });
});

describe("preview readiness and independent cleanup", () => {
  it("binds a preview to the displayed inputs and ignores clicks during initial, focus and handoff refreshes", async () => {
    const target = document.createElement("div");
    const statuses: Array<(answer: JsonValue) => void> = [];
    const runs: unknown[] = [];
    const signature = { provider: "ollama", model: "m", endpoint: null };
    const current = { ok: true, destination: { signature, text: "current", permitted: true }, handoff: { id: "h", count: 2 } };
    const unmount = renderFilterView(target, { ...world().deps(), background: {
      request(type, payload) {
        if (type === "status") return new Promise<JsonValue>(resolve => statuses.push(resolve));
        runs.push(payload);
        return Promise.resolve({ ok: true, result: { status: "completed", matches: [], nonMatches: 2, errors: [], partlyEvaluated: 0 } });
      },
    } });
    try {
      const preview = $<HTMLButtonElement>(target, "#filter-run");
      expect(preview.disabled).toBe(true);
      click(target, "filter-run");
      window.dispatchEvent(new Event("focus"));
      click(target, "filter-run");
      statuses[1]!({ ok: true, destination: { signature, text: "denied", permitted: false } });
      await settle(0);
      statuses[0]!(current);
      await settle(0);
      expect(preview.disabled).toBe(true);
      expect(target.textContent).toContain("denied");
      click(target, "filter-run");
      window.dispatchEvent(new Event("focus"));
      statuses[2]!(current);
      await settle(0);
      expect(preview.disabled).toBe(false);
      expect(runs).toEqual([]);
      const model = $<HTMLInputElement>(target, "#filter-model");
      model.value = "override";
      model.dispatchEvent(new Event("draftrestore"));
      expect(model.closest("details")?.open).toBe(true);
      setValue(target, "filter-condition", "invoice");
      preview.click();
      model.value = "changed";
      setValue(target, "filter-condition", "new");
      setValue(target, "filter-scope", "unread");
      expect(runs).toEqual([{ condition: "invoice", scope: { kind: "handoff", id: "h" }, model: "override", destination: signature }]);
      await settle(0);
      expect(preview.disabled).toBe(true);
      click(target, "filter-run");
      statuses[3]!({ ...current, handoff: null });
      await settle(0);
      expect(preview.disabled).toBe(false);
      expect(runs).toHaveLength(1);
    } finally { unmount(); }
  });

  it("allows retrying tag permissions without a model and serializes cleanup against other actions", async () => {
    const target = document.createElement("div");
    let finish!: (answer: JsonValue) => void;
    const calls: string[] = [];
    const enableProjection = vi.fn(async () => ({ enabled: true, message: "enabled" }));
    const unmount = renderFilterView(target, { ...world().deps(), enableProjection, background: {
      request(type) {
        calls.push(type);
        if (type === "status") return Promise.resolve({ ok: true, destination: null });
        return new Promise<JsonValue>(resolve => { finish = resolve; });
      },
    } });
    await settle(0);
    expect($(target, "#filter-retry-tags").closest("[hidden]")).toBeNull();
    click(target, "filter-retry-tags");
    expect(enableProjection).toHaveBeenCalledOnce();
    await settle(0);
    click(target, "filter-cleanup");
    expect($(target, ".filter-task").getAttribute("data-running")).toBe("true");
    for (const id of ["filter-cleanup", "filter-retry-tags", "filter-project", "filter-run"]) {
      expect($<HTMLButtonElement>(target, "#" + id).disabled).toBe(true);
      click(target, id);
    }
    expect(calls).toEqual(["status", "cleanup"]);
    expect(enableProjection).toHaveBeenCalledOnce();
    finish({ ok: true, report: { removed: 1, missing: 0, remaining: 0 } });
    await settle(0);
    expect($<HTMLButtonElement>(target, "#filter-cleanup").disabled).toBe(false);
    expect($<HTMLButtonElement>(target, "#filter-run").disabled).toBe(true);
    unmount();
  });
});
