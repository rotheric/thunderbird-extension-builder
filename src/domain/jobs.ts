import type { JsonValue } from "./json";

/** AC-JOB-3. `paused` is entered only by a user pause action; nothing else (a suspension, a failure, a revocation) pauses a job. */
export type JobStatus = "queued" | "running" | "paused" | "cancelled" | "done" | "failed";
export const JOB_STATUSES: readonly JobStatus[] = Object.freeze(["queued", "running", "paused", "cancelled", "failed", "done"]);

/**
 * The legal status transitions. `running` is entered from `queued` only; a job that is suspended with the event page stays
 * `running` in the store (a new runner resumes it), so suspension is no transition. `cancelled`, `failed` and `done` go back
 * to `queued` only through an explicit user start (resume or rebuild), which keeps the checkpoint (`rebuild` resets it).
 */
export const JOB_TRANSITIONS: Readonly<Record<JobStatus, readonly JobStatus[]>> = Object.freeze({
  queued: Object.freeze(["running", "paused", "cancelled"] as JobStatus[]),
  running: Object.freeze(["done", "failed", "cancelled", "paused"] as JobStatus[]),
  paused: Object.freeze(["queued", "cancelled"] as JobStatus[]),
  cancelled: Object.freeze(["queued"] as JobStatus[]),
  failed: Object.freeze(["queued"] as JobStatus[]),
  done: Object.freeze(["queued"] as JobStatus[]),
});
export const canTransition = (from: JobStatus, to: JobStatus): boolean => JOB_TRANSITIONS[from].includes(to);

export class InvalidJobTransitionError extends Error {
  override readonly name = "InvalidJobTransitionError";
  constructor(readonly from: JobStatus, readonly to: JobStatus) {
    super(`a ${from} job cannot become ${to}`);
  }
}

/** Progress a user may see (AC-JOB-3): counts only, never mail content. */
export interface JobCounts {
  /** Messages the job covers (those processed so far plus those left when it last enumerated). */
  total: number;
  /** Messages handled so far, whatever the outcome. */
  processed: number;
  /** Inputs sent to the embedding provider (unique content hashes). */
  embedded: number;
  /** Messages that needed no provider call: unchanged, or a vector with the same content hash already existed. */
  reused: number;
  /** Messages skipped because they were gone or ambiguous by the time they were read, or could not be read. */
  skipped: number;
}
export const emptyCounts = (): JobCounts => ({ total: 0, processed: 0, embedded: 0, reused: 0, skipped: 0 });

/** Why a job stopped as `failed`: a short code, optionally an HTTP status. Never a message (provider and mail text stay out). */
export interface JobFailure {
  kind: string;
  status?: number;
}

/**
 * What a job waits for before it may run (authority that is not durable yet). A held job is stored, visible and cancellable, but no
 * run starts and nothing is read or sent for it while `hold` is present. The holder releases it (`JobRunner.release`) once the state
 * that authorises it is committed; `token` names that state (the wizard's completion record carries the same value), so a recovery after
 * a crash can tell whether the commit it waited for happened.
 */
export interface JobHold {
  requires: string;
  token: number;
  /**
   * Set by the runner when the held write replaced an existing record (a cancelled, failed, paused or done job resumed or rebuilt under the hold): that record, as it
   * was. A hold that is abandoned (the holder died, or its own rollback failed) puts it back instead of leaving a cancelled husk, so the recovery needs nothing
   * but the store. Dropped with the hold when the job is released.
   */
  previous?: JobRecord;
  /**
   * Set by the runner: the `updatedAt` of the write that PLACED this hold. A hold's abandonment and its undo apply only while the record is still exactly that write
   * (`updatedAt === placedAt`): any later write (a user's pause, resume or rebuild, a cancel) is the user's own authority over the job, and an abandoned hold
   * must never undo it. Absent on a record written before the stamp existed (the check is then skipped).
   */
  placedAt?: number;
}

export interface JobRecord {
  id: string;
  kind: string;
  status: JobStatus;
  /** Opaque to the runner: what the handler needs to continue after a restart. */
  checkpoint: JsonValue;
  /** What the job was started with (its scope). Persisted, so a resume needs no caller. */
  params: JsonValue;
  counts: JobCounts;
  /**
   * How often the job was rebuilt (absent = 0). A handler that keeps per-run state outside the record (the indexer's persisted
   * selection) keys it by this number, so a rebuild starts a new generation without anyone having to delete the old state.
   */
  epoch?: number;
  /**
   * Runs started since the job last checkpointed (absent = 0): every run writes it before it reads mail or sends anything, so a
   * run that cannot write is egress-free, and a job that keeps starting without ever checkpointing is failed (`no_progress`)
   * after a bounded number of runs, across event-page instances. A checkpoint, a resume and a rebuild reset it.
   */
  runAttempts?: number;
  /** Present while the job waits for the state that authorises it to be committed (see `JobHold`): it is not runnable. Cancelling drops it. */
  hold?: JobHold;
  failure?: JobFailure;
  createdAt: number;
  updatedAt: number;
}

/**
 * Persistent job state, contract-tested (tests/contracts/job-store.contract.ts):
 * - records are stored and returned as deep copies; `checkpoint` and `params` must be JSON (`TypeError` otherwise) and a
 *   rejected write changes nothing;
 * - `list` is ordered by `createdAt`, then id; `list(status)` keeps only that status;
 * - `update` is an atomic read-modify-write (`fn` is synchronous): it returns the stored result, and `fn` returning
 *   `undefined` leaves the record as it was (and creates nothing);
 * - a write that has resolved is durable: a new instance over the same storage reads it.
 */
export interface JobStore {
  put(job: JobRecord): Promise<void>;
  get(id: string): Promise<JobRecord | undefined>;
  list(status?: JobStatus): Promise<JobRecord[]>;
  update(id: string, fn: (current: JobRecord | undefined) => JobRecord | undefined): Promise<JobRecord | undefined>;
  /**
   * Deletes the job. With `ifMatches` the delete is a compare-and-delete: the predicate (synchronous) is evaluated on the record inside the same atomic
   * read-modify-write, and a record it rejects (one that was rebuilt, restarted or changed since the caller listed it) is left as it is. Resolves whether
   * it deleted.
   */
  delete(id: string, ifMatches?: (current: JobRecord) => boolean): Promise<boolean>;
  /** Removes every job. */
  clear(): Promise<void>;
}

/** What the execution log records (AC-JOB-4): structured fields only. */
export interface ExecutionLogEntry {
  at: number;
  source: "job" | "workflow";
  event: "start" | "finish" | "failure";
  /** The job id or workflow id: names the extension chose, never mail data. */
  id: string;
  /** Job kind, for jobs. */
  kind?: string;
  /** Status the job reached, for a job's `finish`. */
  status?: JobStatus;
  counts?: JobCounts;
  failure?: JobFailure;
}

/**
 * Append-only, bounded record of job and workflow starts, finishes and failures. It accepts only the fields of
 * `ExecutionLogEntry` and nothing free-form: no message, mail text, embedding, prompt or credential can enter it.
 * A failing log never fails the work it records.
 */
export interface ExecutionLog {
  append(entry: Omit<ExecutionLogEntry, "at">): Promise<void>;
  /** Newest last. */
  list(options?: { limit?: number }): Promise<ExecutionLogEntry[]>;
  clear(): Promise<void>;
}
