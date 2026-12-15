import type { IndexingSectionModel, JobControlOutcome, JobView, SettingsModel } from "../application";
import { button, h, status } from "./dom";
import { SECTION_IDS, onceButton, run, section, syncPending, type SettingsActions, type StatusUi } from "./settings-shared";

/** The status line each rendered indexing section owns: a poll draws the section again around the SAME line (its pending or failure text, and the action still writing to it). */
export const indexingStatus = new WeakMap<Element, StatusUi>();

/** Where a job came from, when it was created and what it covers, as one line: two jobs of one kind can be told apart, and the user can tell the initial indexing from new mail. */
function describeJob(job: JobView): string {
  const summary = job.summary;
  const source = summary === undefined ? job.kind : summary.source === "new_mail" ? "New mail" : "Initial indexing";
  const scope: string[] = [];
  if (summary?.folders !== undefined) scope.push(summary.folders.length === 1 ? `folder ${summary.folders[0]}` : `folders ${summary.folders.join(", ")}`);
  else if (summary?.folderCount !== undefined) scope.push(`${summary.folderCount} folders`);
  if (summary?.accountCount !== undefined) scope.push(summary.accountCount === 1 ? "1 account" : `${summary.accountCount} accounts`);
  if (summary?.messageCount !== undefined) scope.push(summary.messageCount === 1 ? "1 message" : `${summary.messageCount} messages`);
  if (summary?.limit !== undefined) scope.push(`newest ${summary.limit}`);
  return `${source}, created ${new Date(job.createdAt).toLocaleString()}${scope.length > 0 ? `, ${scope.join(", ")}` : ""}${summary?.destination === undefined ? "" : `, embedded by ${summary.destination}`}`;
}

const JOB_ACTIONS = { running: ["pause", "cancel"], queued: ["pause", "cancel"], paused: ["resume", "cancel"], failed: ["resume", "rebuild"], done: ["rebuild"], cancelled: ["rebuild"] } as const;

/** The old-index line: how many vectors of a previous model are stored. Nothing removes them by itself: they stay until the user removes them. */
export const oldIndexText = (n: number): string => `(${n} vector${n === 1 ? "" : "s"} of a previous model, kept until you remove ${n === 1 ? "it" : "them"})`;
/** The status line of a job control: "Done." only when the background applied it. */
export const JOB_STALE_TEXT = "This job changed in another tab, so nothing was done. The section was refreshed.";
export const JOB_GONE_TEXT = "This job no longer exists. The section was refreshed.";
const jobOutcomeLine = (outcome: JobControlOutcome): { text: string; kind: "ok" | "error" } =>
  outcome === "applied" ? { text: "Done.", kind: "ok" } : outcome === "stale" ? { text: JOB_STALE_TEXT, kind: "error" } : outcome === "gone" ? { text: JOB_GONE_TEXT, kind: "error" } : { text: "That did not work. Try again.", kind: "error" };
/** "Remove old index" from a section that counted the old index against another active model (or other dimensions of it) than the one configured now. */
export const OLD_INDEX_STALE_TEXT = "The embedding model or its dimensions changed after this page showed the old index, so nothing was removed. The section was refreshed.";

/** The indexing section: job status (AC-JOB-3), pause, resume, cancel, rebuild, clear, and the label of future indexing. */
export function renderIndexingSection(doc: Document, model: IndexingSectionModel, actions: SettingsActions, keep?: StatusUi): HTMLElement {
  // `keep`: the status line of the section this one replaces in a poll. The line is the node an action in flight writes to and the place its failure is shown,
  // so the refreshed section is drawn around it instead of getting an empty one (a redraw for the user's own action does not pass it: that outcome is shown by the new content).
  const ui = keep ?? status(doc);
  const jobs = model.jobsUnavailable === true
    ? [h(doc, "div", { class: "job-unavailable" }, h(doc, "p", { class: "hint warn", text: "Indexing status is unavailable: the background did not answer. What is running is not shown." }), button(doc, "Retry", () => actions.refresh([SECTION_IDS.indexing])))]
    : model.jobs.length === 0
    ? [h(doc, "p", { class: "hint", text: "No indexing jobs." })]
    : model.jobs.map((job) => {
        const verbs: readonly string[] = (JOB_ACTIONS as Record<string, readonly string[]>)[job.status] ?? [];
        const act = (verb: string) => {
          const once = `${job.id}:${verb}`;
          // Every outcome refreshes the section (a stale or gone job is shown as it is now); only `applied` says "Done.".
          return onceButton(once, button(doc, verb[0]!.toUpperCase() + verb.slice(1), () => run(ui, "Working...", (verb === "pause" ? actions.pauseJob : verb === "resume" ? actions.resumeJob : verb === "cancel" ? actions.cancelJob : actions.rebuildJob)(job.id, job.status).then((outcome) => (actions.refresh([SECTION_IDS.indexing]), outcome)), jobOutcomeLine, { once })));
        };
        return h(doc, "div", { class: "job", attrs: { "data-job": job.id } },
          h(doc, "p", { class: "job-origin", text: describeJob(job) }),
          h(doc, "p", { text: `${job.kind}: ${job.status}, ${job.counts.processed} of ${job.counts.total} processed${job.counts.skipped ? `, ${job.counts.skipped} skipped` : ""}${job.failure ? ` (${job.failure.kind})` : ""}` }),
          h(doc, "progress", { attrs: { max: String(Math.max(job.counts.total, 1)), value: String(job.counts.processed), "aria-label": "Indexing progress" } }),
          ...verbs.map(act),
        );
      });
  const drawn = section(doc, "section-indexing", "Indexing",
    model.disabled ? h(doc, "p", { class: "hint warn", text: model.disabled }) : null,
    h(doc, "p", { id: "future-indexing", text: `Future mail: ${model.futureLabel}` }),
    ...jobs,
    // The vectors of a model the user left stay until the user removes them (here, Clear index or Clear all): nothing removes them by itself.
    // The button carries the active-space key the count was made against; with no key there is nothing to bind the removal to, so it is not offered.
    (model.otherSpaceVectors ?? 0) > 0
      ? h(doc, "div", { class: "row old-index" },
          h(doc, "p", { class: "hint", text: oldIndexText(model.otherSpaceVectors!) }),
          model.oldIndexActive === undefined ? null : onceButton("old-index", button(doc, "Remove old index", () => run(ui, "Removing...", actions.removeOldIndex(model.oldIndexActive!).then((n) => (actions.refresh([SECTION_IDS.indexing]), n)), (n) => (n === "stale" ? { text: OLD_INDEX_STALE_TEXT, kind: "error" as const } : { text: `${n} vector${n === 1 ? "" : "s"} of a previous model removed.`, kind: "ok" as const }), { once: "old-index" }))),
        )
      : null,
    h(doc, "div", { class: "row" },
      !model.mailGranted ? onceButton("allow", button(doc, "Allow reading mail", () => run(ui, "Asking...", actions.allowMail().then((r) => { if (r.granted) actions.refresh([SECTION_IDS.indexing]); return r; }), (r) => ({ text: r.message, kind: r.granted ? "ok" as const : "error" as const }), { once: "allow" }))) : null,
      onceButton("clear", button(doc, "Clear index", () => run(ui, "Clearing...", actions.clearIndex().then(() => actions.refresh([SECTION_IDS.indexing])), () => ({ text: "The index was cleared.", kind: "ok" as const }), { once: "clear" }), { kind: "danger" })),
    ),
    ui.el,
  );
  indexingStatus.set(drawn, ui);
  syncPending(ui, drawn);
  return drawn;
}

const INDEXING_POLL_MS = 2000;
/** The longest wait between two polls while the job status cannot be read. */
const INDEXING_POLL_MAX_BACKOFF_MS = 30_000;
const jobActive = (status: string): boolean => status === "queued" || status === "running";

/**
 * Keeps the indexing section current while a job is active. It polls about every `periodMs` while some job is queued or running, stops when none is
 * (and when the page is hidden: nothing draws in a tab nobody looks at; becoming visible refreshes at once and goes on), and draws ONLY the indexing section
 * (`refreshSections`). A result is dropped when a full redraw happened while it was being read (`epoch` moved): that redraw is at least as new.
 * `update(model)` is called with every model the page draws (the full redraws as well), so the poll starts and ends with what the jobs do.
 * When the job status cannot be read (a failed read, or a model with `jobsUnavailable`) NOTHING is learned about the jobs: the previous active state is kept and
 * polling goes on with a growing wait (up to `INDEXING_POLL_MAX_BACKOFF_MS`), so a transient failure does not stop the display for good and the first answer after it resumes it.
 */
export function createIndexingPoller(options: { load(): Promise<SettingsModel>; apply(model: SettingsModel): void; hidden(): boolean; epoch(): number; periodMs?: number }): { update(model: SettingsModel): void; visibilityChanged(): void; stop(): void } {
  const period = options.periodMs ?? INDEXING_POLL_MS;
  let active = false;
  /** Reads in a row that could not read the job status; the wait before the next one grows with it. */
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /**
   * The poll generation: every read takes a new one, and `stop()` and hiding move it too. A read that is not of the current generation when it
   * returns is discarded: it neither draws, nor sets `active`, nor restarts the timer. So a read in flight when the page is hidden or the poller
   * is stopped cannot revive polling, and after a hide and show an older read can never overwrite the newer one.
   */
  let generation = 0;
  const clear = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const poll = async (mine: number): Promise<void> => {
    const seen = options.epoch();
    try {
      const model = await options.load();
      if (mine !== generation || seen !== options.epoch()) return;
      options.apply(model);
      if (model.indexing.jobsUnavailable === true) {
        failures++; // the page shows "unavailable"; what the jobs do is not known, so `active` stays as it was and the poll goes on
        return;
      }
      failures = 0;
      active = model.indexing.jobs.some((j) => jobActive(j.status));
    } catch {
      /* the next tick tries again, later each time, while the jobs were active */
      if (mine === generation) failures++;
    }
  };
  const schedule = (): void => {
    clear();
    if (!active || options.hidden()) return;
    timer = setTimeout(() => {
      timer = undefined;
      read();
    }, failures === 0 ? period : Math.min(period * 2 ** failures, Math.max(period, INDEXING_POLL_MAX_BACKOFF_MS)));
  };
  /** One read; the timer goes on after it only when it is still the current read. */
  const read = (): void => {
    const mine = ++generation;
    void poll(mine).finally(() => {
      if (mine === generation) schedule();
    });
  };
  return {
    update(model) {
      // A model whose job status could not be read says nothing about the jobs: keep what was known (and keep polling when it was active).
      if (model.indexing.jobsUnavailable !== true) {
        active = model.indexing.jobs.some((j) => jobActive(j.status));
        failures = 0;
      }
      if (!active) clear();
      else if (timer === undefined && !options.hidden()) schedule();
    },
    visibilityChanged() {
      if (options.hidden()) {
        generation++; // a read still in flight is of the hidden page: its result is dropped
        return clear();
      }
      // Becoming visible always reads once, whatever was known when the page was hidden (a job may have started or ended meanwhile); what that
      // read shows decides whether polling goes on (`poll` sets `active`, `schedule` follows it).
      clear();
      read();
    },
    stop() {
      generation++;
      active = false;
      failures = 0;
      clear();
    },
  };
}
