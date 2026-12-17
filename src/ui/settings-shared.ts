import type { ClearOutcome, JobControlOutcome, McpAuthorizeOptions, McpForm, McpSaveOutcome, McpTestOutcome, McpToolDelta, McpToolsOutcome, McpToolsView, ModelForm, ModelSignature, RemoveOutcome, SaveOutcome, TestOutcome } from "../application";
import type { ModelRole } from "../domain";
import { h, type status } from "./dom";

// The permission rule (AC-PERM-1): a click handler reads its form and calls the action as its first statements, with no `await`
// before it. The action starts with `permissions.request` for the endpoint's origin, which the browser honours only while the
// click's user gesture is live. Awaiting anything first (a storage read, a confirm dialog) would lose the gesture.

/** An outcome line carried across a redraw. */
export interface RefreshNotice {
  text: string;
  kind: "ok" | "error";
  hint?: string;
  /** The section (element id) the outcome came from: the notice is shown in THAT section, whatever else is redrawn with it. Absent: the first affected section. */
  section?: string;
}

export interface SettingsActions {
  saveModel(role: ModelRole, form: ModelForm): Promise<SaveOutcome>;
  testModel(role: ModelRole, form: ModelForm): Promise<TestOutcome>;
  /** Bound to the configuration the page displayed (`ModelSignature`): a stored one that differs is `stale` and nothing is removed. */
  removeModel(role: ModelRole, expected: ModelSignature): Promise<RemoveOutcome>;
  /** "Reset kept settings": bound to the displayed signature and kept names (`ModelConfigView.kept`); another stored state is `stale` and nothing is changed. */
  resetModelOverrides(role: ModelRole, expected: ModelSignature, kept: readonly string[]): Promise<RemoveOutcome>;
  saveMcp(form: McpForm): Promise<McpSaveOutcome>;
  testMcp(form: McpForm): Promise<McpTestOutcome>;
  discoverMcp(form: McpForm): Promise<McpTestOutcome>;
  /** `authorizationServer`: the follow-up click that allows the server's authorization server's origin (AC-HARD-3) requests that origin and signs in. */
  authorizeMcp(form: McpForm, options?: McpAuthorizeOptions): Promise<McpTestOutcome>;
  /** A per-tool delta on the stored set, made on the displayed `revision` (MCP selection authority); `saved` carries the persisted set and the new revision. */
  setMcpTools(id: string, change: McpToolDelta, revision: string): Promise<McpToolsOutcome>;
  /**
   * Reads ONE server again (`McpService.snapshot`: its configuration, credentials counter, tools and revision from one answer) and redraws nothing but the tools: the
   * Retry of an unavailable list, so what the user typed into the server's form is not touched. The answer's `shown` is the server state its revision vouches for;
   * the page binds Disconnect and Remove to that revision only when `shown` is what the form displays. `undefined`: there is no such server. Rejects when the
   * background does not answer.
   */
  loadMcpTools(id: string): Promise<McpToolsView | undefined>;
  /** Bound to the server's displayed revision: another stored state is `stale` and nothing is changed. */
  disconnectMcp(id: string, revision: string): Promise<RemoveOutcome>;
  /** As `disconnectMcp`. */
  removeMcp(id: string, revision: string): Promise<RemoveOutcome>;
  /**
   * The job controls. Each carries the status the page displayed (`expect`) and resolves with what the background did: `applied`, `stale` (the job is in another
   * stage by now: another tab moved it, nothing changed) or `gone` (no such job any more). The section says "Done." only for `applied`.
   */
  pauseJob(id: string, expect: string): Promise<JobControlOutcome>;
  resumeJob(id: string, expect: string): Promise<JobControlOutcome>;
  /** Stops a queued, running or paused job within one batch; it keeps its checkpoint, and "Rebuild" or a new start of the same scope resumes it. */
  cancelJob(id: string, expect: string): Promise<JobControlOutcome>;
  rebuildJob(id: string, expect: string): Promise<JobControlOutcome>;
  /** Cancels all jobs and deletes vectors, jobs and selections. */
  clearIndex(): Promise<void>;
  /**
   * Deletes the vectors of every space other than the active one ("Remove old index"); resolves with how many. `expect`: the active space the section counted the
   * old index against (`IndexingSectionModel.oldIndexActive`); another one now is `stale` and nothing is removed.
   */
  removeOldIndex(expect: string): Promise<number | "stale">;
  /** Asks the user (a confirmation) and clears everything in the ordered sequence of AC-SEC-5. `leaveTags`: run no tag cleanup (the way on after `cleanup_cut_off`). */
  clearAll(options: { force: boolean; confirmed: true; leaveTags?: true }): Promise<ClearOutcome>;
  /** Opens the onboarding wizard again. */
  rerunOnboarding(): Promise<void>;
  /** Requests the mail read permissions (the click is the gesture). */
  allowMail(): Promise<{ granted: boolean; message: string }>;
  /**
   * Called after an action changed what the page shows. `affected` names the sections (their element ids) whose persisted state changed:
   * only those are drawn from scratch; the form input of every other section (including credentials typed and not yet saved) is kept
   * across the redraw (`redrawSettings`). Omitted: everything changed (local data was cleared), and nothing is kept.
   * `notice`: the outcome line of the action, which the redraw would otherwise replace with the section's fresh content: it is shown at the top of the first
   * section named in `affected`, so a failure that follows a committed save is still read.
   */
  refresh(affected?: readonly string[], notice?: RefreshNotice): void;
}

/**
 * What an affected entry names: a whole section (its element id) or ONE MCP server of the MCP section (`section-mcp/<id>`; the new-server form is
 * `section-mcp/`). A change of one server draws that server from scratch and keeps what the user typed in every other server's form and in the new-server form.
 */
export const mcpServerToken = (serverId: string): string => `section-mcp/${serverId}`;

export const SECTION_IDS = { generative: "section-generative", embedding: "section-embedding", mcp: "section-mcp", indexing: "section-indexing" } as const;

export const value = (root: ParentNode, name: string): string => (root.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`)?.value ?? "");

/** An outcome (save, test, MCP) as a status line: the sentence, its kind, and the hint when there is one. */
export function outcomeLine(outcome: SaveOutcome | TestOutcome | McpTestOutcome | McpSaveOutcome): { text: string; kind: "ok" | "error"; hint?: string } {
  const hint = "hint" in outcome ? outcome.hint : undefined;
  return { text: outcome.message, kind: outcome.status === "ok" || outcome.status === "saved" ? "ok" : "error", ...(hint ? { hint } : {}) };
}

/**
 * Runs an action and shows its outcome; a rejection is shown as a generic failure (never the raw error). A redraw (`actions.refresh`)
 * replaces every section, and with it the form input and the status line, so a handler asks for one only when persisted state
 * changed (the save, discovery or grant succeeded): a refused, denied or failed action keeps what the user typed and its message.
 */
export function run<T>(ui: StatusUi, pending: string, promise: Promise<T>, show: (result: T) => { text: string; kind: "ok" | "error"; hint?: string }, options: { once?: string } = {}): void {
  ui.show(pending, "info");
  // `once`: while this action is pending its own button is disabled, also in a section a poll draws again meanwhile: no duplicate of an action in flight.
  const key = options.once;
  if (key !== undefined) setPending(ui, key, 1);
  promise
    .then(
      (result) => {
        const line = show(result);
        ui.show(line.text, line.kind, line.hint);
      },
      () => ui.show("That did not work. Try again.", "error"),
    )
    .finally(() => {
      if (key !== undefined) setPending(ui, key, -1);
    });
}

export type StatusUi = ReturnType<typeof status>;
/** The actions in flight per status line, by key (`data-once` of the button that starts each). */
const pendingActions = new WeakMap<HTMLElement, Map<string, number>>();
const isPending = (ui: StatusUi, key: string): boolean => (pendingActions.get(ui.el)?.get(key) ?? 0) > 0;
/** Disables the buttons of `section` whose action is pending, and re-enables those the pending state disabled that no longer are. */
export function syncPending(ui: StatusUi, section: Element | null): void {
  for (const b of section?.querySelectorAll<HTMLButtonElement>("button[data-once]") ?? []) {
    const pending = isPending(ui, b.getAttribute("data-once")!);
    if (pending && !b.disabled) {
      b.disabled = true;
      b.setAttribute("data-busy", "");
    } else if (!pending && b.hasAttribute("data-busy")) {
      b.disabled = false;
      b.removeAttribute("data-busy");
    }
  }
}
function setPending(ui: StatusUi, key: string, delta: number): void {
  const map = pendingActions.get(ui.el) ?? new Map<string, number>();
  pendingActions.set(ui.el, map);
  map.set(key, Math.max(0, (map.get(key) ?? 0) + delta));
  syncPending(ui, ui.el.closest("section"));
}
/** `button` that names the action it starts (see `run`'s `once`). */
export const onceButton = (key: string, el: HTMLButtonElement): HTMLButtonElement => {
  el.setAttribute("data-once", key);
  return el;
};

/** A Remove or Disconnect outcome as a status line. */
export const removeLine = (o: RemoveOutcome): { text: string; kind: "ok" | "error" } => ({ text: o.message, kind: o.status === "removed" ? "ok" : "error" });
/** After a Remove or Disconnect: removed, the section shows what is stored now; stale, too (the page showed another state), with the outcome carried into the redraw. */
export function afterRemove(actions: SettingsActions, o: RemoveOutcome, affected: readonly string[], sectionId: string): RemoveOutcome {
  if (o.status === "removed") actions.refresh(affected);
  else if (o.status === "stale") actions.refresh(affected, { ...removeLine(o), section: sectionId });
  return o;
}

export function section(doc: Document, id: string, title: string, ...children: Array<Node | null | undefined>): HTMLElement {
  const headingId = `${id}-heading`;
  return h(doc, "section", { id, class: "card", attrs: { "aria-labelledby": headingId } }, h(doc, "h2", { id: headingId, text: title }), ...children);
}

type FieldElement = HTMLInputElement | HTMLSelectElement;
interface FieldState {
  value: string;
  checked: boolean;
  /** The field was submitted by an action that stores it (Save; for an MCP server also Test, Discover and Sign in, which save first) and changed since: the edit is newer than what the save stored. */
  editedSinceSubmit?: boolean;
}
type FormState = Map<string, FieldState>;

const isModuleSection = (section: Element): boolean => section.id.startsWith("section-module-");
/**
 * The form controls whose edits are drafts: what the user typed and has not saved. A control that saves itself on change (`data-autosaved`: the tool checkboxes)
 * is never a draft, so a redraw always shows what is stored, whatever another tab changed meanwhile.
 */
const fieldsOf = (page: ParentNode): Array<{ el: FieldElement; key: string; section: string; server: string }> => {
  const out: Array<{ el: FieldElement; key: string; section: string; server: string }> = [];
  for (const section of page.querySelectorAll("section[id]")) {
    if (isModuleSection(section)) continue;
    for (const el of section.querySelectorAll<FieldElement>("input[name]:not([data-autosaved]), select[name]:not([data-autosaved])")) {
      const server = el.closest("[data-server]")?.getAttribute("data-server") ?? "";
      const tail = el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio") ? el.value : "";
      out.push({ el, key: JSON.stringify([section.id, server, el.getAttribute("name"), tail]), section: section.id, server });
    }
  }
  return out;
};
const stateOf = (el: FieldElement): FieldState => ({ value: el.value, checked: el instanceof HTMLInputElement ? el.checked : false });

/**
 * What each field held when its form was last submitted. In memory only (a credential typed into a form is never written into the DOM): a redraw after the save
 * draws the section from storage, and a field whose value is still the submitted one shows what was stored, while a field the user changed after the submit
 * keeps the newer edit (the save's redraw comes later, after the background answered and the page waited).
 */
const submittedState = new WeakMap<Element, FieldState>();
/** Remembers every field of `root` as submitted and reads the form with `read` (synchronously: the click's gesture stays live). */
export function submitForm<T>(root: ParentNode, read: (root: ParentNode) => T): T {
  for (const el of root.querySelectorAll<FieldElement>("input[name]:not([data-autosaved]), select[name]:not([data-autosaved])")) submittedState.set(el, stateOf(el));
  return read(root);
}
const sameState = (a: FieldState, b: FieldState): boolean => a.value === b.value && a.checked === b.checked;

/** Marks every field of a freshly rendered page with the value it was rendered with: what differs from it later is the user's unsaved edit. */
export function markBaseline(page: ParentNode): void {
  for (const { el } of fieldsOf(page)) el.setAttribute("data-baseline", JSON.stringify(stateOf(el)));
}

/**
 * The fields the user changed (and has not saved) in `page`, by section, server and name: those that differ from what they were drawn with, and those changed
 * since their form was submitted (`editedSinceSubmit`). Credentials are kept in memory only, for the redraw.
 */
export function captureFormState(page: ParentNode): FormState {
  const state: FormState = new Map();
  for (const { el, key } of fieldsOf(page)) {
    const baseline = el.getAttribute("data-baseline");
    const now = stateOf(el);
    const submitted = submittedState.get(el);
    const editedSinceSubmit = submitted !== undefined && !sameState(submitted, now);
    if (baseline === null || !sameState(JSON.parse(baseline) as FieldState, now) || editedSinceSubmit) state.set(key, editedSinceSubmit ? { ...now, editedSinceSubmit } : now);
  }
  return state;
}

/**
 * Puts back the captured edits into every section of `page` except `affected`: those were just saved or removed, so they show what is stored. In an affected
 * section only a field changed AFTER its form was submitted is put back: that edit is newer than the save the redraw shows, so it is not lost.
 */
export function restoreFormState(page: ParentNode, state: FormState, affected: ReadonlySet<string>): void {
  for (const { el, key, section, server } of fieldsOf(page)) {
    const kept = state.get(key);
    if (kept === undefined) continue;
    if ((affected.has(section) || (section === SECTION_IDS.mcp && affected.has(mcpServerToken(server)))) && kept.editedSinceSubmit !== true) continue;
    el.value = kept.value;
    for (let editor = el.closest("details"); editor; editor = editor.parentElement?.closest("details") ?? null) editor.open = true;
    if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) el.checked = kept.checked;
  }
  for (const group of page.querySelectorAll("form, .mcp-server")) group.dispatchEvent(new Event("draftrestored"));
}
