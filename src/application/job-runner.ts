// JOB LIFECYCLE INVARIANTS. Every rule below holds for the runner (this file) and for the handlers that run under it
// (application/indexing-service.ts); a change that breaks one of them is a defect even when no test names it.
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
//     `#kick` skips it and `#run` refuses to start it even when asked directly. The holder commits its record and only then calls `release`;
//     `settleHold`, asked at every background start and wake, releases a hold whose commit is in the store and cancels one whose commit never
//     happened, so a crash between the submit and the commit neither resumes nor sends.
//     (xvi) Recovery needs no trigger that might not fire and no state outside the store: the write that stores a held job also schedules the wake alarm (a
//     held job counts as pending work, so even an idle install is woken), and a hold carries the record its write replaced (`JobHold.previous`), so an abandoned
//     hold (the holder died, or its own rollback failed) puts that record back, by compare-and-set, instead of leaving a cancelled husk.
//     (xviii) A hold is stamped with `placedAt`, the `updatedAt` of the write that placed it, and its abandonment and its undo apply only to a record that is still exactly
//     that write: a user's later pause, resume, cancel or rebuild is the user's own authority over the job, and an abandoned hold never cancels or overwrites it. A rebuild
//     drops the hold (a restart carries its own authority); a job the user touched while held is cancelled by the user, not by the hold.
// (b') Starting is one predicate. A job may start only where `#mayStart` holds (alive, the clearing latch not held, the runner's clear
//     generation unchanged since the work was planned) AND the job record is runnable (queued or running, not held, not quarantined). It is
//     evaluated again after EVERY await of the start path: after the enumeration in `#kick` (before each `#start`), at the beginning of `#run`,
//     inside the compare-and-set of the start write, and, synchronously with no await in between, right before each `runBatch`. A clear that
//     takes the latch while a list, a write or the wake sync is pending therefore finds no job that starts, reads or embeds afterwards; a run
//     that had passed the start write when the latch appeared is cancelled before its batch.
// (d) Per-wake work is bounded and resumable across instances. A wake lists the jobs, writes one record per job it starts, and
//     reads no more mail than one batch; the state a resume needs lives in the store (checkpoint, `runAttempts`, the persisted
//     selection, the vectors themselves: the backfill of an unlimited job is derived from them with one keys-only read, so it
//     continues where an interrupted run stopped); stale state is swept only at runtime start-up (`resumeAll({ startup: true })`),
//     by keys-only listing and compare-and-delete, never on every wake.
import { InvalidJobTransitionError, McpError, ModelError, canTransition, emptyCounts, type Clock, type ExecutionLog, type JobCounts, type JobFailure, type JobHold, type JobRecord, type JobStatus, type JobStore, type JsonValue, type Logger, type Scheduler } from "../domain";
import { refuseWhileClearing, type ClearGate } from "./clear-latch";
import type { ActionsScope, GuardedActions } from "./guarded-actions";

/** The scheduler id of the wake alarm (the scheduler adds its own prefix): it exists while a job is running or waiting to run. */
export const JOB_WAKE_ID = "jobs:wake";
/** An event page idles out after about 30 s (docs/compatibility.md); a one-minute alarm is the shortest period the scheduler takes. */
export const JOB_WAKE_PERIOD_MINUTES = 1;

/** One batch of work for a job kind. Everything a batch needs to continue after a restart is in the checkpoint it returns. */
export interface JobBatchContext {
  job: JobRecord;
  /** Fires on cancel, pause, revocation and suspension; a batch that sees it stops without writing anything. */
  signal: AbortSignal;
  /** The authority of this run (a background workflow scope). A batch checks `isLive` and `decide` before it reads mail or sends text out. */
  actions: GuardedActions;
  /**
   * Replaces the stored params of this job while it is running, before the batch sends anything: a handler that learns something the job must be bound
   * to for the rest of its life (the dimensions its endpoint answered with) stores it here, so every later batch and resume is checked against it.
   * The identity of the job (`JobHandler.identity`) must not change by it: the id was derived from the identity. A no-op once the job is no longer running.
   */
  bindParams(params: JsonValue): Promise<void>;
}

export interface JobBatchResult {
  checkpoint: JsonValue;
  counts: JobCounts;
  /** True when this batch finished the job. */
  done: boolean;
}

export interface JobHandler {
  readonly kind: string;
  runBatch(context: JobBatchContext): Promise<JobBatchResult>;
  /** The run for `jobId` ended (for any reason): drop what was cached for it in memory. */
  release?(jobId: string): void;
  /**
   * The job reached `done` and that is stored (never called for a cancelled, failed or paused job, which stay resumable): drop what
   * was persisted for it outside the record. A failure here is logged and changes nothing; leftovers are harmless and are
   * superseded by the next generation (`JobRecord.epoch`) or removed by `clearAll`'s owner.
   */
  completed?(job: JobRecord): Promise<void>;
  /**
   * What makes a job of this kind the job it is, as JSON: two params with equal identities describe the same job. `submit` compares
   * the identity of a stored job of the same id with the requested one and refuses to resume on a difference (the id is derived
   * from the identity, so they agree by construction; a difference means a damaged record or a changed derivation).
   */
  identity?(params: JsonValue): JsonValue;
  /**
   * The params a REBUILD starts the new generation with, from the stored ones: a rebuild is a fresh generation (as `restartDone`), so what the old generation was
   * bound to and has learned (the dimensions its endpoint answered with) is dropped here and learned again by the first batch. A resume is a continuation and keeps
   * the stored params. The identity must not change by it. Absent: the stored params are kept.
   */
  rebuildParams?(params: JsonValue): JsonValue;
  /**
   * Called at most once per runner instance, by the `resumeAll({ startup: true })` of the runtime's start-up (never by a wake
   * alarm), before anything runs and while user operations wait: drop state persisted outside the job records that belongs to no
   * live job. `jobs` lists only stored jobs of this kind at the time it is called.
   */
  sweep?(jobs: () => Promise<JobRecord[]>): Promise<void>;
  /** What a UI says about a job of this kind besides its status: where it came from and what it covers (`JobSummary`). Pure: from the stored params only. */
  describe?(params: JsonValue): JobSummary;
}

/**
 * What a person needs to tell two jobs of one kind apart: `source` (`initial`: the indexing of mail that was already there, `new_mail`: mail that arrived under the
 * opt-in) and the scope in short: the names of the folders it covers when there are few (`folders`), else only how many (`folderCount`), and the number of
 * individual messages or accounts when the scope is made of those. Never a message id, subject or any mail text.
 */
export interface JobSummary {
  source: "initial" | "new_mail";
  folders?: string[];
  folderCount?: number;
  accountCount?: number;
  messageCount?: number;
  /** The "newest N" limit the job was started with. */
  limit?: number;
  /** The embedding destination the job is bound to (provider, model, origin with port and path; credential-free): what its mail text is sent to (xvii). */
  destination?: string;
}

/** `submit` found a stored job under the requested id whose identity (kind and params) differs from the requested one. */
export class JobParamsMismatchError extends Error {
  override readonly name = "JobParamsMismatchError";
  constructor(readonly id: string) {
    super(`the stored job ${id} does not match the requested job`);
  }
}

/** What a handler throws to fail its job with a short code (never a message): `policy_denied`, `permission_denied`, `not_configured`, ... */
export class JobFailureError extends Error {
  override readonly name = "JobFailureError";
  readonly failure: JobFailure;
  constructor(kind: string, status?: number) {
    super(`job failed: ${kind}`);
    this.failure = status === undefined ? { kind } : { kind, status };
  }
}

/** A failure reduced to its code: provider text, mail text and credentials have no way into a job record or the log. */
export function describeFailure(error: unknown): JobFailure {
  if (error instanceof JobFailureError) return error.failure;
  // The origin's host permission is gone (E1): the same code as a lost mail permission, so the job reads as stopped by permission.
  if (error instanceof ModelError && error.kind === "permission_denied") return { kind: "permission_denied" };
  if (error instanceof McpError && error.code === "permission_denied") return { kind: "permission_denied" };
  if (error instanceof ModelError) return error.status === undefined ? { kind: `model_${error.kind}` } : { kind: `model_${error.kind}`, status: error.status };
  if (error instanceof Error && error.name === "AbortError") return { kind: "aborted" };
  return { kind: "error" };
}

/** A job as a UI or a message sees it: status and counts, never the checkpoint or the scope. */
/** Queued and running are one stage for a control: the job the user saw waiting may have started since. */
const stageOf = (status: JobStatus): string => (status === "queued" || status === "running" ? "active" : status);
/** The compare-and-set for a user control: the stored job is still in the stage the page displayed (`undefined`: no expectation, any stage). */
const expectedStage = (expect: JobStatus | undefined): ((cur: JobRecord) => boolean) => (cur) => expect === undefined || stageOf(cur.status) === stageOf(expect);

/** What a user control did (`JobRunner.control`): moved the job as asked, found it in another stage than the page displayed (nothing changed), or found no such job. */
export type JobControlOutcome = "applied" | "stale" | "gone";

export interface JobView {
  id: string;
  kind: string;
  status: JobStatus;
  counts: JobCounts;
  failure?: JobFailure;
  /** Where the job came from and what it covers, when its handler says (`JobHandler.describe`). */
  summary?: JobSummary;
  createdAt: number;
  updatedAt: number;
}
export const viewOf = (job: JobRecord): JobView => ({ id: job.id, kind: job.kind, status: job.status, counts: { ...job.counts }, ...(job.failure ? { failure: { ...job.failure } } : {}), createdAt: job.createdAt, updatedAt: job.updatedAt });

export interface JobRunnerOptions {
  store: JobStore;
  /** The wake alarm is a schedule on this scheduler (so it survives event-page suspension, AC-JOB-5). */
  scheduler: Scheduler;
  clock: Clock;
  /** Mints the authority one job run executes under: a fresh revocable background-workflow scope per run. */
  authority: (kind: string) => ActionsScope | undefined;
  log?: ExecutionLog;
  logger?: Logger;
  /** Jobs running at once (default 1). */
  maxConcurrent?: number;
  /** Invariant E4: while "Clear all local data" holds it, `submit`, `resume` and `rebuild` refuse and no queued job is started. */
  latch?: ClearGate;
  /** Whether an index-only clear affects a given kind. Omitted means every kind. */
  indexClearAffects?: (kind: string) => boolean;
  /**
   * Decides what becomes of a job that is still held (`JobRecord.hold`): `release` (the state it waited for was committed), `cancel` (it never
   * will be: the process died between the submit and the commit) or `wait` (the commit is in flight right now). Asked by `resumeAll`, which runs
   * at background start and on every wake alarm, so a hold can never outlive the instance that made it. Without it a hold is only released by `release`.
   */
  settleHold?: (hold: JobHold, job: JobRecord) => Promise<"release" | "cancel" | "wait">;
}

/**
 * A run that cannot write its job record at all (the checkpoint write failed and so did the write that records `failed`) leaves the
 * job `running` in the store. It is held back in memory for this runner instance and retried only by the wake alarm or
 * `resumeAll`, never by the runner's own pump, after a doubling delay and at most this many times. The hold is forgotten when the
 * user restarts the job, when the store takes a write for it again and by `clearAll`. The next runner instance starts fresh,
 * but it too writes before it sends (the start write), so a store that is still unwritable keeps it egress-free, and
 * `MAX_RUNS_WITHOUT_PROGRESS` bounds the runs of a store that is writable but never takes a checkpoint.
 */
export const QUARANTINE_MAX_ATTEMPTS = 3;
export const QUARANTINE_BASE_DELAY_MS = 60_000;
/**
 * Runs a job may start in a row without writing a checkpoint, counted in the store (`JobRecord.runAttempts`) so the bound holds
 * across event-page instances. A run that is suspended before its first batch ends counts too; 5 leaves room for a slow first
 * batch (a large enumeration) that the event page's idle timeout interrupts a few times, and stops a job that never gets
 * anywhere. The job then fails with `no_progress` and the user can start it again.
 */
export const MAX_RUNS_WITHOUT_PROGRESS = 5;

/** `restore` of `cancelMatchingUndoable` could not write back every record it cancelled: `failed` of them are still cancelled (the user sees them stopped and can start them). */
export class JobRestoreIncompleteError extends Error {
  override readonly name = "JobRestoreIncompleteError";
  constructor(readonly restored: number, readonly failed: number, cause?: unknown) {
    super(`${failed} cancelled job${failed === 1 ? "" : "s"} could not be restored`, cause === undefined ? undefined : { cause });
  }
}

/** The record as a hold stores it as `previous`: its own hold keeps no `previous` (the nesting stays one level deep). */
const withoutNestedPrevious = (job: JobRecord): JobRecord => {
  if (job.hold?.previous === undefined) return job;
  const { previous: _nested, ...hold } = job.hold;
  return { ...job, hold };
};

const holdIs = (hold: JobHold | undefined, wanted: JobHold): boolean => hold !== undefined && hold.requires === wanted.requires && hold.token === wanted.token;

/**
 * The record is still exactly the write that placed its hold (`JobHold.placedAt`): nobody has written it since. A user's pause, resume, rebuild or cancel is a
 * later write, so an abandoned hold (or a failed completion's rollback) never undoes it. A hold written before the stamp existed has none: the check passes.
 */
const untouchedSincePlaced = (job: JobRecord): boolean => job.hold?.placedAt === undefined || job.updatedAt === job.hold.placedAt;

const FLOW: readonly JobStatus[] = ["paused", "queued", "running"];

type StopReason = "revoked" | "user" | "suspended" | { fail: JobFailure };
interface Active {
  kind: string;
  controller: AbortController;
  done: Promise<void>;
}

/**
 * Runs persistent jobs in batches (AC-JOB-1..5). The store is the single source of truth: a batch's checkpoint is written
 * (strict durability) after the batch, and a new runner over the same store continues from it. Status changes go through
 * one compare-and-set (`#move`) that checks `JOB_TRANSITIONS`; `paused` is written only by `pause`, which only a user action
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
  readonly #scheduler: Scheduler;
  readonly #clock: Clock;
  readonly #authority: (kind: string) => ActionsScope | undefined;
  readonly #log: ExecutionLog | undefined;
  readonly #logger: Logger | undefined;
  readonly #maxConcurrent: number;
  readonly #latch: ClearGate | undefined;
  readonly #settleHold: JobRunnerOptions["settleHold"];
  readonly #indexClearAffects: (kind: string) => boolean;
  readonly #handlers = new Map<string, JobHandler>();
  readonly #active = new Map<string, Active>();
  readonly #stops = new Map<string, StopReason>();
  /** Jobs whose run broke without being able to record it: `attempts` quarantines so far, retry not before `retryAt`. */
  readonly #quarantine = new Map<string, { attempts: number; retryAt: number }>();
  #startupSwept = false;
  /** Moves on every `cancelAll` (step 1 of a clear): work planned before it (a list read before the cancel) never starts after it. */
  #generation = 0;
  /** The start-up sweep while it runs: the user operations that create or restart jobs wait for it, so none interleaves with it. */
  #sweeping: Promise<void> | undefined;
  #wake: Promise<void> = Promise.resolve();
  #pumping: Promise<void> | undefined;
  #pumpAgain = false;
  #recover = false;
  #disposed = false;

  constructor(options: JobRunnerOptions) {
    this.#store = options.store;
    this.#scheduler = options.scheduler;
    this.#clock = options.clock;
    this.#authority = options.authority;
    this.#log = options.log;
    this.#logger = options.logger;
    this.#maxConcurrent = Math.max(1, options.maxConcurrent ?? 1);
    this.#latch = options.latch;
    this.#indexClearAffects = options.indexClearAffects ?? (() => true);
    this.#settleHold = options.settleHold;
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
    this.#assertAccepting("starting a job", spec.kind);
    await this.#sweeping;
    this.#assertAccepting("starting a job", spec.kind); // (b') the start-up sweep was an await: a clear that took the latch meanwhile is seen here
    const handler = this.#handlers.get(spec.kind);
    if (!handler) throw new Error(`no handler is registered for ${spec.kind} jobs`);
    const now = this.#clock.now();
    const wanted = handler.identity ? JSON.stringify(handler.identity(spec.params)) : undefined;
    const did: { how: "started" | "resumed" | "restarted" | "unchanged"; previous?: JobRecord } = { how: "unchanged" };
    const stored = await this.#store.update(spec.id, (cur) => {
      this.#assertAccepting("starting a job", spec.kind); // the write itself: a latch taken while it was pending refuses it (nothing is stored)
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
    if (did.how === "resumed" || did.how === "restarted") this.#quarantine.delete(spec.id);
    // (xvi) A held job is not started by the kick below, so nothing else would schedule the wake that settles it: if the holder's release then fails (or the
    // process ends before it), an idle install would have no alarm and the job would sit held until something else woke the page. The alarm is
    // written in the same step that stores the job.
    if (did.how !== "unchanged") await this.#syncWake();
    this.#kick();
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
    this.#assertLive();
    await this.#sweeping;
    this.#assertLive();
    const now = this.#clock.now();
    let applied = false;
    const stored = await this.#store.update(id, (cur) => {
      if (options.kind !== undefined && cur?.kind !== options.kind) return undefined;
      if (cur) this.#assertAccepting("resuming a job", cur.kind);
      if (!cur || !(cur.status === "paused" || cur.status === "cancelled" || cur.status === "failed")) return undefined;
      if (!expectedStage(options.expect)(cur)) return undefined;
      applied = true;
      return this.#requeued(cur, now);
    });
    if (applied) {
      this.#quarantine.delete(id); // an explicit restart: a stale hold from an earlier failure no longer applies
      this.#kick();
    }
    return { job: stored ? this.#view(stored) : undefined, applied };
  }

  /** Starts a finished or stopped job over: checkpoint and counts reset. A running job must be cancelled first (undefined). See `pause` for `options.expect`: a rebuild throws progress away, so it never applies to a job that is not the one the user saw. */
  async rebuild(id: string, options: { expect?: JobStatus } = {}): Promise<JobView | undefined> {
    return (await this.#rebuild(id, options)).job;
  }

  async #rebuild(id: string, options: { expect?: JobStatus; kind?: string }): Promise<{ job: JobView | undefined; applied: boolean }> {
    this.#assertLive();
    await this.#sweeping;
    this.#assertLive();
    const now = this.#clock.now();
    let applied = false;
    const stored = await this.#store.update(id, (cur) => {
      if (options.kind !== undefined && cur?.kind !== options.kind) return undefined;
      if (cur) this.#assertAccepting("rebuilding a job", cur.kind);
      if (!cur || cur.status === "running" || cur.status === "queued") return undefined;
      if (!expectedStage(options.expect)(cur)) return undefined;
      applied = true;
      // A new epoch: state a handler persisted for the old generation (keyed by `epoch`) no longer applies to this one.
      const fresh = this.#handlers.get(cur.kind)?.rebuildParams?.(cur.params);
      // A rebuild is the user's own restart of the job: it has its own authority, so a hold left by a wizard attempt does not follow it (xviii: an abandoned
      // hold must never cancel, or put back an older record over, a job the user restarted). `resume` keeps the hold: it continues what is there.
      const { hold: _hold, ...requeued } = this.#requeued(cur, now);
      return { ...requeued, ...(fresh === undefined ? {} : { params: fresh }), checkpoint: null, counts: emptyCounts(), epoch: (cur.epoch ?? 0) + 1 };
    });
    if (applied) {
      this.#quarantine.delete(id);
      this.#kick();
    }
    return { job: stored ? this.#view(stored) : undefined, applied };
  }

  /**
   * Makes a held job runnable: removes `hold` (when it is the one `hold` names) and runs what is runnable. Call it only after the state the hold
   * waited for is durably committed. Resolves `true` when it released the job; `false` when there was nothing to release (the job is gone, was
   * cancelled, was not held, or is held for another commit).
   */
  async release(id: string, hold: JobHold): Promise<boolean> {
    this.#assertLive();
    const now = this.#clock.now();
    let applied = false;
    await this.#store.update(id, (cur) => {
      if (!cur || cur.hold === undefined || cur.hold.requires !== hold.requires || cur.hold.token !== hold.token) return undefined;
      applied = true;
      const { hold: _released, ...rest } = cur;
      return { ...rest, updatedAt: now };
    });
    if (applied) {
      await this.#syncWake();
      this.#kick();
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
      this.#quarantine.delete(id);
      await this.#syncWake();
    }
    return applied;
  }

  /** Asks `settleHold` about every held job (queued or paused): releases it, cancels it, or leaves it for the next ask. A failure of one is logged and leaves it held. */
  async #settleHeld(): Promise<void> {
    const decide = this.#settleHold;
    if (decide === undefined) return;
    for (const job of await this.#listIn(["queued", "paused"])) {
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
      this.#quarantine.delete(id);
      await this.#syncWake();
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
    for (const job of await this.#listIn(["queued", "running", "paused"])) {
      if (match(job) && (await this.cancel(job.id))) cancelled++;
    }
    return cancelled;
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
          this.#quarantine.delete(previous.id);
        }
      }
      if (restored > 0) {
        await this.#syncWake();
        this.#kick();
      }
      if (failed > 0) throw new JobRestoreIncompleteError(restored, failed);
      return restored;
    };
    try {
      for (const listed of await this.#listIn(["queued", "running", "paused"])) {
        if (!match(listed)) continue;
        let previous: JobRecord | undefined;
        const view = await this.#control(listed.id, ["queued", "running", "paused"], "cancelled", (cur) => {
          if (!match(cur)) return false;
          previous = cur;
          return true;
        });
        if (previous === undefined || view === undefined || view.status !== "cancelled") continue;
        taken.push({ previous, stamp: view.updatedAt });
        const active = this.#active.get(listed.id);
        if (active) runs.push(active.done);
      }
    } catch (error) {
      // All or nothing from the caller's view (xvi): a write that failed in the middle of the loop must not leave the first jobs cancelled while the caller, who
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
      // Compare-and-delete (iii): the listing is stale by now. A job that was rebuilt, restarted or resumed since is no longer done, or done as another
      // generation (a new `updatedAt`); its record is not history and stays.
      if (await this.#store.delete(job.id, (cur) => cur.status === "done" && cur.updatedAt === job.updatedAt && (cur.epoch ?? 0) === (job.epoch ?? 0) && match(cur))) deleted++;
    }
    return deleted;
  }

  /** Cancels every queued, running and paused job and waits for the runs to end. Deletes nothing (step 1 of AC-SEC-5, "cancel jobs"). */
  async cancelAll(): Promise<void> {
    this.#generation++;
    for (const job of await this.#listIn(["queued", "running", "paused"])) await this.cancel(job.id);
    await this.idle();
  }

  /** Stop and remove one kind, preserving all other job records and runs. */
  async clearKind(kind: string): Promise<void> {
    await this.cancelMatchingUndoable((job) => job.kind === kind);
    // A job may already be paused or terminal while its handler is still releasing persisted state.
    await Promise.allSettled([...this.#active.values()].filter((run) => run.kind === kind).map((run) => run.done));
    for (const job of await this.#store.list()) {
      if (job.kind === kind && await this.#store.delete(job.id, (cur) => cur.kind === kind)) this.#quarantine.delete(job.id);
    }
    await this.#syncWake();
  }

  /** `cancelAll`, then deletes all job state for a global clear. */
  async clearAll(): Promise<void> {
    await this.cancelAll();
    await this.#store.clear();
    this.#quarantine.clear();
    await this.#syncWake();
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
    if (this.#disposed) return;
    if (options.startup && !this.#startupSwept) {
      this.#startupSwept = true;
      this.#sweeping = this.#sweep().finally(() => {
        this.#sweeping = undefined;
      });
    }
    await this.#sweeping;
    await this.#settleHeld();
    await this.#syncWake();
    this.#kick(true);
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
  async failRunning(failure: JobFailure, kind?: string): Promise<number> {
    const runs = [...this.#active.entries()].filter(([, run]) => kind === undefined || kind === run.kind);
    for (const [id, active] of runs) {
      if (!this.#stops.has(id)) this.#stops.set(id, { fail: failure });
      active.controller.abort(new Error(failure.kind));
    }
    await Promise.allSettled(runs.map(([, active]) => active.done));
    return runs.length;
  }

  /** Resolves when no run is active and nothing is waiting to start (tests, shutdown). */
  async idle(): Promise<void> {
    for (;;) {
      await this.#pumping;
      if (this.#active.size === 0 && !this.#pumpAgain && !this.#pumping) return;
      await Promise.allSettled([...this.#active.values()].map((a) => a.done));
    }
  }

  /**
   * Stops every run without touching job state, as an event-page suspension does (the next runner resumes them), and
   * accepts no more work. The wake alarm is left alone, because the work is not finished.
   */
  async dispose(): Promise<void> {
    this.#disposed = true;
    for (const [id, active] of this.#active) {
      this.#stops.set(id, "suspended");
      active.controller.abort(new Error("suspended"));
    }
    await Promise.allSettled([...this.#active.values()].map((a) => a.done));
  }

  // ---- internals --------------------------------------------------------------------------------------------------

  #assertLive(): void {
    if (this.#disposed) throw new Error("this job runner was disposed");
  }

  /** The gate of every operation that creates or restarts work: alive, and not inside "Clear all local data" (E4). */
  #assertAccepting(what: string, kind: string): void {
    this.#assertLive();
    if (this.#blocked(kind)) refuseWhileClearing(this.#latch, what);
  }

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
    this.#assertLive();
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
    if (applied) {
      const active = this.#active.get(id);
      if (active) {
        // The status is already written: abort what is in flight; the run logs the finish when it observes it.
        this.#stops.set(id, "user");
        active.controller.abort(new Error(to));
      } else {
        await this.#record({ source: "job", event: "finish", id, kind: stored.kind, status: stored.status, counts: stored.counts });
        await this.#syncWake();
      }
    }
    return { job: this.#view(stored), applied };
  }

  /** Makes the wake alarm match the work. Serialized, so a later state is never overtaken by an earlier one. */
  #syncWake(): Promise<void> {
    const next = this.#wake.then(async () => {
      // Held jobs count: a queued one is listed here already, and a PAUSED one that is still held needs the wake too (it is settled there, never by a user action).
      const pending = (await this.#store.list("running")).length + (await this.#store.list("queued")).filter((j) => j.hold === undefined || untouchedSincePlaced(j)).length + (await this.#store.list("paused")).filter((j) => j.hold !== undefined && untouchedSincePlaced(j)).length > 0;
      if (pending) await this.#scheduler.schedule(JOB_WAKE_ID, JOB_WAKE_PERIOD_MINUTES, () => this.resumeAll());
      else await this.#scheduler.cancel(JOB_WAKE_ID);
    });
    this.#wake = next.catch((error: unknown) => this.#logger?.warn("job wake alarm update failed", { error }));
    return this.#wake;
  }

  /**
   * The jobs in the given statuses, in scheduling order (oldest first, then by id: the order `JobStore.list` gives), read through the store's status
   * index: only those rows are loaded, however many finished jobs the store holds. The scheduler, the wake and the cancel paths never read the history.
   */
  async #listIn(statuses: readonly JobStatus[]): Promise<JobRecord[]> {
    // Read one status after the other in the order a job moves through them (paused -> queued -> running), so a job that moves on between two reads is
    // seen in the one it left or the one it entered, never in neither. A job seen twice counts once (its latest record).
    const found = new Map<string, JobRecord>();
    for (const status of FLOW.filter((s) => statuses.includes(s))) for (const job of await this.#store.list(status)) found.set(job.id, job);
    return [...found.values()].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /** A quarantined job is runnable only for a recovery kick (`resumeAll`), once its delay has passed and while attempts remain. */
  #held(id: string, recover: boolean): boolean {
    const q = this.#quarantine.get(id);
    if (q === undefined) return false;
    return !(recover && q.attempts < QUARANTINE_MAX_ATTEMPTS && this.#clock.now() >= q.retryAt);
  }

  /** Starts runnable jobs up to the concurrency bound. Calls while a pump is in progress make it look again. `recover` admits quarantined jobs whose delay has passed. */
  #kick(recover = false): void {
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
          const runnable = (await this.#listIn(["queued", "running"])).filter((j) => j.hold === undefined && !this.#active.has(j.id) && !this.#held(j.id, recovering));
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
      this.#kick();
    });
    this.#active.set(id, { kind, controller, done });
  }

  async #record(entry: Parameters<ExecutionLog["append"]>[0]): Promise<void> {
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
        await this.#record({ source: "job", event: "failure", id, kind: job.kind, failure: job.failure!, counts: job.counts });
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
      await this.#syncWake();
      await this.#record({ source: "job", event: "start", id, kind: job.kind });
      if (!handler || !scope) {
        await this.#fail(id, job.kind, { kind: handler ? "no_authority" : "no_handler" });
        return;
      }
      for (;;) {
        const current = await this.#store.get(id);
        if (current && current.kind !== kind) return;
        if (!current || current.status !== "running") {
          // Cancelled or paused (by this runner or another page): that is the finish.
          if (current) await this.#record({ source: "job", event: "finish", id, kind: current.kind, status: current.status, counts: current.counts });
          return;
        }
        if (controller.signal.aborted) {
          await this.#stopped(id, current.kind);
          return;
        }
        // (b') synchronously before the batch: a clear that took the latch during the start path cancels this run instead of letting it read or embed.
        if (!this.#mayStart(this.#generation, current.kind)) {
          if (!this.#disposed) {
            await this.#control(id, ["running"], "cancelled");
            await this.#record({ source: "job", event: "finish", id, kind: current.kind, status: "cancelled", counts: current.counts });
          }
          return;
        }
        let result: JobBatchResult;
        try {
          result = await handler.runBatch({ job: current, signal: controller.signal, actions: scope.actions, bindParams: (params) => this.#bindParams(id, params) });
        } catch (error) {
          if (controller.signal.aborted) await this.#stopped(id, current.kind);
          else await this.#fail(id, current.kind, describeFailure(error), error);
          return;
        }
        // The checkpoint applies only while the job is still `running`; a cancel or pause written meanwhile is never overwritten.
        const patch: Partial<JobRecord> = { checkpoint: result.checkpoint, counts: result.counts, runAttempts: 0 };
        const stored = result.done ? await this.#finishWith(id, "done", patch) : await this.#checkpoint(id, patch);
        if (!stored) continue; // not running any more: the next turn of the loop records the finish
        this.#quarantine.delete(id); // the store took a write: whatever held this job back is over
        if (stored.status === "done") {
          await this.#record({ source: "job", event: "finish", id, kind: stored.kind, status: "done", counts: stored.counts });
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
      await this.#syncWake().catch(() => undefined);
    }
  }

  #hold(id: string): void {
    const attempts = (this.#quarantine.get(id)?.attempts ?? 0) + 1;
    this.#quarantine.set(id, { attempts, retryAt: this.#clock.now() + QUARANTINE_BASE_DELAY_MS * 2 ** (attempts - 1) });
    this.#logger?.warn("job run could not record its state; held back", { id, attempts, final: attempts >= QUARANTINE_MAX_ATTEMPTS });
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
      if (current) await this.#record({ source: "job", event: "finish", id, kind, status: current.status, counts: current.counts });
    }
    // "suspended": the job stays `running` for the next runner; nothing is written.
  }

  async #fail(id: string, kind: string, failure: JobFailure, cause?: unknown): Promise<void> {
    const stored = await this.#finishWith(id, "failed", { failure });
    // Only the code is logged: a provider's reply or mail text never reaches the logger or the execution log.
    this.#logger?.warn("job failed", { id, kind, failure, ...(cause instanceof Error ? { errorName: cause.name } : {}) });
    if (stored) await this.#record({ source: "job", event: "failure", id, kind, failure, counts: stored.counts });
  }
}
