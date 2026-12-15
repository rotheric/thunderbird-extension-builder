// The prompt filter view: a vanilla-DOM render function (no framework). Controls are labelled; every piece of mail text
// is shown with `textContent`. `mount` receives interactive `GuardedActions`, which the view uses ONLY for the explicit
// "Tag matches" and "Remove result tags" buttons: running the filter is a dry run and never touches them (AC-FILT-2).
import type { GuardedActions, ProjectOutcome, ProjectionService } from "../../application";
import type { Logger, MailAccess, MailSelection, PromptExecutor } from "../../domain";
import { runFilter, type FilterMatch, type FilterResult, type ScopeChoice } from "./filter";

export interface FilterViewDeps {
  executor: PromptExecutor;
  mail: MailAccess;
  selection: MailSelection;
  projection: ProjectionService;
  /** Requests `READ_PERMISSIONS` (the filter's own read access, apart from the tag permissions `projection` owns). */
  requestReadAccess: () => Promise<{ granted: boolean; message: string }>;
  logger?: Logger;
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

export function renderFilterView(target: Element, deps: FilterViewDeps, actions: GuardedActions): () => void {
  const doc = target.ownerDocument;
  const root = el(doc, "section", { "aria-labelledby": "filter-title" });
  const field = (labelText: string, id: string, control: El): El => {
    const wrap = el(doc, "div");
    wrap.append(el(doc, "label", { for: id }, labelText), doc.createTextNode(" "), control);
    return wrap;
  };

  const status = el(doc, "p", { id: "filter-status", role: "status", "aria-live": "polite" });
  const condition = el(doc, "textarea", { id: "filter-condition", rows: "3", cols: "60" });
  const scope = el(doc, "select", { id: "filter-scope" });
  for (const [value, label] of [["selected", "Selected messages"], ["folder", "Current folder"], ["unread", "Unread messages"], ["lastDays", "Last N days"]] as const) {
    const o = el(doc, "option", { value }, label);
    scope.append(o);
  }
  const days = el(doc, "input", { id: "filter-days", type: "number", min: "1", value: "7" });
  const model = el(doc, "input", { id: "filter-model", type: "text", autocomplete: "off" });
  const run = el(doc, "button", { id: "filter-run", type: "button" }, "Run filter (dry run)");
  const cancel = el(doc, "button", { id: "filter-cancel", type: "button" }, "Cancel");
  cancel.setAttribute("disabled", "");
  const matchesTitle = el(doc, "h3", { id: "filter-matches-title" }, "Matches");
  const matchesList = el(doc, "ul", { "aria-labelledby": "filter-matches-title" });
  const errorsTitle = el(doc, "h3", { id: "filter-errors-title" }, "Could not be judged");
  const errorsList = el(doc, "ul", { "aria-labelledby": "filter-errors-title" });

  const allowRead = el(doc, "button", { id: "filter-allow-read", type: "button" }, "Allow reading mail");
  const enable = el(doc, "button", { id: "filter-enable", type: "button" }, "Enable tag projection");
  const project = el(doc, "button", { id: "filter-project", type: "button" }, "Tag matches and show the tag folder");
  project.setAttribute("disabled", "");
  const cleanup = el(doc, "button", { id: "filter-cleanup", type: "button" }, "Remove result tags");
  const projectionStatus = el(doc, "p", { id: "filter-projection-status", role: "status", "aria-live": "polite" });

  const notice = el(doc, "section", { id: "filter-notice", role: "region", "aria-labelledby": "filter-notice-title" });
  notice.setAttribute("hidden", "");
  const ack = el(doc, "button", { id: "filter-notice-ack", type: "button" }, "I understand, tag the matches");
  const noticeCancel = el(doc, "button", { id: "filter-notice-cancel", type: "button" }, "Not now");
  notice.append(el(doc, "h3", { id: "filter-notice-title" }, "Tags are synced to IMAP servers"), el(doc, "p", {}, TAG_SYNC_NOTICE), ack, doc.createTextNode(" "), noticeCancel);

  root.append(
    el(doc, "h2", { id: "filter-title" }, "Prompt filter"),
    status,
    field("Condition (what a matching email must satisfy)", "filter-condition", condition),
    field("Messages to check", "filter-scope", scope),
    field("Days (for \"Last N days\")", "filter-days", days),
    field("Model (empty: the configured model)", "filter-model", model),
    run,
    doc.createTextNode(" "),
    cancel,
    matchesTitle,
    matchesList,
    errorsTitle,
    errorsList,
    el(doc, "h3", {}, "Tag folder"),
    allowRead,
    doc.createTextNode(" "),
    enable,
    doc.createTextNode(" "),
    project,
    doc.createTextNode(" "),
    cleanup,
    projectionStatus,
    notice,
  );
  target.replaceChildren(root);

  let controller: AbortController | undefined;
  let last: FilterResult | undefined;
  let alive = true;
  /** A projection or the tag-sync acknowledgement is pending: the controls that start one stay off until it settles. */
  let projecting = false;
  /**
   * The result the user was looking at when they clicked "Tag matches": the projection (and the tag-sync notice and
   * permission steps leading to it) is bound to it, never to whatever `last` is by the time a step finishes. A new run, or
   * "Not now", drops it; a step that finds it replaced does nothing.
   */
  let pending: FilterResult | undefined;
  /** One place decides which of the projection controls are usable, from the state they depend on. */
  const syncProjectionControls = (): void => {
    if (!alive) return;
    const canProject = !projecting && controller === undefined && last !== undefined && last.matches.length > 0;
    if (canProject) project.removeAttribute("disabled");
    else project.setAttribute("disabled", "");
    if (projecting) ack.setAttribute("disabled", "");
    else ack.removeAttribute("disabled");
    // Run stays off for the whole projection flow too (a rerun would replace the result being tagged).
    if (alive && controller === undefined) {
      if (projecting) run.setAttribute("disabled", "");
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

  const scopeChoice = (): ScopeChoice => {
    const kind = (scope as HTMLSelectElement).value;
    if (kind === "lastDays") return { kind, days: Number((days as HTMLInputElement).value) };
    return { kind: kind as "selected" | "folder" | "unread" };
  };

  const renderResult = (result: FilterResult): void => {
    matchesList.replaceChildren(
      ...result.matches.map((m: FilterMatch) => {
        const li = el(doc, "li");
        li.append(el(doc, "strong", {}, m.subject), doc.createTextNode(` (${m.from}): `), doc.createTextNode(m.reason));
        if (m.partial) li.append(doc.createTextNode(" [only partly evaluated: the message was too long]"));
        return li;
      }),
    );
    errorsList.replaceChildren(
      ...result.errors.map((e) => {
        const li = el(doc, "li");
        li.textContent = `${e.subject}: ${e.kind}. ${e.message}`;
        return li;
      }),
    );
  };

  const onRun = async (): Promise<void> => {
    if (controller !== undefined || projecting) return;
    // A new run invalidates a pending projection: its permission step, its notice and its acknowledgement.
    pending = undefined;
    notice.setAttribute("hidden", "");
    controller = new AbortController();
    run.setAttribute("disabled", "");
    cancel.removeAttribute("disabled");
    last = undefined;
    syncProjectionControls();
    matchesList.replaceChildren();
    errorsList.replaceChildren();
    say(status, "Reading messages...");
    try {
      const result = await runFilter(deps, {
        condition: (condition as HTMLTextAreaElement).value,
        scope: scopeChoice(),
        ...((model as HTMLInputElement).value.trim() ? { model: (model as HTMLInputElement).value.trim() } : {}),
        signal: controller.signal,
        onProgress: (p) => say(status, `Asked about ${p.done + p.failed + p.cancelled} of ${p.total} messages...`),
      });
      if (!alive) return;
      last = result;
      renderResult(result);
      if (result.status === "completed" || result.status === "cancelled") {
        const more = result.truncated ? " Only the newest messages in that scope were checked." : "";
        const partly = result.partlyEvaluated > 0 ? ` ${result.partlyEvaluated} message(s) were only partly evaluated (too long).` : "";
        say(status, `${result.status === "cancelled" ? "Stopped. " : ""}${result.matches.length} match(es), ${result.nonMatches} no match, ${result.errors.length} could not be judged.${more}${partly} Nothing was tagged.`);
      } else {
        say(status, result.message ?? "Nothing to do.");
      }
    } catch (error) {
      deps.logger?.error("filter run failed", { error });
      say(status, "The filter could not run. Mail access may not be allowed yet (use Allow reading mail), or the model is not configured.");
    } finally {
      controller = undefined;
      if (alive) {
        run.removeAttribute("disabled");
        cancel.setAttribute("disabled", "");
        syncProjectionControls();
      }
    }
  };

  const doProject = async (shown: FilterResult): Promise<void> => {
    if (pending !== shown || shown.matches.length === 0) return;
    say(projectionStatus, "Tagging...");
    try {
      const outcome = await deps.projection.project(actions, { refs: shown.matches.map((m) => m.ref) });
      say(projectionStatus, describeProjection(outcome));
    } catch (error) {
      deps.logger?.error("projection failed", { error });
      say(projectionStatus, "Tagging failed.");
    }
  };

  run.addEventListener("click", () => void onRun());
  cancel.addEventListener("click", () => controller?.abort());
  // The permission request is the first thing the click handler does: it needs the user gesture (AC-PERM-3).
  // `asked` is evaluated first and synchronously; an unavailable permissions API is a denial the user is told about, never a throw out of the click.
  enable.addEventListener("click", () => {
    let asked: Promise<{ message: string }>;
    try {
      asked = deps.projection.enable();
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
      const shown = last;
      if (shown === undefined || shown.matches.length === 0) return;
      pending = shown;
      if (!(await deps.projection.isEnabled().catch(() => false))) {
        if (pending === shown) pending = undefined;
        return say(projectionStatus, "Enable tag projection first: the tag permissions are not granted.");
      }
      const acknowledged = await deps.projection.tagSyncAcknowledged();
      if (pending !== shown) return; // a new run started during the permission step: this click's result is gone
      if (!acknowledged) {
        if (alive) notice.removeAttribute("hidden"); // `pending` stays: the acknowledgement tags this very result
        return;
      }
      await doProject(shown);
      if (pending === shown) pending = undefined;
    }).catch((error: unknown) => {
      deps.logger?.error("projection failed", { error });
      say(projectionStatus, "Tagging failed.");
    });
  });
  ack.addEventListener("click", () => {
    const shown = pending;
    if (shown === undefined) return;
    void exclusively(async () => {
      await deps.projection.acknowledgeTagSync();
      if (pending !== shown) return; // a new run replaced the result while the acknowledgement was saved
      if (alive) notice.setAttribute("hidden", "");
      await doProject(shown);
      if (pending === shown) pending = undefined;
    }).catch((error: unknown) => {
      deps.logger?.error("acknowledging the tag-sync notice failed", { error });
      say(projectionStatus, "The notice could not be saved, so nothing was tagged.");
    });
  });
  noticeCancel.addEventListener("click", () => {
    // Always drop the pending projection, also while the acknowledgement is being saved: the acknowledgement handler
    // re-checks `pending` after the save and then tags nothing.
    pending = undefined;
    notice.setAttribute("hidden", "");
  });
  cleanup.addEventListener("click", () => {
    void (async () => {
      say(projectionStatus, "Removing result tags...");
      try {
        const r = await deps.projection.cleanup(actions);
        say(
          projectionStatus,
          r.permissionDenied ? "The tag permissions are not granted, so nothing could be removed." : `Removed the result tag from ${r.removed} message(s); ${r.missing} no longer exist${r.remaining > 0 ? `; ${r.remaining} could not be cleaned yet` : ""}.`,
        );
      } catch (error) {
        deps.logger?.error("cleanup failed", { error });
        say(projectionStatus, "Cleanup failed.");
      }
    })();
  });

  return () => {
    alive = false;
    controller?.abort();
    target.replaceChildren();
  };
}
