import type { SettingsModel } from "../application";
import { button, h, status } from "./dom";
import { indexingStatus, renderIndexingSection } from "./settings-indexing";
import { renderMcpSection } from "./settings-mcp";
import { renderModelSection } from "./settings-model";
import { captureFormState, markBaseline, restoreFormState, run, section, type RefreshNotice, type SettingsActions } from "./settings-shared";

export { createIndexingPoller, JOB_GONE_TEXT, JOB_STALE_TEXT, OLD_INDEX_STALE_TEXT, oldIndexText, renderIndexingSection } from "./settings-indexing";
export { MCP_SERVER_CHANGED_TEXT, MCP_SERVER_UNCONFIRMED_TEXT, renderMcpSection } from "./settings-mcp";
export { keptText, readModelForm, renderModelSection } from "./settings-model";
export { mcpServerToken, outcomeLine, type RefreshNotice, type SettingsActions } from "./settings-shared";

// The settings page as pure render functions: a model (`loadSettingsModel`) and a set of actions in, DOM out. No function here
// reads a global, a storage or the network, so every section renders in a test with a plain model and recording actions.

/** One notice, or several (a redraw that folds the outcomes of actions in different sections). */
export type RefreshNotices = RefreshNotice | readonly RefreshNotice[];
const noticeList = (notices: RefreshNotices | undefined): RefreshNotice[] => (notices === undefined ? [] : Array.isArray(notices) ? [...(notices as readonly RefreshNotice[])] : [notices as RefreshNotice]);
/** Folds `later` over `earlier`: one notice per section, the newest wins. */
export function foldNotices(earlier: RefreshNotices | undefined, later: RefreshNotices | undefined): RefreshNotices | undefined {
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

/** Clear all local data: a confirmation step, then the ordered clear with its outcome (and a way to go on when tags could not be removed). */
export function renderClearAllSection(doc: Document, actions: SettingsActions): HTMLElement {
  const ui = status(doc);
  const confirmBox = h(doc, "input", { id: "clear-all-confirm", attrs: { type: "checkbox" } });
  const retry = h(doc, "div", { class: "row" });
  const clear = (force: boolean) =>
    // The page is redrawn only after a clear that succeeded: a redraw replaces the sections, and with them the "incomplete" message and its
    // "Clear anyway" button, which the user still needs after `cleanup_incomplete` (nothing was deleted, so there is nothing new to show).
    run(ui, "Clearing...", actions.clearAll({ force }).then((outcome) => { if (outcome.status === "cleared") actions.refresh(); return outcome; }), (outcome) => {
      retry.replaceChildren();
      if (outcome.status === "cleared") return { text: outcome.tagsLeft > 0 ? `Everything was cleared. ${outcome.tagsLeft} result tag(s) stay on messages.` : "Everything was cleared.", kind: "ok" as const };
      if (outcome.status === "cleanup_incomplete") {
        retry.append(button(doc, "Clear anyway and leave the tags", () => clear(true), { kind: "danger" }));
        return { text: outcome.message, kind: "error" as const };
      }
      return { text: outcome.message, kind: "error" as const };
    });
  return section(doc, "section-clear-all", "Clear all local data",
    h(doc, "p", { text: "Removes the index, jobs, settings, saved keys and credentials, and the result tags this extension added to messages. Uninstalling the extension without clearing can leave result tags on messages." }),
    h(doc, "div", { class: "field check" }, confirmBox, h(doc, "label", { text: "I want to delete all local data of this extension.", attrs: { for: "clear-all-confirm" } })),
    button(doc, "Clear all local data", () => {
      if (!confirmBox.checked) return ui.show("Tick the box to confirm first.", "error");
      clear(false);
    }, { kind: "danger" }),
    retry,
    ui.el,
  );
}

/** The whole settings page: model, embedding, MCP, indexing, rerun onboarding, clear all (AC-SET-1). */
export function renderSettings(doc: Document, model: SettingsModel, actions: SettingsActions): HTMLElement {
  return h(doc, "div", { class: "settings" },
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
    const line = status(doc);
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
export function mountModuleSections(doc: Document, parent: HTMLElement, specs: ReadonlyArray<{ id: string; title: string; mount(target: Element): void | (() => void) }>): () => void {
  const unmounts: Array<() => void> = [];
  for (const spec of specs) {
    const body = h(doc, "div", { class: "module-section" });
    parent.append(section(doc, `section-module-${spec.id}`, spec.title, body));
    try {
      const unmount = spec.mount(body);
      if (typeof unmount === "function") unmounts.push(unmount);
    } catch {
      body.textContent = "This section could not be shown.";
    }
  }
  return () => {
    for (const unmount of unmounts.splice(0)) {
      try {
        unmount();
      } catch {
        /* the page is going away */
      }
    }
  };
}
