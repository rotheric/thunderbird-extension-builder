// JOB LIFECYCLE INVARIANTS. These rules apply to JobRunner, JobExecution and the handlers they run.
// JobExecution owns the start checks and batch loop. JobRunner owns user controls and hold recovery.
//
// (a) Egress requires persisted progress. No mail is read and nothing is embedded in a run unless the job store has just been
//     proven writable FOR THIS RUN: `#run` begins with a write for every run, a job that is already `running` included (it counts
//     the run in `JobRecord.runAttempts`). A run whose start write fails is held back and never reaches `runBatch`, so a wake
//     with an unwritable store is egress-free. The counter is reset by a checkpoint, a resume and a rebuild; a job that has
//     started `MAX_RUNS_WITHOUT_PROGRESS` runs in a row without one fails persistently (`no_progress`), across event-page
//     instances: what one instance cannot remember, the store does.
// (b) Every effect (an embedding request, a vector write, a vector delete or re-key, the persisted selection) is preceded,
//     immediately and with no await between the check and the call, by a check of liveness, abort signal, mail permission and
//     operation generation (`IndexingService#egress`: the permission is awaited first, the synchronous checks follow, and the
//     effect is called in the same synchronous step).
// (c) `IndexingService.clear()` invalidates all in-flight work: registered jobs (cancelled and awaited), direct `indexMessages`
//     calls and scans (aborted and awaited). The service's operation generation moves first, so whatever is still running fails
//     its next check (b) and cannot write into the store that clear empties.
// (f) Nothing runs before the state that authorises it is durable. A job created for an operation whose own commit comes later (the
//     wizard's initial index job, whose authorising record is the onboarding completion) is stored with `JobRecord.hold` and is not runnable:
//     `JobExecution.kick` skips it and `#run` refuses to start it even when asked directly. The holder commits its record and only then calls `release`;
//     `settleHold`, asked at every background start and wake, releases a hold whose commit is in the store and cancels one whose commit never
//     happened, so a crash between the submit and the commit neither resumes nor sends.
//     Recovery needs no trigger that might not fire and no state outside the store: the write that stores a held job also schedules the wake alarm (a
//     held job counts as pending work, so even an idle install is woken), and a hold carries the record its write replaced (`JobHold.previous`), so an abandoned
//     hold (the holder died, or its own rollback failed) puts that record back, by compare-and-set, instead of leaving a cancelled husk.
//     A hold is stamped with `placedAt`, the `updatedAt` of the write that placed it, and its abandonment and its undo apply only to a record that is still exactly
//     that write: a user's later pause, resume, cancel or rebuild is the user's own authority over the job, and an abandoned hold never cancels or overwrites it. A rebuild
//     drops the hold (a restart carries its own authority); a job the user touched while held is cancelled by the user, not by the hold.
// (b') Starting is one predicate. A job may start only where `#mayStart` holds (alive, the clearing latch not held, the runner's clear
//     generation unchanged since the work was planned) AND the job record is runnable (queued or running, not held, not quarantined). It is
//     evaluated again after EVERY await of the start path: after the enumeration in `JobExecution.kick` (before each `#start`), at the beginning of `#run`,
//     inside the compare-and-set of the start write, and, synchronously with no await in between, right before each `runBatch`. A clear that
//     takes the latch while a list, a write or the wake sync is pending therefore finds no job that starts, reads or embeds afterwards; a run
//     that had passed the start write when the latch appeared is cancelled before its batch.
// (d) Per-wake work is bounded and resumable across instances. A wake lists the jobs, writes one record per job it starts, and
//     reads no more mail than one batch; the state a resume needs lives in the store (checkpoint, `runAttempts`, the persisted
//     selection, the vectors themselves: the backfill of an unlimited job is derived from them with one keys-only read, so it
//     continues where an interrupted run stopped); stale state is swept only at runtime start-up (`resumeAll({ startup: true })`),
//     by keys-only listing and compare-and-delete, never on every wake.
import { InvalidJobTransitionError, canTransition, emptyCounts, type Clock, type JobFailure, type JobHold, type JobRecord, type JobStatus, type JobStore, type JsonValue, type Logger } from "../domain";
import { JobParamsMismatchError, JobRestoreIncompleteError, viewOf, type JobControlOutcome, type JobHandler, type JobRunnerOptions, type JobView } from "./job-contracts";
import { JobExecution, untouchedSincePlaced } from "./job-execution";

export * from "./job-contracts";

/** Queued and running are one stage for a control: the job the user saw waiting may have started since. */
const stageOf = (status: JobStatus): string => (status === "queued" || status === "running" ? "active" : status);
/** The compare-and-set for a user control: the stored job is still in the stage the page displayed (`undefined`: no expectation, any stage). */
const expectedStage = (expect: JobStatus | undefined): ((cur: JobRecord) => boolean) => (cur) => expect === undefined || stageOf(cur.status) === stageOf(expect);

/** The record as a hold stores it as `previous`: its own hold keeps no `previous` (the nesting stays one level deep). */
const withoutNestedPrevious = (job: JobRecord): JobRecord => {
  if (job.hold?.previous === undefined) return job;
  const { previous: _nested, ...hold } = job.hold;
  return { ...job, hold };
};

const holdIs = (hold: JobHold | undefined, wanted: JobHold): boolean => hold !== undefined && hold.requires === wanted.requires && hold.token === wanted.token;

/**
 * Runs persistent jobs in batches (AC-JOB-1..5). The store is the single source of truth: a batch's checkpoint is written
 * (strict durability) after the batch, and a new runner over the same store continues from it. Status changes go through
 * compare-and-set writes that check `JOB_TRANSITIONS`; `paused` is written only by `pause`, which only a user action
 * calls, so a suspension, a failure or a revocation never pauses a job.
 *
 * - `submit` creates a job or, for a cancelled, failed or paused one with the same id, resumes it from its checkpoint.
 * - `cancel` and `pause` write the status first, then abort the in-flight batch: the run stops within one batch, and a
 *   checkpoint can never overwrite the status (the checkpoint write only applies while the job is still `running`).
 * - A job's authority is a revocable background scope; revoking it stops the run within one batch and fails the job (`revoked`).
 * - While a job is `running` or `queued`, a wake alarm exists (so an idle-suspended event page is woken to continue); it is
 *   cleared when none is. `resumeAll`, called at background start and by the alarm, restarts `running` and `queued` jobs and
 *   leaves `paused` ones paused.
 * - One runner instance is the single writer of the jobs it runs: an event page has one instance at a time.
 */
export class JobRunner {
  readonly #store: JobStore;
  readonly #clock: Clock;
  readonly #logger: Logger | undefined;
  readonly #settleHold: JobRunnerOptions["settleHold"];
  readonly #handlers = new Map<string, JobHandler>();
  readonly #execution: JobExecution;
  #startupSwept = false;
  /** The start-up sweep while it runs: the user operations that create or restart jobs wait for it, so none interleaves with it. */
  #sweeping: Promise<void> | undefined;

  constructor(options: JobRunnerOptions) {
    this.#store = options.store;
    this.#clock = options.clock;
    this.#logger = options.logger;
    this.#settleHold = options.settleHold;
    this.#execution = new JobExecution(options, this.#handlers, () => this.resumeAll(), (id) => this.#control(id, ["running"], "cancelled"));
  }

  register(handler: JobHandler): void {
    if (this.#handlers.has(handler.kind)) throw new Error(`a handler for ${handler.kind} jobs is already registered`);
    this.#handlers.set(handler.kind, handler);
  }

  // ---- user-facing operations -------------------------------------------------------------------------------------

  /** Creates a queued job, or resumes a cancelled, failed or paused one of the same id from its checkpoint; a queued, running or done one is left as it is. Then runs what is runnable. */
  async submit(spec: { id: string; kind: string; params: JsonValue }): Promise<JobView> {
    return (await this.submitDetailed(spec)).job;
  }

  /**
   * `submit` that also says what it did to the job (`how`), so a caller that must undo exactly its own change can: `started` (no such job
   * existed, one was created), `resumed` (a cancelled, failed or paused job was queued again from its checkpoint), `restarted` (a DONE job was
   * rebuilt: `restartDone`, an explicit user request for the same scope again, so messages that arrived since are selected) or `unchanged` (the job
   * was queued, running or done already and was left as it is: it is not this call's to cancel).
   *
   * `options.hold` stores the job NOT RUNNABLE: it is created, resumed or rebuilt with `hold`, so no run starts and nothing is read or sent for
   * it until `release` (the caller's authorising state is committed) or `cancel`. The write that creates the job and the hold is one record write,
   * so there is no moment at which the job is runnable without it. A job that was queued with another hold gets this one (and counts as `resumed`:
   * the call changed it); one that was queued without a hold, running or done is `unchanged` and gets none.
   */
  async submitDetailed(spec: { id: string; kind: string; params: JsonValue }, options: { restartDone?: boolean; hold?: JobHold } = {}): Promise<{ job: JobView; how: "started" | "resumed" | "restarted" | "unchanged"; previous?: JobRecord }> {
    this.#execution.assertAccepting("starting a job", spec.kind);
    await this.#sweeping;
    this.#execution.assertAccepting("starting a job", spec.kind); // (b') the start-up sweep was an await: a clear that took the latch meanwhile is seen here
    const handler = this.#handlers.get(spec.kind);
    if (!handler) throw new Error(`no handler is registered for ${spec.kind} jobs`);
    const now = this.#clock.now();
    const wanted = handler.identity ? JSON.stringify(handler.identity(spec.params)) : undefined;
    const did: { how: "started" | "resumed" | "restarted" | "unchanged"; previous?: JobRecord } = { how: "unchanged" };
    const stored = await this.#store.update(spec.id, (cur) => {
      this.#execution.assertAccepting("starting a job", spec.kind); // the write itself: a latch taken while it was pending refuses it (nothing is stored)
      did.how = "unchanged";
      delete did.previous;
      // The same id must mean the same job: never resume (or report as running) a stored job that is something else.
      if (cur !== undefined && (cur.kind !== spec.kind || (wanted !== undefined && JSON.stringify(handler.identity!(cur.params)) !== wanted))) throw new JobParamsMismatchError(spec.id);
      // The hold carries the record it replaces (`JobHold.previous`), so an abandoned hold, or a rollback that fails, is undone from the store alone.
      const heldOver = (replaced: JobRecord | undefined) => (options.hold === undefined ? {} : { hold: { requires: options.hold.requires, token: options.hold.token, placedAt: now, ...(replaced === undefined ? {} : { previous: withoutNestedPrevious(replaced) }) } });
      if (cur === undefined) {
        did.how = "started";
        return { id: spec.id, kind: spec.kind, status: "queued", checkpoint: null, params: spec.params, counts: emptyCounts(), createdAt: now, updatedAt: now, ...heldOver(undefined) };
      }
      if (cur.status === "cancelled" || cur.status === "failed" || cur.status === "paused") {
        did.how = "resumed";
        did.previous = cur;
        const { hold: _old, ...requeued } = this.#requeued(cur, now);
        return { ...requeued, ...heldOver(cur) };
      }
      if (cur.status === "done" && options.restartDone === true) {
        did.how = "restarted";
        did.previous = cur;
        // A new epoch, as `rebuild`: the selection a handler persisted for the finished generation no longer applies.
        const { hold: _old, ...requeued } = this.#requeued(cur, now);
        // The request's params replace the stored ones: a rebuild is a fresh generation, and what the old one was bound to (the dimensions its endpoint
        // answered with then) is learned again by the new first batch. The identity is equal by construction (the id is derived from it).
        return { ...requeued, ...heldOver(cur), params: spec.params, checkpoint: null, counts: emptyCounts(), epoch: (cur.epoch ?? 0) + 1 };
      }
      if (cur.status === "queued" && cur.hold !== undefined && options.hold !== undefined) {
        // A job an earlier, abandoned attempt left held: this attempt takes over its hold, so its commit is the one that releases it.
        did.how = "resumed";
        did.previous = cur;
        // What the abandoned hold would have put back stays what this one puts back: the state before ANY of the attempts.
        return { ...cur, ...heldOver(cur.hold.previous), updatedAt: now };
      }
      return undefined;
    });
    if (did.how === "resumed" || did.how === "restarted") this.#execution.resetQuarantine(spec.id);
    // A held job is not started by the kick below, so nothing else would schedule the wake that settles it: if the holder's release then fails (or the
    // process ends before it), an idle install would have no alarm and the job would sit held until something else woke the page. The alarm is
    // written in the same step that stores the job.
    if (did.how !== "unchanged") await this.#execution.syncWake();
    this.#execution.kick();
    return { job: this.#view(stored!), how: did.how, ...(did.previous === undefined ? {} : { previous: did.previous }) };
  }

  /**
   * User pause: the only way into `paused`. `options.expect` (every user control has it): the status the user's page displayed when they clicked. A job whose status is
   * another by now (another tab paused, cancelled, resumed or rebuilt it) is left as it is: the click was a decision about what the page showed, not about what is stored now.
   * Queued and running count as one status here (a job that started meanwhile is still the job the user saw waiting).
   */
  pause(id: string, options: { expect?: JobStatus } = {}): Promise<JobView | undefined> {
    return this.#control(id, ["queued", "running"], "paused", expectedStage(options.expect));
  }

  /** User cancel: the job stops within one batch and keeps its checkpoint, so a later start resumes it. See `pause` for `options.expect`. */
  cancel(id: string, options: { expect?: JobStatus } = {}): Promise<JobView | undefined> {
    return this.#control(id, ["queued", "running", "paused"], "cancelled", expectedStage(options.expect));
  }

  /**
   * A user control as the page asks for it, with what it did (`JobControlOutcome`): `applied` (the job moved as asked), `stale` (the job exists but is in
   * another stage than the page displayed, or the move does not apply to its stage: nothing changed) or `gone` (there is no such job). `job` is the stored
   * job after the call (absent when `gone`). The same compare-and-set as `pause`, `cancel`, `resume` and `rebuild`.
   */
  async control(action: "pause" | "resume" | "cancel" | "rebuild", id: string, options: { expect?: JobStatus; kind?: string } = {}): Promise<{ outcome: JobControlOutcome; job?: JobView }> {
    const guard = (cur: JobRecord) => (options.kind === undefined || cur.kind === options.kind) && expectedStage(options.expect)(cur);
    const did =
      action === "pause" ? await this.#controlOutcome(id, ["queued", "running"], "paused", guard)
      : action === "cancel" ? await this.#controlOutcome(id, ["queued", "running", "paused"], "cancelled", guard)
      : action === "resume" ? await this.#resume(id, options)
      : await this.#rebuild(id, options);
    const job = options.kind === undefined || did.job?.kind === options.kind ? did.job : undefined;
    return { outcome: did.applied ? "applied" : job === undefined ? "gone" : "stale", ...(job === undefined ? {} : { job }) };
  }

  /** User resume of a paused job (a cancelled or failed one is resumed by starting it again, which is the same move). See `pause` for `options.expect`. */
  async resume(id: string, options: { expect?: JobStatus } = {}): Promise<JobView | undefined> {
    return (await this.#resume(id, options)).job;
  }

  async #resume(id: string, options: { expect?: JobStatus; kind?: string }): Promise<{ job: JobView | undefined; applied: boolean }> {
    this.#execution.assertLive();
    await this.#sweeping;
    this.#execution.assertLive();
    const now = this.#clock.now();
    let applied = false;
    const stored = await this.#store.update(id, (cur) => {
      if (options.kind !== undefined && cur?.kind !== options.kind) return undefined;
      if (cur) this.#execution.assertAccepting("resuming a job", cur.kind);
      if (!cur || !(cur.status === "paused" || cur.status === "cancelled" || cur.status === "failed")) return undefined;
      if (!expectedStage(options.expect)(cur)) return undefined;
      applied = true;
      return this.#requeued(cur, now);
    });
    if (applied) {
      this.#execution.resetQuarantine(id); // an explicit restart: a stale hold from an earlier failure no longer applies
      this.#execution.kick();
    }
    return { job: stored ? this.#view(stored) : undefined, applied };
  }

  /** Starts a finished or stopped job over: checkpoint and counts reset. A running job must be cancelled first (undefined). See `pause` for `options.expect`: a rebuild throws progress away, so it never applies to a job that is not the one the user saw. */
  async rebuild(id: string, options: { expect?: JobStatus } = {}): Promise<JobView | undefined> {
    return (await this.#rebuild(id, options)).job;
  }

  async #rebuild(id: string, options: { expect?: JobStatus; kind?: string }): Promise<{ job: JobView | undefined; applied: boolean }> {
    this.#execution.assertLive();
    await this.#sweeping;
    this.#execution.assertLive();
    const now = this.#clock.now();
    let applied = false;
    const stored = await this.#store.update(id, (cur) => {
      if (options.kind !== undefined && cur?.kind !== options.kind) return undefined;
      if (cur) this.#execution.assertAccepting("rebuilding a job", cur.kind);
      if (!cur || cur.status === "running" || cur.status === "queued") return undefined;
      if (!expectedStage(options.expect)(cur)) return undefined;
      applied = true;
      // A new epoch: state a handler persisted for the old generation (keyed by `epoch`) no longer applies to this one.
      const fresh = this.#handlers.get(cur.kind)?.rebuildParams?.(cur.params);
      // Rebuilding gives the job new authority. Drop the wizard's hold so recovery cannot undo the user's restart.
      // Resuming continues the same generation and keeps its hold.
      const { hold: _hold, ...requeued } = this.#requeued(cur, now);
      return { ...requeued, ...(fresh === undefined ? {} : { params: fresh }), checkpoint: null, counts: emptyCounts(), epoch: (cur.epoch ?? 0) + 1 };
    });
    if (applied) {
      this.#execution.resetQuarantine(id);
      this.#execution.kick();
    }
    return { job: stored ? this.#view(stored) : undefined, applied };
  }

  /**
   * Makes a held job runnable: removes `hold` (when it is the one `hold` names) and runs what is runnable. Call it only after the state the hold
   * waited for is durably committed. Resolves `true` when it released the job; `false` when there was nothing to release (the job is gone, was
   * cancelled, was not held, or is held for another commit).
   */
  async release(id: string, hold: JobHold): Promise<boolean> {
    this.#execution.assertLive();
    const now = this.#clock.now();
    let applied = false;
    await this.#store.update(id, (cur) => {
      if (!cur || cur.hold === undefined || cur.hold.requires !== hold.requires || cur.hold.token !== hold.token) return undefined;
      applied = true;
      const { hold: _released, ...rest } = cur;
      return { ...rest, updatedAt: now };
    });
    if (applied) {
      await this.#execution.syncWake();
      this.#execution.kick();
    }
    return applied;
  }

  /**
   * Undoes a `submitDetailed` that resumed or restarted a job under `hold`, for a caller whose commit failed: writes `previous` (the record the call
   * replaced) back, by compare-and-set on the hold token, so the job is exactly what it was (a done job is still done, with its counts and epoch). Applies
   * only while the job still carries THIS hold: a job that was released, cancelled or taken over by another hold in the meantime is not this call's to undo.
   * Resolves whether it restored.
   */
  async restoreHeld(id: string, previous: JobRecord, hold: JobHold): Promise<boolean> {
    let applied = false;
    await this.#store.update(id, (cur) => {
      if (!cur || cur.hold === undefined || cur.hold.requires !== hold.requires || cur.hold.token !== hold.token || !untouchedSincePlaced(cur)) return undefined;
      applied = true;
      return previous;
    });
    if (applied) {
      this.#execution.resetQuarantine(id);
      await this.#execution.syncWake();
    }
    return applied;
  }

  /** Asks `settleHold` about every held job (queued or paused): releases it, cancels it, or leaves it for the next ask. A failure of one is logged and leaves it held. */
  async #settleHeld(): Promise<void> {
    const decide = this.#settleHold;
    if (decide === undefined) return;
    for (const job of await this.#execution.listIn(["queued", "paused"])) {
      if (job.hold === undefined) continue;
      try {
        const decision = await decide(job.hold, job);
        if (decision === "release") await this.release(job.id, job.hold);
        else if (decision === "cancel") await this.#abandon(job.id, job.hold);
      } catch (error) {
        this.#logger?.warn("a held job could not be settled; it stays held", { id: job.id, error });
      }
    }
  }

  /**
   * Ends a hold whose commit never happened: puts back the record the held write replaced (`JobHold.previous`: a done job is done again, a cancelled one is
   * cancelled again), or cancels the job when the write created it. By compare-and-set on the hold, so a job that was released, taken over or changed by anyone
   * since is left alone. Needs nothing but the store, so it works for a hold whose own rollback failed.
   */
  async #abandon(id: string, hold: JobHold): Promise<void> {
    const previous = hold.previous;
    if (previous === undefined) {
      await this.#control(id, ["queued", "running", "paused"], "cancelled", (cur) => holdIs(cur.hold, hold) && untouchedSincePlaced(cur));
      return;
    }
    let applied = false;
    await this.#store.update(id, (cur) => {
      if (!cur || !holdIs(cur.hold, hold) || !untouchedSincePlaced(cur)) return undefined;
      applied = true;
      return previous;
    });
    if (applied) {
      this.#execution.resetQuarantine(id);
      await this.#execution.syncWake();
    }
  }

  /** The view of a job with its handler's summary (a handler that throws on a damaged record costs the view its summary, never the list). */
  #view(job: JobRecord): JobView {
    const view = viewOf(job);
    try {
      const summary = this.#handlers.get(job.kind)?.describe?.(job.params);
      return summary === undefined ? view : { ...view, summary };
    } catch {
      return view;
    }
  }

  async get(id: string, kind?: string): Promise<JobView | undefined> {
    const job = await this.#store.get(id);
    return job && (kind === undefined || job.kind === kind) ? this.#view(job) : undefined;
  }

  async list(kind?: string): Promise<JobView[]> {
    return (await this.#store.list()).filter((job) => kind === undefined || job.kind === kind).map((job) => this.#view(job));
  }

  /** Cancels the queued, running and paused jobs `match` selects, without waiting for their runs to end (each stops within one batch). Returns how many it cancelled. */
  async cancelMatching(match: (job: JobRecord) => boolean): Promise<number> {
    let cancelled = 0;
    for (const job of await this.#execution.listIn(["queued", "running", "paused"])) {
      if (match(job) && (await this.cancel(job.id))) cancelled++;
    }
    return cancelled;
  }

  /** Queues again, from their checkpoint, the failed jobs `match` selects (each by compare-and-set on `failed`, so a job moved meanwhile is left alone). Returns how many it resumed. */
  async resumeMatching(match: (job: JobRecord) => boolean): Promise<number> {
    let resumed = 0;
    for (const job of await this.#store.list("failed")) {
      if (match(job) && (await this.#resume(job.id, { expect: "failed" })).applied) resumed++;
    }
    return resumed;
  }

  /**
   * `cancelMatching` that can be taken back: records exactly what it cancelled (the record as it was IN the compare-and-set that cancelled it) and resolves
   * with `settled` (every cancelled run has ended, so nothing it started is still sending) and `restore`, which writes those records back, each by
   * compare-and-set on the cancelled record it wrote (a job that was started again, deleted or changed by anyone since is not touched), and runs what is runnable.
   * The wizard's completion uses it: it stops the earlier indexing its review promised to stop, and gives it back when its own commit fails.
   */
  async cancelMatchingUndoable(match: (job: JobRecord) => boolean): Promise<{ count: number; settled: Promise<void>; restore: () => Promise<number> }> {
    const taken: Array<{ previous: JobRecord; stamp: number }> = [];
    const runs: Array<Promise<void>> = [];
    // Writes back what is in `taken`, one record at a time, each by compare-and-set on the cancelled record it wrote. A write that fails does not stop the others
    // (a rollback that gives up halfway leaves a mix), and what is still in `taken` afterwards is exactly what could not be restored, so asking again retries only that.
    const restore = async (): Promise<number> => {
      let restored = 0;
      let failed = 0;
      for (const entry of [...taken]) {
        const { previous, stamp } = entry;
        let applied = false;
        try {
          await this.#store.update(previous.id, (cur) => {
            if (!cur || cur.status !== "cancelled" || cur.updatedAt !== stamp || cur.hold !== undefined) return undefined;
            applied = true;
            return previous;
          });
        } catch (error) {
          failed++;
          this.#logger?.warn("a cancelled job could not be restored", { id: previous.id, error });
          continue;
        }
        taken.splice(taken.indexOf(entry), 1); // restored, or changed by someone else since: either way it is no longer this call's
        if (applied) {
          restored++;
          this.#execution.resetQuarantine(previous.id);
        }
      }
      if (restored > 0) {
        await this.#execution.syncWake();
        this.#execution.kick();
      }
      if (failed > 0) throw new JobRestoreIncompleteError(restored, failed);
      return restored;
    };
    try {
      for (const listed of await this.#execution.listIn(["queued", "running", "paused"])) {
        if (!match(listed)) continue;
        let previous: JobRecord | undefined;
        const view = await this.#control(listed.id, ["queued", "running", "paused"], "cancelled", (cur) => {
          if (!match(cur)) return false;
          previous = cur;
          return true;
        });
        if (previous === undefined || view === undefined || view.status !== "cancelled") continue;
        taken.push({ previous, stamp: view.updatedAt });
        const active = this.#execution.activeRun(listed.id);
        if (active) runs.push(active);
      }
    } catch (error) {
      // All or nothing from the caller's view: a write that failed in the middle of the loop must not leave the first jobs cancelled while the caller, who
      // never receives a restore handle, believes nothing was changed. What was cancelled so far goes back before the error is seen; whatever cannot go back
      // is the error's to report.
      const incomplete = await restore().then(() => false, () => true);
      throw incomplete ? new JobRestoreIncompleteError(0, taken.length, error) : error;
    }
    return { count: taken.length, settled: Promise.allSettled(runs).then(() => undefined), restore };
  }

  /**
   * Deletes finished jobs `match` selects, except the newest `keepNewest` of them and those that finished less than `minAgeMs` ago: the history a
   * busy mailbox would otherwise grow without bound (one job per new-mail delivery). Only `done` jobs are touched, and only their records: the vectors
   * they wrote, the execution log and the counts the settings page shows for the index are not derived from them. Returns how many were deleted.
   */
  async pruneDone(match: (job: JobRecord) => boolean, keep: { newest: number; minAgeMs: number }): Promise<number> {
    const now = this.#clock.now();
    const done = (await this.#store.list("done")).filter(match).sort((a, b) => a.updatedAt - b.updatedAt || (a.id < b.id ? -1 : 1));
    let deleted = 0;
    for (const job of done.slice(0, Math.max(0, done.length - keep.newest))) {
      if (now - job.updatedAt < keep.minAgeMs) continue;
      // Compare-and-delete: the listing is stale by now. A job that was rebuilt, restarted or resumed since is no longer done, or done as another
      // generation (a new `updatedAt`); its record is not history and stays.
      if (await this.#store.delete(job.id, (cur) => cur.status === "done" && cur.updatedAt === job.updatedAt && (cur.epoch ?? 0) === (job.epoch ?? 0) && match(cur))) deleted++;
    }
    return deleted;
  }

  /**
   * Cancels every queued, running and paused job and waits for the runs to end. Deletes nothing (step 1 of AC-SEC-5, "cancel jobs"). Once `signal`
   * has fired (the clear stopped waiting and gave the latch back) it plans, lists and cancels nothing more: a job read now may be a new one. Each cancel
   * is a compare-and-set on the stage the job was listed in and on the signal, so a job resumed or resubmitted after the latch was given back stays.
   */
  async cancelAll(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    this.#execution.invalidatePlans();
    const jobs = await this.#execution.listIn(["queued", "running", "paused"]);
    for (const job of jobs) {
      if (signal?.aborted) return;
      await this.#control(job.id, ["queued", "running", "paused"], "cancelled", (cur) => !signal?.aborted && expectedStage(job.status)(cur));
    }
    if (signal?.aborted) return;
    await this.idle();
  }

  /** Stop and remove one kind, preserving all other job records and runs. */
  async clearKind(kind: string): Promise<void> {
    await this.cancelMatchingUndoable((job) => job.kind === kind);
    // A job may already be paused or terminal while its handler is still releasing persisted state.
    await Promise.allSettled(this.#execution.runsOfKind(kind));
    for (const job of await this.#store.list()) {
      if (job.kind === kind && await this.#store.delete(job.id, (cur) => cur.kind === kind)) this.#execution.resetQuarantine(job.id);
    }
    await this.#execution.syncWake();
  }

  /** `cancelAll`, then deletes all job state for a global clear. Past `signal` (Clear all's deadline) it deletes nothing (it rejects with the signal's reason). */
  async clearAll(signal?: AbortSignal): Promise<void> {
    await this.cancelAll(signal);
    signal?.throwIfAborted();
    await this.#store.clear();
    this.#execution.resetQuarantine();
    await this.#execution.syncWake();
  }

  // ---- background start and wake ----------------------------------------------------------------------------------

  /**
   * Called at background start and by the wake alarm: makes the wake alarm match the work (present while a job is running or
   * queued, cleared otherwise) and runs every `running` and `queued` job that is not already running here. `paused`,
   * `cancelled`, `failed` and `done` jobs are never started. Touches no mail API itself; a resumed job does, through its authority.
   * `startup` is true only for the runtime's start-up (`runtime.onStartup`): the handlers' stale-state sweep runs then, once per
   * runner instance, and never on a wake alarm or a plain event-page start.
   */
  async resumeAll(options: { startup?: boolean } = {}): Promise<void> {
    if (this.#execution.disposed) return;
    if (options.startup && !this.#startupSwept) {
      this.#startupSwept = true;
      this.#sweeping = this.#sweep().finally(() => {
        this.#sweeping = undefined;
      });
    }
    await this.#sweeping;
    await this.#settleHeld();
    await this.#execution.syncWake();
    this.#execution.kick(true);
  }

  /** Lets each handler drop persisted state of jobs that are done or gone. Failures are logged: a leftover is harmless. */
  async #sweep(): Promise<void> {
    for (const handler of this.#handlers.values()) {
      try {
        await handler.sweep?.(() => this.#store.list().then((jobs) => jobs.filter((job) => job.kind === handler.kind)));
      } catch (error) {
        this.#logger?.warn("job state sweep failed", { kind: handler.kind, error });
      }
    }
  }

  /**
   * Stops every run that is in flight and fails its job with `failure` (a code such as `permission_denied`), within one batch: the
   * in-flight batch is aborted, so it writes nothing, and the job is `failed` and resumable by an explicit user start. Jobs that
   * are not running are left as they are (a queued one meets the same gate when it starts). A job the user paused or cancelled
   * meanwhile keeps that status. Resolves with the number of runs it stopped, once they have ended.
   */
  failRunning(failure: JobFailure, kind?: string): Promise<number> {
    return this.#execution.failRunning(failure, kind);
  }

  /** Resolves when no run is active and nothing is waiting to start (tests, shutdown). */
  idle(): Promise<void> {
    return this.#execution.idle();
  }

  /**
   * Stops every run without touching job state, as an event-page suspension does (the next runner resumes them), and
   * accepts no more work. The wake alarm is left alone, because the work is not finished.
   */
  dispose(): Promise<void> {
    return this.#execution.dispose();
  }

  // ---- internals --------------------------------------------------------------------------------------------------

  #requeued(cur: JobRecord, now: number): JobRecord {
    if (!canTransition(cur.status, "queued")) throw new InvalidJobTransitionError(cur.status, "queued");
    // An explicit restart: the failure is forgotten and the run counter starts again.
    const { failure: _failure, runAttempts: _runs, ...rest } = cur;
    return { ...rest, status: "queued", updatedAt: now };
  }

  /** `guard` is evaluated inside the compare-and-set, on the record as it is THEN: a job that no longer satisfies it is left as it is (`applied` stays false). */
  async #control(id: string, from: JobStatus[], to: "paused" | "cancelled", guard?: (cur: JobRecord) => boolean): Promise<JobView | undefined> {
    return (await this.#controlOutcome(id, from, to, guard)).job;
  }

  async #controlOutcome(id: string, from: JobStatus[], to: "paused" | "cancelled", guard?: (cur: JobRecord) => boolean): Promise<{ job: JobView | undefined; applied: boolean }> {
    this.#execution.assertLive();
    const now = this.#clock.now();
    let applied = false;
    const stored = await this.#store.update(id, (cur) => {
      if (!cur || !from.includes(cur.status)) return undefined;
      // Compare-and-set on what the caller decided about (the hold it settled, the job it matched): a job another operation changed meanwhile is not this call's to cancel.
      if (guard !== undefined && !guard(cur)) return undefined;
      if (!canTransition(cur.status, to)) throw new InvalidJobTransitionError(cur.status, to);
      applied = true;
      // A cancelled job is no longer waiting for anything: the hold goes with the authority it stood for.
      const { failure: _failure, hold: _hold, ...rest } = cur;
      return { ...rest, ...(to === "paused" && cur.hold ? { hold: cur.hold } : {}), status: to, updatedAt: now };
    });
    if (!stored) return { job: undefined, applied: false };
    if (applied && !this.#execution.stopActive(id, to)) {
      await this.#execution.record({ source: "job", event: "finish", id, kind: stored.kind, status: stored.status, counts: stored.counts });
      await this.#execution.syncWake();
    }
    return { job: this.#view(stored), applied };
  }
}
