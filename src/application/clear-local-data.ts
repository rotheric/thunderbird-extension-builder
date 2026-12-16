import { withTimeout, type Logger, type RecordStore, type SettingsStorage } from "../domain";
import type { ClearLatch } from "./clear-latch";
import type { GuardedActions } from "./guarded-actions";
import type { CleanupReport, ProjectionService } from "./projection-service";
import { LEDGER_KEY, PROJECTION_COLLECTION } from "./projection-service";

/** Every key this extension writes to `storage.local` starts with this (settings, credentials, onboarding, MCP, tool caches). */
export const STORAGE_NAMESPACE = "tbas.";

/** The steps of "Clear all local data", in the order they run (AC-SEC-5). `cancel_jobs` is `IndexingService.cancelAll`: it stops work and deletes nothing; the job and vector stores go with the others in `delete_stores`. */
type ClearStep = "cancel_jobs" | "projection_cleanup" | "delete_ledger" | "delete_stores" | "delete_storage" | "release_permissions";

export type ClearOutcome =
  | { status: "cleared"; steps: ClearStep[]; cleanup: CleanupReport; /** Result tags the cleanup could not remove (kept on those messages). */ tagsLeft: number }
  /** The projection cleanup left tags it could not remove: indexing was stopped, and nothing was deleted (the ledger, the settings, the vectors and the jobs are all still there). Retry, or clear with `force`. */
  | { status: "cleanup_incomplete"; steps: ClearStep[]; cleanup: CleanupReport; message: string }
  | { status: "failed"; steps: ClearStep[]; failedStep: ClearStep; message: string };

interface ClearLocalDataDeps {
  /**
   * `cancelAll` (step 1) cancels and awaits every job and in-flight indexing operation and deletes nothing; `deleteStores` (the store
   * deletion) deletes jobs, vectors and persisted selections. Both are idempotent.
   */
  indexing: { cancelAll(): Promise<void>; deleteStores(): Promise<void> };
  /** The latch every new-mail event, index start, job start and MCP restore checks (E4). Held from before step 1 until after the last step. */
  latch: ClearLatch;
  /** New-mail events that were already accepted: awaited so none is still running when the result is reported (E4). */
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
  /** Removes the MCP credentials and configuration through the service (`McpService.clearAll`). */
  mcp: { clearAll(): Promise<void> };
  storage: SettingsStorage;
  /** The host-permission origins the stored configurations use, read before they are deleted, and the permissions API that gives them up afterwards (nothing is configured any more, so none is still needed). */
  origins?: { used(): Promise<Iterable<string>>; remove(origin: string): Promise<boolean>; /** The endpoint origins granted now (`permissions.getAll()`): one that was granted for a connection test or a save that never completed is used by nothing and goes too. */ grantedOrigins?(): Promise<Iterable<string>> };
  logger?: Logger;
}

/**
 * "Clear all local data" (AC-SEC-5), in this order:
 *
 * 0. the clearing latch is set (E4): from here to the end no new-mail event,
 *    index start, job start or resume, and no MCP restore or sync starts anything, so nothing can put data into a store that a
 *    later step has emptied or is about to (an event that was accepted before it is aborted by step 1 and drained at the end);
 * 1. cancel jobs: `IndexingService.cancelAll` bumps the operation generation, aborts and awaits every in-flight batch, scan and
 *    start, and cancels the jobs. Nothing that was running can write after it. Nothing is deleted yet;
 * 2. wait (with a deadline) for the mail writes of workflows and modules still on their way, then run the projection cleanup: the result tag is removed from exactly the ledger's messages, and each module removes what it put on
 *    messages from its own ledger (the classifier's tag). A cleanup that leaves entries behind stops here (`cleanup_incomplete`) unless
 *    `force`: deleting the ledgers would leave tags nothing can find again;
 * 3. delete the ledger;
 * 4. delete every IndexedDB store: the jobs, the vectors and their persisted selections (`IndexingService.deleteStores`), the
 *    record database (execution log, deduplication keys, caches, watermarks, acknowledgements), the MCP credentials and
 *    configuration (through `McpService`), and every `storage.local` key under `tbas.` (model settings with their keys, the
 *    onboarding flag, the future-indexing opt-in);
 * 5. give up the host permissions that nothing uses any more (housekeeping; a failure is logged).
 *
 * Before the latch is released the accepted new-mail events are drained again and the job and vector stores are deleted once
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

  /** One clear at a time: a second request while one runs gets the same outcome. */
  run(options: { force?: boolean } = {}): Promise<ClearOutcome> {
    this.#running ??= this.#run(options.force === true).finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  async #run(force: boolean): Promise<ClearOutcome> {
    const release = this.#d.latch.hold();
    this.#d.onboarding?.barrier();
    // Stops waiting for the endpoints BEFORE anything waits for them (the awaits below and in step 1 would otherwise wait for a server that may never answer).
    this.#d.endpoint?.abortAll?.();
    try {
      // Step 1 aborts what is in flight (an embed started by new mail included) and the latch refuses what would start after it;
      // waiting for the new-mail queue BEFORE the abort would wait for an endpoint that may never answer.
      const outcome = await this.#steps(force);
      // Whatever an accepted event or a late write did while the steps ran has ended before the result is reported.
      await this.#d.newMail.drain().catch(() => undefined);
      await this.#d.endpoint?.idle().catch(() => undefined);
      await this.#d.onboarding?.idle().catch(() => undefined);
      if (outcome.status === "cleared") {
        try {
          await this.#d.indexing.deleteStores();
          // An endpoint operation that had passed its latch check before the clear began has finished by now (it was awaited above):
          // whatever it wrote under our namespace goes too, so every store is empty when the result is reported.
          if (this.#d.endpoint || this.#d.onboarding) for (const key of await this.#d.storage.keys()) if (key.startsWith(STORAGE_NAMESPACE)) await this.#d.storage.remove(key);
        } catch (error) {
          this.#d.logger?.error("clear all local data failed", { step: "delete_stores", errorName: error instanceof Error ? error.name : "error" });
          return { status: "failed", steps: outcome.steps, failedStep: "delete_stores", message: 'Clearing stopped at the step "delete stores". Something may be left; try again.' };
        }
      }
      return outcome;
    } finally {
      release();
      this.#d.newMail.refresh?.();
    }
  }

  async #steps(force: boolean): Promise<ClearOutcome> {
    const steps: ClearStep[] = [];
    const { logger } = this.#d;
    const fail = (failedStep: ClearStep, error: unknown): ClearOutcome => {
      logger?.error("clear all local data failed", { step: failedStep, errorName: error instanceof Error ? error.name : "error" });
      // The two delete steps are several deletions each: the one that failed may have done part of its work, which is said, never "nothing was deleted".
      const partial = failedStep === "delete_stores" || failedStep === "delete_storage" ? " Part of that step may already be done." : "";
      return { status: "failed", steps, failedStep, message: `Clearing stopped at the step "${failedStep.replaceAll("_", " ")}".${partial} Nothing after it was deleted; try again.` };
    };
    try {
      await this.#d.indexing.cancelAll();
    } catch (error) {
      return fail("cancel_jobs", error);
    }
    steps.push("cancel_jobs");

    let cleanup: CleanupReport;
    let left: number;
    try {
      const unsettled = (await this.#d.mutations?.settled()) ?? 0;
      if (unsettled > 0 && !force) {
        logger?.warn("a mail write had not settled when local data was cleared; nothing was removed or deleted", { unsettled });
        const untouched: CleanupReport = { removed: 0, missing: 0, ambiguous: 0, failed: 0, remaining: 0 };
        return { status: "cleanup_incomplete", steps, cleanup: untouched, message: `${unsettled} mail change(s) had not finished, so tags could not be removed safely. Indexing was stopped, and nothing was deleted: your index, settings and credentials are still there. Try again in a moment, or clear anyway and those tags may be left on the messages.` };
      }
      cleanup = await this.#d.projection.cleanup(this.#d.actions());
      left = cleanup.remaining + ((await this.#d.modules?.clearMailEffects({}))?.remaining ?? 0) + unsettled;
    } catch (error) {
      return fail("projection_cleanup", error);
    }
    steps.push("projection_cleanup");
    if (left > 0 && !force) {
      return { status: "cleanup_incomplete", steps, cleanup, message: `${left} result tag(s) could not be removed${cleanup.permissionDenied ? " because the mail permissions are not granted" : ""}. Indexing was stopped, and nothing was deleted: your index, settings and credentials are still there. Allow the permissions and try again, or clear anyway and leave those tags on the messages.` };
    }

    try {
      await this.#d.records.delete(PROJECTION_COLLECTION, LEDGER_KEY);
    } catch (error) {
      return fail("delete_ledger", error);
    }
    steps.push("delete_ledger");

    // The origins in use are read before the configuration goes (a failure to read them only skips the housekeeping at the end).
    const used = await (this.#d.origins
      ? withTimeout(() => this.#d.origins!.used()).then((o) => [...o], () => [] as string[])
      : Promise.resolve(undefined));
    // Orphans: origins the extension was granted but no configuration uses (a test that was never saved). After this clear nothing is configured, so none is needed.
    const orphans = await (this.#d.origins?.grantedOrigins ? withTimeout(() => this.#d.origins!.grantedOrigins!()).then((o) => [...o], () => [] as string[]) : Promise.resolve([] as string[]));
    try {
      await this.#d.indexing.deleteStores();
      await this.#d.latch.drainWrites();
      await this.#d.records.clear();
      await this.#d.mcp.clearAll();
      steps.push("delete_stores");
      for (const key of await this.#d.storage.keys()) if (key.startsWith(STORAGE_NAMESPACE)) await this.#d.storage.remove(key);
      steps.push("delete_storage");
    } catch (error) {
      return fail(steps.includes("delete_stores") ? "delete_storage" : "delete_stores", error);
    }
    if (this.#d.origins && used) {
      for (const origin of new Set([...used, ...orphans])) {
        try {
          // The permissions API is an extension promise: bounded, so a call that never answers cannot hold the latch (a failure is logged, the rest goes on).
          await withTimeout(() => this.#d.origins!.remove(origin));
        } catch (error) {
          logger?.warn("a host permission could not be given up after clearing", { errorName: error instanceof Error ? error.name : "error" });
        }
      }
      steps.push("release_permissions");
    }
    return { status: "cleared", steps, cleanup, tagsLeft: left };
  }
}
