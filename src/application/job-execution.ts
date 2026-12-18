import { InvalidJobTransitionError, canTransition, type Clock, type ExecutionLog, type JobFailure, type JobRecord, type JobStatus, type JobStore, type JsonValue, type Logger, type Scheduler } from "../domain";
import { refuseWhileClearing, type ClearGate } from "./clear-latch";
import type { ActionsScope } from "./guarded-actions";
import { BatchCappedError, describeFailure, JOB_WAKE_ID, JOB_WAKE_PERIOD_MINUTES, MAX_RUNS_WITHOUT_PROGRESS, QUARANTINE_BASE_DELAY_MS, QUARANTINE_MAX_ATTEMPTS, type JobBatchResult, type JobHandler, type JobRunnerOptions, type JobView } from "./job-contracts";

/**
 * The record is still exactly the write that placed its hold (`JobHold.placedAt`): nobody has written it since. A user's pause, resume, rebuild or cancel is a
 * later write, so an abandoned hold (or a failed completion's rollback) never undoes it. A hold written before the stamp existed has none: the check passes.
 */
export const untouchedSincePlaced = (job: JobRecord): boolean => job.hold?.placedAt === undefined || job.updatedAt === job.hold.placedAt;

const FLOW: readonly JobStatus[] = ["paused", "queued", "running"];

type StopReason = "revoked" | "user" | "suspended" | { fail: JobFailure };
interface Active {
  kind: string;
  controller: AbortController;
  done: Promise<void>;
}

/** Owns the alarm, admission checks, active runs and retry state for one runner instance. */
export class JobExecution {
  readonly #handlers: ReadonlyMap<string, JobHandler>;
  readonly #onWake: () => Promise<void>;
  readonly #cancelRunning: (id: string) => Promise<JobView | undefined>;
  readonly #store: JobStore;
  readonly #scheduler: Scheduler;
  readonly #clock: Clock;
  readonly #authority: (kind: string) => ActionsScope | undefined;
  readonly #log: ExecutionLog | undefined;
  readonly #logger: Logger | undefined;
  readonly #maxConcurrent: number;
  readonly #latch: ClearGate | undefined;
  readonly #indexClearAffects: (kind: string) => boolean;
  readonly #active = new Map<string, Active>();
  /** Capped batches still pending after their grace (`BatchCappedError.unsettled`): their run ended, but they may still write. */
  readonly #orphans = new Map<string, { kind: string; settled: Promise<void> }>();
  readonly #stops = new Map<string, StopReason>();
  /** Jobs whose run broke without being able to record it: `attempts` quarantines so far, retry not before `retryAt`. */
  readonly #quarantine = new Map<string, { attempts: number; retryAt: number }>();
  /** Moves on every `cancelAll` (step 1 of a clear): work planned before it (a list read before the cancel) never starts after it. */
  #generation = 0;
  #wake: Promise<void> = Promise.resolve();
  #pumping: Promise<void> | undefined;
  #pumpAgain = false;
  #recover = false;
  #disposed = false;

  constructor(options: JobRunnerOptions, handlers: ReadonlyMap<string, JobHandler>, onWake: () => Promise<void>, cancelRunning: (id: string) => Promise<JobView | undefined>) {
    this.#handlers = handlers;
    this.#onWake = onWake;
    this.#cancelRunning = cancelRunning;
    this.#store = options.store;
    this.#scheduler = options.scheduler;
    this.#clock = options.clock;
    this.#authority = options.authority;
    this.#log = options.log;
    this.#logger = options.logger;
    this.#maxConcurrent = Math.max(1, options.maxConcurrent ?? 1);
    this.#latch = options.latch;
    this.#indexClearAffects = options.indexClearAffects ?? (() => true);
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  invalidatePlans(): void {
    this.#generation++;
  }

  resetQuarantine(id?: string): void {
    if (id === undefined) this.#quarantine.clear();
    else this.#quarantine.delete(id);
  }

  activeRun(id: string): Promise<void> | undefined {
    return this.#active.get(id)?.done;
  }

  runsOfKind(kind: string): Promise<void>[] {
    return [...this.#active.values(), ...[...this.#orphans.values()].map((o) => ({ kind: o.kind, done: o.settled }))].filter((run) => run.kind === kind).map((run) => run.done);
  }

  /** The status is already written. An active run logs its own finish when it observes the abort. */
  stopActive(id: string, to: "paused" | "cancelled"): boolean {
    const active = this.#active.get(id);
    if (!active) return false;
    this.#stops.set(id, "user");
    active.controller.abort(new Error(to));
    return true;
  }

  async failRunning(failure: JobFailure, kind?: string): Promise<number> {
    const runs = [...this.#active.entries()].filter(([, run]) => kind === undefined || kind === run.kind);
    for (const [id, active] of runs) {
      if (!this.#stops.has(id)) this.#stops.set(id, { fail: failure });
      active.controller.abort(new Error(failure.kind));
    }
    await Promise.allSettled(runs.map(([, active]) => active.done));
    return runs.length;
  }

  async idle(): Promise<void> {
    for (;;) {
      await this.#pumping;
      if (this.#active.size === 0 && this.#orphans.size === 0 && !this.#pumpAgain && !this.#pumping) return;
      await Promise.allSettled([...[...this.#active.values()].map((a) => a.done), ...[...this.#orphans.values()].map((o) => o.settled)]);
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    for (const [id, active] of this.#active) {
      this.#stops.set(id, "suspended");
      active.controller.abort(new Error("suspended"));
    }
    // A capped batch still pending may still write: disposal waits for it as for an active run (also one that a stopping run leaves behind).
    while (this.#active.size > 0 || this.#orphans.size > 0) await Promise.allSettled([...[...this.#active.values()].map((a) => a.done), ...[...this.#orphans.values()].map((o) => o.settled)]);
  }

  assertLive(): void {
    if (this.#disposed) throw new Error("this job runner was disposed");
  }

  /** The gate of every operation that creates or restarts work: alive, and not inside "Clear all local data" (E4). */
  assertAccepting(what: string, kind: string): void {
    this.assertLive();
    if (this.#blocked(kind)) refuseWhileClearing(this.#latch, what);
  }

  /** Makes the wake alarm match the work. Serialized, so a later state is never overtaken by an earlier one. */
  syncWake(): Promise<void> {
    const next = this.#wake.then(async () => {
      // Held jobs count: a queued one is listed here already, and a PAUSED one that is still held needs the wake too (it is settled there, never by a user action).
      const pending = (await this.#store.list("running")).length + (await this.#store.list("queued")).filter((j) => j.hold === undefined || untouchedSincePlaced(j)).length + (await this.#store.list("paused")).filter((j) => j.hold !== undefined && untouchedSincePlaced(j)).length > 0;
      if (pending) await this.#scheduler.schedule(JOB_WAKE_ID, JOB_WAKE_PERIOD_MINUTES, () => this.#onWake());
      else await this.#scheduler.cancel(JOB_WAKE_ID);
    });
    this.#wake = next.catch((error: unknown) => this.#logger?.warn("job wake alarm update failed", { error }));
    return this.#wake;
  }

  /**
   * The jobs in the given statuses, in scheduling order (oldest first, then by id: the order `JobStore.list` gives), read through the store's status
   * index: only those rows are loaded, however many finished jobs the store holds. The scheduler, the wake and the cancel paths never read the history.
   */
  /** Only the statuses of `FLOW` (paused, queued, running) are read: any other status asked for is ignored, so read `failed` or `done` from the store. */
  async listIn(statuses: readonly JobStatus[]): Promise<JobRecord[]> {
    // Read one status after the other in the order a job moves through them (paused -> queued -> running), so a job that moves on between two reads is
    // seen in the one it left or the one it entered, never in neither. A job seen twice counts once (its latest record).
    const found = new Map<string, JobRecord>();
    for (const status of FLOW.filter((s) => statuses.includes(s))) for (const job of await this.#store.list(status)) found.set(job.id, job);
    return [...found.values()].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /** A quarantined job is runnable only for a recovery kick (`resumeAll`), once its delay has passed and while attempts remain. */
  #held(id: string, recover: boolean): boolean {
    // Never while a capped batch of it is still pending.
    if (this.#orphans.has(id)) return true;
    const q = this.#quarantine.get(id);
    if (q === undefined) return false;
    return !(recover && q.attempts < QUARANTINE_MAX_ATTEMPTS && this.#clock.now() >= q.retryAt);
  }

  /** Starts runnable jobs up to the concurrency bound. Calls while a pump is in progress make it look again. `recover` admits quarantined jobs whose delay has passed. */
  kick(recover = false): void {
    if (!this.#mayStart()) return;
    if (this.#pumping) {
      this.#pumpAgain = true;
      this.#recover ||= recover;
      return;
    }
    this.#recover = recover;
    this.#pumping = (async () => {
      try {
        do {
          this.#pumpAgain = false;
          const recovering = this.#recover;
          this.#recover = false;
          const planned = this.#generation;
          const runnable = (await this.listIn(["queued", "running"])).filter((j) => j.hold === undefined && !this.#active.has(j.id) && !this.#held(j.id, recovering));
          for (const job of runnable) {
            // (b') the enumeration was an await: whatever happened meanwhile (a clear took the latch, a cancelAll ran) is seen here, per job.
            if (this.#active.size >= this.#maxConcurrent || !this.#mayStart(planned)) break;
            if (this.#mayStart(planned, job.kind)) this.#start(job.id, job.kind);
          }
        } while (this.#pumpAgain);
      } catch (error) {
        this.#logger?.warn("job runner could not list jobs", { error });
      } finally {
        this.#pumping = undefined;
      }
    })();
  }

  /** Invariant (b'): may work start now? Synchronous; evaluated right before every start and every batch. `planned` is the clear generation the caller planned under. */
  #blocked(kind?: string): boolean {
    if (!this.#latch?.held()) return false;
    if (this.#latch.reason?.() !== "index") return true;
    return kind === undefined ? false : this.#indexClearAffects(kind);
  }

  #mayStart(planned: number = this.#generation, kind?: string): boolean {
    return !this.#disposed && !this.#blocked(kind) && planned === this.#generation;
  }

  #start(id: string, kind: string): void {
    const controller = new AbortController();
    const done = this.#run(id, kind, controller).finally(() => {
      this.#active.delete(id);
      this.#stops.delete(id);
      this.kick();
    });
    this.#active.set(id, { kind, controller, done });
  }

  async record(entry: Parameters<ExecutionLog["append"]>[0]): Promise<void> {
    try {
      await this.#log?.append(entry);
    } catch (error) {
      // A failing log never fails the work it records.
      this.#logger?.warn("execution log write failed", { error });
    }
  }

  /** `running -> to`, but only while the job is still `running`: a cancel or pause that got in first wins. */
  async #finishWith(id: string, to: "done" | "failed", patch: Partial<JobRecord>): Promise<JobRecord | undefined> {
    const now = this.#clock.now();
    let applied = false;
    const stored = await this.#store.update(id, (cur) => {
      if (!cur || cur.status !== "running") return undefined;
      if (!canTransition("running", to)) throw new InvalidJobTransitionError("running", to);
      applied = true;
      return { ...cur, ...patch, status: to, updatedAt: now };
    });
    return applied ? stored : undefined;
  }

  async #run(id: string, kind: string, controller: AbortController): Promise<void> {
    // (b') `#run` refuses under the latch even when called directly or after an await; no scope is minted for a run that will not start.
    if (!this.#mayStart()) return;
    let scope: ActionsScope | undefined;
    let unwatch: (() => void) | undefined;
    let handler: JobHandler | undefined;
    try {
      // The start write (invariant (a)): EVERY run writes before it reads or sends anything. queued -> running; a job found
      // `running` (an earlier instance was suspended or crashed) stays running but is counted. A job that has started too many
      // runs without a checkpoint is failed here instead (`no_progress`). If the write fails the run ends without `runBatch`.
      const now = this.#clock.now();
      let started: JobRecord | undefined;
      let admitted = false;
      try {
        started = await this.#store.update(id, (cur) => {
          admitted = false;
          if (!cur || cur.kind !== kind || (cur.status !== "queued" && cur.status !== "running")) return undefined;
          // (b') the last check before the start write, inside its compare-and-set: a clear that took the latch meanwhile wins.
          if (!this.#mayStart(this.#generation, cur.kind)) return undefined;
          // Held: waiting for the state that authorises it to be committed. No write, no run, nothing read or sent (invariant (f)).
          if (cur.hold !== undefined) return undefined;
          admitted = true;
          const runs = cur.runAttempts ?? 0;
          if (runs >= MAX_RUNS_WITHOUT_PROGRESS) {
            if (!canTransition(cur.status, "failed")) throw new InvalidJobTransitionError(cur.status, "failed");
            return { ...cur, status: "failed", failure: { kind: "no_progress" }, updatedAt: now };
          }
          return { ...cur, status: "running", runAttempts: runs + 1, updatedAt: now };
        });
      } catch (error) {
        this.#logger?.warn("job start could not be recorded; nothing was read or sent", { id, error });
        this.#hold(id);
        return;
      }
      // A declined update returns the old record, which may already be running.
      if (!admitted) return;
      const job = started;
      if (job?.status === "failed") {
        this.#logger?.warn("job failed", { id, kind: job.kind, failure: job.failure });
        await this.record({ source: "job", event: "failure", id, kind: job.kind, failure: job.failure!, counts: job.counts });
        return;
      }
      if (!job || job.status !== "running") return;
      handler = this.#handlers.get(job.kind);
      if (handler) {
        scope = this.#authority(job.kind);
        unwatch = scope?.actions.onRevoked(() => {
          if (!this.#stops.has(id)) this.#stops.set(id, "revoked");
          controller.abort(new Error("revoked"));
        });
      }
      await this.syncWake();
      await this.record({ source: "job", event: "start", id, kind: job.kind });
      if (!handler || !scope) {
        await this.#fail(id, job.kind, { kind: handler ? "no_authority" : "no_handler" });
        return;
      }
      for (;;) {
        const current = await this.#store.get(id);
        if (current && current.kind !== kind) return;
        if (!current || current.status !== "running") {
          // Cancelled or paused (by this runner or another page): that is the finish.
          if (current) await this.record({ source: "job", event: "finish", id, kind: current.kind, status: current.status, counts: current.counts });
          return;
        }
        if (controller.signal.aborted) {
          await this.#stopped(id, current.kind);
          return;
        }
        // (b') synchronously before the batch: a clear that took the latch during the start path cancels this run instead of letting it read or embed.
        if (!this.#mayStart(this.#generation, current.kind)) {
          if (!this.#disposed) {
            await this.#cancelRunning(id);
            await this.record({ source: "job", event: "finish", id, kind: current.kind, status: "cancelled", counts: current.counts });
          }
          return;
        }
        let result: JobBatchResult;
        try {
          result = await handler.runBatch({ job: current, signal: controller.signal, actions: scope.actions, bindParams: (params) => this.#bindParams(id, params) });
        } catch (error) {
          // Capped and still pending: an orphan whatever stopped the run first (a cancel, a pause or Clear all aborted it, or the cap did), since it
          // may still write. idle, cancelAll (so Clear all) and dispose wait for it, and no second batch of the job starts in this page meanwhile.
          if (error instanceof BatchCappedError && error.unsettled) this.#orphan(id, current.kind, error.unsettled);
          if (controller.signal.aborted) await this.#stopped(id, current.kind);
          // Capped and settled within its grace: left as a suspension leaves it (`running`, this run counted toward `no_progress`); the pump
          // starts it again. Capped and still pending: also held back, so a later recovery kick (resumeAll, the wake) resumes it.
          else if (error instanceof BatchCappedError && error.unsettled) this.#hold(id, "job batch reached its time cap and did not stop; held back until a later wake");
          else if (error instanceof BatchCappedError) this.#logger?.warn("job batch reached its time cap and stopped; it starts again from its checkpoint", { id, kind: current.kind });
          else await this.#fail(id, current.kind, describeFailure(error), error);
          return;
        }
        // The checkpoint applies only while the job is still `running`; a cancel or pause written meanwhile is never overwritten.
        const patch: Partial<JobRecord> = { checkpoint: result.checkpoint, counts: result.counts, runAttempts: 0 };
        const stored = result.done ? await this.#finishWith(id, "done", patch) : await this.#checkpoint(id, patch);
        if (!stored) continue; // not running any more: the next turn of the loop records the finish
        this.#quarantine.delete(id); // the store took a write: whatever held this job back is over
        if (stored.status === "done") {
          await this.record({ source: "job", event: "finish", id, kind: stored.kind, status: "done", counts: stored.counts });
          try {
            await handler.completed?.(stored);
          } catch (error) {
            this.#logger?.warn("job completion cleanup failed", { id, error });
          }
          return;
        }
      }
    } catch (error) {
      // Not a handler failure (those are handled above): the run itself broke. Fail the job rather than leave it `running`, which
      // the pump would start again at once, forever.
      this.#logger?.error("job run failed unexpectedly", { id, error });
      const recorded = await this.#finishWith(id, "failed", { failure: { kind: "error" } }).then(() => true, () => false);
      // The failure could not be recorded either (the store rejects writes): the job stays `running`, and starting it again at
      // once would send the same batch to the provider again, and again. Hold it back for this instance instead.
      if (!recorded) this.#hold(id);
    } finally {
      unwatch?.();
      handler?.release?.(id);
      scope?.revoke();
      await this.syncWake().catch(() => undefined);
    }
  }

  /** Tracks a capped batch that is still pending until it settles; then the pump looks again (a job the user resumed meanwhile starts). */
  #orphan(id: string, kind: string, unsettled: Promise<unknown>): void {
    const settled = unsettled.then(() => undefined, () => undefined).finally(() => {
      this.#orphans.delete(id);
      this.kick();
    });
    this.#orphans.set(id, { kind, settled });
  }

  #hold(id: string, message = "job run could not record its state; held back"): void {
    const attempts = (this.#quarantine.get(id)?.attempts ?? 0) + 1;
    this.#quarantine.set(id, { attempts, retryAt: this.#clock.now() + QUARANTINE_BASE_DELAY_MS * 2 ** (attempts - 1) });
    this.#logger?.warn(message, { id, attempts, final: attempts >= QUARANTINE_MAX_ATTEMPTS });
  }

  async #bindParams(id: string, params: JsonValue): Promise<void> {
    const now = this.#clock.now();
    await this.#store.update(id, (cur) => (!cur || cur.status !== "running" ? undefined : { ...cur, params, updatedAt: now }));
  }

  async #checkpoint(id: string, patch: Partial<JobRecord>): Promise<JobRecord | undefined> {
    const now = this.#clock.now();
    let applied = false;
    const stored = await this.#store.update(id, (cur) => {
      if (!cur || cur.status !== "running") return undefined;
      applied = true;
      return { ...cur, ...patch, updatedAt: now };
    });
    return applied ? stored : undefined;
  }

  /** The run was told to stop: by the user (already written), by a revocation (the job fails) or by a suspension (no change). */
  async #stopped(id: string, kind: string): Promise<void> {
    const reason = this.#stops.get(id);
    if (reason === "revoked") await this.#fail(id, kind, { kind: "revoked" });
    else if (typeof reason === "object") await this.#fail(id, kind, reason.fail);
    else if (reason === "user") {
      const current = await this.#store.get(id);
      if (current) await this.record({ source: "job", event: "finish", id, kind, status: current.status, counts: current.counts });
    }
    // "suspended": the job stays `running` for the next runner; nothing is written.
  }

  async #fail(id: string, kind: string, failure: JobFailure, cause?: unknown): Promise<void> {
    const stored = await this.#finishWith(id, "failed", { failure });
    // Only the code is logged: a provider's reply or mail text never reaches the logger or the execution log.
    this.#logger?.warn("job failed", { id, kind, failure, ...(cause instanceof Error ? { errorName: cause.name } : {}) });
    if (stored) await this.record({ source: "job", event: "failure", id, kind, failure, counts: stored.counts });
  }
}
