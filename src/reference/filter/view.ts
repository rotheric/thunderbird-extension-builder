// The prompt filter view: a vanilla-DOM render function (no framework). Controls are labelled; every piece of mail text
// is shown with `textContent`. It holds no model, no mail access and no projection (E3'): each step is a trusted background
// request (`deps.background.request`) sent for a click. Before anything is sent the view shows where mail goes; a run carries
// that destination, and the background refuses it (`changed`) when another model is configured by then. A run is a dry run
// (AC-FILT-2): the background keeps its result, and only "Tag matches" (naming that result) tags anything, after the tag-sync
// notice and the confirmation the background relays to this page. Cancel and the unmount abort the request: the background stops.
import { actionBar, button, disclosure, field, h, settingsLink } from "../../presentation/dom";
import type { BackgroundAccess, ProjectOutcome } from "../../application";
import type { JsonValue, Logger } from "../../domain";

export interface FilterViewDeps {
  background: Pick<BackgroundAccess, "request">;
  /** Requests `READ_PERMISSIONS` (the filter's own read access, apart from the tag permissions). Called first in the click (AC-PERM-3). */
  requestReadAccess: () => Promise<{ granted: boolean; message: string }>;
  /** Requests the tag permissions (`TAG_PERMISSIONS`): a page's `permissions.request` in the click, the one projection step a page does itself. */
  enableProjection: () => Promise<{ enabled: boolean; message: string }>;
  logger?: Logger;
}

interface Destination {
  signature: { provider: string; model: string; endpoint: string | null };
  text: string;
  permitted: boolean;
}

/** What the page is shown of a run (the background keeps the refs). */
interface ShownResult {
  status: "completed" | "cancelled" | "empty" | "invalid";
  message?: string;
  matches: Array<{ subject: string; from: string; reason: string; partial: boolean }>;
  nonMatches: number;
  errors: Array<{ subject: string; kind: string; message: string }>;
  truncated: boolean;
  partlyEvaluated: number;
  moved?: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** What the view says when a run is refused or fails. `sent`: how many messages may have reached the model before a `changed` run was stopped. */
function refusalText(error: string, sent = 0): string {
  switch (error) {
    case "not_configured":
      return "No generative model is configured. Configure one in the settings.";
    case "changed":
      // `sent` counts possible deliveries (a timed-out request may or may not have arrived), so it is an upper bound.
      if (sent > 0) return `The model settings changed during the run. Up to ${sent} ${sent === 1 ? "message" : "messages"} may have been sent; nothing more was sent. The view now shows where mail would go. Run again.`;
      return "The model settings changed, so nothing was sent. The view now shows where mail would go. Run again.";
    case "endpoint_permission_denied":
      return "The model's endpoint may not be contacted (permission denied). Grant it in the settings and run again.";
    case "selection_changed":
      return "The selection changed in the message list since this view showed it, so nothing was sent. The view now offers the new selection. Run again.";
    case "handoff_expired":
      return "The messages handed over from the message list are no longer available. Select them again, or choose another scope.";
    case "clearing":
      return "Local data is being cleared. Run again when it is done.";
    case "timeout":
      return "The filter took too long and was stopped. Nothing was tagged.";
    case "cancelled":
      return "Stopped. Nothing was tagged.";
    default:
      return "The filter could not run. Mail access may not be allowed yet (use Allow reading mail), or the model is not configured.";
  }
}

/**
 * What the user is told after a projection. Besides the service's own sentence it carries the counts that explain a
 * smaller result than expected (matches that vanished or turned ambiguous), and warns when entries of an earlier run could
 * not be untagged: the native tag folder shows every message carrying the key, so it may still list earlier results.
 */
export function describeProjection(outcome: ProjectOutcome): string {
  if (outcome.status !== "projected") return outcome.message;
  const parts = [outcome.message];
  if (outcome.missing > 0) parts.push(`${outcome.missing} match(es) no longer exist and were skipped.`);
  if (outcome.ambiguous > 0) parts.push(`${outcome.ambiguous} match(es) could not be told apart from another message and were skipped.`);
  if (outcome.cleanup.remaining > 0) {
    parts.push(`${outcome.cleanup.remaining} message(s) from an earlier run could not be untagged yet. Warning: the tag folder may include earlier results.`);
  }
  return parts.join(" ");
}

type El = HTMLElement;

function el<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, attrs: Record<string, string> = {}, text?: string): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

/** The IMAP tag-sync notice (AC-TAG-2): shown once, before the first projection. */
export const TAG_SYNC_NOTICE =
  "Tags are stored with the message. On an IMAP account Thunderbird syncs them to the server as keywords, so the result tag becomes visible to every other mail program on that account and stays there until it is removed. " +
  "Use Remove result tags to take it off again.";

export function renderFilterView(target: Element, deps: FilterViewDeps): () => void {
  const doc = target.ownerDocument;
  const root = h(doc, "div", { class: "filter-task" });
  const status = el(doc, "p", { id: "filter-status", role: "status", "aria-live": "polite" });
  const destination = el(doc, "p", { id: "filter-destination" });
  const source = el(doc, "p", { id: "filter-source" });
  const condition = el(doc, "textarea", { id: "filter-condition", rows: "3", "data-draft": "", placeholder: "Ask me to pay, sign or reply by Friday" });
  const scope = el(doc, "select", { id: "filter-scope", "data-draft": "" });
  for (const [value, label] of [["selected", "Selected messages"], ["folder", "Current folder"], ["unread", "Unread messages"], ["lastDays", "Last N days"]] as const) {
    scope.append(el(doc, "option", { value }, label));
  }
  const days = el(doc, "input", { id: "filter-days", "data-draft": "", type: "number", min: "1", value: "7" });
  const model = el(doc, "input", { id: "filter-model", type: "text", autocomplete: "off" });
  const run = el(doc, "button", { id: "filter-run", type: "button" }, "Preview matches");
  const cancel = el(doc, "button", { id: "filter-cancel", type: "button" }, "Cancel");
  cancel.setAttribute("disabled", "");
  const matchesTitle = el(doc, "h3", { id: "filter-matches-title" }, "Matches");
  const matchesList = el(doc, "ul", { "aria-labelledby": "filter-matches-title" });
  const errorsTitle = el(doc, "h3", { id: "filter-errors-title" }, "Could not be judged");
  const errorsList = el(doc, "ul", { "aria-labelledby": "filter-errors-title" });

  const allowRead = el(doc, "button", { id: "filter-allow-read", type: "button" }, "Allow reading mail");
  const enable = el(doc, "button", { id: "filter-enable", type: "button" }, "Allow tagging messages");
  const project = el(doc, "button", { id: "filter-project", type: "button" }, "Tag matches and show the tag folder");
  project.setAttribute("disabled", "");
  const cleanup = el(doc, "button", { id: "filter-cleanup", type: "button" }, "Remove result tags");
  const projectionStatus = el(doc, "p", { id: "filter-projection-status", role: "status", "aria-live": "polite" });

  const notice = el(doc, "section", { id: "filter-notice", role: "region", "aria-labelledby": "filter-notice-title" });
  notice.setAttribute("hidden", "");
  const ack = el(doc, "button", { id: "filter-notice-ack", type: "button" }, "I understand, tag the matches");
  const noticeCancel = el(doc, "button", { id: "filter-notice-cancel", type: "button" }, "Not now");
  notice.append(el(doc, "h3", { id: "filter-notice-title" }, "Tags are synced to IMAP servers"), el(doc, "p", {}, TAG_SYNC_NOTICE), ack, doc.createTextNode(" "), noticeCancel);

  const dayField = field(doc, "Days", days);
  const scopeHint = h(doc, "p", { class: "hint" });
  const inspect = button(doc, "Check selection", async () => {
    inspect.disabled = true;
    const result = await ask("selection");
    inspect.disabled = false;
    if (alive && scope.value === "selected") {
      const folder = typeof result.folder === "string" ? ` in ${result.folder}` : "";
      scopeHint.textContent = typeof result.count === "number"
        ? `${result.count} selected${folder} at last check. Preview uses the selection at run time.`
        : "Could not check the selection. Allow reading mail and try again.";
    }
  });
  const updateScope = () => {
    dayField.hidden = scope.value !== "lastDays";
    inspect.hidden = scope.value !== "selected";
    scopeHint.textContent = scope.value === "selected" || scope.value === "folder" ? "Uses the most recently viewed mail tab."
      : scope.value === "handoff" ? "Uses the selection from the context menu." : "Includes messages across accounts and folders.";
  };
  scope.addEventListener("input", updateScope);
  scope.addEventListener("change", updateScope);
  updateScope();
  const configure = settingsLink(doc, "models", "Choose model");
  configure.hidden = true;
  const results = h(doc, "div", { class: "mail-results" }, matchesTitle, matchesList, errorsTitle, errorsList);
  results.hidden = true;
  const tagActions = actionBar(doc, enable, project);
  tagActions.hidden = true;
  run.className = "primary";
  const override = h(doc, "p", { class: "hint" });
  model.addEventListener("input", () => { override.textContent = model.value.trim() ? `Using model ${model.value.trim()} at the same endpoint for this preview.` : ""; });
  root.append(
    destination, configure,
    field(doc, "Messages to check", scope), scopeHint, actionBar(doc, inspect, allowRead), dayField,
    field(doc, "Condition (what a matching email must satisfy)", condition),
    disclosure(doc, "Use a different model", field(doc, "Model name", model, "Leave blank to use the configured model.")),
    override, actionBar(doc, run, cancel), status, source, results, tagActions, notice,
    disclosure(doc, "Manage previous result tags", cleanup), projectionStatus,
  );
  target.replaceChildren(root);

  let controller: AbortController | undefined;
  /** The result on screen: the background's id for it and how many matches it has (`resultId` null: nothing to tag). */
  let last: { resultId: string | null; matches: number } | undefined;
  let alive = true;
  /** The destination the background reported; a run carries its signature. */
  let shown: Destination | undefined;
  /** A projection or the tag-sync acknowledgement is pending: the controls that start one stay off until it settles. */
  let projecting = false;
  /**
   * The result the user was looking at when they clicked "Tag matches": the projection (and the tag-sync notice and
   * permission steps leading to it) is bound to it, never to whatever `last` is by the time a step finishes. A new run, or
   * "Not now", drops it; a step that finds it replaced does nothing.
   */
  let pending: typeof last;
  /** Aborts every request still in flight when the view goes away. */
  const unmounted = new AbortController();
  /** One place decides which of the projection controls are usable, from the state they depend on. */
  const syncProjectionControls = (): void => {
    if (!alive) return;
    root.setAttribute("aria-busy", String(projecting || controller !== undefined));
    tagActions.hidden = !last?.matches || !last.resultId;
    const canProject = !projecting && controller === undefined && last !== undefined && last.matches > 0 && last.resultId !== null;
    if (canProject) project.removeAttribute("disabled");
    else project.setAttribute("disabled", "");
    if (projecting) ack.setAttribute("disabled", "");
    else ack.removeAttribute("disabled");
    // Run stays off for the whole projection flow too (a rerun would replace the result being tagged).
    if (controller === undefined) {
      if (projecting || !shown) run.setAttribute("disabled", "");
      else run.removeAttribute("disabled");
    }
  };
  /** Runs `job` as the one pending projection step; a second start while it runs is ignored. Always restores the controls. */
  const exclusively = async (job: () => Promise<void>): Promise<void> => {
    if (projecting) return;
    projecting = true;
    syncProjectionControls();
    try {
      await job();
    } finally {
      projecting = false;
      syncProjectionControls();
    }
  };
  const say = (node: El, text: string): void => {
    if (alive) node.textContent = text;
  };
  /** One background request; a rejection (the page's own abort included) is an answer with an error, never a throw. */
  const ask = async (type: string, payload: Record<string, JsonValue> = {}, options: { signal?: AbortSignal; onProgress?: (data: JsonValue) => void } = {}): Promise<Record<string, unknown>> => {
    const signal = options.signal ?? unmounted.signal;
    const answer = await deps.background.request(type, payload, { ...options, signal }).catch((error: unknown) => {
      if (signal.aborted) return { ok: false, error: "cancelled" };
      deps.logger?.warn("a filter request was not answered", { type, errorName: error instanceof Error ? error.name : "error" });
      return { ok: false, error: "failed" };
    });
    return isRecord(answer) ? answer : { ok: false, error: "failed" };
  };

  /** The id of the context-menu handoff this view offers: a run over it names exactly that one (a newer click is refused, never run in its place). */
  let handoffId: string | undefined;
  /** The context-menu handoff on offer: a scope option of its own, chosen for the user when it appears. */
  const offerHandoff = (offered: unknown): void => {
    const existing = scope.querySelector('option[value="handoff"]');
    handoffId = isRecord(offered) && typeof offered.id === "string" && typeof offered.count === "number" ? offered.id : undefined;
    if (handoffId === undefined || !isRecord(offered)) {
      if (existing !== null) {
        existing.remove();
        if (scope.value === "" || scope.value === "handoff") scope.value = "selected";
      }
      return;
    }
    const where = typeof offered.folder === "string" ? ` in ${offered.folder}` : "";
    const capped = offered.capped === true ? " (only the first ones of a larger selection)" : "";
    const option = existing ?? el(doc, "option", { value: "handoff" });
    option.textContent = `The ${offered.count} messages you selected${where}${capped}`;
    if (existing === null) scope.prepend(option);
    scope.value = "handoff";
  };
  let revision = 0;
  const refresh = async (): Promise<void> => {
    const mine = ++revision;
    const answer = await ask("status");
    if (!alive || mine !== revision) return;
    shown = undefined;
    configure.hidden = false;
    run.disabled = true;
    if (answer.ok !== true) return say(destination, "Where mail would be sent can't be read right now.");
    shown = isRecord(answer.destination) ? (answer.destination as unknown as Destination) : undefined;
    say(destination, shown === undefined ? "No generative model is configured. Configure one in the settings." : `The messages checked are sent to ${shown.text}.`);
    configure.hidden = shown?.permitted === true;
    run.disabled = !shown || !!controller || projecting;
    offerHandoff(answer.handoff);
    updateScope();
  };
  let ready = refresh();
  const onFocus = () => {
    if (alive && !controller && !projecting && !shown?.permitted) ready = refresh();
  };
  doc.defaultView?.addEventListener("focus", onFocus);

  const scopeChoice = (): Record<string, JsonValue> => {
    const kind = scope.value;
    if (kind === "lastDays") {
      const n = Number(days.value);
      // A number of days that is not a number is sent as such: the background says why it cannot run.
      return { kind, days: Number.isFinite(n) ? n : null };
    }
    if (kind === "handoff") return handoffId === undefined ? { kind } : { kind, id: handoffId };
    return { kind };
  };

  const renderResult = (result: ShownResult): void => {
    results.hidden = !result.matches.length && !result.errors.length;
    matchesTitle.hidden = !result.matches.length;
    errorsTitle.hidden = !result.errors.length;
    matchesList.replaceChildren(
      ...result.matches.map((m) => {
        const li = el(doc, "li");
        li.append(el(doc, "strong", {}, m.subject), el(doc, "span", { class: "hint" }, m.from), doc.createTextNode(m.reason));
        if (m.partial) li.append(doc.createTextNode(" [only partly evaluated: the message was too long]"));
        return li;
      }),
    );
    errorsList.replaceChildren(...result.errors.map((e) => el(doc, "li", {}, `${e.subject}: ${e.kind}. ${e.message}`)));
  };
  const showSource = (answer: Record<string, unknown>): void => {
    const from = answer.source;
    if (!isRecord(from) || from.active !== false) return say(source, "");
    const folder = typeof from.folder === "string" ? ` showing ${from.folder}` : "";
    say(source, `The selected messages were taken from the mail tab${folder}: it is not the active tab.`);
  };
  const summary = (result: ShownResult): string => {
    if (result.status !== "completed" && result.status !== "cancelled") return result.message ?? "Nothing to do.";
    const more = result.truncated ? " Only the newest messages in that scope were checked." : "";
    const partly = result.partlyEvaluated > 0 ? ` ${result.partlyEvaluated} message(s) were only partly evaluated (too long).` : "";
    const moved = (result.moved ?? 0) > 0 ? ` ${result.moved} message(s) were moved after you selected them and were skipped.` : "";
    return `${result.status === "cancelled" ? "Stopped. " : ""}${result.matches.length} match(es), ${result.nonMatches} no match, ${result.errors.length} could not be judged.${more}${partly}${moved} Nothing was tagged.`;
  };

  const onRun = async (): Promise<void> => {
    if (controller !== undefined || projecting) return;
    // A new run invalidates a pending projection: its permission step, its notice and its acknowledgement.
    pending = undefined;
    notice.setAttribute("hidden", "");
    const mine = new AbortController();
    controller = mine;
    unmounted.signal.addEventListener("abort", () => mine.abort(), { once: true });
    run.setAttribute("disabled", "");
    cancel.removeAttribute("disabled");
    last = undefined;
    syncProjectionControls();
    results.hidden = true;
    say(projectionStatus, "");
    matchesList.replaceChildren();
    errorsList.replaceChildren();
    say(source, "");
    say(status, "Reading messages...");
    try {
      await ready;
      if (!alive || mine.signal.aborted) return say(status, refusalText("cancelled"));
      if (shown === undefined) return say(status, refusalText("not_configured"));
      const chosen = scopeChoice();
      const typed = model.value.trim();
      const answer = await ask("run", { condition: condition.value, scope: chosen, ...(typed ? { model: typed } : {}), destination: shown.signature }, {
        signal: mine.signal,
        onProgress: (p) => {
          if (isRecord(p) && typeof p.done === "number" && typeof p.total === "number") say(status, `Asked about ${p.done} of ${p.total} messages...`);
        },
      });
      if (!alive) return;
      if (answer.ok !== true || !isRecord(answer.result)) {
        const error = typeof answer.error === "string" ? answer.error : "failed";
        if (error === "changed" || error === "not_configured" || error === "endpoint_permission_denied" || error === "handoff_expired" || error === "selection_changed") await (ready = refresh());
        return say(status, refusalText(error, typeof answer.sent === "number" ? answer.sent : 0));
      }
      const result = answer.result as unknown as ShownResult;
      last = { resultId: typeof answer.resultId === "string" ? answer.resultId : null, matches: result.matches.length };
      renderResult(result);
      if (chosen.kind === "selected") showSource(answer);
      say(status, summary(result));
      // A completed run over the handed-over messages used them up: the scope no longer offers them.
      if (chosen.kind === "handoff" && result.status === "completed") void (ready = refresh());
    } finally {
      if (controller === mine) controller = undefined;
      if (alive) {
        run.removeAttribute("disabled");
        cancel.setAttribute("disabled", "");
        syncProjectionControls();
      }
    }
  };

  const doProject = async (result: NonNullable<typeof last>): Promise<void> => {
    if (pending !== result || result.resultId === null) return;
    say(projectionStatus, "Tagging...");
    const answer = await ask("project", { resultId: result.resultId });
    if (pending !== result) return; // dropped while the request ran ("Not now" cannot happen here, but a new result can)
    if (answer.ok === true && isRecord(answer.outcome)) {
      pending = undefined;
      return say(projectionStatus, describeProjection(answer.outcome as unknown as ProjectOutcome));
    }
    if (answer.error === "notice_required") {
      if (alive) { notice.removeAttribute("hidden"); noticeCancel.focus(); say(projectionStatus, "Review tag syncing before continuing."); } // `pending` stays: the acknowledgement tags this very result
      return;
    }
    pending = undefined;
    if (answer.error === "projection_disabled") return say(projectionStatus, "Allow tagging messages first: the tag permissions are not granted.");
    if (answer.error === "result_expired") return say(projectionStatus, "This result is no longer available (a newer run replaced it, or local data was cleared). Run the filter again.");
    say(projectionStatus, answer.error === "clearing" ? "Local data is being cleared, so nothing was tagged." : "Tagging failed.");
  };

  run.addEventListener("click", () => void onRun());
  cancel.addEventListener("click", () => controller?.abort());
  // The permission request is the first thing the click handler does: it needs the user gesture (AC-PERM-3).
  // `asked` is evaluated first and synchronously; an unavailable permissions API is a denial the user is told about, never a throw out of the click.
  enable.addEventListener("click", () => {
    let asked: Promise<{ message: string }>;
    try {
      asked = deps.enableProjection();
    } catch {
      asked = Promise.resolve({ message: "The tag permissions could not be requested here, so tagging stays off." });
    }
    void asked.then((r) => say(projectionStatus, r.message), () => say(projectionStatus, "The tag permissions could not be requested here, so tagging stays off."));
  });
  allowRead.addEventListener("click", () => {
    let asked: Promise<{ message: string }>;
    try {
      asked = deps.requestReadAccess();
    } catch {
      asked = Promise.resolve({ message: "Reading mail could not be requested here, so the filter cannot run." });
    }
    void asked.then((r) => say(status, r.message), () => say(status, "Reading mail could not be requested here, so the filter cannot run."));
  });
  project.addEventListener("click", () => {
    void exclusively(async () => {
      const result = last;
      if (result === undefined || result.matches === 0) return;
      pending = result;
      await doProject(result);
    });
  });
  ack.addEventListener("click", () => {
    const result = pending;
    if (result === undefined) return;
    void exclusively(async () => {
      const saved = await ask("acknowledge");
      if (saved.ok !== true) return say(projectionStatus, "The notice could not be saved, so nothing was tagged.");
      if (pending !== result) return; // "Not now", or a new result, while the acknowledgement was saved
      if (alive) notice.setAttribute("hidden", "");
      await doProject(result);
    });
  });
  noticeCancel.addEventListener("click", () => {
    // Always drop the pending projection, also while the acknowledgement is being saved: the acknowledgement handler
    // re-checks `pending` after the save and then tags nothing.
    pending = undefined;
    notice.setAttribute("hidden", "");
    say(projectionStatus, "Nothing was tagged.");
    project.focus();
  });
  cleanup.addEventListener("click", () => {
    void (async () => {
      say(projectionStatus, "Removing result tags...");
      const answer = await ask("cleanup");
      if (answer.ok !== true || !isRecord(answer.report)) return say(projectionStatus, "Cleanup failed.");
      const r = answer.report as { removed: number; missing: number; remaining: number; permissionDenied?: boolean };
      say(
        projectionStatus,
        r.permissionDenied === true ? "The tag permissions are not granted, so nothing could be removed." : `Removed the result tag from ${r.removed} message(s); ${r.missing} no longer exist${r.remaining > 0 ? `; ${r.remaining} could not be cleaned yet` : ""}.`,
      );
    })();
  });

  return () => {
    alive = false;
    doc.defaultView?.removeEventListener("focus", onFocus);
    unmounted.abort();
    target.replaceChildren();
  };
}
