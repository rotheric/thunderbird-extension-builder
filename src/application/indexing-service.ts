import { ModelError, ModelNotConfiguredError, type JobCounts, type JobHold, type JobRecord, type JsonValue, type MailRef } from "../domain";
import { ClearInProgressError, refuseWhileClearing } from "./clear-latch";
import { DestinationChangedError, consentKey } from "./consent";
import { summarizeDestination } from "./destination-text";
import { sha256Hex } from "./content-hash";
import { type GuardedActions } from "./guarded-actions";
import { JobFailureError, type JobBatchContext, type JobBatchResult, type JobHandler, type JobRunner, type JobSummary, type JobView } from "./job-runner";
import { READ_PERMISSIONS } from "./permission-requests";
import {
  INDEX_JOB_KIND,
  INDEX_WORKFLOW_ACTIONS,
  INDEX_BATCH_SIZE,
  MAX_INDEX_LIMIT,
  INDEX_SELECTION_COLLECTION,
  type JobSpace,
  fitsJobSpace,
  jobIdentity,
  parseIndexScope,
  type IndexJobParams,
  isFutureJob,
  NEW_MAIL_DONE_KEPT,
  NEW_MAIL_DONE_MIN_AGE_MS,
  type FutureOrigin,
  type StartMode,
  type StartOutcome,
  type BatchOutcome,
  type ScanReport,
  type ScanChunkReport,
  type IndexingServiceOptions,
  type Gate,
  asParams,
  scopeAccountIds,
} from "./index-contracts";
import { IndexRuntime } from "./index-runtime";
import { firstIndexAtOrAfter, resumeIndex, type Checkpoint, IndexSelection } from "./index-selection";
import { IndexBatch } from "./index-batch";
import { IndexMaintenance } from "./index-maintenance";
import { IndexScanner } from "./index-scanner";

export {
  INDEX_JOB_KIND,
  INDEX_WORKFLOW_ID,
  INDEX_WORKFLOW_ACTIONS,
  INDEX_BATCH_SIZE,
  MAX_INDEX_LIMIT,
  INDEX_SELECTION_COLLECTION,
  canonicalScope,
  type JobSpace,
  jobSpaceKey,
  activeSpaceKey,
  OldIndexStaleError,
  fitsJobSpace,
  jobIdentity,
  type ScopeParse,
  parseIndexScope,
  type IndexJobParams,
  NEW_MAIL_DONE_KEPT,
  NEW_MAIL_DONE_MIN_AGE_MS,
  type FutureConsent,
  type FutureOrigin,
  embeddingInput,
  messageKey,
  vectorId,
  type StartMode,
  type StartOutcome,
  type BatchOutcome,
  type ScanReport,
  type ScanChunkReport,
  INDEX_SCAN_COLLECTION,
  INDEX_SCAN_CURSOR_KEY,
  type ScanCursor,
  SCAN_CHUNK,
  SCAN_PAGE,
  SCAN_TIME_BUDGET_MS,
  ScanDeadline,
  parseScanCursor,
  type IndexingServiceOptions,
  scopeContainsLocation,
  scopeAccountIds,
} from "./index-contracts";
export * from "./index-coverage";
export { firstIndexAfter, resumeIndex } from "./index-selection";

/** A job that covers at most this many folders is shown by their names, a larger one by their number. */
const SUMMARY_FOLDER_NAMES = 3;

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
  readonly #runtime: IndexRuntime;
  readonly #selection: IndexSelection;
  readonly #batch: IndexBatch;
  readonly #scanner: IndexScanner;
  readonly #maintenance: IndexMaintenance;

  constructor(options: IndexingServiceOptions) {
    this.#runtime = new IndexRuntime(options);
    this.#selection = new IndexSelection(options, this.#runtime);
    this.#batch = new IndexBatch(options, this.#runtime);
    this.#maintenance = new IndexMaintenance(options, this.#runtime);
    this.#scanner = new IndexScanner(options, this.#runtime);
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
  #accountSignal(scope: IndexJobParams["scope"], signal?: AbortSignal): AbortSignal | undefined {
    const accounts = this.#o.accountSignal?.(scope);
    return accounts && signal ? AbortSignal.any([accounts, signal]) : accounts ?? signal;
  }

  async #activeScope(scope: IndexJobParams["scope"]): Promise<boolean> {
    const active = this.#o.mail.isAccountActive;
    if (!active) return true;
    const ids = new Set(scopeAccountIds(scope));
    if (!ids.size) return (await this.#o.mail.listFolders()).some(folder => !scope.folderPaths || scope.folderPaths.includes(folder.path));
    return (await Promise.all([...ids].map(id => active(id)))).every(Boolean);
  }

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
    return this.#runtime.tracked(this.#accountSignal(scope, request.signal), async (signal, generation) => {
      if (!(await this.#activeScope(scope))) return { status: "invalid", message: "Choose an enabled mail account." };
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
        if (generation !== this.#runtime.generation) return { status: "denied", reason: "cleared" };
        if (error instanceof DestinationChangedError) return { status: "denied", reason: "review_changed" };
        if (error instanceof ModelNotConfiguredError) return { status: "not_configured" };
        if (error instanceof ModelError && error.kind === "permission_denied") return { status: "permission_denied", what: "embedding" };
        throw error;
      }
      const params: IndexJobParams = { scope, ...(limit === undefined ? {} : { limit }), space };
      const id = `index:${(await sha256Hex(JSON.stringify(jobIdentity(params)))).slice(0, 24)}`;
      // The provider's resolution (which may probe the endpoint) and the hashing took time: the user's activation must still be
      // in force, and local data must not have been cleared, at the moment the job is persisted.
      if (generation !== this.#runtime.generation || this.#o.latch?.held()) return { status: "denied", reason: "cleared" };
      if (!actions.isLive()) return { status: "denied", reason: "revoked" };
      signal.throwIfAborted();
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
    return this.#runtime.tracked(this.#accountSignal({ refs }, context.signal), async (signal, generation) => {
      if (!(await this.#activeScope({ refs }))) throw new JobFailureError("account_inactive");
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
      if (generation !== this.#runtime.generation) throw new JobFailureError("cleared");
      // A job is not made for consent that no longer holds (it would only fail at its first batch): same check as every egress.
      this.#runtime.checkConsent(context.future, await this.#runtime.readConsent(), refs);
      if (generation !== this.#runtime.generation) throw new JobFailureError("cleared");
      signal.throwIfAborted();
      const job = await this.#o.jobs.submit({ id, kind: INDEX_JOB_KIND, params: params as unknown as JsonValue });
      // The history of finished new-mail jobs is bounded: one job per delivery would otherwise grow without end. Housekeeping: a failure changes nothing.
      await this.#o.jobs
        .pruneDone(isFutureJob, { newest: NEW_MAIL_DONE_KEPT, minAgeMs: NEW_MAIL_DONE_MIN_AGE_MS })
        .catch((error: unknown) => this.#o.logger?.warn("finished new-mail jobs could not be pruned", { errorName: error instanceof Error ? error.name : "error" }));
      return job;
    }, { future: true });
  }

  /**
   * An account was switched back on: the index jobs that ended `account_inactive` because it (or, for a scope that names no account, any account)
   * was switched off are queued again from their checkpoint. A job the user cancelled, paused or rebuilt since, or one that failed for another
   * reason, is left alone; a new-mail job still meets its consent epoch on resume.
   */
  resumeForAccount(accountId: string): Promise<number> {
    return this.#o.jobs.resumeMatching((job) => {
      if (job.kind !== INDEX_JOB_KIND || job.failure?.kind !== "account_inactive") return false;
      const ids = scopeAccountIds(asParams(job.params).scope);
      return ids.length === 0 || ids.includes(accountId);
    });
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
    // `except`: the job the same completion started or kept (an identical scope is that same job: it continues). Every other job of existing mail is superseded.
    return this.#o.jobs.cancelMatchingUndoable((job) => job.kind === INDEX_JOB_KIND && job.id !== except && asParams(job.params).source !== "future");
  }

  // ---- the job handler --------------------------------------------------------------------------------------------

  async runBatch(context: JobBatchContext): Promise<JobBatchResult> {
    const generation = this.#runtime.generation;
    const capacity = this.#o.capacity;
    const work = () => this.#runBatch(context, generation);
    const batch = () => capacity ? capacity.run(this.#runtime.sendSignal({ signal: context.signal, generation }), work) : work();
    return this.#o.keepAlive ? this.#o.keepAlive(batch) : batch();
  }

  /**
   * The account signal is not the runner's: an abort that comes from switching an account off (the runner's own signal still live) ends the
   * job `account_inactive`, never `aborted`, so `resumeForAccount` can take it up again when the account is switched back on.
   */
  async #runBatch(context: JobBatchContext, generation: number): Promise<JobBatchResult> {
    const scope = asParams(context.job.params).scope;
    const accounts = this.#o.accountSignal?.(scope);
    const signal = accounts ? AbortSignal.any([accounts, context.signal]) : context.signal;
    try {
      return await this.#runBatchUnder(context, generation, signal);
    } catch (error) {
      if (accounts?.aborted && !context.signal.aborted && !(error instanceof JobFailureError)) throw new JobFailureError("account_inactive");
      throw error;
    }
  }

  async #runBatchUnder(context: JobBatchContext, generation: number, signal: AbortSignal): Promise<JobBatchResult> {
    const { job, actions } = context;
    let params = asParams(job.params);
    if (!(await this.#activeScope(params.scope))) throw new JobFailureError("account_inactive");
    signal.throwIfAborted();
    // E2': a new-mail job carries the consent epoch and destination it was made under (a record without an epoch is never current).
    const future: FutureOrigin | undefined = params.source === "future" ? { epoch: params.epoch ?? -1, destination: consentKey(params.space.providerId, params.space.modelId) } : undefined;
    const gate: Gate = { actions, signal, generation, scope: params.scope, ...(future ? { future } : {}) };
    // A job of an opt-in that was withdrawn or changed ends before it reads or sends anything (every egress checks again, right before the embed).
    if (future) this.#runtime.checkConsent(future, await this.#runtime.readConsent(), params.scope.refs);
    // The destination and the space the job was made for are compared with the configuration BEFORE a provider is built: building
    // one may probe the endpoint for its dimensions, and a job must send nothing to an endpoint that is not the one it was made for.
    // The build may probe the endpoint: it sends with the generation's epoch too (`#sendSignal`), so a clear that begins meanwhile stops the probe.
    const provider = await this.#runtime.ready(actions, this.#runtime.sendSignal(gate), consentKey(params.space.providerId, params.space.modelId)).catch((error: unknown) => {
      if (gate.generation !== this.#runtime.generation && signal?.aborted !== true) throw new JobFailureError("cleared");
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
    const plan = await this.#selection.plan(job, params, gate, provider.space);
    const checkpoint = (job.checkpoint ?? { after: null }) as unknown as Checkpoint;
    const skipped = params.limit === undefined ? [...(checkpoint.skipped ?? [])] : undefined;
    const progress = (after: Checkpoint["after"]): JsonValue => ({ after, ...(skipped?.length ? { skipped } : {}) });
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
      tally(await this.#batch.execute(batch.map((b) => b.ref), { gate, provider, skipped }), batch.length);
      plan.done += batch.length;
      counts.total = counts.processed + (plan.items.length - from) + (plan.backfill.length - plan.done);
      return { checkpoint: progress(checkpoint.after), counts, done: false };
    }
    const batch = plan.items.slice(from, from + this.#batchSize);
    const end = from + batch.length;
    if (batch.length > 0) tally(await this.#batch.execute(batch.map((b) => b.ref), { gate, provider, skipped }), batch.length);
    counts.total = counts.processed + (plan.items.length - end);
    const last = batch[batch.length - 1];
    const next: Checkpoint = last ? { after: { date: last.date, key: last.key, n: end - firstIndexAtOrAfter(plan.items, last) } } : checkpoint;
    return { checkpoint: progress(next.after), counts, done: end >= plan.items.length };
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

  // ---- indexing ---------------------------------------------------------------------------------------------------

  /**
   * Indexes the given messages now (a job's batch, or the new-mail path of S10/S12) under the caller's actions. Per message: gone or
   * ambiguous messages are skipped and counted, the rest are embedded unless unchanged. Throws what the provider throws.
   */
  async indexMessages(refs: MailRef[], context: { actions: GuardedActions; signal?: AbortSignal; expectedDestination?: string; future?: FutureOrigin }): Promise<BatchOutcome> {
    refuseWhileClearing(this.#o.latch, "indexing messages");
    // `future`: the batch is sourced from the opt-in (new mail). It is tracked as such, so a change of the opt-in aborts it (`abortFutureOperations`),
    // and its embed is checked against the consent record (E2').
    return this.#runtime.tracked(this.#accountSignal({ refs }, context.signal), async (signal, generation) => {
      if (!(await this.#activeScope({ refs }))) throw new JobFailureError("account_inactive");
      const provider = await this.#runtime.ready(context.actions, signal, context.expectedDestination);
      const batch = () => this.#batch.execute(refs, { gate: { actions: context.actions, signal, generation, ...(context.future ? { future: context.future } : {}) }, provider });
      return this.#o.keepAlive ? this.#o.keepAlive(batch) : batch();
    }, { future: context.future !== undefined });
  }

  release(jobId: string): void {
    this.#selection.release(jobId);
  }

  abortFutureOperations(): void {
    this.#runtime.abortFutureOperations();
  }

  cancelAll(signal?: AbortSignal): Promise<void> {
    return this.#runtime.cancelAll(signal);
  }

  deleteStores(signal?: AbortSignal): Promise<void> {
    return this.#runtime.deleteStores(signal);
  }

  clear(): Promise<void> {
    return this.#runtime.clear();
  }

  scan(context: { actions: GuardedActions; signal?: AbortSignal }): Promise<ScanReport> {
    return this.#scanner.scan(context);
  }

  scanChunk(context: { actions: GuardedActions; signal?: AbortSignal; maxRecords?: number; pageSize?: number; budgetMs?: number }): Promise<ScanChunkReport> {
    return this.#scanner.scanChunk(context);
  }

  otherSpaceVectors(): Promise<number> {
    return this.#maintenance.otherSpaceVectors();
  }

  indexStats(): Promise<{ otherSpaceVectors: number; active: string }> {
    return this.#maintenance.indexStats();
  }

  removeOtherSpaces(expectedActive: string): Promise<number> {
    return this.#maintenance.removeOtherSpaces(expectedActive);
  }
}
