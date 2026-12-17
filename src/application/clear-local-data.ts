import { untilAborted, withTimeout, type Logger, type RecordStore, type SettingsStorage } from "../domain";
import type { ClearLatch } from "./clear-latch";
import type { GuardedActions } from "./guarded-actions";
import type { CleanupReport, ProjectionService } from "./projection-service";
import { LEDGER_KEY, PROJECTION_COLLECTION } from "./projection-service";

/** Every key this extension writes to `storage.local` starts with this (settings, credentials, onboarding, MCP, tool caches). */
export const STORAGE_NAMESPACE = "tbas.";

/** The steps of "Clear all local data", in the order they run (AC-SEC-5). `cancel_jobs` is `IndexingService.cancelAll`: it stops work and deletes nothing; the job and vector stores go with the others in `delete_stores`. */
type ClearStep = "cancel_jobs" | "projection_cleanup" | "delete_ledger" | "delete_stores" | "delete_storage" | "release_permissions";

/** Result tags a clear left on messages: a count, or `unknown` when the clear left the remaining tags without counting them (`leaveTags`). */
export type TagsLeft = number | "unknown";

export type ClearOutcome =
  | { status: "cleared"; steps: ClearStep[]; cleanup: CleanupReport; /** Result tags the cleanup could not remove (kept on those messages); `unknown` after `leaveTags`. */ tagsLeft: TagsLeft; /** Host-permission origins not given up (a removal that failed or resolved `false`, or was skipped at the deadline); `release_permissions` is in `steps` only when this is empty and `permissionsUnknown` is not set. */ permissionsKept: string[]; /** The origins in use or the granted ones could not be read (a failure or the deadline): what was read was given up, but which site permissions are still granted is not known, and `release_permissions` is not in `steps`. */ permissionsUnknown?: true }
  /** Every step was done (everything was deleted), but the final check after them (the last drain of the accepted work, the last store deletion and sweep) reached the deadline: work that had not stopped may still store something. Run the clear again to be sure. */
  | { status: "cleared_unconfirmed"; steps: ClearStep[]; cleanup: CleanupReport; tagsLeft: TagsLeft; permissionsKept: string[]; permissionsUnknown?: true; message: string }
  /** The projection cleanup left tags it could not remove, or a mail write had not settled: indexing was stopped, and nothing was deleted (the ledger, the settings, the vectors and the jobs are all still there). Retry, or clear with `force` and leave those tags. */
  | { status: "cleanup_incomplete"; steps: ClearStep[]; cleanup: CleanupReport; message: string }
  /** A wait for a writer (the cancelled work, the new-mail drain, the endpoint and onboarding idles) had not ended by the clear's deadline (forced too): nothing was deleted. Only a retry can help (`force` and `leaveTags` change nothing here); a restart of Thunderbird ends work that never stops. */
  | { status: "work_running"; steps: ClearStep[]; message: string }
  /**
   * The deadline cut off a tag cleanup itself (the projection's, or a module's `clearMailEffects`): what it removed stays removed, the rest is still in
   * its ledger, and nothing was deleted. A retry goes on where it stopped; a cleanup that can never finish in time (a lookup that never settles) is
   * passed by a clear with `leaveTags`, which skips the tag cleanups and leaves the remaining tags on the messages.
   */
  | { status: "cleanup_cut_off"; steps: ClearStep[]; message: string }
  | { status: "failed"; steps: ClearStep[]; failedStep: ClearStep; message: string };

interface ClearLocalDataDeps {
  /**
   * `cancelAll` (step 1) cancels and awaits every job and in-flight indexing operation and deletes nothing; `deleteStores` (the store
   * deletion) deletes jobs, vectors and persisted selections. Both are idempotent. Their signal fires at the clear's deadline: from then on
   * `cancelAll` lists and cancels no job (the latch is given back, so a job read then may be one submitted after the clear), and `deleteStores`
   * starts no further deletion (it rejects with the signal's reason).
   */
  indexing: { cancelAll(signal?: AbortSignal): Promise<void>; deleteStores(signal?: AbortSignal): Promise<void> };
  /** The latch every new-mail event, index start, job start and MCP restore checks (E4). Held from before step 1 until after the last step. */
  latch: ClearLatch;
  /** New-mail events that were already accepted: awaited after step 1 (before anything is deleted) and again at the end, so none is still running when the result is reported (E4). */
  /** `refresh`: called once a clear has ended, as the subscribers' folder requirements were read from records it may have deleted. Never rejects. */
  newMail: { drain(): Promise<void>; refresh?(): void };
  /**
   * The endpoint operations (save, test, sign in, ...) that were already running: awaited the same way, and the storage namespace is swept once more behind them (E4, E3').
   * `abortAll` fires the abort signal of every network operation among them (connection tests, discovery, sign-in) right after the latch is taken and BEFORE `idle` is awaited:
   * an endpoint that never answers, or a consent window that is never closed, cannot hold the clear. What such an operation would have stored is discarded.
   */
  endpoint?: { idle(): Promise<void>; abortAll?(): void };
  /**
   * The wizard's completion (E2', E4): `barrier` is called right after the latch is taken and refuses every onboarding write enqueued before it
   * (none of them commits after the barrier); `idle` resolves when the completion that held the setup lock and the store's serialized writes
   * have settled, and is awaited before the namespace is swept for the last time, so a write that was already at the storage lands BEFORE the
   * sweep and not after it.
   */
  onboarding?: { barrier(): void; idle(): Promise<void> };
  projection: Pick<ProjectionService, "cleanup">;
  /**
   * What modules put on messages outside the projection ledger (the classifier's tags), removed in the same step, each from its module's own ledger
   * and under actions minted for that module alone (`moduleLifecycle`: only `mail_untag` of its declared tags, revoked when it settles; never resolves
   * `actions` below). What it could not remove counts with the projection's remaining tags.
   */
  modules?: { clearMailEffects(options: { signal?: AbortSignal }): Promise<{ removed: number; remaining: number }> };
  /**
   * The guarded mail mutations of workflow and module scopes still on their way (`InflightMutations`, AC-CONS-15). Awaited, with its deadline, after
   * the jobs are cancelled and before any tag cleanup; resolves how many messages the ones that did not settle concern. Their effect is unknown: a
   * cleanup now could drop the ledger entry of a tag that lands afterwards, so an unforced clear stops there (nothing is removed or deleted), and a
   * forced one goes on and counts them as left.
   */
  mutations?: { settled(): Promise<number> };
  /** The caller's interactive actions (the click that asked): the cleanup removes extension-owned tags under them. */
  actions: () => GuardedActions;
  records: RecordStore;
  /** Removes the MCP credentials and configuration through the service (`McpService.clearAll`); past the signal it starts no further removal. */
  mcp: { clearAll(signal?: AbortSignal): Promise<void> };
  storage: SettingsStorage;
  /** The host-permission origins the stored configurations use, read before they are deleted, and the permissions API that gives them up afterwards (nothing is configured any more, so none is still needed). */
  origins?: { used(): Promise<Iterable<string>>; /** Resolves whether the permission was given up (`permissions.remove`). */ remove(origin: string): Promise<boolean>; /** The endpoint origins granted now (`permissions.getAll()`): one that was granted for a connection test or a save that never completed is used by nothing and goes too. */ grantedOrigins?(): Promise<Iterable<string>> };
  logger?: Logger;
  /** The deadline of every wait of the clear, counted from when the latch is taken; default `CLEAR_JOB_WAIT_MS`. A test seam. */
  jobWaitMs?: number;
}

/**
 * The one deadline of a clear, for ALL its waits together: the background work step 1 cancelled (every job run, every capped batch still pending, the
 * direct indexing work), the accepted new-mail events, the endpoint and onboarding operations, the mail writes, the tag cleanups and the deletions.
 * An aborted batch stops within the work grace (`WORK_SETTLE_GRACE_MS`, 5 s) and its mail writes within the mutation deadline (5 s, which stays
 * within this one); a module's tag cleanup hook gets 30 s (`LIFECYCLE_HOOK_TIMEOUT_MS`) and is cut off by this deadline first. Work still running
 * then may still write, so the clear stops there, forced or not: `work_running` before anything is deleted (`cleanup_cut_off` when what the deadline cut
 * off was a tag cleanup, which `leaveTags` skips), `failed` at the step once a deletion began,
 * `cleared_unconfirmed` when every step was done and only the final check behind them was cut off.
 */
const CLEAR_JOB_WAIT_MS = 30_000;

/** A wait of the clear did not end within its deadline: work it cancelled may still write. */
class JobWaitTimeout extends Error {
  override readonly name = "JobWaitTimeout";
}

/**
 * The one deadline every wait of a clear runs under (`CLEAR_JOB_WAIT_MS`, from the moment the latch is taken). `wait` rejects with `JobWaitTimeout`
 * once it has passed, whether or not the work ever settles: the work is left behind (its late failure is nobody's to report), and work not yet
 * started then is never started.
 *
 * The deadline stops the WORK too, not only the wait: the latch is given back right after it, so a deletion that resumed later would delete what the
 * user stores from then on. Every destructive call of the clear is therefore made only after `check()` (or a callee's own check of `signal`) in the
 * same synchronous step, after every await before it: once the deadline has fired no deletion, removal or sweep step STARTS. What cannot be stopped
 * is one call that was already issued when it fired (a single `storage.local` removal, an IndexedDB clear or delete): it completes; storage and
 * IndexedDB apply calls in the order they were issued, so it lands before anything stored after the clear ended.
 */
class ClearDeadline {
  readonly #stop = new AbortController();
  readonly #timer: ReturnType<typeof setTimeout>;

  constructor(ms: number) {
    this.#timer = setTimeout(() => this.#stop.abort(new JobWaitTimeout("a wait of the clear reached its deadline")), ms);
  }

  get signal(): AbortSignal {
    return this.#stop.signal;
  }

  get passed(): boolean {
    return this.#stop.signal.aborted;
  }

  wait<T>(work: () => Promise<T>): Promise<T> {
    return untilAborted(work, this.#stop.signal);
  }

  /** Throws `JobWaitTimeout` once the deadline has passed: called right before each destructive call. */
  check(): void {
    this.#stop.signal.throwIfAborted();
  }

  dispose(): void {
    clearTimeout(this.#timer);
  }
}

/**
 * "Clear all local data" (AC-SEC-5), in this order:
 *
 * 0. the clearing latch is set (E4): from here to the end no new-mail event,
 *    index start, job start or resume, and no MCP restore or sync starts anything, so nothing can put data into a store that a
 *    later step has emptied or is about to (an event that was accepted before it is aborted by step 1 and drained at the end);
 * 1. cancel jobs: `IndexingService.cancelAll` bumps the operation generation, aborts and awaits every in-flight batch, scan and
 *    start (and every capped module batch still pending), and cancels the jobs; then the accepted new-mail events, the endpoint operations and the
 *    wizard's completion that were already running are awaited. Nothing that was running can write after it. Nothing is deleted yet.
 *    Every wait of the clear, this one and all below, shares one deadline (`CLEAR_JOB_WAIT_MS`): work still running then may still write, so the
 *    clear stops (`work_running`, even forced) and awaits nothing more;
 * 2. wait (with a deadline) for the mail writes of workflows and modules still on their way, then run the projection cleanup: the result tag is removed from exactly the ledger's messages, and each module removes what it put on
 *    messages from its own ledger (the classifier's tag). A cleanup that leaves entries behind stops here (`cleanup_incomplete`) unless
 *    `force`: deleting the ledgers would leave tags nothing can find again. One the deadline cuts off is `cleanup_cut_off`; `leaveTags` skips this step;
 * 3. delete the ledger;
 * 4. delete every IndexedDB store: the jobs, the vectors and their persisted selections (`IndexingService.deleteStores`), the
 *    record database (execution log, deduplication keys, caches, watermarks, acknowledgements), the MCP credentials and
 *    configuration (through `McpService`), and every `storage.local` key under `tbas.` (model settings with their keys, the
 *    onboarding flag, the future-indexing opt-in);
 * 5. give up the host permissions that nothing uses any more (housekeeping; a failure is logged; when the origins could not be read the
 *    outcome says the permissions are unknown instead of reporting the step done).
 *
 * Before the latch is released the accepted new-mail events are drained again (under the same deadline) and the job and vector stores are deleted once
 * more (E4's belt and braces: a store the earlier step emptied is left empty whatever ran in between). Afterwards no job exists,
 * nothing can resume (the onboarding flag and the opt-in are gone, so a new-mail event is ignored), and no endpoint is
 * configured, so nothing is sent anywhere.
 */
export class LocalDataCleaner {
  readonly #d: ClearLocalDataDeps;
  #running: Promise<ClearOutcome> | undefined;

  constructor(deps: ClearLocalDataDeps) {
    this.#d = deps;
  }

  /**
   * One clear at a time: a second request while one runs gets the same outcome.
   *
   * `force`: go on past tags the cleanup could not remove, and past mail writes still unsettled after their 5 s settle wait, which count as left.
   * `leaveTags` (implies `force`; the user's confirmed way on after `cleanup_cut_off`): no tag cleanup runs at all, so a cleanup that can never
   * finish in time does not stop this clear; the tags and the unsettled writes stay uncounted (`tagsLeft: "unknown"`). Neither gets past work that
   * has not stopped by the deadline (`work_running`): the drains of the cancelled jobs, of the accepted new mail, and of the endpoint and onboarding operations.
   */
  run(options: { force?: boolean; leaveTags?: boolean } = {}): Promise<ClearOutcome> {
    this.#running ??= this.#run(options.force === true || options.leaveTags === true, options.leaveTags === true).finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  async #run(force: boolean, leaveTags: boolean): Promise<ClearOutcome> {
    const release = this.#d.latch.hold();
    this.#d.onboarding?.barrier();
    // Stops waiting for the endpoints BEFORE anything waits for them (the awaits below and in step 1 would otherwise wait for a server that may never answer).
    this.#d.endpoint?.abortAll?.();
    // Started after the latch is taken; its signal fires synchronously at the deadline, so before the `finally` below gives the latch back.
    const deadline = new ClearDeadline(this.#d.jobWaitMs ?? CLEAR_JOB_WAIT_MS);
    try {
      const outcome = await this.#steps(force, leaveTags, deadline);
      if (outcome.status === "work_running" || outcome.status === "cleanup_cut_off") return outcome;
      try {
        // Whatever an accepted event or a late write did while the steps ran has ended before the result is reported.
        await this.#quiesce(deadline);
        if (outcome.status === "cleared") {
          await deadline.wait(() => this.#d.indexing.deleteStores(deadline.signal));
          // An endpoint operation that had passed its latch check before the clear began has finished by now (it was awaited above):
          // whatever it wrote under our namespace goes too, so every store is empty when the result is reported.
          if (this.#d.endpoint || this.#d.onboarding) await deadline.wait(() => this.#sweepNamespace(deadline));
        }
      } catch (error) {
        // An unforced clear that stopped at its cleanup deleted nothing: a wait that hit the deadline is work still running, as in step 1.
        if (outcome.status === "cleanup_incomplete" && error instanceof JobWaitTimeout) return this.#workRunning(outcome.steps, outcome.steps.includes("projection_cleanup"));
        if (outcome.status !== "cleared") return outcome;
        if (error instanceof JobWaitTimeout) {
          // Every step was done: only the final check behind them was cut off, so work that had not stopped may still store something.
          this.#d.logger?.warn("background work had not stopped when the final check of the clear ended; everything was deleted");
          return { ...outcome, status: "cleared_unconfirmed", message: "Everything was deleted, but some background work had not stopped when clearing ended and may still store something. Run Clear all again in a moment to be sure; if this keeps happening, restart Thunderbird and clear again." };
        }
        this.#d.logger?.error("clear all local data failed", { step: "delete_stores", errorName: error instanceof Error ? error.name : "error" });
        return { status: "failed", steps: outcome.steps, failedStep: "delete_stores", message: 'Clearing stopped at the step "delete stores". Something may be left; try again.' };
      }
      return outcome;
    } finally {
      deadline.dispose();
      release();
      this.#d.newMail.refresh?.();
    }
  }

  /** The accepted new-mail events, the endpoint operations and the wizard's completion that were already running, each awaited (a failure is theirs, not the clear's) until the deadline. */
  async #quiesce(deadline: ClearDeadline): Promise<void> {
    await deadline.wait(() => this.#d.newMail.drain().catch(() => undefined));
    if (this.#d.endpoint) await deadline.wait(() => this.#d.endpoint!.idle().catch(() => undefined));
    if (this.#d.onboarding) await deadline.wait(() => this.#d.onboarding!.idle().catch(() => undefined));
  }

  /** Removes every key under the namespace, one at a time; past the deadline no further removal starts (the one already issued completes). */
  async #sweepNamespace(deadline: ClearDeadline): Promise<void> {
    deadline.check();
    for (const key of await this.#d.storage.keys()) {
      if (!key.startsWith(STORAGE_NAMESPACE)) continue;
      deadline.check();
      await this.#d.storage.remove(key);
    }
  }

  /** The deadline cut off the tag cleanup itself: what it removed stays removed, the rest is in its ledger (each cleanup checkpoints as it goes), and nothing was deleted. A retry goes on from there; `leaveTags` passes it. Whether any tag was removed before the deadline is not known here, so the message does not claim it. */
  #cleanupCutOff(steps: ClearStep[]): ClearOutcome {
    this.#d.logger?.warn("the tag cleanup reached the clear's deadline; nothing was deleted");
    return { status: "cleanup_cut_off", steps, message: "Removing the result tags took longer than allowed; the tags removed so far stay removed, the others are still recorded, and nothing was deleted. Run Clear all again to continue where it stopped, or clear anyway and leave the remaining tags on the messages." };
  }

  #workRunning(steps: ClearStep[], tagsTouched: boolean): ClearOutcome {
    // Even forced: a run that has not stopped may still write, after the stores were deleted. Nothing is deleted (a tag cleanup that was cut off keeps what it did not remove in its ledger).
    this.#d.logger?.warn("background work had not stopped when local data was cleared; nothing was deleted");
    const removed = tagsTouched ? "nothing was deleted (some result tags may already be removed)" : "nothing was removed or deleted";
    return { status: "work_running", steps, message: `Background work had not stopped yet, so ${removed}: your index, settings and credentials are still there. Try again in a moment; if this keeps happening, restart Thunderbird (that stops the work) and try again.` };
  }

  async #steps(force: boolean, leaveTags: boolean, deadline: ClearDeadline): Promise<ClearOutcome> {
    const steps: ClearStep[] = [];
    const { logger } = this.#d;
    const fail = (failedStep: ClearStep, error: unknown): ClearOutcome => {
      logger?.error("clear all local data failed", { step: failedStep, errorName: error instanceof Error ? error.name : "error" });
      // The two delete steps are several deletions each: the one that failed may have done part of its work, which is said, never "nothing was deleted".
      const partial = failedStep === "delete_stores" || failedStep === "delete_storage" ? " Part of that step may already be done." : "";
      return { status: "failed", steps, failedStep, message: `Clearing stopped at the step "${failedStep.replaceAll("_", " ")}".${partial} Nothing after it was deleted; try again.` };
    };
    try {
      // The deadline's signal stops the cancellation left behind from listing or cancelling a job once the latch may have been given back.
      await deadline.wait(() => this.#d.indexing.cancelAll(deadline.signal));
      // Before anything is deleted, what was already running when the latch was taken (and is aborted by now) has ended: a wait that cannot end
      // stops the clear while nothing is deleted yet.
      await this.#quiesce(deadline);
    } catch (error) {
      if (!(error instanceof JobWaitTimeout)) return fail("cancel_jobs", error);
      return this.#workRunning(steps, false);
    }
    steps.push("cancel_jobs");

    let cleanup: CleanupReport = { removed: 0, missing: 0, ambiguous: 0, failed: 0, remaining: 0 };
    let left: TagsLeft;
    let tagsTouched = false;
    let cleaning = false;
    try {
      const unsettled = await deadline.wait(async () => (await this.#d.mutations?.settled()) ?? 0);
      if (unsettled > 0 && !force) {
        logger?.warn("a mail write had not settled when local data was cleared; nothing was removed or deleted", { unsettled });
        return { status: "cleanup_incomplete", steps, cleanup, message: `${unsettled} mail change(s) had not finished, so tags could not be removed safely. Indexing was stopped, and nothing was deleted: your index, settings and credentials are still there. Try again in a moment, or clear anyway and those tags may be left on the messages.` };
      }
      if (leaveTags) {
        // The user chose to leave the remaining tags (after a cleanup the deadline cut off): no cleanup runs, so none can stall this clear again.
        // A cleanup of an earlier clear that is still waiting on a lookup starts no tag write and no ledger write now: its signal has fired.
        logger?.warn("the tag cleanup was skipped at the user's request; result tags may stay on messages");
        left = "unknown";
      } else {
        tagsTouched = true;
        cleaning = true;
        // Cut off at the deadline, a cleanup keeps what it has not removed in its ledger (it checkpoints as it goes), and the ledger is not deleted.
        cleanup = await deadline.wait(() => this.#d.projection.cleanup(this.#d.actions(), { signal: deadline.signal }));
        left = cleanup.remaining + ((await deadline.wait(async () => this.#d.modules?.clearMailEffects({ signal: deadline.signal })))?.remaining ?? 0) + unsettled;
        cleaning = false;
      }
    } catch (error) {
      if (error instanceof JobWaitTimeout) return cleaning ? this.#cleanupCutOff(steps) : this.#workRunning(steps, tagsTouched);
      return fail("projection_cleanup", error);
    }
    if (!leaveTags) steps.push("projection_cleanup");
    if (typeof left === "number" && left > 0 && !force) {
      return { status: "cleanup_incomplete", steps, cleanup, message: `${left} result tag(s) could not be removed${cleanup.permissionDenied ? " because the mail permissions are not granted" : ""}. Indexing was stopped, and nothing was deleted: your index, settings and credentials are still there. Allow the permissions and try again, or clear anyway and leave those tags on the messages.` };
    }
    // The last point at which nothing is deleted: past the deadline the clear stops here; a deletion that the deadline cuts off fails at its step.
    if (deadline.passed) return this.#workRunning(steps, true);

    try {
      await deadline.wait(async () => (deadline.check(), this.#d.records.delete(PROJECTION_COLLECTION, LEDGER_KEY)));
    } catch (error) {
      return fail("delete_ledger", error);
    }
    steps.push("delete_ledger");

    // The origins in use are read before the configuration goes. A lookup that fails (or hits the deadline) leaves out what it would have
    // named: what the other one read is still given up, but the release cannot be reported done (`permissionsUnknown`).
    let permissionsUnknown = false;
    const read = (lookup: () => Promise<Iterable<string>>): Promise<string[]> =>
      deadline.wait(() => withTimeout(lookup)).then((o) => [...o], () => ((permissionsUnknown = true), [] as string[]));
    const used = this.#d.origins ? await read(() => this.#d.origins!.used()) : undefined;
    // Orphans: origins the extension was granted but no configuration uses (a test that was never saved). After this clear nothing is configured, so none is needed.
    const orphans = this.#d.origins?.grantedOrigins ? await read(() => this.#d.origins!.grantedOrigins!()) : [];
    try {
      // One callback, checked after every await before the next deletion: a part that returns after the deadline starts no later one.
      await deadline.wait(async () => {
        await this.#d.indexing.deleteStores(deadline.signal);
        await this.#d.latch.drainWrites();
        deadline.check();
        await this.#d.records.clear();
        deadline.check();
        await this.#d.mcp.clearAll(deadline.signal);
      });
      steps.push("delete_stores");
      await deadline.wait(() => this.#sweepNamespace(deadline));
      steps.push("delete_storage");
    } catch (error) {
      return fail(steps.includes("delete_stores") ? "delete_storage" : "delete_stores", error);
    }
    const permissionsKept: string[] = [];
    if (this.#d.origins && used) {
      for (const origin of new Set([...used, ...orphans])) {
        try {
          // The permissions API is an extension promise: bounded (and by the clear's deadline), so a call that never answers cannot hold the latch (a failure is logged, the rest goes on).
          // Past the deadline no removal starts: the latch is given back by then, and the user may have granted the origin again for a new configuration.
          // `false` is the API saying it did not remove the permission: kept, like a removal that failed.
          const removed = await deadline.wait(() => withTimeout(async () => (deadline.check(), this.#d.origins!.remove(origin))));
          if (removed !== true) permissionsKept.push(origin);
        } catch (error) {
          permissionsKept.push(origin);
          logger?.warn("a host permission could not be given up after clearing", { errorName: error instanceof Error ? error.name : "error" });
        }
      }
      if (permissionsKept.length === 0 && !permissionsUnknown) steps.push("release_permissions");
    }
    if (permissionsUnknown) logger?.warn("the host permissions to give up could not all be read; which are still granted is unknown");
    return { status: "cleared", steps, cleanup, tagsLeft: left, permissionsKept, ...(permissionsUnknown ? { permissionsUnknown: true as const } : {}) };
  }
}
