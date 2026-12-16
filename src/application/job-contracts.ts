import { McpError, ModelError, type Clock, type ExecutionLog, type JobCounts, type JobFailure, type JobHold, type JobRecord, type JobStatus, type JobStore, type JsonValue, type Logger, type Scheduler } from "../domain";
import type { ClearGate } from "./clear-latch";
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
  /** The embedding destination the job is bound to (provider, model, origin with port and path; credential-free): what its mail text is sent to. */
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

/** What a user control did (`JobRunner.control`): moved the job as asked, found it in another stage than the page displayed (nothing changed), or found no such job. */
export type JobControlOutcome = "applied" | "stale" | "gone";

/** A job as a UI or a message sees it: status and counts, never the checkpoint or the scope. */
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

/**
 * A batch reached its cap (a module batch's bounded keep-alive) and its signal was aborted. Settled within the grace that followed: the run ends as
 * a suspension ends it (the job stays `running`, this run counts toward `no_progress`). Still pending after the grace (`unsettled`): the runner
 * keeps waiting for it (idle, cancelAll and Clear all see it) and holds the job back, so no second batch starts in this page while it is pending.
 */
export class BatchCappedError extends Error {
  override readonly name = "BatchCappedError";
  constructor(readonly unsettled?: Promise<unknown>) {
    super(unsettled ? "the batch reached its time cap and did not stop within its grace" : "the batch reached its time cap");
  }
}

/** `restore` of `cancelMatchingUndoable` could not write back every record it cancelled: `failed` of them are still cancelled (the user sees them stopped and can start them). */
export class JobRestoreIncompleteError extends Error {
  override readonly name = "JobRestoreIncompleteError";
  constructor(readonly restored: number, readonly failed: number, cause?: unknown) {
    super(`${failed} cancelled job${failed === 1 ? "" : "s"} could not be restored`, cause === undefined ? undefined : { cause });
  }
}
