import {
  MailUnresolvedError,
  ModelError,
  ModelNotConfiguredError,
  sameSpace,
  spaceKey,
  untilAborted,
  vectorVersion,
  type Clock,
  type EmbeddingProvider,
  type EmbeddingSpace,
  type JobCounts,
  type JobHold,
  type JobRecord,
  type JsonValue,
  type Logger,
  type MailAccess,
  type MailFolderRef,
  type MailIdentityResolver,
  type MailRef,
  type MailScope,
  type PermissionGate,
  type RecordStore,
  type VectorRecord,
  type VectorStore,
} from "../domain";
import { ClearInProgressError, refuseWhileClearing, type ClearGate, type ClearReason } from "./clear-latch";
import { DestinationChangedError, consentKey } from "./consent";
import { summarizeDestination } from "./destination-text";
import { sha256Hex } from "./content-hash";
import type { GuardedActions } from "./guarded-actions";
import type { ModelCapacity } from "./model-capacity";
import { JobFailureError, type JobBatchContext, type JobBatchResult, type JobHandler, type JobRunner, type JobSummary, type JobView } from "./job-runner";
import { INDEX_EMBED, MAIL_READ, MAIL_SEARCH } from "./policy";
import { refInFuture, type FutureIndexing } from "./onboarding-store";
import { READ_PERMISSIONS } from "./permission-requests";

/** After a 429 on an embedding request, the batch is sent again at most this many times when the endpoint's configuration says nothing (see `EmbeddingProvider.rateLimitRetries`). */
const DEFAULT_RATE_LIMIT_RETRIES = 2;
const BASE_RATE_LIMIT_DELAY_MS = 500;
/** The longest wait honoured between a rate-limited send and its retry (the server's `Retry-After`, or the backoff, capped). */
const MAX_RATE_LIMIT_DELAY_MS = 30_000;
const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** Whether two refs (as stored, or as read) are the same value field by field: the evidence a ref carries is part of what the scan judges by. */
const sameRef = (stored: JsonValue | undefined, ref: MailRef): boolean => {
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return false;
  const s = stored as Record<string, JsonValue | undefined>;
  return s.accountId === ref.accountId && s.folderPath === ref.folderPath && (s.messageId ?? null) === (ref.messageId ?? null) && s.fingerprint === ref.fingerprint && s.lastNumericId === ref.lastNumericId && (s.copies ?? null) === (ref.copies ?? null);
};

/** The job kind of an index job. */
export const INDEX_JOB_KIND = "index";
/** The background workflow id index jobs run as: its allow-list is what the policy lets an index job do (declared by the composition root). */
export const INDEX_WORKFLOW_ID = "index-job";
export const INDEX_WORKFLOW_ACTIONS: readonly string[] = Object.freeze([MAIL_SEARCH, MAIL_READ, INDEX_EMBED]);
export const INDEX_BATCH_SIZE = 16;
export const MAX_INDEX_LIMIT = 100_000;
/**
 * RecordStore collection holding the work set of a job that has a `limit`, keyed by job id: the newest `limit` messages
 * chosen when the job's first batch ran, as compact tuples (about 120 bytes each as JSON, so at most about 12 MB for the
 * largest limit), stamped with the job's `epoch` (its rebuild count). It is written once per generation of the job, BEFORE the
 * first embedding request and before any checkpoint exists (never per batch: a job record is rewritten with strict
 * durability after every batch, a 12 MB checkpoint would not be), and every resume reads it back instead of re-enumerating,
 * so the approved limit holds across resumes and a resume only ever works on the original selection, whether or not a
 * checkpoint was written. A rebuild starts a new epoch, which makes the stored selection stale. It is deleted when the job
 * reaches `done`; a cancelled, failed or paused job keeps it, so it stays resumable.
 */
export const INDEX_SELECTION_COLLECTION = "index-selection";

/**
 * The scope of a job as its identity sees it: the same logical scope always gives the same value. Arrays are sorted (a set of
 * accounts or folders has no order) and refs are reduced to what names a message across restarts (`lastNumericId` is
 * volatile: it is the id the message had when the caller last saw it, see `messageKey`). The job keeps its original params for
 * execution; this is only hashed.
 */
export function canonicalScope(scope: IndexJobParams["scope"] & Pick<MailScope, "unreadOnly" | "lastDays">): JsonValue {
  const strings = (values: readonly string[] | undefined): JsonValue => (values === undefined ? null : [...new Set(values)].sort());
  const refs = scope.refs === undefined ? null : [...new Set(scope.refs.map((r) => JSON.stringify([r.accountId, r.folderPath, r.messageId ?? null, r.fingerprint])))].sort();
  // Exact (account, folder) pairs: absent from the identity when absent from the scope, so the id of a job started without them is unchanged.
  const folders = scope.folders === undefined ? undefined : [...new Set(scope.folders.map((f) => JSON.stringify([f.accountId, f.path])))].sort();
  // Indexing accepts no filter (`parseIndexScope`), so these two never appear for a job started today. A stored record that
  // carries one (written before they were rejected) must still not share an identity with the unfiltered scope: they name
  // what `MailAccess.search` would honour, and they are part of the identity whenever they are present.
  return {
    accountIds: strings(scope.accountIds),
    folderPaths: strings(scope.folderPaths),
    refs,
    ...(folders === undefined ? {} : { folders }),
    ...(scope.unreadOnly === undefined ? {} : { unreadOnly: scope.unreadOnly }),
    ...(scope.lastDays === undefined ? {} : { lastDays: scope.lastDays }),
  };
}

/**
 * The space a job indexes into. `dimensions` is absent for a job that was persisted before the endpoint had to be asked (new mail:
 * `IndexingService.submitRefs` stores the work BEFORE any network-dependent probe); the first batch resolves it, still bound to the
 * job's destination (`providerId` and `modelId`), and a job whose destination is not the configured one fails `space_changed` before any request.
 */
export type JobSpace = Pick<EmbeddingSpace, "providerId" | "modelId" | "revision"> & {
  dimensions?: number;
  /**
   * The configuration does not state the dimensions: they are what the endpoint answers (cached, or learned by a probe). A job in this case is bound to what it
   * learned (`dimensions`, written into its params before its first send, and checked exactly by every later batch), but its IDENTITY does not contain them: the
   * same job found before and after the probe is one job (`jobIdentity`).
   */
  discovered?: true;
};

/** The identity of a space: the dimensions only when the configuration STATES them, never a value that was learned (cache or probe) and can appear during the job's life. */
export const jobSpaceKey = (space: JobSpace): string => JSON.stringify([space.providerId, space.modelId, space.discovered === true ? "discovered" : (space.dimensions ?? null), space.revision ?? ""]);

/**
 * The key of the active space as "Remove old index" is bound to it: provider, model, revision, and the EFFECTIVE dimensions, the ones the planned space uses now
 * (stated by the configuration or discovered and cached, `null` while unknown). The effective dimensions decide which vectors are kept (`fitsJobSpace`), so a
 * dimension cache that changed after the page counted (unknown -> known, or another length) is another active space: the removal answers `stale`. `""`: no
 * embedding is configured.
 */
export const activeSpaceKey = (planned: JobSpace | undefined): string =>
  planned === undefined ? "" : JSON.stringify([planned.providerId, planned.modelId, planned.revision ?? "", planned.dimensions ?? null]);

/** "Remove old index" was clicked on a page that showed the old index against another active space than the one configured now: nothing is removed. */
export class OldIndexStaleError extends Error {
  override readonly name = "OldIndexStaleError";
  constructor() {
    super("the active embedding space changed after the page showed the old index");
  }
}

/** Whether the provider's space is the space `job` was made for: the destination, the model and the revision, and the dimensions when the job knows them. */
export const fitsJobSpace = (space: EmbeddingSpace, job: JobSpace): boolean =>
  space.providerId === job.providerId && space.modelId === job.modelId && (space.revision ?? "") === (job.revision ?? "") && (job.dimensions === undefined || job.dimensions === space.dimensions);

/**
 * What makes two index jobs the same job: the embedding space, the canonical scope and the limit (and the source and consent epoch, for a new-mail job: the
 * same messages under another epoch are another job, never a resume of one that was made for consent that no longer holds). The job id is the hash of this.
 * A job with known dimensions keeps the identity it always had.
 */
export const jobIdentity = (params: IndexJobParams): JsonValue => [jobSpaceKey(params.space), canonicalScope(params.scope), params.limit ?? null, ...(params.source === undefined ? [] : [params.source, params.epoch ?? null])];

export type ScopeParse = { ok: true; scope: IndexJobParams["scope"] } | { ok: false; message: string };

const nonEmptyStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string" && s !== "");
const REF_FIELDS: readonly string[] = ["accountId", "folderPath", "messageId", "fingerprint", "lastNumericId", "copies"];

function parseRef(value: unknown): MailRef | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  for (const [name, v] of Object.entries(r)) if (v !== undefined && !REF_FIELDS.includes(name)) return undefined;
  if (typeof r.accountId !== "string" || r.accountId === "" || typeof r.folderPath !== "string" || r.folderPath === "" || typeof r.fingerprint !== "string" || r.fingerprint === "") return undefined;
  if (typeof r.lastNumericId !== "number" || !Number.isSafeInteger(r.lastNumericId)) return undefined;
  if (r.messageId !== undefined && (typeof r.messageId !== "string" || r.messageId === "")) return undefined;
  if (r.copies !== undefined && (typeof r.copies !== "number" || !Number.isSafeInteger(r.copies) || r.copies < 0)) return undefined;
  return { accountId: r.accountId, folderPath: r.folderPath, ...(r.messageId === undefined ? {} : { messageId: r.messageId }), fingerprint: r.fingerprint, lastNumericId: r.lastNumericId, ...(r.copies === undefined ? {} : { copies: r.copies }) };
}

function parseFolderRef(value: unknown): MailFolderRef | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const f = value as Record<string, unknown>;
  for (const [name, v] of Object.entries(f)) if (v !== undefined && name !== "accountId" && name !== "path") return undefined;
  return typeof f.accountId === "string" && f.accountId !== "" && typeof f.path === "string" && f.path !== "" ? { accountId: f.accountId, path: f.path } : undefined;
}

/**
 * Checks an untrusted scope and returns a fresh copy of it holding only what indexing supports: `accountIds` and `folderPaths`
 * (lists of non-empty strings), `folders` (exact account-and-path pairs) and `refs` (complete message refs). Every other field is rejected, not ignored: `unreadOnly` and
 * `lastDays` are filters `MailAccess.search` honours but an index job does not offer (a job covers whole accounts, folders or
 * messages, and the job id could not tell a filtered job from an unfiltered one without them), and an unknown field would
 * otherwise be carried into the stored params and the search call unchecked.
 */
export function parseIndexScope(value: unknown): ScopeParse {
  const bad = (message: string): ScopeParse => ({ ok: false, message });
  if (typeof value !== "object" || value === null || Array.isArray(value)) return bad("The scope must be an object.");
  const scope: IndexJobParams["scope"] = {};
  for (const [name, v] of Object.entries(value)) {
    if (v === undefined) continue;
    switch (name) {
      case "accountIds":
      case "folderPaths":
        if (!nonEmptyStrings(v)) return bad(`scope.${name} must be a list of non-empty strings.`);
        scope[name] = [...v];
        break;
      case "folders": {
        const folders = Array.isArray(v) ? v.map(parseFolderRef) : undefined;
        if (folders === undefined || folders.some((f) => f === undefined)) return bad("scope.folders must be a list of {accountId, path} pairs.");
        scope.folders = folders as MailFolderRef[];
        break;
      }
      case "refs": {
        const refs = Array.isArray(v) ? v.map(parseRef) : undefined;
        if (refs === undefined || refs.some((r) => r === undefined)) return bad("scope.refs must be a list of complete message refs.");
        scope.refs = refs as MailRef[];
        break;
      }
      case "unreadOnly":
      case "lastDays":
        return bad(`scope.${name} is not supported for indexing: an index job covers whole accounts, folders or messages.`);
      default:
        return bad("The scope has a field that indexing does not support. Use accountIds, folderPaths, folders and refs.");
    }
  }
  return { ok: true, scope };
}

/** What an index job covers: a defined scope (accounts, folders or refs; never "everything by default"), and optionally the newest `limit` of it. */
export interface IndexJobParams {
  scope: Pick<MailScope, "accountIds" | "folderPaths" | "folders" | "refs">;
  limit?: number;
  /** The embedding space the job indexes into, fixed when it starts: a changed provider or model is another job. */
  space: JobSpace;
  /**
   * `future`: the job indexes new mail under the user's opt-in to future indexing. Withdrawing the opt-in cancels these jobs
   * (`cancelFutureJobs`), and a batch of one refuses to run while the opt-in is off.
   */
  source?: "future";
  /** The consent epoch the job was created under (E2'); every batch of it is refused once the opt-in is in another epoch. Absent on a `future` job: never current. */
  epoch?: number;
}

/**
 * The consent record as the egress gate reads it (E2'): `FutureIndexing`'s `{epoch, destination, folders}` and whether it is on.
 * An operation sourced from the opt-in carries `FutureOrigin`, the epoch and destination it was created under.
 */
const isFutureJob = (job: JobRecord): boolean => {
  try {
    return job.kind === INDEX_JOB_KIND && asParams(job.params).source === "future";
  } catch {
    return false;
  }
};

/** Finished new-mail jobs that are kept in the store: the newest ones, and every one that finished less than a day ago. */
export const NEW_MAIL_DONE_KEPT = 25;
export const NEW_MAIL_DONE_MIN_AGE_MS = 24 * 60 * 60 * 1000;

export type FutureConsent = Pick<FutureIndexing, "enabled" | "epoch" | "destination" | "folders">;
export interface FutureOrigin {
  epoch: number;
  destination?: string;
}

/** The embedding input of a message (AC-EMB-1): `subject + "\n\n" + plain-text body`, cut to the provider's input limit. */
export function embeddingInput(subject: string, text: string, maxInputChars: number): { input: string; truncated: boolean } {
  const full = `${subject}\n\n${text}`;
  if (full.length <= maxInputChars) return { input: full, truncated: false };
  let cut = full.slice(0, maxInputChars);
  // Never end on half a surrogate pair.
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return { input: cut, truncated: true };
}

/** A message's place and identity as a key: its ref without the numeric id, which does not survive a restart. A job's plan and checkpoint are ordered by it. */
export const messageKey = (ref: MailRef): string => JSON.stringify([ref.accountId, ref.folderPath, ref.messageId ?? null, ref.fingerprint]);

/**
 * The id of a message's vector IN ONE SPACE: the space (provider, model, dimensions, revision) and the message key. Vectors of two spaces never share
 * an id, so indexing a mailbox with model B never overwrites the vectors of model A, and switching back to A finds them (docs/architecture.md,
 * "Vector ids name their space"). A moved message gets a new id (the scan re-keys it, within its space).
 */
export const vectorId = (space: EmbeddingSpace, ref: MailRef): string => JSON.stringify([spaceKey(space), ref.accountId, ref.folderPath, ref.messageId ?? null, ref.fingerprint]);

/** What a start did to the job it answers with: made it (`started`), queued an interrupted one again from its checkpoint (`resumed`), rebuilt a finished one so the scope is selected afresh (`restarted`), or found it queued or running already and left it alone (`unchanged`). */
export type StartMode = "started" | "resumed" | "restarted" | "unchanged";

export type StartOutcome =
  | { status: "started"; job: JobView; how: StartMode }
  /** `cleared`: local data is being or was just cleared. `review_changed`: the embedding endpoint is not the one the user reviewed (E2); nothing was sent to it. */
  | { status: "denied"; reason: "needs_user_action" | "revoked" | "cleared" | "review_changed" }
  | { status: "invalid"; message: string }
  | { status: "not_configured" }
  /** The host permission of the embedding endpoint is not granted (E1): not even the dimension probe was sent. `what` is set by a caller that checked before it asked. */
  | { status: "permission_denied"; what?: "embedding" | "mail" };

export interface BatchOutcome {
  embedded: number;
  reused: number;
  skipped: number;
  /** Messages whose input was cut to the provider's limit. */
  truncated: number;
}

export interface ScanReport {
  checked: number;
  deleted: number;
  moved: number;
  /** Left alone: the ref designates several messages, so which one is unknown. */
  ambiguous: number;
  /** Left alone: resolving the ref failed (an error is never taken for "missing"); the scan went on past it, and a later pass tries it again. */
  unresolved: number;
}

/** What one bounded part of the scan did (`scanChunk`): the report, and whether it reached the end of the store (the next part starts again at the beginning). */
export interface ScanChunkReport extends ScanReport {
  complete: boolean;
}

/**
 * Where the scheduled scan goes on (invariant S4, docs/architecture.md): ONE record in this collection, key `INDEX_SCAN_CURSOR_KEY`, value
 * `{ after?: <vector id>, at: <ms> }`. It holds a key and a time only, never mail data. `deleteStores` deletes it with the vectors.
 */
export const INDEX_SCAN_COLLECTION = "index-scan";
export const INDEX_SCAN_CURSOR_KEY = "cursor";
export interface ScanCursor {
  /** The last vector id the scan has finished; absent: start at the beginning. */
  after?: string;
  /** When the cursor was written. */
  at: number;
}
/** Vectors one scheduled scan run looks at, at most. */
export const SCAN_CHUNK = 200;
/** Vectors per page of a run: the cursor is written after each page, so a run that is stopped loses at most one page. */
export const SCAN_PAGE = 25;
/** A run stops early (and writes its cursor) once it has run this long: an event page is stopped after about 30 s idle. */
export const SCAN_TIME_BUDGET_MS = 20_000;

/** The reason of a bounded scan part's deadline signal (`scanChunk`): the part ends with its cursor saved, it does not fail. */
export class ScanDeadline extends Error {
  override readonly name = "ScanDeadline";
  constructor() {
    super("the index scan part reached its time budget");
  }
}

/** The scan cursor as stored, or `undefined` for anything that is not one. */
export function parseScanCursor(value: JsonValue | undefined): ScanCursor | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const at = value.at;
  const after = value.after;
  if (typeof at !== "number" || !Number.isFinite(at)) return undefined;
  if (after !== undefined && typeof after !== "string") return undefined;
  return { at, ...(after === undefined ? {} : { after }) };
}

/**
 * How much of the active space is indexed, for the search view (docs/architecture.md, "Coverage text is true"). `new_mail_only`: the active space
 * holds vectors but no index job of existing mail was made for it (setup with future indexing only), so no eligible count is known (AC-SRCH-2,
 * spec Amendments 2026-12-15).
 */
export type IndexState = "empty" | "reindex_required" | "running" | "cancelled" | "partial" | "complete" | "new_mail_only";
export interface IndexCoverage {
  state: IndexState;
  /** Messages with a vector: for a job, its own `embedded + reused`; without one, the vectors of the active space. */
  indexed: number;
  /** The messages the deciding job covers (`counts.total`); absent when no job of existing mail in this space exists, so no eligible count is known. */
  eligible?: number;
  /** The vectors of the active space, whatever made them (the deciding job, new mail, an earlier job). The view names it when it is more than `indexed`. */
  inIndex: number;
}

/** Whether a job's space is the active (planned) space: destination, model and revision, and the dimensions when both know them. */
const sameJobSpace = (a: JobSpace, b: JobSpace): boolean =>
  a.providerId === b.providerId && a.modelId === b.modelId && (a.revision ?? "") === (b.revision ?? "") && (a.dimensions === undefined || b.dimensions === undefined || a.dimensions === b.dimensions);

/**
 * The coverage of the active space, from what is stored and nothing else (viii: the text built from it must be true):
 * - the deciding job is the newest queued or running index job of existing mail (not new mail) in the active space, else the newest of them;
 * - with no vector in the active space: `running` while that job is queued or running (its progress, no setup offer), else `reindex_required`
 *   when vectors or index jobs of ANOTHER space exist (the model or endpoint changed), else `empty`;
 * - with vectors: no deciding job is `new_mail_only` with no eligible count (only new mail was indexed); otherwise by the job's status: queued or
 *   running is `running`, cancelled is `cancelled`, paused or failed is `partial`, done is `complete` when it indexed every message it
 *   covers and `partial` otherwise. `indexed` and `eligible` are the job's own counts then (one population, so "x of y" never has x > y),
 *   except that `indexed` is at most the vectors the active space holds now: a job's count says what it wrote, not what is still there;
 *   `inIndex` is the active space's vector count in every state.
 */
export function indexCoverage(input: { space: JobSpace; activeVectors: number; allVectors: number; jobs: readonly JobRecord[] }): IndexCoverage {
  const index = input.jobs.flatMap((job) => {
    if (job.kind !== INDEX_JOB_KIND) return [];
    try {
      const params = asParams(job.params);
      return typeof params === "object" && params !== null && typeof params.space === "object" && params.space !== null ? [{ job, params }] : [];
    } catch {
      return [];
    }
  });
  const fitting = index.filter((e) => e.params.source !== "future" && sameJobSpace(e.params.space, input.space)).map((e) => e.job);
  const newest = (jobs: JobRecord[]) => [...jobs].sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1))[0];
  const active = (job: JobRecord) => job.status === "queued" || job.status === "running";
  const deciding = newest(fitting.filter(active)) ?? newest(fitting);
  // Reconciled with what remains: a job's count is what it WROTE, and vectors can be gone since (a scan dropped deleted mail, a clear of the old id
  // scheme, an overwrite). `indexed` never exceeds the vectors the active space holds now, so `complete` is never claimed for vectors that are missing.
  const counted = (job: JobRecord) => ({ indexed: Math.min(job.counts.embedded + job.counts.reused, input.activeVectors), eligible: job.counts.total, inIndex: input.activeVectors });
  if (input.activeVectors === 0) {
    if (deciding !== undefined && active(deciding)) return { state: "running", ...counted(deciding) };
    const elsewhere = input.allVectors > 0 || index.some((e) => !sameJobSpace(e.params.space, input.space));
    return { state: elsewhere ? "reindex_required" : "empty", indexed: 0, inIndex: 0 };
  }
  if (deciding === undefined) return { state: "new_mail_only", indexed: input.activeVectors, inIndex: input.activeVectors };
  const c = counted(deciding);
  switch (deciding.status) {
    case "queued":
    case "running":
      return { state: "running", ...c };
    case "cancelled":
      return { state: "cancelled", ...c };
    case "done":
      return { state: c.indexed >= c.eligible ? "complete" : "partial", ...c };
    default:
      return { state: "partial", ...c };
  }
}

export interface IndexingServiceOptions {
  capacity?: ModelCapacity;
  mail: MailAccess;
  resolver: MailIdentityResolver;
  vectors: VectorStore;
  /** The provider of the embedding role now; rejects with `ModelNotConfiguredError` when none is configured. Resolution may probe the endpoint, so it takes the caller's signal. */
  provider: (options?: { signal?: AbortSignal; expectedDestination?: string }) => Promise<EmbeddingProvider>;
  /**
   * The space of the embedding role's configuration now, resolved WITHOUT any request: the dimensions only when the configuration
   * states them or a probe cached them. Rejects `ModelNotConfiguredError`, and `DestinationChangedError` when `expectedDestination`
   * is not the configured destination. `submitRefs` persists new-mail work with it, before any network-dependent step.
   */
  plannedSpace: (options?: { expectedDestination?: string }) => Promise<JobSpace>;
  /**
   * The persisted consent record now (E2'). Every future-sourced egress (a job's batch, a direct small batch) is checked against it
   * immediately before each embed, inside `#egress`: the opt-in is on, the epoch is still the one the operation was created under,
   * the destination is the same, and every message of the batch is in a chosen folder. Without it a future-sourced operation is refused.
   */
  futureConsent?: () => Promise<FutureConsent>;
  permissions: PermissionGate;
  jobs: JobRunner;
  /** Holds the persisted work set of a job with a `limit` (`INDEX_SELECTION_COLLECTION`). */
  records: RecordStore;
  clock: Clock;
  logger?: Logger;
  /** Waits `ms` between a rate-limited send and its retry; rejects when `signal` aborts (default: a timer). Injectable so tests never sleep. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Runs `work` while keeping the background (an event page) alive until it settles (the composition passes `keepAliveWhile`). The wait before a rate-limit retry
   * (up to `MAX_RATE_LIMIT_DELAY_MS`, 30 s: longer than the event page's idle limit, and a timer is no activity) runs inside it, so the page is not stopped in the
   * middle of the wait. Chosen over ending the batch with a typed retry-after: the wait is bounded, the batch keeps its in-memory state, and the retry still goes through
   * `#stillInScope` and `#egress` again.
   */
  keepAlive?: <T>(work: () => Promise<T>) => Promise<T>;
  batchSize?: number;
  /**
   * Invariant E4: while "Clear all local data" holds it, `start`, `indexMessages`, `submitRefs` and `scan` refuse. When it can also be HELD
   * (the composition's `ClearLatch`), `clear()` ("Clear index") takes it for its whole duration, so job admission (the runner's submit, resume,
   * rebuild and `#mayStart`, the new-mail indexer, `start`, `indexMessages`, `submitRefs`) is refused from the first cancel to the last deletion.
   */
  latch?: ClearGate & { hold?(reason?: ClearReason): () => void };
}

/** What every effect of one operation checks (see `IndexingService#egress`): its authority, its abort signal and the generation it began in. */
interface Gate {
  actions: GuardedActions;
  signal: AbortSignal | undefined;
  generation: number;
  /** Set for work sourced from the opt-in to future indexing: checked against the consent record at every egress (E2'). */
  future?: FutureOrigin;
  /** The scope of the job this batch belongs to: a message is embedded only where it is NOW (E2'), so a ref that resolved into another folder is refused here. */
  scope?: IndexJobParams["scope"];
  /**
   * What the gate's own awaits (the permission read) end with, when it is not `signal` alone: the scan's `signal` combined with its deadline (S4). The
   * checks themselves still judge `signal`: a deadline is not a cancellation.
   */
  wait?: AbortSignal;
}

interface PlanItem {
  key: string;
  date: string;
  ref: MailRef;
}
/**
 * The work of one run. `items` is the whole scope (or the persisted selection), newest first, and the checkpoint is a position in
 * it. `backfill` is what a resume of an unlimited job found missing BEHIND that position: messages that arrived (or were never
 * indexed) after the checkpoint passed their place. They are indexed first, and `done` counts how many already were in this run.
 */
interface Plan {
  items: PlanItem[];
  backfill: PlanItem[];
  done: number;
}
const order = (a: Pick<PlanItem, "date" | "key">, b: Pick<PlanItem, "date" | "key">): number => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/**
 * The index of the first item of `plan` (sorted by `order`) that comes after `after`: a binary search, so a batch finds its
 * place in O(log n) comparisons however far the job has got, instead of rescanning the plan from its start.
 */
export function firstIndexAfter(plan: readonly Pick<PlanItem, "date" | "key">[], after: { date: string; key: string }, compare: (a: Pick<PlanItem, "date" | "key">, b: Pick<PlanItem, "date" | "key">) => number = order): number {
  let lo = 0;
  let hi = plan.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compare(plan[mid]!, after) > 0) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** The index of the first item of `plan` that is not before `at` (the start of the group of items that compare equal to it). */
function firstIndexAtOrAfter(plan: readonly Pick<PlanItem, "date" | "key">[], at: { date: string; key: string }): number {
  let lo = 0;
  let hi = plan.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (order(plan[mid]!, at) >= 0) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * Where a run resumes: the position after the items the checkpoint covers. Items of identical (date, key) (identical copies in one folder) are
 * ordered only among themselves, so the checkpoint also says how many of the equal group were handled (`n`), and a batch boundary inside
 * the group resumes inside it instead of skipping the rest. A checkpoint without `n` (written before it existed) covers the whole group.
 */
export function resumeIndex(plan: readonly Pick<PlanItem, "date" | "key">[], after: { date: string; key: string; n?: number }): number {
  const end = firstIndexAfter(plan, after);
  if (after.n === undefined) return end;
  return Math.min(end, firstIndexAtOrAfter(plan, after) + Math.max(0, after.n));
}

/** A plan item as persisted: `[date, accountId, folderPath, messageId | null, fingerprint, lastNumericId]`. */
type StoredItem = [string, string, string, string | null, string, number];
type StoredSelection = { epoch: number; items: StoredItem[] };
const encodeItem = (item: PlanItem): StoredItem => [item.date, item.ref.accountId, item.ref.folderPath, item.ref.messageId ?? null, item.ref.fingerprint, item.ref.lastNumericId];
const decodeItem = ([date, accountId, folderPath, messageId, fingerprint, lastNumericId]: StoredItem): PlanItem => {
  const ref: MailRef = { accountId, folderPath, ...(messageId === null ? {} : { messageId }), fingerprint, lastNumericId };
  return { key: messageKey(ref), date, ref };
};

interface Checkpoint {
  /** The last item handled, in (date newest first, then key) order; `n` is how many items of its equal (date, key) group are handled, this one included. */
  after: { date: string; key: string; n?: number } | null;
}

/** A job that covers at most this many folders is shown by their names, a larger one by their number. */
const SUMMARY_FOLDER_NAMES = 3;

const asParams = (value: JsonValue): IndexJobParams => value as unknown as IndexJobParams;

/**
 * Whether a message at `ref` (where it is NOW) lies inside the accounts, folders and folder pairs a scope names. A scope of message refs
 * only (new-mail jobs) names no folder here: its folders are the consent record's (`refInFuture`), checked separately.
 */
export function scopeContainsLocation(scope: IndexJobParams["scope"] | undefined, ref: Pick<MailRef, "accountId" | "folderPath">): boolean {
  if (scope === undefined) return true;
  if (scope.accountIds !== undefined && !scope.accountIds.includes(ref.accountId)) return false;
  if (scope.folderPaths !== undefined && !scope.folderPaths.includes(ref.folderPath)) return false;
  if (scope.folders !== undefined && !scope.folders.some((f) => f.accountId === ref.accountId && f.path === ref.folderPath)) return false;
  return true;
}

/**
 * Embeds mail into the vector store (AC-EMB-1..6, AC-JOB-1) as a `JobHandler` of kind `index`. A batch reads each message,
 * makes its input, skips what is unchanged (same vector id, content hash and space), reuses a vector of the same space and
 * content hash (identical copies are deduplicated here, by hash, Decision 16), embeds only the remaining unique inputs in one
 * provider call, then writes the vectors; the job's checkpoint is written after that. A crash between the vector write and
 * the checkpoint repeats the batch for free: its messages are unchanged by then.
 *
 * Authority: every batch runs under the actions its job run was given. It checks `isLive` and that the policy allows
 * `mail_search`, `mail_read` and `index_embed` (the composition root's allow-list for `index-job`); the provider is not
 * called otherwise. Mail text goes only to the embedding provider of the job's space.
 */
export class IndexingService implements JobHandler {
  readonly kind = INDEX_JOB_KIND;
  readonly #o: IndexingServiceOptions;
  readonly #batchSize: number;
  readonly #plans = new Map<string, Promise<Plan>>();
  /** The operation generation: `clear()` moves it, and every effect checks that it is unchanged (invariant (c)). */
  #generation = 0;
  /**
   * Fires when the generation moves (`cancelAll`, a clear's first synchronous step), then is replaced: every egress of the generation it belongs to
   * sends with it (`#sendSignal`), so a request still on its way when a clear begins (the transport's permission read) is not sent, although the
   * job runner aborts its jobs only later in the clear (S11 round 7 sweep).
   */
  #epoch = new AbortController();
  /** Direct `indexMessages` calls and scans in flight: `clear()` aborts them and waits for them. */
  readonly #direct = new Set<{ controller: AbortController; settled: Promise<void>; future: boolean }>();

  constructor(options: IndexingServiceOptions) {
    this.#o = options;
    this.#batchSize = options.batchSize ?? INDEX_BATCH_SIZE;
    options.jobs.register(this);
  }

  /**
   * Starts indexing a defined scope: the user's explicit activation. It needs live INTERACTIVE actions (a background
   * context cannot start indexing), a scope that names accounts, folders or refs, and a configured embedding provider.
   * Starting the same scope in the same space again resumes an interrupted job (running, paused, cancelled or failed) from its checkpoint
   * instead of restarting it (AC-JOB-2) and leaves a queued or running one alone. A finished (`done`) job is rebuilt, so the newest messages
   * are selected again, only when the request says `restartDone`: the wizard's completion, an explicit user action for a scope that was
   * indexed before. The outcome says which of the four it was (`how`).
   *
   * `hold` stores the job not runnable (`JobRecord.hold`): a caller whose authorising state is committed AFTER the start (the wizard's completion
   * record) passes it and releases the job once that state is durable, so nothing is read or sent before.
   */
  async start(request: { scope: IndexJobParams["scope"]; limit?: number; signal?: AbortSignal; expectedDestination?: string; restartDone?: boolean; hold?: JobHold; onSubmitted?: (submitted: { id: string; how: StartMode; previous?: JobRecord }) => void }, actions: GuardedActions): Promise<StartOutcome> {
    if (actions.context.kind !== "interactive") return { status: "denied", reason: "needs_user_action" };
    if (!actions.isLive()) return { status: "denied", reason: "revoked" };
    if (this.#o.latch?.held()) return { status: "denied", reason: "cleared" };
    const parsed = parseIndexScope(request.scope);
    if (!parsed.ok) return { status: "invalid", message: parsed.message };
    const { scope } = parsed;
    const { limit } = request;
    const defined = (scope.accountIds?.length ?? 0) > 0 || (scope.folderPaths?.length ?? 0) > 0 || (scope.folders?.length ?? 0) > 0 || (scope.refs?.length ?? 0) > 0;
    if (!defined) return { status: "invalid", message: "Choose the accounts, folders or messages to index: indexing never covers everything by default." };
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > MAX_INDEX_LIMIT)) return { status: "invalid", message: `The number of messages must be an integer from 1 to ${MAX_INDEX_LIMIT}.` };
    // Tracked like a direct operation (invariant (c)): `clear()` aborts a start that is still resolving the provider or hashing,
    // and awaits it before it empties the job store, so a start can never persist a job after the user cleared local data.
    return this.#tracked(request.signal, async (signal, generation) => {
      let space: JobSpace;
      try {
        // The planned space first, with no request: it says whether the configuration STATES the dimensions (the job's identity depends on it, never on a probed value).
        const planned = await this.#o.plannedSpace(request.expectedDestination === undefined ? {} : { expectedDestination: request.expectedDestination });
        if (request.hold !== undefined) {
          // A held job exists before its authorising state is committed, so nothing may leave the extension for it yet, not even the dimension probe the
          // provider's resolution can make: the space comes from the configuration and the dimension cache, and the first batch after the release resolves the
          // dimensions bound to this destination (the same as the new-mail jobs, `submitRefs`).
          space = planned;
        } else {
          // With `expectedDestination` the provider is not built, and so not probed, when the endpoint is no longer the reviewed one (E2).
          const provider = await this.#o.provider({ signal, ...(request.expectedDestination === undefined ? {} : { expectedDestination: request.expectedDestination }) });
          space = { ...provider.space, ...(planned.discovered === true ? { discovered: true as const } : {}) };
        }
      } catch (error) {
        if (generation !== this.#generation) return { status: "denied", reason: "cleared" };
        if (error instanceof DestinationChangedError) return { status: "denied", reason: "review_changed" };
        if (error instanceof ModelNotConfiguredError) return { status: "not_configured" };
        if (error instanceof ModelError && error.kind === "permission_denied") return { status: "permission_denied", what: "embedding" };
        throw error;
      }
      const params: IndexJobParams = { scope, ...(limit === undefined ? {} : { limit }), space };
      const id = `index:${(await sha256Hex(JSON.stringify(jobIdentity(params)))).slice(0, 24)}`;
      // The provider's resolution (which may probe the endpoint) and the hashing took time: the user's activation must still be
      // in force, and local data must not have been cleared, at the moment the job is persisted.
      if (generation !== this.#generation || this.#o.latch?.held()) return { status: "denied", reason: "cleared" };
      if (!actions.isLive()) return { status: "denied", reason: "revoked" };
      try {
        const submitted = await this.#o.jobs.submitDetailed({ id, kind: INDEX_JOB_KIND, params: params as unknown as JsonValue }, { restartDone: request.restartDone === true, ...(request.hold === undefined ? {} : { hold: request.hold }) });
        // The record a resume or restart replaced goes to the caller that must be able to undo it (the wizard's rollback), not into the outcome that crosses the wire.
        request.onSubmitted?.({ id: submitted.job.id, how: submitted.how, ...(submitted.previous === undefined ? {} : { previous: submitted.previous }) });
        return { status: "started", job: submitted.job, how: submitted.how };
      } catch (error) {
        if (error instanceof ClearInProgressError) return { status: "denied", reason: "cleared" };
        throw error;
      }
    });
  }

  /**
   * Makes the messages of one event durable: an index job over exactly these refs, in the embedding space the provider has now.
   * It runs in the background under the caller's actions, which must be those of the `index-job` workflow (the new-mail path); a
   * job, its batches and its resumes are checked like any other (E1: the endpoint's origin permission before every request; the
   * job's space is fixed here, so a changed endpoint fails it `space_changed`, E2; the clearing latch, E4). The same refs make the
   * same job, so an event delivered twice is one job.
   */
  async submitRefs(refs: MailRef[], context: { actions: GuardedActions; future: FutureOrigin; signal?: AbortSignal; expectedDestination?: string }): Promise<JobView> {
    refuseWhileClearing(this.#o.latch, "indexing new mail");
    return this.#tracked(context.signal, async (_signal, generation) => {
      if (!context.actions.isLive()) throw new JobFailureError("revoked");
      for (const action of INDEX_WORKFLOW_ACTIONS) if (context.actions.decide(action) !== "allow") throw new JobFailureError("policy_denied");
      if (!(await this.#o.permissions.has([...READ_PERMISSIONS]))) throw new JobFailureError("permission_denied");
      // The work is made durable BEFORE anything that needs the network: the space comes from the configuration (and the dimension
      // cache), never from a probe, so an endpoint that is down cannot make the event's messages disappear. The first batch resolves the
      // dimensions, bound to this destination.
      let space: JobSpace;
      try {
        space = await this.#o.plannedSpace(context.expectedDestination === undefined ? {} : { expectedDestination: context.expectedDestination });
      } catch (error) {
        if (error instanceof DestinationChangedError) throw new JobFailureError("embedding_changed");
        if (error instanceof ModelNotConfiguredError) throw new JobFailureError("not_configured");
        throw error;
      }
      const params: IndexJobParams = { scope: { refs: refs.map((r) => ({ accountId: r.accountId, folderPath: r.folderPath, ...(r.messageId === undefined ? {} : { messageId: r.messageId }), fingerprint: r.fingerprint, lastNumericId: r.lastNumericId })) }, space, source: "future", epoch: context.future.epoch };
      const id = `index:${(await sha256Hex(JSON.stringify(jobIdentity(params)))).slice(0, 24)}`;
      if (generation !== this.#generation) throw new JobFailureError("cleared");
      // A job is not made for consent that no longer holds (it would only fail at its first batch): same check as every egress.
      this.#checkConsent(context.future, await this.#readConsent(), refs);
      if (generation !== this.#generation) throw new JobFailureError("cleared");
      const job = await this.#o.jobs.submit({ id, kind: INDEX_JOB_KIND, params: params as unknown as JsonValue });
      // The history of finished new-mail jobs is bounded: one job per delivery would otherwise grow without end. Housekeeping: a failure changes nothing.
      await this.#o.jobs
        .pruneDone(isFutureJob, { newest: NEW_MAIL_DONE_KEPT, minAgeMs: NEW_MAIL_DONE_MIN_AGE_MS })
        .catch((error: unknown) => this.#o.logger?.warn("finished new-mail jobs could not be pruned", { errorName: error instanceof Error ? error.name : "error" }));
      return job;
    }, { future: true });
  }

  /**
   * The user's opt-in to future indexing changed (it was switched off, or its folders or destination changed: a new consent epoch, E2'):
   * the new-mail jobs of the SUPERSEDED epoch (or an older one) that are queued, running or paused are cancelled. They keep their checkpoint
   * and refs for the record, but they were made for the old epoch, so none of them can run again (a resume ends `future_consent_changed`,
   * with no embed). A job of a newer epoch, submitted while the change was being written, is the new consent's own and survives.
   * A future job that carries no epoch is never current and goes with the rest.
   */
  cancelFutureJobs(supersededEpoch: number): Promise<number> {
    return this.#o.jobs.cancelMatching((job) => {
      if (job.kind !== INDEX_JOB_KIND) return false;
      const params = asParams(job.params);
      return params.source === "future" && (params.epoch ?? -1) <= supersededEpoch;
    });
  }

  /**
   * The wizard's completion (the review said what happens to indexing of existing mail): the queued, running and paused index jobs
   * of EXISTING mail (every index job that is not sourced from the opt-in, except `except`, the job this completion started or kept) are cancelled, and their runs are awaited, so nothing more is read or sent
   * for them. Resolves how many it stopped, `settled` (their runs ended) and `restore`, which gives exactly those records back when the completion's commit fails.
   */
  cancelInitialJobs(except?: string): ReturnType<JobRunner["cancelMatchingUndoable"]> {
    // `except`: the job the same completion started or kept (an identical scope is that same job: it continues). Every other job of existing mail is superseded (xviii).
    return this.#o.jobs.cancelMatchingUndoable((job) => job.kind === INDEX_JOB_KIND && job.id !== except && asParams(job.params).source !== "future");
  }

  /**
   * Aborts the tracked direct new-mail operations (`indexMessages` and `submitRefs` under the opt-in): called synchronously the moment
   * the opt-in changes, before the new consent record is even written, so a batch that is reading mail at that moment never reaches
   * its embed. (The epoch check at the egress gate is the second, independent layer.)
   */
  abortFutureOperations(): void {
    for (const run of this.#direct) if (run.future) run.controller.abort(new JobFailureError("future_consent_changed"));
  }

  /**
   * Step 1 of "Clear all local data" (AC-SEC-5, "cancel jobs"): invalidates all in-flight work (invariant (c)) and deletes nothing.
   * The generation moves first, so a batch, a direct `indexMessages` call or a scan that is still running fails its next check and
   * writes nothing from now on; registered jobs are cancelled and awaited, direct calls and scans are aborted and awaited. The
   * vectors, the jobs and the persisted selections stay until `deleteStores`, the store-deletion step.
   */
  async cancelAll(): Promise<void> {
    await this.#cancelWork(false);
  }

  async #cancelWork(indexOnly: boolean): Promise<void> {
    this.#generation++;
    const inflight = [...this.#direct];
    for (const run of inflight) run.controller.abort(new Error("cleared"));
    // After the direct operations (their own abort reason stands): the epoch stops every other egress of the old generation, the job batches'.
    this.#epoch.abort(new JobFailureError("cleared"));
    this.#epoch = new AbortController();
    // In-flight work settles before anything is deleted: a start that passed its generation check just before the bump
    // has its submit land before the job store is emptied, which then removes it, instead of after.
    await Promise.all(inflight.map((run) => run.settled));
    if (!indexOnly) await this.#o.jobs.cancelAll();
  }

  /** Deletes every vector, every job, every persisted selection and the scan cursor (AC-EMB-6; the index part of AC-SEC-5's store deletion). Idempotent. */
  async deleteStores(): Promise<void> {
    await this.#o.jobs.clearAll();
    await this.#deleteIndex();
  }

  async #deleteIndex(): Promise<void> {
    await this.#o.vectors.clear();
    await this.#o.records.clear(INDEX_SELECTION_COLLECTION);
    await this.#o.records.clear(INDEX_SCAN_COLLECTION);
  }

  /** Clear index data without changing any other workflow. */
  async clear(): Promise<void> {
    // The whole operation is one latch hold: a job admitted between `cancelAll` and `deleteStores` would write a checkpoint that references vectors
    // about to be deleted (and a new-mail job would embed into an index that is being emptied). The hold says it is for the INDEX, so what it refuses says
    // "the index is being cleared"; "Clear all local data" holds the same latch for everything and does not call this method (it runs `cancelAll` and
    // `deleteStores` itself under its own hold), so the two never share a hold and the reason of the latch is the widest one held.
    const release = this.#o.latch?.hold?.("index");
    try {
      await this.#cancelWork(true);
      await this.#o.jobs.clearKind(INDEX_JOB_KIND);
      await this.#deleteIndex();
    } finally {
      release?.();
    }
  }

  /** Runs a direct operation (not a job batch) so `clear()` can abort and await it: its signal also fires on the caller's. */
  async #tracked<T>(external: AbortSignal | undefined, body: (signal: AbortSignal, generation: number) => Promise<T>, options: { future?: boolean } = {}): Promise<T> {
    const controller = new AbortController();
    const signal = external ? AbortSignal.any([external, controller.signal]) : controller.signal;
    const generation = this.#generation;
    const running = body(signal, generation);
    const entry = { controller, settled: running.then(() => undefined, () => undefined), future: options.future === true };
    this.#direct.add(entry);
    try {
      return await running;
    } finally {
      this.#direct.delete(entry);
    }
  }

  /**
   * Invariant (b): the checks that stand in front of every effect. The mail permission is awaited first; liveness, the abort
   * signal and the generation are then checked synchronously and `effect` is called in the same synchronous step, so nothing
   * can change between the last check and the call. A revoked permission fails with `permission_denied` and `effect` is never called.
   */
  async #egress<T>(gate: Gate, effect: () => Promise<T>, refs?: readonly MailRef[]): Promise<T> {
    // (vi) the permission read ends with the work's signal even when the extension promise never settles.
    if (!(await untilAborted(this.#o.permissions.has([...READ_PERMISSIONS]), gate.wait ?? gate.signal))) throw new JobFailureError("permission_denied");
    // E2': work sourced from the opt-in re-reads the consent record here, next to the permission, and checks it in the same synchronous step as the rest.
    const consent = gate.future ? await this.#readConsent() : undefined;
    gate.signal?.throwIfAborted();
    if (!gate.actions.isLive()) throw new JobFailureError("revoked");
    if (gate.generation !== this.#generation) throw new JobFailureError("cleared");
    if (gate.future && consent) this.#checkConsent(gate.future, consent, refs);
    // A failure of the effect after the generation moved, while the work's own signal is still live (the epoch of `#sendSignal` aborted its request),
    // is the clear, not the effect's own.
    return effect().catch((error: unknown) => {
      if (gate.generation !== this.#generation && gate.signal?.aborted !== true) throw new JobFailureError("cleared");
      throw error;
    });
  }

  /**
   * The signal an egress of `gate`'s generation sends with: the work's own signal, and the generation's epoch, which a clear fires synchronously when it
   * begins (`cancelAll`). A generation that has moved already gives a signal that has fired.
   */
  #sendSignal(gate: Pick<Gate, "signal" | "generation">): AbortSignal {
    const epoch = gate.generation === this.#generation ? this.#epoch.signal : AbortSignal.abort(new JobFailureError("cleared"));
    return gate.signal ? AbortSignal.any([gate.signal, epoch]) : epoch;
  }

  async #readConsent(): Promise<FutureConsent> {
    // No consent source: nothing sourced from the opt-in may send (fail closed).
    if (!this.#o.futureConsent) throw new JobFailureError("future_indexing_off");
    return this.#o.futureConsent();
  }

  /**
   * E2': the four checks, synchronous. The opt-in is on; the epoch is the one the operation was created under; the destination is
   * the one it was created for; and every message of the batch is in a folder the opt-in names now.
   */
  #checkConsent(origin: FutureOrigin, consent: FutureConsent, refs?: readonly MailRef[]): void {
    if (!consent.enabled) throw new JobFailureError("future_indexing_off");
    if (consent.epoch !== origin.epoch || consent.destination !== origin.destination) throw new JobFailureError("future_consent_changed");
    if (refs?.some((ref) => !refInFuture(consent, ref))) throw new JobFailureError("future_out_of_scope");
  }

  // ---- the job handler --------------------------------------------------------------------------------------------

  async runBatch(context: JobBatchContext): Promise<JobBatchResult> {
    const generation = this.#generation;
    const capacity = this.#o.capacity;
    if (!capacity) return this.#runBatch(context, generation);
    return capacity.run(this.#sendSignal({ signal: context.signal, generation }), () => this.#runBatch(context, generation));
  }

  async #runBatch(context: JobBatchContext, generation: number): Promise<JobBatchResult> {
    const { job, signal, actions } = context;
    let params = asParams(job.params);
    // E2': a new-mail job carries the consent epoch and destination it was made under (a record without an epoch is never current).
    const future: FutureOrigin | undefined = params.source === "future" ? { epoch: params.epoch ?? -1, destination: consentKey(params.space.providerId, params.space.modelId) } : undefined;
    const gate: Gate = { actions, signal, generation, scope: params.scope, ...(future ? { future } : {}) };
    // A job of an opt-in that was withdrawn or changed ends before it reads or sends anything (every egress checks again, right before the embed).
    if (future) this.#checkConsent(future, await this.#readConsent(), params.scope.refs);
    // The destination and the space the job was made for are compared with the configuration BEFORE a provider is built: building
    // one may probe the endpoint for its dimensions, and a job must send nothing to an endpoint that is not the one it was made for.
    // The build may probe the endpoint: it sends with the generation's epoch too (`#sendSignal`), so a clear that begins meanwhile stops the probe.
    const provider = await this.#ready(actions, this.#sendSignal(gate), consentKey(params.space.providerId, params.space.modelId)).catch((error: unknown) => {
      if (gate.generation !== this.#generation && signal?.aborted !== true) throw new JobFailureError("cleared");
      if (error instanceof JobFailureError && error.failure.kind === "embedding_changed") throw new JobFailureError("space_changed");
      throw error;
    });
    if (!fitsJobSpace(provider.space, params.space)) throw new JobFailureError("space_changed");
    if (params.space.dimensions === undefined) {
      // The first batch of a job whose dimensions were not known when it was stored: the job is BOUND to what the endpoint answered, durably, BEFORE anything is
      // sent or written. Every later batch and every resume (`fitsJobSpace` above) then requires exactly these dimensions, so a configuration that changes
      // afterwards ends the job `space_changed` instead of mixing vectors of two spaces in one job.
      params = { ...params, space: { ...params.space, dimensions: provider.space.dimensions } };
      await context.bindParams(params as unknown as JsonValue);
      signal.throwIfAborted();
    }
    const plan = await this.#plan(job, params, gate, provider.space);
    const checkpoint = (job.checkpoint ?? { after: null }) as unknown as Checkpoint;
    const counts: JobCounts = { ...job.counts };
    const from = checkpoint.after === null ? 0 : resumeIndex(plan.items, checkpoint.after);
    const tally = (outcome: BatchOutcome, handled: number) => {
      counts.processed += handled;
      counts.embedded += outcome.embedded;
      counts.reused += outcome.reused;
      counts.skipped += outcome.skipped;
    };
    if (plan.done < plan.backfill.length) {
      // Messages behind the checkpoint that have no vector yet (mail that arrived after the job passed their place): handled first,
      // under the same checkpoint. A crash here loses nothing: the next run finds the same gaps again, minus what was written.
      const batch = plan.backfill.slice(plan.done, plan.done + this.#batchSize);
      tally(await this.#indexBatch(batch.map((b) => b.ref), { gate, provider }), batch.length);
      plan.done += batch.length;
      counts.total = counts.processed + (plan.items.length - from) + (plan.backfill.length - plan.done);
      return { checkpoint: job.checkpoint ?? (checkpoint as unknown as JsonValue), counts, done: false };
    }
    const batch = plan.items.slice(from, from + this.#batchSize);
    const end = from + batch.length;
    if (batch.length > 0) tally(await this.#indexBatch(batch.map((b) => b.ref), { gate, provider }), batch.length);
    counts.total = counts.processed + (plan.items.length - end);
    const last = batch[batch.length - 1];
    const next: Checkpoint = last ? { after: { date: last.date, key: last.key, n: end - firstIndexAtOrAfter(plan.items, last) } } : checkpoint;
    return { checkpoint: next as unknown as JsonValue, counts, done: end >= plan.items.length };
  }

  release(jobId: string): void {
    this.#plans.delete(jobId);
  }

  /** A rebuild is a fresh generation: a job whose dimensions were learned (not stated by the configuration) forgets them and learns them again, so a job that failed `space_changed` because the endpoint now answers other dimensions is recoverable. */
  rebuildParams(params: JsonValue): JsonValue {
    const p = asParams(params);
    if (p.space.discovered !== true || p.space.dimensions === undefined) return params;
    const { dimensions: _learned, ...space } = p.space;
    return { ...p, space } as unknown as JsonValue;
  }

  /** Where the job came from and what it covers, in words a settings page can show (see `JobHandler.describe`). Folder paths only: no message id, no mail text. */
  describe(params: JsonValue): JobSummary {
    const p = asParams(params);
    const folders = [...new Set([...(p.scope.folders ?? []).map((f) => f.path), ...(p.scope.folderPaths ?? [])])].sort();
    return {
      source: p.source === "future" ? "new_mail" : "initial",
      ...(folders.length > 0 && folders.length <= SUMMARY_FOLDER_NAMES ? { folders } : {}),
      ...(folders.length > 0 ? { folderCount: folders.length } : {}),
      ...((p.scope.accountIds?.length ?? 0) > 0 ? { accountCount: p.scope.accountIds!.length } : {}),
      ...((p.scope.refs?.length ?? 0) > 0 ? { messageCount: p.scope.refs!.length } : {}),
      ...(p.limit === undefined ? {} : { limit: p.limit }),
      destination: summarizeDestination(consentKey(p.space.providerId, p.space.modelId)),
    };
  }

  /** What makes this job the job it is (see `JobHandler.identity`): the runner compares it before it resumes a job of the same id. */
  identity(params: JsonValue): JsonValue {
    return jobIdentity(asParams(params));
  }

  /**
   * Runtime start-up (`JobRunner.resumeAll({ startup: true })`, never a wake alarm): removes the persisted selection of a job that
   * is done or no longer exists (a crash between the `done` write and `completed`, or a job record deleted by other means).
   * Selections of queued, running, paused, cancelled and failed jobs are kept: they are what makes those jobs resumable within
   * their limit. It reads no selection: the keys are listed (`RecordStore.listKeys`), the jobs are listed AFTER them (so a
   * selection written by a job submitted meanwhile belongs to a job the second listing shows), and an orphan is removed by a
   * compare-and-delete (`RecordStore.deleteIf`): the entry goes only if its epoch is not newer than the epoch of the job the
   * listing showed, so a rebuild that wrote the new generation's selection between the listing and the delete keeps it. Jobs that
   * vanished cannot be created or restarted while the sweep runs (the runner holds those operations back).
   */
  async sweep(jobs: () => Promise<JobRecord[]>): Promise<void> {
    const keys = await this.#o.records.listKeys(INDEX_SELECTION_COLLECTION);
    if (keys.length === 0) return;
    const live = new Map((await jobs()).map((j) => [j.id, j] as const));
    for (const key of keys) {
      const job = live.get(key);
      if (job !== undefined && job.status !== "done") continue;
      const seen = job?.epoch ?? 0;
      await this.#o.records.deleteIf(INDEX_SELECTION_COLLECTION, key, (stored) => job !== undefined && typeof stored === "object" && stored !== null && !Array.isArray(stored) && Number(stored.epoch ?? 0) > seen);
    }
  }

  /** The job is done: its selection is of no further use. (Cancelled, failed and paused jobs never get here and keep theirs.) */
  async completed(job: JobRecord): Promise<void> {
    await this.#o.records.delete(INDEX_SELECTION_COLLECTION, job.id);
  }

  /**
   * The messages of a job, newest first, in memory once per run. Without a `limit` the scope is enumerated per run (a resume
   * enumerates again, so mail that arrived meanwhile is included). With a `limit` the selection is made ONCE per generation
   * of the job (`JobRecord.epoch`) and persisted (`INDEX_SELECTION_COLLECTION`) BEFORE the first embedding request, so a
   * resume never re-selects, with or without a checkpoint: it never processes more than the approved number in total, never
   * processes a message that was not in the original selection (a message that is gone is skipped, not replaced by a newer or
   * older one) and new arrivals cannot displace the remaining items. The order is: a stored selection of this generation is
   * used; else a checkpoint without one means the selection was lost (the job fails, it is never re-made: part of the work is
   * already counted); else this is the job's first batch and it selects. A rebuild is a new generation: its selection is made
   * afresh. Copy counts are taken per message when it is read.
   *
   * An unlimited job that resumes with a checkpoint ALSO looks behind it: the order is newest first, so mail that arrived while
   * the job was stopped sorts BEFORE the checkpoint and the sweep past it would never reach it. Those items that have no vector
   * of the job's space (found with ONE keys-only read of the space's ids, `VectorStore.idsInSpace`, once per run: O(1)
   * transactions however many items lie behind the checkpoint; the vector id carries the message's fingerprint, so a vector under
   * the id is the message as it is now, and the batch itself still compares the content hash) become the plan's `backfill`,
   * indexed before the sweep continues. Nothing already indexed is embedded again. The backfill needs no persisted position: it
   * is derived from the vectors, which the batches write before the checkpoint, so an interrupted run's successor finds only
   * what is still missing and carries on from there (invariant (d)). A limited job has none: its approved selection is fixed.
   */
  #plan(job: JobRecord, params: IndexJobParams, gate: Gate, space: EmbeddingSpace): Promise<Plan> {
    let plan = this.#plans.get(job.id);
    if (!plan) {
      plan = this.#buildPlan(job, params, gate, space);
      this.#plans.set(job.id, plan);
      plan.catch(() => this.#plans.delete(job.id));
    }
    return plan;
  }

  async #buildPlan(job: JobRecord, params: IndexJobParams, gate: Gate, space: EmbeddingSpace): Promise<Plan> {
    const signal = gate.signal;
    const limited = params.limit !== undefined;
    const epoch = job.epoch ?? 0;
    if (limited) {
      const stored = await this.#o.records.get<StoredSelection>(INDEX_SELECTION_COLLECTION, job.id);
      if (stored && Array.isArray(stored.items) && (stored.epoch ?? 0) === epoch) return { items: stored.items.map(decodeItem), backfill: [], done: 0 };
      if (job.checkpoint !== null && job.checkpoint !== undefined) throw new JobFailureError("selection_lost");
    }
    const summaries = await this.#o.mail.search({ ...params.scope }, undefined, params.limit, { ...(signal ? { signal } : {}), countCopies: false });
    const items = summaries.map((s): PlanItem => ({ key: messageKey(s.ref), date: s.date, ref: s.ref })).sort(order);
    if (limited) {
      // (xxi) The absence read above and this write are two transactions: the write is a conditional read-modify-write. A selection of this
      // generation that landed in between is the one (a generation selects ONCE, first writer wins) and is used; one of a NEWER generation is never
      // overwritten, and this run, which belongs to an older one, ends.
      const mine: StoredSelection = { epoch, items: items.map(encodeItem) };
      const kept = await this.#egress(gate, () =>
        this.#o.records.update<StoredSelection>(INDEX_SELECTION_COLLECTION, job.id, (cur) => (cur && Array.isArray(cur.items) && (cur.epoch ?? 0) >= epoch ? cur : mine)),
      );
      if ((kept.epoch ?? 0) > epoch) throw new JobFailureError("superseded");
      return { items: JSON.stringify(kept.items) === JSON.stringify(mine.items) ? items : kept.items.map(decodeItem), backfill: [], done: 0 };
    }
    const after = (job.checkpoint as unknown as Checkpoint | null)?.after ?? null;
    return { items, backfill: after === null ? [] : await this.#missingBefore(items.slice(0, resumeIndex(items, after)), space, signal), done: 0 };
  }

  /** The items among `candidates` that have no vector of `space` under their id, in order: one keys-only read, then a membership test in memory. */
  async #missingBefore(candidates: PlanItem[], space: EmbeddingSpace, signal: AbortSignal | undefined): Promise<PlanItem[]> {
    signal?.throwIfAborted();
    const present = await this.#o.vectors.idsInSpace(space);
    signal?.throwIfAborted();
    return candidates.filter((c) => !present.has(vectorId(space, c.ref)));
  }

  // ---- gates ------------------------------------------------------------------------------------------------------

  async #ready(actions: GuardedActions, signal: AbortSignal | undefined, expectedDestination?: string): Promise<EmbeddingProvider> {
    signal?.throwIfAborted();
    if (!actions.isLive()) throw new JobFailureError("revoked");
    for (const action of INDEX_WORKFLOW_ACTIONS) if (actions.decide(action) !== "allow") throw new JobFailureError("policy_denied");
    if (!(await this.#o.permissions.has([...READ_PERMISSIONS]))) throw new JobFailureError("permission_denied");
    try {
      return await this.#o.provider({ ...(signal ? { signal } : {}), ...(expectedDestination === undefined ? {} : { expectedDestination }) });
    } catch (error) {
      if (error instanceof DestinationChangedError) throw new JobFailureError("embedding_changed");
      if (error instanceof ModelNotConfiguredError) throw new JobFailureError("not_configured");
      throw error;
    }
  }

  // ---- indexing ---------------------------------------------------------------------------------------------------

  /**
   * Indexes the given messages now (a job's batch, or the new-mail path of S10/S12) under the caller's actions. Per message: gone or
   * ambiguous messages are skipped and counted, the rest are embedded unless unchanged. Throws what the provider throws.
   */
  async indexMessages(refs: MailRef[], context: { actions: GuardedActions; signal?: AbortSignal; expectedDestination?: string; future?: FutureOrigin }): Promise<BatchOutcome> {
    refuseWhileClearing(this.#o.latch, "indexing messages");
    // `future`: the batch is sourced from the opt-in (new mail). It is tracked as such, so a change of the opt-in aborts it (`abortFutureOperations`),
    // and its embed is checked against the consent record (E2').
    return this.#tracked(context.signal, async (signal, generation) => {
      const provider = await this.#ready(context.actions, signal, context.expectedDestination);
      return this.#indexBatch(refs, { gate: { actions: context.actions, signal, generation, ...(context.future ? { future: context.future } : {}) }, provider });
    }, { future: context.future !== undefined });
  }

  /**
   * Module-private: it reads mail and calls the provider on the strength of the caller's own checks, so only code in this class
   * (which runs `#ready` first, with the provider it resolved itself) may reach it. It is not on the composed surface.
   */
  async #indexBatch(refs: MailRef[], context: { gate: Gate; provider: EmbeddingProvider }): Promise<BatchOutcome> {
    const { gate, provider } = context;
    const { actions, signal } = gate;
    const { vectors, mail, clock, logger } = this.#o;
    const outcome: BatchOutcome = { embedded: 0, reused: 0, skipped: 0, truncated: 0 };
    interface Pending {
      id: string;
      ref: MailRef;
      date: string;
      hash: string;
      input: string;
      truncated: boolean;
      /** Keys that held this message's vector before the write and are not `id` (it was found under the ref it was GIVEN, or moved again before the send): dropped by the same atomic step that writes `id`. */
      staleIds: string[];
    }
    const pending: Pending[] = [];
    // (xxi) Every write of this batch is conditional (`VectorStore.replaceIf`): it expects each id it touches to hold what the batch OBSERVED there (`null`:
    // nothing), so a record a newer writer (another job, the scan, new mail) put there after the observation is never clobbered. An id is observed once,
    // when the batch first learns it: the given ref's id before the message is read, the id of the place the message was found at right after the read
    // or the resolution that found it there.
    const observed = new Map<string, string | null>();
    const observe = (id: string, record: VectorRecord | null) => {
      if (!observed.has(id)) observed.set(id, record === null ? null : vectorVersion(record));
    };
    const observeAt = async (id: string) => {
      if (!observed.has(id)) observe(id, await vectors.get(id));
    };
    const expected = (id: string) => ({ id, version: observed.get(id) ?? null });
    // Unchanged content: the vector is reused as it is (no provider call), but the identity evidence stored with it follows the message as it is now.
    const refreshed: Array<{ from: VectorRecord; to: VectorRecord }> = [];
    // Unchanged content of a message that MOVED (the vector is stored under the id of the place the message was indexed at, the message was resolved to another):
    // the vector is re-keyed to the message's current ref, and the message counts as reused only once that is written.
    const moved: Array<{ from: VectorRecord; ref: MailRef }> = [];
    let consent: FutureConsent | undefined;
    const consentNow = async (): Promise<FutureConsent> => (consent ??= await this.#readConsent());
    for (const given of refs) {
      signal?.throwIfAborted();
      if (!actions.isLive()) throw new JobFailureError("revoked");
      // Work sourced from the opt-in: the ref it was GIVEN must be inside the consent as it stands now (the same checks, in the same order, as the egress gate).
      if (gate.future) this.#checkConsent(gate.future, await consentNow(), [given]);
      const existing = await vectors.get(vectorId(provider.space, given));
      observe(vectorId(provider.space, given), existing);
      // The ref this record is written from carries `copies`, counted by a per-message header lookup by Message-ID (`messages.query`
      // with `headerMessageId`: the copies of a message the user already chose, no folder listed). That is not enumeration
      // under AC-ONB-7 (spec Amendments, 2026-12-15), and it is what lets the scan follow the message when it moves (AC-EMB-5).
      // A message WITHOUT a Message-ID gets no count and nothing outside its own folder is listed for it: its ref carries no `copies`,
      // a later move resolves `ambiguous` and the scan leaves the vector alone. The lookup, like the read, is the caller's own host call.
      const read = async () => {
        try {
          return await mail.read(given, { ...(signal ? { signal } : {}), throwUnresolved: true });
        } catch (error) {
          if (signal?.aborted) throw error;
          logger?.info("message skipped by the indexer", { reason: error instanceof MailUnresolvedError ? error.reason : "unreadable" });
          return null;
        }
      };
      const prepare = async (text: { subject: string; text: string }) => {
        const { input, truncated } = embeddingInput(text.subject, text.text, provider.maxInputChars);
        return { input, truncated, hash: await sha256Hex(input) };
      };
      const isSame = (hash: string) => existing !== null && existing.contentHash === hash && sameSpace(existing.space, provider.space);
      const message = await read();
      if (message === null) {
        outcome.skipped++;
        continue;
      }
      // E2' folder semantics: what is indexed is what is in the chosen folders AT EMBED TIME. The ref was reconciled to the message's current
      // place (`mail.read` follows a moved message); a message that has left the chosen folders is not embedded, and neither is its text read further.
      if (!scopeContainsLocation(gate.scope, message.ref) || (gate.future && !refInFuture(await consentNow(), message.ref))) {
        outcome.skipped++;
        continue;
      }
      const { input, truncated, hash } = await prepare(message);
      if (truncated) outcome.truncated++;
      const id = vectorId(provider.space, message.ref);
      if (isSame(hash)) {
        // The ref stored with the vector carries the evidence the scan judges a move by (`copies`, `lastNumericId`): what it was when the message was
        // indexed. The message has been read again now, so the stored ref is brought up to date (values and content hash untouched).
        if (existing !== null && existing.id !== id) {
          moved.push({ from: existing, ref: message.ref });
          continue;
        }
        outcome.reused++;
        if (existing !== null && !sameRef(existing.metadata.ref, message.ref)) refreshed.push({ from: existing, to: { ...existing, metadata: { ...existing.metadata, ref: message.ref as unknown as JsonValue } } });
        continue;
      }
      await observeAt(id);
      pending.push({ id, ref: message.ref, date: message.date, hash, input, truncated, staleIds: existing !== null && existing.id !== id ? [existing.id] : [] });
    }
    const refresh = async () => {
      // Conditional on the record being what was read: a record rewritten meanwhile (re-embedded, re-keyed) is newer than this refresh and is kept.
      if (refreshed.length > 0) {
        const changes = refreshed.splice(0).map((r) => ({ expect: [{ id: r.from.id, version: vectorVersion(r.from) }], put: [r.to] }));
        await this.#egress(gate, () => vectors.replaceIf(changes), [...refs, ...changes.map((c) => c.put[0]!.metadata.ref as unknown as MailRef)]);
      }
      // Re-key what moved: the same values and content hash under the new key with the metadata of the place it is at now, then the old key is dropped. A vector the
      // moved copy already has at the new key is left as it is (as the scan does). Counted as reused after both writes.
      for (const m of moved.splice(0)) {
        await this.#rekey(gate, m.from, m.ref, [...refs, m.ref]);
        outcome.reused++;
      }
    };
    if (pending.length === 0) {
      await refresh();
      return outcome;
    }

    // One vector per distinct content hash: reuse one that exists in this space, embed the rest once.
    const valuesByHash = new Map<string, Float32Array>();
    const probed = new Set<string>();
    for (const p of pending) {
      if (probed.has(p.hash)) continue;
      probed.add(p.hash);
      const found = await vectors.findByContentHash(provider.space, p.hash);
      if (found) valuesByHash.set(p.hash, found.values);
    }
    // E2' folder semantics, second look: the batch spent time reading other messages and looking vectors up, and a message read early may have been
    // moved out of the chosen folders meanwhile. Where each message is NOW is asked as the last asynchronous step before the egress gate. What is
    // left is the single round trip between this resolution and the request itself (accepted and bounded, docs/architecture.md, E2').
    let current = await this.#stillInScope(pending, gate, outcome, provider.space, observeAt);
    if (current.length === 0) {
      await refresh();
      return outcome;
    }
    let toEmbed: Pending[] = [];
    // Every send, the first and each retry after a rate limit, is a NEW gated send of the messages that are still allowed to be sent NOW: the transport does
    // not retry (`maxRetries: 0`), because it would re-send the original body after a wait during which the consent, the scope or a permission can have changed.
    // After the wait the surviving messages are resolved again (`#stillInScope`) and the send goes through `#egress` again (permission, consent epoch,
    // destination, folders, signal, generation), so a message that left the scope or a consent that was withdrawn during the wait is never sent.
    const retries = Math.max(0, Math.floor(provider.rateLimitRetries ?? DEFAULT_RATE_LIMIT_RETRIES));
    for (let attempt = 0; ; attempt++) {
      toEmbed = [];
      for (const p of current) if (!valuesByHash.has(p.hash) && !toEmbed.some((q) => q.hash === p.hash)) toEmbed.push(p);
      if (toEmbed.length === 0) break;
      try {
        // Mail text leaves the extension here and only here: the gate re-checks the authority right before the call (the policy's
        // entry is fixed for the workflow's lifetime and was checked by `#ready`; revocation, a withdrawn mail permission, a
        // `clear()` and an abort are what can change while mail is read).
        const embedded = await this.#egress(gate, () => provider.embed(toEmbed.map((p) => p.input), { signal: this.#sendSignal(gate), maxRetries: 0 }), [...refs, ...current.map((p) => p.ref)]);
        if (embedded.length !== toEmbed.length) throw new JobFailureError("provider_error");
        toEmbed.forEach((p, i) => valuesByHash.set(p.hash, embedded[i]!));
        break;
      } catch (error) {
        if (!(error instanceof ModelError) || error.kind !== "rate_limited" || attempt >= retries) throw error;
        const delayMs = Math.min(MAX_RATE_LIMIT_DELAY_MS, Math.max(0, Math.round(error.retryAfterMs ?? BASE_RATE_LIMIT_DELAY_MS * 2 ** attempt)));
        logger?.warn("embedding request rate limited; retrying after re-checking the batch", { status: 429, attempt: attempt + 1, maxRetries: retries, delayMs });
        const wait = () => (this.#o.sleep ?? defaultSleep)(delayMs, signal);
        await (this.#o.keepAlive ? this.#o.keepAlive(wait) : wait());
        signal?.throwIfAborted();
        current = await this.#stillInScope(current, gate, outcome, provider.space, observeAt);
        if (current.length === 0) {
          await refresh();
          return outcome;
        }
      }
    }
    await refresh();
    const records: VectorRecord[] = current.map((p) => ({
      id: p.id,
      space: provider.space,
      values: valuesByHash.get(p.hash)!,
      contentHash: p.hash,
      // Identity and bookkeeping only: never the subject, the body or the input.
      metadata: { ref: p.ref as unknown as JsonValue, date: p.date, truncated: p.truncated, indexedAt: clock.now() },
    }));
    // Nothing is written for a run that was stopped, revoked or cleared while it embedded or reused: the gate leaves the store as it was.
    // A message that was found at another place than the one its old vector is keyed by is re-embedded under its CURRENT key, and the old key goes in the
    // same `replace` (one transaction): the vector is never left under both keys (a duplicate hit in search) and never under neither.
    // One conditional change per message (xxi): its id and its stale ids must still hold what the batch observed. A change that finds a newer record
    // writes nothing (the newer record stands) and the message counts as skipped by this batch; the others are written in the same transaction.
    // The changes apply in order in one transaction, so an id an earlier change of this batch writes or removes (identical copies in one folder share
    // an id) is expected to hold what that change leaves, not what was observed before it.
    const leaves = new Map<string, string | null>();
    const expectNow = (id: string) => (leaves.has(id) ? { id, version: leaves.get(id)! } : expected(id));
    const changes = current.map((p, i) => {
      const stale = [...new Set(p.staleIds.filter((old) => old !== p.id))];
      const change = { expect: [expectNow(p.id), ...stale.map(expectNow)], remove: stale, put: [records[i]!] };
      for (const id of stale) leaves.set(id, null);
      leaves.set(p.id, vectorVersion(records[i]!));
      return change;
    });
    const written = await this.#egress(gate, () => vectors.replaceIf(changes), [...refs, ...current.map((p) => p.ref)]);
    const sent = new Set(toEmbed.map((p) => p.hash));
    current.forEach((p, i) => {
      if (written[i] !== "applied") {
        outcome.skipped++;
        return;
      }
      // The first message written of each hash embedded now counts as embedded, every other one as reused (identical copies, a vector found by hash).
      if (sent.delete(p.hash)) outcome.embedded++;
      else outcome.reused++;
    });
    return outcome;
  }

  /**
   * The pending messages that are still inside the approved folders, each at the place it is NOW (E2'). One concurrent resolution per message
   * (`MailIdentityResolver.resolve`: the message's own folder, then, for a message with a Message-ID, one account header lookup; never a folder
   * listing, spec Amendments 2026-12-15), so the window a message can move in is one resolution, not the batch. A message that no longer resolves
   * to exactly one message, or sits outside the scope or the consent's folders, is skipped and counted; one that moved inside them is embedded
   * under its current ref. A resolution that throws fails the message closed (skipped); an abort propagates.
   */
  async #stillInScope<P extends { ref: MailRef; id: string; staleIds: string[] }>(pending: P[], gate: Gate, outcome: BatchOutcome, space: EmbeddingSpace, observeAt: (id: string) => Promise<void>): Promise<P[]> {
    const { signal } = gate;
    const { resolver, logger } = this.#o;
    signal?.throwIfAborted();
    const fresh = gate.future ? this.#readConsent() : undefined;
    const resolved = await Promise.all(
      pending.map(async (p) => {
        try {
          const resolution = await resolver.resolve(p.ref, signal ? { signal } : {});
          // The id of the place the message was found at is observed with its resolution (one local read, concurrent like the resolutions), for the
          // conditional write (xxi).
          if (resolution.status === "resolved" && resolution.moved === true) await observeAt(vectorId(space, resolution.ref));
          return resolution;
        } catch (error) {
          if (signal?.aborted) throw error;
          logger?.info("message skipped by the indexer", { reason: "unresolvable" });
          return undefined;
        }
      }),
    );
    const consent = fresh === undefined ? undefined : await fresh;
    signal?.throwIfAborted();
    const kept: P[] = [];
    pending.forEach((p, i) => {
      const resolution = resolved[i];
      if (resolution === undefined || resolution.status !== "resolved" || !scopeContainsLocation(gate.scope, resolution.ref) || (consent !== undefined && !refInFuture(consent, resolution.ref))) {
        outcome.skipped++;
        return;
      }
      kept.push(resolution.moved === true ? { ...p, ref: resolution.ref, id: vectorId(space, resolution.ref), staleIds: [...p.staleIds, p.id] } : p);
    });
    return kept;
  }

  // ---- scan -------------------------------------------------------------------------------------------------------

  /**
   * Reconciles the stored vectors with the mailbox (AC-EMB-5): a vector whose ref resolves to `missing` is deleted; one that
   * resolves to a moved message is re-keyed to the message's current ref; `ambiguous` (several candidates, or a copy deleted
   * that identity cannot tell from a move, see spec Amendments 2026-12-14) is left as it is and counted. It reads no message text.
   * It reads mail, so it runs under the same gates as a job batch: live actions, the policy's `mail_read`, and the mail
   * permissions, which are checked before every record (a permission withdrawn mid-scan stops it before the next read or
   * deletion). A record whose resolution throws is left as it is and counted `unresolved` (an error is never taken for "missing"), and the scan
   * goes on past it, so one record that always fails never stalls the records after it. Cancellation, a clear, a revocation and a withdrawn
   * mail permission still end the scan.
   */
  async scan(context: { actions: GuardedActions; signal?: AbortSignal }): Promise<ScanReport> {
    refuseWhileClearing(this.#o.latch, "scanning the index");
    return this.#tracked(context.signal, async (signal, generation) => (await this.#scan({ actions: context.actions, signal, generation }, {})).report);
  }

  /**
   * One bounded part of the scan (invariant S4): the scheduled scan's unit of work. It starts after the persisted cursor
   * (`INDEX_SCAN_COLLECTION`), looks at no more than `maxRecords` vectors, in pages of `pageSize`, and stops early once `budgetMs` has passed.
   * The budget is a DEADLINE SIGNAL (a timer at `budgetMs`, combined with the scan's own signal) that every mailbox and extension await of the part
   * ends with, so a lookup that never settles cannot hold the part (and the keep-alive around it) past its budget; the service's clock is checked
   * between records too. When the deadline ends the part, the cursor is written through the last record the part completed, and the next part
   * starts with the record that was cut. A record cut by the deadline while it was the part's FIRST record is completed as `unresolved` instead (its
   * vector kept), so a record whose lookup always hangs cannot stall the scan. After each page it writes the cursor (the last vector id, a key: no mail data) through the scan's
   * egress gate, so a clear (generation), a revocation or a withdrawn mail permission writes nothing; a part that reaches the end of the
   * store writes a cursor with no position, so the next part starts at the beginning (`complete: true`). Same gates and same effects as
   * `scan`: missing vectors are deleted, moved ones re-keyed by one conditional `VectorStore.replaceIf`, so a part interrupted anywhere is safe to repeat.
   */
  async scanChunk(context: { actions: GuardedActions; signal?: AbortSignal; maxRecords?: number; pageSize?: number; budgetMs?: number }): Promise<ScanChunkReport> {
    refuseWhileClearing(this.#o.latch, "scanning the index");
    const maxRecords = context.maxRecords ?? SCAN_CHUNK;
    const pageSize = context.pageSize ?? SCAN_PAGE;
    if (!Number.isInteger(maxRecords) || maxRecords < 1 || !Number.isInteger(pageSize) || pageSize < 1) throw new RangeError("maxRecords and pageSize must be positive integers");
    return this.#tracked(context.signal, async (signal, generation) => {
      const gate = { actions: context.actions, signal, generation };
      const cursor = parseScanCursor(await this.#o.records.get(INDEX_SCAN_COLLECTION, INDEX_SCAN_CURSOR_KEY));
      const budgetMs = context.budgetMs ?? SCAN_TIME_BUDGET_MS;
      const deadline = this.#o.clock.now() + budgetMs;
      const timer = new AbortController();
      const handle = setTimeout(() => timer.abort(new ScanDeadline()), budgetMs);
      try {
        const save = (after: string | undefined) => this.#egress(gate, () => this.#o.records.put(INDEX_SCAN_COLLECTION, INDEX_SCAN_CURSOR_KEY, { at: this.#o.clock.now(), ...(after === undefined ? {} : { after }) }));
        const { report, complete } = await this.#scan(gate, { ...(cursor?.after === undefined ? {} : { after: cursor.after }), maxRecords, pageSize, deadline, until: timer.signal, save });
        return { ...report, complete };
      } finally {
        clearTimeout(handle);
      }
    });
  }

  /**
   * Re-keys a vector to the current ref of its message: the same values and content hash under `vectorId(space, ref)` (the record's own space), carrying
   * the metadata of the place the message is at now, and the old key dropped, as ONE conditional `vectors.replaceIf` (one transaction): a failure or a
   * suspension can never leave the vector under both keys (a duplicate hit in search) or under neither. A vector the destination already has (the moved
   * copy was indexed on its own) is left as it is and the old one is simply dropped.
   *
   * (xxi) The change expects, in its own transaction, that the source is still the record that was read (`from`: space, content hash, metadata with
   * its `indexedAt`) and that the destination is still what this call read (absent, or the record it found). When either changed meanwhile (a job wrote
   * a fresh vector at the destination, or re-embedded the source) the change is a no-op, and the decision is taken once more from fresh reads: a source
   * that changed is left to its newer writer, a destination that appeared keeps its record and only the source is dropped. Returns the id written,
   * or `undefined` when nothing was written. Used by the batch refresh and by the scan.
   */
  async #rekey(gate: Gate, from: VectorRecord, ref: MailRef, consentRefs?: readonly MailRef[]): Promise<string | undefined> {
    const { vectors } = this.#o;
    const to = vectorId(from.space, ref);
    let source = from;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) {
        // The first change conflicted: re-read the source. Gone or changed: a newer writer owns it now, and this re-key has nothing left to do.
        const now = await vectors.get(from.id);
        if (now === null || vectorVersion(now) !== vectorVersion(source)) return undefined;
        source = now;
      }
      const moved: VectorRecord = { ...source, id: to, metadata: { ...source.metadata, ref: ref as unknown as JsonValue } };
      let change: Parameters<VectorStore["replaceIf"]>[0][number];
      if (to === source.id) change = { expect: [{ id: source.id, version: vectorVersion(source) }], put: [moved] };
      else {
        const there = await vectors.get(to);
        change = there === null
          ? { expect: [{ id: source.id, version: vectorVersion(source) }, { id: to, version: null }], remove: [source.id], put: [moved] }
          : { expect: [{ id: source.id, version: vectorVersion(source) }, { id: to, version: vectorVersion(there) }], remove: [source.id] };
      }
      const [outcome] = await this.#egress(gate, () => vectors.replaceIf([change]), consentRefs);
      if (outcome === "applied") return (change.put?.length ?? 0) === 0 ? undefined : to;
    }
    return undefined;
  }

  /**
   * The scan loop. Unbounded (`scan`) without options; with `maxRecords` it stops after that many vectors or at `deadline` and calls
   * `save` with the last finished id after every page (and with `undefined` when it reached the end).
   */
  async #scan(outer: Gate & { signal: AbortSignal }, bound: { after?: string; maxRecords?: number; pageSize?: number; deadline?: number; until?: AbortSignal; save?: (after: string | undefined) => Promise<void> }): Promise<{ report: ScanReport; complete: boolean }> {
    const { actions, signal } = outer;
    const { vectors, resolver, permissions } = this.#o;
    // Every await of the part ends with `wait`: the scan's signal and, for a bounded part, its deadline. The checks still judge `signal` alone.
    const wait = bound.until === undefined ? signal : AbortSignal.any([signal, bound.until]);
    const gate: Gate & { signal: AbortSignal } = wait === signal ? outer : { ...outer, wait };
    // (vi) the extension promises of the scan end with its signal even when they ignore it: `cancelAll` (under the clear latch) waits for the scan.
    const mailPermitted = async () => {
      if (!(await untilAborted(permissions.has([...READ_PERMISSIONS]), wait))) throw new JobFailureError("permission_denied");
    };
    /** Whether `error` is this part's deadline and nothing else ended it (a cancellation, a clear or a revocation still end the scan as errors). */
    const isDeadline = (error: unknown): boolean => bound.until?.aborted === true && !signal.aborted && error === bound.until.reason;
    const report: ScanReport = { checked: 0, deleted: 0, moved: 0, ambiguous: 0, unresolved: 0 };
    if (!actions.isLive()) throw new JobFailureError("revoked");
    if (actions.decide(MAIL_READ) !== "allow") throw new JobFailureError("policy_denied");
    let after: string | undefined = bound.after;
    /** The last record this part finished with (its outcome applied or decided): where the cursor goes when the deadline ends the part. */
    let completed: string | undefined = bound.after;
    let visited = 0;
    // The records this scan wrote itself (a moved message re-keyed under its new id): they are current by construction, and one
    // that sorts after the record it came from would otherwise be visited again and counted as a second message.
    const rekeyed = new Set<string>();
    try {
      await mailPermitted();
      for (;;) {
        signal.throwIfAborted();
        if (bound.maxRecords !== undefined && (visited >= bound.maxRecords || (bound.deadline !== undefined && this.#o.clock.now() >= bound.deadline))) return { report, complete: false };
        const limit = bound.maxRecords === undefined ? 100 : Math.min(bound.pageSize ?? SCAN_PAGE, bound.maxRecords - visited);
        const page = await untilAborted(vectors.list({ ...(after === undefined ? {} : { afterId: after }), limit }), wait);
        if (page.length === 0) {
          await bound.save?.(undefined);
          return { report, complete: true };
        }
        visited += page.length;
        for (const record of page) {
          signal.throwIfAborted();
          bound.until?.throwIfAborted();
          if (!actions.isLive()) throw new JobFailureError("revoked");
          await mailPermitted();
          after = record.id;
          // (xxiv) The scan never deletes a vector for what an aggregate suggests (another space's vectors look superseded once a count says the active index
          // is complete): it acts on one record's own resolution only. Vectors of other spaces go on the user's action ("Remove old index", Clear index, Clear all).
          const ref = record.metadata.ref as unknown as MailRef | undefined;
          if (rekeyed.has(record.id) || !ref || typeof ref !== "object") {
            completed = record.id;
            continue;
          }
          report.checked++;
          let resolution: Awaited<ReturnType<typeof resolver.resolve>>;
          try {
            // (xxiv) A ref issued with `copies: 0` (its probe did not see the message) resolves `ambiguous` and is left so: the scan never re-establishes an
            // identity from inferred evidence. "Exactly one identical message now" cannot tell a changed numeric id from "this copy was deleted and an
            // identical copy elsewhere survives" (AC-MAIL-2 row 7). A rebuild of the job issues such a ref again from a new observation.
            resolution = await untilAborted(resolver.resolve(ref, { signal: wait }), wait);
          } catch (error) {
            // What ends the whole scan still ends it: cancellation (a clear moves the generation and aborts), the latch, a revocation, a withdrawn
            // mail permission. Any other failure belongs to this record: its vector is kept, and the cursor moves past it.
            signal.throwIfAborted();
            if (isDeadline(error)) {
              // Cut by the deadline: the next part starts with this record, unless it was this part's first (then it is completed as `unresolved`, so a
              // lookup that always hangs cannot keep the scan on it).
              if (completed === bound.after) {
                report.unresolved++;
                completed = record.id;
                this.#o.logger?.warn("index scan: a stored ref was not resolved within the scan's budget; its vector is kept", {});
              } else report.checked--;
              throw error;
            }
            if (error instanceof JobFailureError || error instanceof ClearInProgressError) throw error;
            refuseWhileClearing(this.#o.latch, "scanning the index");
            if (!actions.isLive()) throw new JobFailureError("revoked");
            await mailPermitted();
            report.unresolved++;
            completed = record.id;
            this.#o.logger?.warn("index scan: a stored ref could not be resolved; its vector is kept", { errorName: error instanceof Error ? error.name : "error" });
            continue;
          }
          // The resolution took time: every mutation below goes through the gate again (permission, signal, liveness, generation).
          if (resolution.status === "missing") {
            // (xxi) Conditional: a record rewritten since the page was read (a job indexed the message again) is newer than this verdict and stays.
            const [outcome] = await this.#egress(gate, () => vectors.replaceIf([{ expect: [{ id: record.id, version: vectorVersion(record) }], remove: [record.id] }]));
            if (outcome === "applied") report.deleted++;
          } else if (resolution.status === "ambiguous") {
            report.ambiguous++;
          } else if (resolution.moved) {
            const written = await this.#rekey(gate, record, resolution.ref);
            if (written !== undefined) rekeyed.add(written);
            report.moved++;
          }
          completed = record.id;
        }
        await bound.save?.(after);
      }
    } catch (error) {
      if (!isDeadline(error)) throw error;
      // The deadline ended this part: the cursor goes through the last completed record (a re-key or delete cut midway is repeated by the next part,
      // which is safe: every vector change is one conditional `replaceIf`).
      await bound.save?.(completed);
      return { report, complete: false };
    }
  }

  /**
   * How many stored vectors belong to a space other than the active one (all of them when no embedding is configured): the settings' "vectors of a previous model".
   * A vector is of the active space when `fitsJobSpace` says so: the provider, model and revision of the configuration, and its dimensions when they are known.
   * With the dimensions unknown (a configured model whose discovered dimension is not cached) every vector of that provider, model and revision is the active
   * index, whatever its length: it is never counted, nor removed, as old.
   */
  async otherSpaceVectors(): Promise<number> {
    return this.#otherSpaceVectors(await this.#o.plannedSpace().catch(() => undefined));
  }

  async #otherSpaceVectors(planned: JobSpace | undefined, signal?: AbortSignal): Promise<number> {
    const all = await this.#o.vectors.count();
    if (planned === undefined) return all;
    if (planned.dimensions !== undefined) return all - (await this.#o.vectors.count({ providerId: planned.providerId, modelId: planned.modelId, dimensions: planned.dimensions, ...(planned.revision === undefined ? {} : { revision: planned.revision }) }));
    let other = 0;
    for (let after: string | undefined; ; ) {
      signal?.throwIfAborted();
      const page = await untilAborted(this.#o.vectors.list({ ...(after === undefined ? {} : { afterId: after }), limit: 500 }), signal);
      if (page.length === 0) return other;
      after = page[page.length - 1]!.id;
      other += page.filter((r) => !fitsJobSpace(r.space, planned)).length;
    }
  }

  /**
   * What the settings' indexing section shows of the old index, read together from ONE planned space: how many vectors are of another space, and the key of the
   * space counted as active (`active`, `activeSpaceKey`: with its effective dimensions), which "Remove old index" carries so it never removes what is the active
   * index by now. Nothing removes these vectors by itself (xxiv): only "Remove old index", Clear index or Clear all does.
   */
  async indexStats(): Promise<{ otherSpaceVectors: number; active: string }> {
    const planned = await this.#o.plannedSpace().catch(() => undefined);
    const otherSpaceVectors = await this.#otherSpaceVectors(planned);
    return { otherSpaceVectors, active: activeSpaceKey(planned) };
  }

  /**
   * "Remove old index" (settings): deletes every vector of a space other than the active one, on the user's click (the only path besides Clear index and Clear
   * all that deletes them: xxiv). It reads no mail and sends nothing. Refused while a clear holds the latch; a clear that starts meanwhile aborts it (`cancelAll`), and every delete is conditional
   * on the record as read and checked against the clear generation right before it. Returns how many vectors were deleted.
   */
  async removeOtherSpaces(expectedActive: string): Promise<number> {
    refuseWhileClearing(this.#o.latch, "removing the old index");
    return this.#tracked(undefined, async (signal, generation) => {
      const plannedNow = () =>
        untilAborted(this.#o.plannedSpace(), signal).catch((error: unknown) => {
          signal.throwIfAborted();
          if (error instanceof ModelNotConfiguredError) return undefined;
          throw error;
        });
      const planned = await plannedNow();
      // (xx, xxiii) Bound to the active space the page displayed the old index against, with its effective dimensions: another active space now (a model switched
      // in another tab, or a dimension cache that learned or changed the length since the page counted) removes nothing.
      if (expectedActive !== activeSpaceKey(planned)) throw new OldIndexStaleError();
      /** Kept: every vector of the active space (`fitsJobSpace`: with unknown dimensions, every length of its provider, model and revision). */
      const kept = (space: EmbeddingSpace): boolean => planned !== undefined && fitsJobSpace(space, planned);
      let after: string | undefined;
      let removed = 0;
      for (;;) {
        const page = await untilAborted(this.#o.vectors.list({ ...(after === undefined ? {} : { afterId: after }), limit: 100 }), signal);
        if (page.length === 0) return removed;
        after = page[page.length - 1]!.id;
        const old = page.filter((r) => !kept(r.space));
        if (old.length === 0) continue;
        // (vii) Re-decided per page: a model (or dimension) switched while this runs makes the vectors it counted as old the active index,
        // so it stops with what it removed so far (the answer says how many; nothing of the new active space is touched).
        if (activeSpaceKey(await plannedNow()) !== activeSpaceKey(planned)) return removed;
        signal.throwIfAborted();
        refuseWhileClearing(this.#o.latch, "removing the old index");
        if (generation !== this.#generation) throw new JobFailureError("cleared");
        const outcomes = await this.#o.vectors.replaceIf(old.map((r) => ({ expect: [{ id: r.id, version: vectorVersion(r) }], remove: [r.id] })));
        removed += outcomes.filter((o) => o === "applied").length;
      }
    });
  }
}
