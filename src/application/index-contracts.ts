import { spaceKey, type Clock, type EmbeddingProvider, type EmbeddingSpace, type JobRecord, type JsonValue, type Logger, type MailAccess, type MailFolderRef, type MailIdentityResolver, type MailRef, type MailScope, type PermissionGate, type RecordStore, type VectorStore } from "../domain";
import { type ClearGate, type ClearReason } from "./clear-latch";
import { truncateEmbeddingInput } from "./embedding-input";
import { type GuardedActions } from "./guarded-actions";
import { type ModelCapacity } from "./model-capacity";
import { type JobRunner, type JobView } from "./job-runner";
import { INDEX_EMBED, MAIL_READ, MAIL_SEARCH } from "./policy";
import { type FutureIndexing } from "./onboarding-store";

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

const nonEmptyStrings = (candidate: unknown): candidate is string[] => Array.isArray(candidate) && candidate.every((s) => typeof s === "string" && s !== "");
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
  for (const [name, candidate] of Object.entries(value)) {
    if (candidate === undefined) continue;
    switch (name) {
      case "accountIds":
      case "folderPaths":
        if (!nonEmptyStrings(candidate)) return bad(`scope.${name} must be a list of non-empty strings.`);
        scope[name] = [...candidate];
        break;
      case "folders": {
        const folders = Array.isArray(candidate) ? candidate.map(parseFolderRef) : undefined;
        if (folders === undefined || folders.some((f) => f === undefined)) return bad("scope.folders must be a list of {accountId, path} pairs.");
        scope.folders = folders as MailFolderRef[];
        break;
      }
      case "refs": {
        const refs = Array.isArray(candidate) ? candidate.map(parseRef) : undefined;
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
export const isFutureJob = (job: JobRecord): boolean => {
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
  return truncateEmbeddingInput(full, maxInputChars);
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
  /** Aborted when an account the scope names is switched off; undefined for a scope that names none (each read and embed checks its own account). */
  accountSignal?: (scope: MailScope) => AbortSignal | undefined;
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
export interface Gate {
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

export const asParams = (value: JsonValue): IndexJobParams => value as unknown as IndexJobParams;

/** The accounts an index scope names (its account ids, folders and refs); none for a scope of folder paths only, which spans every active account. */
export const scopeAccountIds = (scope: IndexJobParams["scope"]): string[] => [...new Set([...(scope.accountIds ?? []), ...(scope.folders ?? []).map(folder => folder.accountId), ...(scope.refs ?? []).map(ref => ref.accountId)])];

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
