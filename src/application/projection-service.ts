import type { Clock, JsonValue, Logger, MailIdentityResolver, MailRef, PermissionGate, RecordStore } from "../domain";
import { DEFAULT_RESULT_TAG_KEY, isExtensionTagKey, untilAborted } from "../domain";
import type { ClearGate } from "./clear-latch";
import type { DeniedReason, GuardedActions } from "./guarded-actions";

// The projection service (spec "Native results", AC-TAG-*): tags the messages a feature selected with one
// extension-owned tag, so Thunderbird's own tag folder shows them, and removes exactly those tags again.
//
// Order is the whole point (architecture.md, Order-Sensitive Composition 2): the LEDGER of the messages about to be
// tagged is persisted before the first tag is applied, so a crash at any later point leaves a ledger that names every
// message that may carry the tag; cleanup removes the tag from exactly those and from nothing else, and a new
// projection always cleans the previous run first.
//
// All mail effects go through the `GuardedActions` the caller passes (it is the dispatch's authority, revoked when the
// dispatch ends): this service holds no raw port. Tag calls are all-or-nothing on identity (one vanished message denies
// the whole call), so cleanup works in chunks and falls back to one message at a time when a chunk is denied, and a
// projection reconciles its matches first and tags the ones that are still there.

/** Everything projection needs: reading mail, defining the tag, writing it, showing the tag folder (Permission table, docs/compatibility.md). */
export const TAG_PERMISSIONS: readonly string[] = Object.freeze(["accountsRead", "messagesRead", "messagesUpdate", "messagesTags", "messagesTagsList"]);

export const PROJECTION_COLLECTION = "projection";
export const LEDGER_KEY = "ledger";
const TAG_SYNC_ACK_KEY = "tag-sync-ack";

/**
 * The most messages per `removeTag` call during cleanup (one policy decision and one reconcile pass each). Cleanup does not start at this size: see
 * `cleanupChunks`.
 */
export const CLEANUP_CHUNK = 50;
/** How often a projection re-reconciles and retries when a message vanishes between its check and the tag call. */
const PROJECT_ATTEMPTS = 3;

/** The persisted ledger: what a projection is about to tag, or has tagged. */
interface LedgerRecord {
  runId: string;
  tagKey: string;
  phase: "applying" | "applied";
  startedAt: number;
  refs: MailRef[];
}

export interface CleanupReport {
  /** Messages the tag was removed from (or that no longer carried it). */
  removed: number;
  /** Ledger messages that no longer exist: nothing to clean, dropped from the ledger. */
  missing: number;
  /** Ledger messages whose identity is now unclear (several candidates): kept in the ledger, not touched. */
  ambiguous: number;
  /** Messages the removal failed for (revoked authority, an API error): kept in the ledger for the next cleanup. */
  failed: number;
  /** Ledger entries left after this cleanup. */
  remaining: number;
  /** The mail permissions are not granted, so nothing could be removed; the ledger is untouched. */
  permissionDenied?: boolean;
  /** The signal fired: cleanup stopped between calls and the entries not yet processed stay in the ledger (counted in `remaining`). */
  cancelled?: boolean;
}

export type ProjectOutcome =
  | { status: "projected"; tagKey: string; tagged: number; missing: number; ambiguous: number; cleanup: CleanupReport; shown: boolean; message: string }
  | { status: "declined"; message: string }
  | { status: "denied"; reason: DeniedReason; message: string }
  | { status: "notice_required"; message: string }
  | { status: "permission_denied"; message: string }
  | { status: "failed"; message: string }
  /** Another `project()` of this service is still running: nothing was done. */
  | { status: "busy"; message: string };

interface ProjectRequest {
  /** The matching messages. */
  refs: MailRef[];
  /** An extension-owned key (`isExtensionTagKey`); defaults to `DEFAULT_RESULT_TAG_KEY`. */
  tagKey?: string;
  signal?: AbortSignal;
}

/**
 * The seam `projection-service` (architecture.md): what the filter, the classifier and "clear all local data" use. Every
 * method that touches mail takes the caller's `GuardedActions`, because authority is bound at dispatch and never fetched.
 */
export interface ProjectionService {
  /** Whether the tag permissions (`TAG_PERMISSIONS`) are granted now. */
  isEnabled(): Promise<boolean>;
  /**
   * Requests `TAG_PERMISSIONS`. Call it first in a click handler: the request is the first thing this method does, before
   * any `await`, so the user gesture is still live (AC-PERM-3). A denial leaves projection disabled.
   */
  enable(): Promise<{ enabled: boolean; message: string }>;
  /** Whether the user has acknowledged the IMAP tag-sync notice (persisted, AC-TAG-2). */
  tagSyncAcknowledged(): Promise<boolean>;
  acknowledgeTagSync(): Promise<void>;
  /** The messages the current ledger names (empty when there is none). */
  ledger(): Promise<MailRef[]>;
  /**
   * Removes the ledger's tag from exactly the ledger's messages and deletes what is done from the ledger. With a `signal`,
   * every removal call carries it and cleanup stops between calls once it fires: what is left stays in the ledger. A signal that fires before the
   * ledger was read (or had fired already) rejects with its reason: nothing was read, removed or written.
   */
  cleanup(actions: GuardedActions, options?: { signal?: AbortSignal }): Promise<CleanupReport>;
  /**
   * Cleans up the previous run, persists the new ledger, tags the matches (one confirmation), shows the tag folder.
   * A request whose `signal` has fired makes no mailbox mutation at all and leaves the previous ledger as it was.
   * While one projection is running a second call is refused (`busy`) and does nothing: it is never queued, because a queued
   * run would clean up the projection the user has just approved.
   */
  project(actions: GuardedActions, request: ProjectRequest): Promise<ProjectOutcome>;
}

interface ProjectionServiceDeps {
  records: RecordStore;
  resolver: MailIdentityResolver;
  isAccountActive?: (accountId: string) => Promise<boolean>;
  permissions: PermissionGate;
  clock: Clock;
  logger?: Logger;
  /**
   * Invariant E4 for tagging: while "Clear all local data" holds it, a projection that was asked for earlier but has not started does not start (it would write a
   * ledger and tags into stores the clear is emptying). A run that is already tagging finishes, and the clear's cleanup, queued behind it, removes what it tagged;
   * once any clear began after a run was requested, the run writes the ledger no more (`#observeClears`), so a clear that left the tags keeps it deleted.
   */
  latch?: ClearGate;
}

const DENIED_MESSAGE = "The tag permissions were not granted, so tagging stays off.";
const GRANTED_MESSAGE = "Tag projection is enabled.";
const CLEARING_OUTCOME: ProjectOutcome = { status: "failed", message: "Local data is being cleared, so nothing was tagged. Try again when it is done." };

const json = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;

const refKey = (r: MailRef): string => JSON.stringify([r.accountId, r.messageId ?? null, r.fingerprint, r.folderPath]);

/**
 * `items` in removal chunks of 1, 2, 4, ... up to `max`. A removal reconciles every message it names before it touches any, and a deadline that fires
 * meanwhile cancels the whole call, so a first chunk of `max` messages on a slow mailbox can outlast the deadline and leave every attempt without
 * progress. Starting at one message and doubling guarantees that an attempt that can reconcile one message keeps it, and that the chunk a deadline
 * cuts off is never larger than everything finished before it (plus one), while a fast mailbox still reaches full chunks after a few calls.
 */
export function cleanupChunks<T>(items: readonly T[], max: number): T[][] {
  const out: T[][] = [];
  for (let i = 0, size = 1; i < items.length; i += size, size = Math.min(size * 2, max)) out.push(items.slice(i, i + size));
  return out;
}

/** The mail permissions are missing (the API namespace is absent): see `MailApiUnavailableError`. Recognised by name so the application imports no adapter. */
const isApiUnavailable = (error: unknown): boolean => error instanceof Error && error.name === "MailApiUnavailableError";

export class ProjectionServiceImpl implements ProjectionService {
  readonly #deps: ProjectionServiceDeps;
  /** One projection or cleanup at a time: a second cleanup waits (a second projection is refused, see `project`), so two runs never interleave their ledger writes. */
  #tail: Promise<unknown> = Promise.resolve();
  #runs = 0;
  #projecting = false;

  constructor(deps: ProjectionServiceDeps) {
    this.#deps = deps;
  }

  async isEnabled(): Promise<boolean> {
    return this.#deps.permissions.has([...TAG_PERMISSIONS]);
  }

  enable(): Promise<{ enabled: boolean; message: string }> {
    // `request` is called synchronously, before anything is awaited: it must run inside the click's user gesture.
    let asked: Promise<boolean>;
    try {
      asked = this.#deps.permissions.request([...TAG_PERMISSIONS]);
    } catch {
      // The gate threw synchronously (`browser.permissions` is unavailable): the same as a denial, and nothing escapes the click handler.
      return Promise.resolve({ enabled: false, message: DENIED_MESSAGE });
    }
    return asked.then(
      (granted) => ({ enabled: granted === true, message: granted === true ? GRANTED_MESSAGE : DENIED_MESSAGE }),
      () => ({ enabled: false, message: DENIED_MESSAGE }),
    );
  }

  async tagSyncAcknowledged(): Promise<boolean> {
    return (await this.#deps.records.get(PROJECTION_COLLECTION, TAG_SYNC_ACK_KEY)) !== undefined;
  }

  async acknowledgeTagSync(): Promise<void> {
    await this.#deps.records.put(PROJECTION_COLLECTION, TAG_SYNC_ACK_KEY, { acknowledgedAt: this.#deps.clock.now() });
  }

  async ledger(): Promise<MailRef[]> {
    return (await this.#readLedger())?.refs ?? [];
  }

  cleanup(actions: GuardedActions, options: { signal?: AbortSignal } = {}): Promise<CleanupReport> {
    // Observed here, at the request, not when the queued job starts: a clear that runs while this cleanup waits in the queue counts.
    const cleared = this.#observeClears();
    return this.#serial(() => this.#cleanup(actions, options.signal, cleared));
  }

  project(actions: GuardedActions, request: ProjectRequest): Promise<ProjectOutcome> {
    if (this.#deps.latch?.held()) return Promise.resolve(CLEARING_OUTCOME);
    if (this.#projecting) return Promise.resolve({ status: "busy", message: "A projection is already running." });
    this.#projecting = true;
    const clear = this.#deps.latch?.allSignal?.();
    const scoped = clear ? { ...request, signal: request.signal ? AbortSignal.any([request.signal, clear]) : clear } : request;
    // Every ledger write of this run (its cleanup's included) is skipped once a clear started since this request, the wait in the queue included.
    const cleared = this.#observeClears();
    return this.#serial(() => this.#project(actions, scoped, cleared)).finally(() => {
      this.#projecting = false;
    });
  }

  #serial<T>(job: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(job, job);
    this.#tail = run.catch(() => undefined);
    return run;
  }

  /**
   * Post-clear write suppression for the ledger: called synchronously at the request, before any await (the wait in `#serial`'s queue included), it
   * answers whether any clear started since. A run that read the ledger (or decided what to tag) before a Clear all deleted it must not write it back afterwards. It compares generations only,
   * never `held()`: a Clear all's own cleanup runs under its hold, which is already counted. A skipped write leaves the ledger as the clear left it (deleted),
   * or, after a "Clear index" (which keeps the ledger), the earlier record, a superset of what is tagged, which the next cleanup handles.
   */
  #observeClears(): () => boolean {
    const gate = this.#deps.latch;
    const since = gate?.generation?.();
    return () => since !== undefined && gate?.generation?.() !== since;
  }

  async #readLedger(): Promise<LedgerRecord | undefined> {
    return (await this.#deps.records.get(PROJECTION_COLLECTION, LEDGER_KEY)) as unknown as LedgerRecord | undefined;
  }

  async #writeLedger(record: LedgerRecord | undefined): Promise<void> {
    if (record === undefined || record.refs.length === 0) await this.#deps.records.delete(PROJECTION_COLLECTION, LEDGER_KEY);
    else await this.#deps.records.put(PROJECTION_COLLECTION, LEDGER_KEY, json(record));
  }

  /**
   * Writes the ledger a run leaves behind when the run's own outcome is already decided (declined, nothing left to tag, tagging applied). A failure of this write
   * changes none of those outcomes and is not allowed to replace them: the ledger on disk is then a SUPERSET of what is tagged (it still names this run's messages),
   * which is the safe direction: the next cleanup removes the tag from every message it names and a message without the tag is a no-op.
   */
  async #settleLedger(record: LedgerRecord | undefined, cleared: () => boolean): Promise<void> {
    if (cleared()) return;
    try {
      await this.#writeLedger(record);
    } catch (error) {
      this.#deps.logger?.warn("the projection ledger could not be settled; it still names every message of the run, and the next cleanup handles them", { errorName: error instanceof Error ? error.name : "error" });
    }
  }

  /**
   * The cleanup itself runs inside `#serial`, so a read-only wait of it that never settles (the ledger read, the permission check) would hold every later
   * projection and cleanup behind it until a restart. Both are raced with `signal`, so a cleanup the signal cuts off there settles and releases the
   * queue, having written nothing: cut off in the permission check it reports `cancelled` with the whole ledger remaining; cut off before the ledger
   * was read (a signal that had fired when the queued cleanup started, too) it rejects with the signal's reason, since nothing is known of what is
   * left. The late answer of the abandoned call is dropped; no write follows it.
   */
  async #cleanup(actions: GuardedActions, signal: AbortSignal | undefined, cleared: () => boolean): Promise<CleanupReport> {
    const log = this.#deps.logger;
    const ledger = await untilAborted(this.#readLedger(), signal);
    const report: CleanupReport = { removed: 0, missing: 0, ambiguous: 0, failed: 0, remaining: 0 };
    if (ledger === undefined) return report;
    let enabled: boolean;
    try {
      enabled = await untilAborted(this.isEnabled().catch(() => false), signal);
    } catch (error) {
      // Cut off in the permission check: nothing was tried, the whole ledger stays.
      if (signal?.aborted) return { ...report, remaining: ledger.refs.length, cancelled: true };
      throw error;
    }
    if (!enabled) {
      log?.warn("cleanup skipped: tag permissions are not granted", { ledgerSize: ledger.refs.length });
      return { ...report, remaining: ledger.refs.length, permissionDenied: true };
    }
    const kept: MailRef[] = [];
    let pending = [...ledger.refs];
    /**
     * Persists what is still to do: the entries not yet processed plus the ones kept. Not once a later clear has begun (`cleared`, observed before this
     * run's first await): a removal or a permission check that returns after it would otherwise write the ledger back over a Clear all that deleted it.
     */
    const checkpoint = async (): Promise<void> => {
      if (!cleared()) await this.#writeLedger({ ...ledger, refs: [...kept, ...pending] });
    };

    const callOptions = signal ? { signal } : undefined;
    const removeOne = async (ref: MailRef): Promise<void> => {
      if (signal?.aborted) {
        // Cancelled part-way through a chunk: this entry was not tried, so it stays in the ledger.
        report.cancelled = true;
        kept.push(ref);
        return;
      }
      try {
        const r = await actions.mail.removeTag([ref], ledger.tagKey, callOptions);
        if (r.status === "ok") {
          report.removed++;
        } else if (r.reason === "cancelled") {
          report.cancelled = true;
          kept.push(ref);
        } else if (r.reason === "missing") {
          report.missing++; // gone: nothing to clean
        } else {
          if (r.reason === "ambiguous") report.ambiguous++;
          else report.failed++;
          kept.push(ref);
        }
      } catch (error) {
        if (isApiUnavailable(error)) report.permissionDenied = true;
        report.failed++;
        kept.push(ref);
      }
    };

    for (const chunk of cleanupChunks(ledger.refs, CLEANUP_CHUNK)) {
      // Cancellation is checked between chunks, never inside one removal call: what is not processed stays in the ledger.
      if (signal?.aborted) {
        report.cancelled = true;
        break;
      }
      pending = pending.slice(chunk.length);
      try {
        const r = await actions.mail.removeTag(chunk, ledger.tagKey, callOptions);
        if (r.status === "ok") {
          report.removed += chunk.length;
        } else if (r.reason === "cancelled") {
          report.cancelled = true; // the guard refused to start: nothing was done, keep them
          kept.push(...chunk);
        } else if (r.reason === "missing" || r.reason === "ambiguous") {
          // The call is all-or-nothing on identity: find the messages that are fine one at a time.
          for (const ref of chunk) await removeOne(ref);
        } else {
          report.failed += chunk.length; // revoked or denied by policy: keep them for the next cleanup
          kept.push(...chunk);
        }
      } catch (error) {
        if (isApiUnavailable(error)) report.permissionDenied = true;
        // An API error part-way through a chunk: the earlier messages may be done, so try each one on its own.
        for (const ref of chunk) await removeOne(ref);
      }
      await checkpoint();
    }
    report.remaining = kept.length + pending.length;
    await checkpoint();
    log?.info("projection cleanup", { removed: report.removed, missing: report.missing, ambiguous: report.ambiguous, failed: report.failed, remaining: report.remaining, cancelled: report.cancelled === true });
    return report;
  }

  async #project(actions: GuardedActions, request: ProjectRequest, cleared: () => boolean): Promise<ProjectOutcome> {
    const { resolver, clock, logger } = this.#deps;
    // It waited in the queue (behind a cleanup or another run): the latch may have been taken meanwhile.
    if (this.#deps.latch?.held()) return CLEARING_OUTCOME;
    const tagKey = request.tagKey ?? DEFAULT_RESULT_TAG_KEY;
    if (!isExtensionTagKey(tagKey)) return { status: "failed", message: "The result tag must be one of the extension's own tags (tbas_...), so that cleanup can remove it again." };
    if (!(await this.isEnabled().catch(() => false))) return { status: "permission_denied", message: DENIED_MESSAGE };
    if (!(await this.tagSyncAcknowledged())) return { status: "notice_required", message: "Acknowledge the IMAP tag-sync notice before the first projection." };

    // A cancelled projection makes no mailbox mutation at all, cleanup of the previous run included: the previous ledger stays as it is.
    const cancelledOutcome = (): ProjectOutcome => ({ status: "denied", reason: "cancelled", message: "Cancelled; no message was changed." });
    if (request.signal?.aborted) return cancelledOutcome();

    // AC-TAG-4: the previous run goes first. What it could not clean (ambiguous, failed) stays in the ledger and is carried over.
    let cleanup: CleanupReport;
    try {
      cleanup = await this.#cleanup(actions, request.signal, cleared);
    } catch (error) {
      // Cut off by the signal before it read the ledger or the permissions: nothing was removed.
      if (request.signal?.aborted) return cancelledOutcome();
      throw error;
    }
    if (cleanup.permissionDenied) return { status: "permission_denied", message: DENIED_MESSAGE };
    // Cancelled during cleanup: it stopped between calls and kept what was left in the ledger; nothing new is tagged.
    if (cleanup.cancelled === true || request.signal?.aborted) {
      // "Nothing changed" is only true when cleanup removed nothing: earlier chunks may already be untagged.
      if (cleanup.removed === 0) return cancelledOutcome();
      return { status: "denied", reason: "cancelled", message: `Cancelled; ${cleanup.removed} earlier ${cleanup.removed === 1 ? "tag was" : "tags were"} removed, ${cleanup.remaining} remain.` };
    }
    const left = await this.#readLedger();
    const carried = left?.refs ?? [];
    if (left !== undefined && left.tagKey !== tagKey) return { status: "failed", message: "A previous run's result tag could not be fully removed; clean it up before tagging with another tag." };

    // Reconcile the matches ourselves: a tag call is all-or-nothing on identity, so a message that vanished since the
    // filter ran must not deny the whole projection (and cost the user a confirmation for nothing).
    let missing = 0;
    let ambiguous = 0;
    // Counts accumulate over every reconcile pass (the first one over the filter's matches, the later ones over the survivors),
    // so a message lost before tagging and one that vanished while the user decided are both reported.
    const reconcile = async (refs: MailRef[]): Promise<MailRef[]> => {
      const out: MailRef[] = [];
      const seen = new Set<string>();
      for (const ref of refs) {
        if (request.signal?.aborted) break;
        let r: Awaited<ReturnType<typeof resolver.resolve>>;
        try {
          r = await untilAborted(resolver.resolve(structuredClone(ref), request.signal ? { signal: request.signal } : undefined), request.signal);
        } catch (error) {
          if (request.signal?.aborted) break;
          throw error;
        }
        if (request.signal?.aborted) break;
        if (r.status === "missing") missing++;
        else if (r.status === "ambiguous") ambiguous++;
        else if (!seen.has(refKey(r.ref))) {
          seen.add(refKey(r.ref));
          out.push(r.ref);
        }
      }
      return out;
    };
    const nothing = (): ProjectOutcome => ({ status: "projected", tagKey, tagged: 0, missing, ambiguous, cleanup, shown: false, message: "No message to tag." });
    let targets = await reconcile(request.refs);
    if (request.signal?.aborted) return cancelledOutcome();
    if (targets.length === 0) return nothing();

    // AC-TAG-3: the ledger is durable BEFORE the first tag is applied.
    const runId = `run-${clock.now()}-${++this.#runs}`;
    const startedAt = clock.now();
    const persist = async (phase: LedgerRecord["phase"]) => {
      if (!cleared()) await this.#writeLedger({ runId, tagKey, phase, startedAt, refs: [...carried, ...targets] });
    };
    // No tag without its ledger: a clear that started since this run began may have deleted the ledger it read, so nothing is tagged.
    if (cleared()) return CLEARING_OUTCOME;
    await persist("applying");

    let applied = false;
    try {
      for (let attempt = 1; !applied; attempt++) {
        const result = await actions.mail.addTag(targets, tagKey, request.signal ? { signal: request.signal } : undefined);
        if (result.status === "ok") {
          applied = true;
        } else if ((result.reason === "missing" || result.reason === "ambiguous") && result.stage !== "post_confirm" && attempt < PROJECT_ATTEMPTS) {
          // A message vanished between the check and the call, BEFORE the user was asked; nothing was shown or applied.
          // Re-check and go again. A denial AFTER the approval (`post_confirm`) is never retried: that would prompt a
          // second time for one user action (AC-POL-2). It falls through to the report below: nothing is tagged, the user
          // is told a message changed while they decided, and running the filter again gives a fresh set.
          targets = await reconcile(targets);
          if (request.signal?.aborted) {
            await this.#settleLedger(left, cleared);
            return cancelledOutcome();
          }
          if (targets.length === 0) {
            await this.#settleLedger(left, cleared);
            return nothing();
          }
          await persist("applying");
        } else {
          // Declined, cancelled, denied by policy or revoked: nothing was applied; this run leaves the ledger again.
          await this.#settleLedger(left, cleared);
          return result.reason === "declined"
            ? { status: "declined", message: "Tagging was declined; no message was tagged." }
            : result.stage === "post_confirm"
              ? { status: "denied", reason: result.reason, message: "A message changed while you were deciding, so nothing was tagged. Run the filter again to get a fresh set." }
              : { status: "denied", reason: result.reason, message: result.message ?? `Tagging was not allowed (${result.reason}); no message was tagged.` };
        }
      }
    } catch (error) {
      // The ledger stays: part of the batch may be tagged, and the next cleanup removes exactly those.
      const noPermission = isApiUnavailable(error);
      logger?.warn("projection failed part-way; the ledger is kept for cleanup", { ledgerSize: carried.length + targets.length, permission: noPermission });
      return noPermission ? { status: "permission_denied", message: DENIED_MESSAGE } : { status: "failed", message: "Tagging failed part-way; use cleanup to remove the result tag again." };
    }
    // The phase is a marker only (nothing reads it): the tags ARE applied, so a ledger write that fails here must not turn the outcome into an error.
    await persist("applied").catch((error: unknown) => logger?.warn("the projection ledger could not be marked applied; it still names every tagged message", { errorName: error instanceof Error ? error.name : "error" }));

    // AC-TAG-5: show the native tag folder. A failure here does not undo the tagging.
    let shown = false;
    try {
      const accounts = new Set([...carried, ...targets].map(ref => ref.accountId));
      const active = this.#deps.isAccountActive;
      if (!active || (await Promise.all([...accounts].map(id => active(id)))).every(Boolean)) {
        shown = (await actions.mail.showTagFolder(tagKey, request.signal ? { signal: request.signal } : undefined)).status === "ok";
      }
    } catch (error) {
      logger?.warn("showing the tag folder failed", { error });
    }
    logger?.info("projection applied", { tagged: targets.length, missing, ambiguous, shown });
    return {
      status: "projected",
      tagKey,
      tagged: targets.length,
      missing,
      ambiguous,
      cleanup,
      shown,
      message: shown ? `Tagged ${targets.length} message(s) and opened the tag folder.` : `Tagged ${targets.length} message(s); the tag folder could not be opened.`,
    };
  }
}
