import type { ClearOutcome, SettingsModel, TagsLeft } from "../application";
import { button, h, status } from "./dom";
import { indexingStatus, renderIndexingSection } from "./settings-indexing";
import { renderMcpSection } from "./settings-mcp";
import { renderModelSection } from "./settings-model";
import { captureFormState, markBaseline, restoreFormState, run, section, SECTION_IDS, type RefreshNotice, type SettingsActions } from "./settings-shared";

export { createIndexingPoller, JOB_GONE_TEXT, JOB_STALE_TEXT, OLD_INDEX_STALE_TEXT, oldIndexText, renderIndexingSection } from "./settings-indexing";
export { MCP_SERVER_CHANGED_TEXT, MCP_SERVER_UNCONFIRMED_TEXT, renderMcpSection } from "./settings-mcp";
export { keptText, readModelForm, renderModelSection } from "./settings-model";
export { mcpServerToken, outcomeLine, type RefreshNotice, type SettingsActions } from "./settings-shared";

// The settings page as pure render functions: a model (`loadSettingsModel`) and a set of actions in, DOM out. No function here
// reads a global, a storage or the network, so every section renders in a test with a plain model and recording actions.

/** One notice, or several (a redraw that folds the outcomes of actions in different sections). */
type RefreshNotices = RefreshNotice | readonly RefreshNotice[];
const noticeList = (notices: RefreshNotices | undefined): RefreshNotice[] => (notices === undefined ? [] : Array.isArray(notices) ? [...(notices as readonly RefreshNotice[])] : [notices as RefreshNotice]);
/** Folds `later` over `earlier`: one notice per section, the newest wins. */
function foldNotices(earlier: RefreshNotices | undefined, later: RefreshNotices | undefined): RefreshNotices | undefined {
  const bySection = new Map<string, RefreshNotice>();
  for (const n of [...noticeList(earlier), ...noticeList(later)]) bySection.set(n.section ?? "", n);
  const all = [...bySection.values()];
  return all.length === 0 ? undefined : all.length === 1 ? all[0]! : all;
}

const sectionOf = (token: string): string => token.split("/", 1)[0]!;

function renderOnboardingSection(doc: Document, model: SettingsModel["onboarding"], actions: SettingsActions): HTMLElement {
  const ui = status(doc);
  return section(doc, "section-onboarding", "Setup",
    h(doc, "p", { text: model.completed ? "Setup is complete." : "Setup has not been completed." }),
    button(doc, "Run setup again", () => run(ui, "Opening...", actions.rerunOnboarding(), () => ({ text: "Setup opened.", kind: "ok" as const }))),
    ui.el,
  );
}

/** The line for host permissions a clear did not give up (housekeeping the clear's deadline cut off, or a removal that failed). */
const permissionsKeptLine = (kept: readonly string[]): string =>
  kept.length === 0 ? "" : ` ${kept.length} site permission(s) of this extension were not given up; you can remove them in Thunderbird's add-on settings, or run Clear all again.`;

/** The line for a clear that could not read which site permissions it holds, so it cannot say they were all given up. */
const permissionsUnknownLine = (unknown: boolean | undefined): string =>
  unknown ? " This extension could not confirm which site permissions it still holds: check them under Add-ons Manager, this extension, Permissions, and remove any you no longer want, or run Clear all again." : "";

/** The line for result tags a clear left on messages (a forced clear past tags it could not remove, or one that left them uncounted). */
const tagsLeftLine = (tagsLeft: TagsLeft): string =>
  tagsLeft === "unknown" ? " Some result tags may stay on messages (how many is not known); you can remove them in Thunderbird by hand." : tagsLeft > 0 ? ` ${tagsLeft} result tag(s) stay on messages.` : "";

/**
 * The last Clear-all outcome of a page (keyed by its actions) that still tells the user something: a warning, a way on. Every redraw replaces
 * this section, so it draws that outcome again (its line and its button); a new click forgets it, and an outcome that needs nothing more is not kept.
 * A carried button is destructive, so like every clear it runs only while the confirmation box, as this section is drawn now, is ticked.
 */
const carriedClear = new WeakMap<SettingsActions, ClearOutcome>();
const needsUser = (outcome: ClearOutcome): boolean => !(outcome.status === "cleared" && outcome.permissionsKept.length === 0 && outcome.tagsLeft === 0 && outcome.permissionsUnknown !== true);

const ALL_SECTIONS = [...Object.values(SECTION_IDS), "section-onboarding"];
/**
 * Whether a clear that failed at `step` may have deleted what a section shows. The steps before the store deletion delete nothing a section shows
 * (`cancel_jobs` stops work, `projection_cleanup` removes result tags, `delete_ledger` deletes the tag ledger, which no section reads), so the forms
 * keep what the user typed (the indexing poll, running while a job is active, shows the jobs it stopped). From `delete_stores` on (jobs, vectors, records, MCP servers, then
 * every setting and credential), part of the step may be done, so every section is drawn from what is stored, as after a whole clear.
 */
const failedRedraw = (step: Extract<ClearOutcome, { status: "failed" }>["failedStep"]): boolean => step !== "cancel_jobs" && step !== "projection_cleanup" && step !== "delete_ledger";

/** Clear all local data: a confirmation step, then the ordered clear with its outcome (and a way to go on: past tags that could not be removed or a tag cleanup that was cut off, or a retry while work had not stopped). */
export function renderClearAllSection(doc: Document, actions: SettingsActions): HTMLElement {
  const ui = status(doc);
  const confirmBox = h(doc, "input", { id: "clear-all-confirm", attrs: { type: "checkbox" } });
  const retry = h(doc, "div", { class: "row" });
  /** The outcome's line, with its way on (if any) put into `retry`. */
  const present = (outcome: ClearOutcome): { text: string; kind: "ok" | "error" } => {
    retry.replaceChildren();
    const kept = outcome.status === "cleared" || outcome.status === "cleared_unconfirmed" ? permissionsKeptLine(outcome.permissionsKept) + permissionsUnknownLine(outcome.permissionsUnknown) : "";
    if (outcome.status === "cleared") return { text: "Everything was cleared." + tagsLeftLine(outcome.tagsLeft) + kept, kind: kept ? "error" : "ok" };
    if (outcome.status === "cleanup_incomplete") {
      retry.append(button(doc, "Clear anyway and leave the tags", () => clear({ force: true }), { kind: "danger" }));
      return { text: outcome.message, kind: "error" };
    }
    // A tag cleanup the deadline cut off: a retry goes on where it stopped; one that can never finish in time is passed by leaving the remaining tags.
    if (outcome.status === "cleanup_cut_off") {
      retry.append(button(doc, "Try again", () => clear({ force: false })), button(doc, "Clear anyway and leave the remaining tags", () => clear({ force: true, leaveTags: true }), { kind: "danger" }));
      return { text: outcome.message, kind: "error" };
    }
    // Work that had not stopped may still write: a forced clear would stop at the same place, so the way on is an ordinary retry.
    if (outcome.status === "work_running" || outcome.status === "cleared_unconfirmed") retry.append(button(doc, "Try again", () => clear({ force: false })));
    if (outcome.status === "cleared_unconfirmed") return { text: outcome.message + tagsLeftLine(outcome.tagsLeft) + kept, kind: "error" };
    return { text: outcome.message, kind: "error" };
  };
  /** Every clear, first or a way on, needs the box ticked now (D3 (b)); the tick is used up, so the next clear asks for it again. */
  const clear = (mode: { force: boolean; leaveTags?: true }): void => {
    if (!confirmBox.checked) return ui.show("Tick the box to confirm first.", "error");
    confirmBox.checked = false;
    carriedClear.delete(actions);
    // The page is redrawn only after a clear that may have deleted something a section shows: after `cleanup_incomplete`, `cleanup_cut_off` or
    // `work_running` nothing was deleted, so there is nothing new to show, and a redraw would throw away what the user has typed and not saved.
    // `cleared_unconfirmed` deleted everything, and a `failed` clear redraws what its failed step may already have deleted (`failedRedraw`). The
    // outcome is carried before the redraw is asked for, so this section draws it again.
    run(ui, "Clearing...", actions.clearAll({ ...mode, confirmed: true }).then((outcome) => {
      if (needsUser(outcome)) carriedClear.set(actions, outcome);
      if (outcome.status === "cleared") actions.refresh();
      else if (outcome.status === "cleared_unconfirmed") actions.refresh(ALL_SECTIONS);
      else if (outcome.status === "failed" && failedRedraw(outcome.failedStep)) actions.refresh(ALL_SECTIONS);
      return outcome;
    }), present);
  };
  const carried = carriedClear.get(actions);
  if (carried !== undefined) {
    const line = present(carried);
    ui.show(line.text, line.kind);
  }
  return section(doc, "section-clear-all", "Clear all local data",
    h(doc, "p", { text: "Removes the index, jobs, settings, saved keys and credentials, and the result tags this extension added to messages. Uninstalling the extension without clearing can leave result tags on messages." }),
    h(doc, "div", { class: "field check" }, confirmBox, h(doc, "label", { text: "I want to delete all local data of this extension.", attrs: { for: "clear-all-confirm" } })),
    button(doc, "Clear all local data", () => clear({ force: false }), { kind: "danger" }),
    retry,
    ui.el,
  );
}

function renderAccountsSection(doc: Document, accounts: SettingsModel["accounts"], actions: SettingsActions): HTMLElement {
  const ui = status(doc);
  const rows = accounts?.map((account, index) => {
    const input = h(doc, "input", { id: `account-active-${index}`, attrs: { type: "checkbox" } });
    input.checked = account.active;
    input.addEventListener("change", async () => {
      const wanted = input.checked;
      input.disabled = true;
      try {
        await actions.setAccountActive?.(account.id, wanted);
        actions.refresh(["section-accounts"]);
      } catch {
        input.checked = !wanted;
        ui.show("The account setting could not be saved.", "error");
      } finally {
        input.disabled = false;
      }
    });
    input.disabled = actions.setAccountActive === undefined;
    return h(doc, "div", { class: "field check" }, input, h(doc, "label", { text: account.name, attrs: { for: input.id } }));
  }) ?? [];
  return section(doc, "section-accounts", "Mail accounts",
    h(doc, "p", { text: "Enable the accounts this extension may use. Disabling an account keeps its local data." }),
    ...(rows.length ? rows : [h(doc, "p", { text: accounts ? "No mail accounts found." : "Mail accounts are unavailable." })]),
    ...(!accounts && actions.requestAccountAccess ? [button(doc, "Grant mail access", () => {
      run(ui, "Requesting mail access...", actions.requestAccountAccess!().then(granted => {
        if (granted) actions.refresh(["section-accounts"]);
        return granted;
      }), granted => ({ text: granted ? "Mail access granted." : "Mail access was declined.", kind: granted ? "ok" : "error" }));
    })] : []),
    ui.el,
  );
}

/** The whole settings page: model, embedding, MCP, indexing, rerun onboarding, clear all (AC-SET-1). */
export function renderSettings(doc: Document, model: SettingsModel, actions: SettingsActions): HTMLElement {
  return h(doc, "div", { class: "settings" },
    renderAccountsSection(doc, model.accounts, actions),
    renderModelSection(doc, model.generative, actions),
    renderModelSection(doc, model.embedding, actions),
    renderMcpSection(doc, model.mcp, actions),
    renderIndexingSection(doc, model.indexing, actions),
    renderOnboardingSection(doc, model.onboarding, actions),
    renderClearAllSection(doc, actions),
  );
}

/**
 * Draws the settings page again after an action changed persisted state. Sections named in `affected` are drawn from scratch (their saved
 * values, no typed credentials); every other section keeps the edits the user has not saved. `affected` omitted: everything is drawn from
 * scratch (a clear removed everything the forms described). `notice` is carried into the first affected section.
 */
export function redrawSettings(doc: Document, container: HTMLElement, model: SettingsModel, actions: SettingsActions, affected?: readonly string[], notice?: RefreshNotices): HTMLElement {
  const previous = container.firstElementChild;
  const state = previous && affected !== undefined ? captureFormState(previous) : undefined;
  const page = renderSettings(doc, model, actions);
  markBaseline(page);
  if (state) restoreFormState(page, state, new Set(affected));
  // The outcome that caused this redraw (a failure after a committed save, say) is shown in the section it concerns, which was drawn from scratch.
  // Each outcome is shown in the section it came from (`notice.section`), never in whichever section happens to be named first.
  for (const n of noticeList(notice)) {
    const id = n.section ?? (affected?.[0] === undefined ? undefined : sectionOf(affected[0]));
    const target = id === undefined ? null : page.querySelector(`#${id}`);
    if (!target) continue;
    // A job poll keeps this status node and subsequent actions replace its message.
    const line = indexingStatus.get(target) ?? status(doc);
    line.show(n.text, n.kind, n.hint);
    (target.querySelector("h2") ?? target.firstChild)?.after(line.el);
  }
  container.replaceChildren(page);
  return page;
}

/**
 * The settings page's one redraw path: `load` reads the model (it awaits storage and the background), `apply` draws it. Only the NEWEST request
 * draws: a model that arrives after a newer request started is dropped, so a slow read can never put an older state over a newer one. A dropped
 * request's sections are not lost: what it was going to redraw (`affected`, and its `notice`) is folded into the request that supersedes it, so the
 * newer draw replaces every section either of them named. `affected` omitted means everything.
 */
export function createSettingsRenderer(load: () => Promise<SettingsModel>, apply: (model: SettingsModel, affected: readonly string[] | undefined, notice: RefreshNotices | undefined) => void): (affected?: readonly string[], notice?: RefreshNotices) => Promise<void> {
  let generation = 0;
  /** What was requested and not yet drawn: `affected === undefined` is "everything". */
  let undrawn: { affected: Set<string> | undefined; notice: RefreshNotices | undefined } | undefined;
  return async (affected, notice) => {
    const mine = ++generation;
    undrawn = undrawn === undefined ? { affected: affected === undefined ? undefined : new Set(affected), notice } : { affected: undrawn.affected === undefined || affected === undefined ? undefined : new Set([...undrawn.affected, ...affected]), notice: foldNotices(undrawn.notice, notice) };
    const model = await load();
    if (mine !== generation) return; // a newer request is on its way and carries what this one wanted drawn
    const { affected: now, notice: carried } = undrawn;
    undrawn = undefined;
    apply(model, now === undefined ? undefined : [...now], carried);
  };
}

/**
 * Replaces the named sections of the live page with their drawing from `model`, and touches nothing else: every other section keeps its DOM nodes, so what
 * the user is typing there (a credential, a half-written URL, the focus and the caret) is not disturbed. Returns whether it replaced anything.
 */
export function refreshSections(doc: Document, container: HTMLElement, model: SettingsModel, actions: SettingsActions, ids: readonly string[]): boolean {
  const page = container.firstElementChild;
  if (!page) return false;
  const fresh = renderSettings(doc, model, actions);
  markBaseline(fresh);
  let replaced = false;
  for (const id of ids) {
    const old = page.querySelector(`#${id}`);
    // The indexing section is drawn again around its own status line (the poll must not wipe a pending or failed action's line).
    const kept = old ? indexingStatus.get(old) : undefined;
    const next = kept ? renderIndexingSection(doc, model.indexing, actions, kept) : fresh.querySelector(`#${id}`);
    if (old && next) {
      old.replaceWith(next);
      replaced = true;
    }
  }
  return replaced;
}

/**
 * Mounts the sections modules contributed (`ModuleHost.settingsSections()`) after the built-in ones, each in its own labelled
 * `<section>`. A module whose `mount` throws gets an error line in its own section and the others still mount. Returns one
 * function that unmounts everything (it revokes the interactive authority the host handed each module).
 */
export function mountModuleSections(doc: Document, parent: HTMLElement, specs: ReadonlyArray<{ id: string; title: string; mount(target: Element): void | (() => void) }>): (preserveDrafts?: boolean) => void {
  const unmounts: Array<(preserveDrafts: boolean) => void> = [];
  for (const spec of specs) {
    const body = h(doc, "div", { class: "module-section" });
    parent.append(section(doc, `section-module-${spec.id}`, spec.title, body));
    try {
      const unmount = spec.mount(body);
      if (typeof unmount === "function") unmounts.push((preserveDrafts) => {
        try {
          if (preserveDrafts) body.dispatchEvent(new Event("settingsrefresh"));
        } finally {
          unmount();
        }
      });
    } catch {
      body.textContent = "This section could not be shown.";
    }
  }
  return (preserveDrafts = false) => {
    for (const unmount of unmounts.splice(0)) {
      try {
        unmount(preserveDrafts);
      } catch {
        /* the page is going away */
      }
    }
  };
}
