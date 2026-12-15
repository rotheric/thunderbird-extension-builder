import { ModelError, type Clock, type Logger, type MailFolderRef, type NewMailEvent } from "../domain";
import { ClearInProgressError, observeClear, type ClearGate } from "./clear-latch";
import type { ActionsScope } from "./guarded-actions";
import type { FutureOrigin } from "./indexing-service";
import { JobFailureError, type JobView } from "./job-runner";
import { refInFuture, type OnboardingStore } from "./onboarding-store";

export type NewMailOutcome =
  /** Nothing was read, embedded or started: the wizard was not confirmed (AC-ONB-6), future indexing is off, the event is out of scope, or local data is being cleared. */
  | { status: "ignored"; reason: "onboarding_incomplete" | "future_indexing_off" | "out_of_scope" | "clearing" | "consent_changed" }
  /** The event was made durable as an index job over exactly its messages, BEFORE anything was read or sent for it. The runner works it off in batches and resumes it after a suspension. */
  | { status: "queued"; job: JobView }
  /** The event could not be made a job (`permission_denied`, `embedding_changed`, `not_configured`, `policy_denied`, ...): a code, never a message. */
  | { status: "failed"; reason: string };

/**
 * The consent a delivery arrived under (E2'), read when Thunderbird fired the event, and the clear observation taken at that moment (`cleared`, class xxii:
 * true once a clear held the latch or started since the arrival). Opaque to the adapter. `undefined` once resolved: the read failed.
 */
export type NewMailArrival = Promise<{ epoch: number; folders: MailFolderRef[]; enabled: boolean; completed: boolean; cleared: () => boolean } | undefined>;

/** What every operation the indexer starts carries: its authority, the destination it was told about and the consent epoch it was created under (E2'). */
export interface NewMailContext {
  actions: ActionsScope["actions"];
  expectedDestination?: string;
  future: FutureOrigin;
}

export interface NewMailIndexerOptions {
  store: OnboardingStore;
  /** Makes these messages a durable index job (`IndexingService.submitRefs`), under the `index-job` workflow's authority and the consent checks. Called with the actions of a scope minted per event and revoked when it ends. */
  submit: (refs: NewMailEvent["refs"], context: NewMailContext) => Promise<JobView>;
  /** A fresh revocable scope of the `index-job` workflow (`GuardedActionsHost.workflowScope(INDEX_WORKFLOW_ID)`). Used for indexing and for nothing else. */
  authority: () => ActionsScope;
  /** Whether the embedding endpoint's host permission is granted now. Checked before anything is read; `false` switches the opt-in off. */
  endpointAllowed?: () => Promise<boolean>;
  /**
   * The `consentKey` of the embedding configuration now (`undefined`: none). The opt-in stores the key of the configuration the
   * user reviewed; an event is embedded only while the two are equal (invariant E2).
   */
  destination?: () => Promise<string | undefined>;
  /** Invariant E4: while "Clear all local data" holds it, an event does nothing. */
  latch?: ClearGate;
  clock: Clock;
  logger?: Logger;
}

/**
 * Future indexing (AC-ONB-4): a new message in a folder the user chose is embedded, and nothing else is. The gates, in order:
 * local data is not being cleared (E4), the wizard was confirmed (AC-ONB-6: before that, a new-mail event does nothing at all),
 * the user opted in to future indexing, the message's folder is one of the chosen folders, the embedding endpoint's host
 * permission is granted (E1), and the embedding configuration is still the one the user reviewed when they opted in (E2: a
 * changed provider, endpoint or model switches the opt-in off with the reason `embedding_changed` and embeds nothing). Only the
 * in-scope messages are passed on, so an out-of-scope event makes no mail read and no provider call.
 *
 * Durability: EVERY delivery is made an index job over exactly its messages (`IndexingService.submitRefs`) before anything is read or sent for it. The
 * event page can be suspended (about 30 s; a `fetch` does not keep it alive) at any await, and a delivery held only in memory is lost with it; a
 * job is in the store, the wake alarm resumes it and the runner works it off one batch at a time. The same refs make the same job, so an event
 * delivered twice is one job. The embedding itself is `IndexingService`'s job batch under the `index-job` workflow's authority, whose allow-list
 * (`mail_search`, `mail_read`, `index_embed`) the policy checks before every message; that authority is minted here for this one purpose and never
 * offered to anything else.
 *
 * Events are processed one at a time, in arrival order: a burst queues instead of running in parallel, and each event's
 * actions are revoked when it ends.
 */
export class NewMailIndexer {
  readonly #o: NewMailIndexerOptions;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: NewMailIndexerOptions) {
    this.#o = options;
  }

  /**
   * What the consent was when the delivery ARRIVED: whether the wizard was confirmed, whether the opt-in was on, and its epoch (E2'). The reads are
   * started here, synchronously, before the event waits behind any other (the epoch first), and the answer travels with the queue entry. A delivery
   * is judged against the consent it arrived under, never against the consent that happens to hold when its turn comes (arrival-order semantics).
   * (xxii) The clear observation is taken here too, first: a Clear index that starts and finishes while the delivery waits (for its later pages, or
   * behind another event in the queue) is noticed at its turn and before its submit, though the latch is free again by then.
   */
  arrive(): NewMailArrival {
    const cleared = observeClear(this.#o.latch);
    const future = this.#o.store.future();
    const state = this.#o.store.state();
    return Promise.all([future, state]).then(([f, s]) => ({ epoch: f.epoch, folders: f.folders, enabled: f.enabled, completed: s.completed, cleared }), () => undefined);
  }

  /** Gate Thunderbird pagination on both the arrival snapshot and the current opt-in. */
  async eligible(folder: MailFolderRef, arrival: NewMailArrival): Promise<boolean> {
    const seen = await arrival;
    const target = { accountId: folder.accountId, folderPath: folder.path };
    if (!seen?.completed || !seen.enabled || seen.cleared() || !refInFuture(seen, target)) return false;
    const state = await this.#o.store.state();
    const future = await this.#o.store.future();
    return state.completed && future.enabled && future.epoch === seen.epoch && refInFuture(future, target) && !seen.cleared();
  }

  /**
   * Snapshots the consent NOW; call it synchronously from the raw event listener (the `arrival` seam of `NewMailSource.subscribe`) and pass
   * the result to `handle`. A paged delivery is read page by page before `handle` is called, so only the adapter knows when it arrived.
   */
  handle(event: NewMailEvent, arrival: NewMailArrival = this.arrive()): Promise<NewMailOutcome> {
    const run = this.#queue.then(() => this.#handle(event, arrival));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** Resolves when every event that was handed to `handle` so far has been processed (the clear waits for this before it reports). */
  async drain(): Promise<void> {
    await this.#queue;
  }

  async #handle(event: NewMailEvent, arrival: NewMailArrival): Promise<NewMailOutcome> {
    const { store, logger } = this.#o;
    // The consent epoch every judgement below was made about. A switch-off is applied only to THAT epoch (inside the store's serialized write).
    let observed: number | undefined;
    try {
      // (xxii) observed from the ARRIVAL (`arrive()`): a clear that starts AND finishes while this delivery waits or is judged (during its pagination, behind
      // another event, between the consent reads and the submit) is noticed at the submit, though the latch is free again by then; the delivery is dropped,
      // never made a job in the store the user just cleared.
      // Arrival first (E2' arrival-order semantics): a delivery that arrived while the wizard was unconfirmed or the opt-in was off is never embedded,
      // even when the consent is given before its turn; one that arrived under another epoch than the current one is stale.
      const seen = await arrival;
      if (seen === undefined) return { status: "failed", reason: "error" };
      const { cleared } = seen;
      if (cleared()) return { status: "ignored", reason: "clearing" };
      if (!seen.completed) return { status: "ignored", reason: "onboarding_incomplete" };
      if (!seen.enabled) return { status: "ignored", reason: "future_indexing_off" };
      if (!(await store.state()).completed) return { status: "ignored", reason: "onboarding_incomplete" };
      const future = await store.future();
      if (!future.enabled) return { status: "ignored", reason: "future_indexing_off" };
      if (future.epoch !== seen.epoch) return { status: "ignored", reason: "consent_changed" };
      observed = future.epoch;
      const refs = event.refs.filter((ref) => refInFuture(future, ref));
      if (refs.length === 0) return { status: "ignored", reason: "out_of_scope" };
      if (this.#o.endpointAllowed && !(await this.#o.endpointAllowed().catch(() => false))) {
        await store.disableFuture("endpoint_permission_removed", this.#o.clock.now(), future.epoch).catch(() => false);
        return { status: "failed", reason: "permission_denied" };
      }
      // E2: the consent was given for one destination. Anything else (another provider, endpoint or model; an opt-in stored
      // without one) is not consent: the opt-in goes off, labelled, and nothing is read or sent.
      let expectedDestination: string | undefined;
      if (this.#o.destination) {
        const now = await this.#o.destination().catch(() => undefined);
        if (now === undefined || future.destination === undefined || now !== future.destination) {
          await store.disableFuture("embedding_changed", this.#o.clock.now(), future.epoch).catch(() => false);
          return { status: "failed", reason: "embedding_changed" };
        }
        expectedDestination = future.destination;
      }
      // E2': what is started below carries the epoch of the consent record read above. Every embed re-checks it (and the destination, and the
      // folders), and a later change of the opt-in aborts the direct operation and cancels the jobs.
      const origin: FutureOrigin = { epoch: future.epoch, ...(future.destination === undefined ? {} : { destination: future.destination }) };
      const context = (scope: ActionsScope): NewMailContext => ({ actions: scope.actions, future: origin, ...(expectedDestination === undefined ? {} : { expectedDestination }) });
      if (cleared()) return { status: "ignored", reason: "clearing" };
      const scope = this.#o.authority();
      try {
        const job = await this.#o.submit(refs, context(scope));
        logger?.debug("new mail queued as a job", { messages: refs.length });
        return { status: "queued", job };
      } finally {
        scope.revoke();
      }
    } catch (error) {
      if (error instanceof ClearInProgressError) return { status: "ignored", reason: "clearing" };
      const reason = error instanceof JobFailureError ? error.failure.kind : error instanceof ModelError && error.kind === "permission_denied" ? "permission_denied" : "error";
      // A lost permission switches the opt-in off, so the label on the settings page says why nothing is indexed any more: the
      // transport's refusal (E1) is the endpoint's, a `permission_denied` of the batch itself is the mail permission's.
      // Only about the consent record that was read for this event: with none read there is nothing to switch off.
      if (observed !== undefined && reason === "permission_denied") await store.disableFuture(error instanceof ModelError ? "endpoint_permission_removed" : "mail_permission_removed", this.#o.clock.now(), observed).catch(() => undefined);
      if (observed !== undefined && error instanceof JobFailureError && error.failure.kind === "embedding_changed") await store.disableFuture("embedding_changed", this.#o.clock.now(), observed).catch(() => undefined);
      logger?.warn("new mail was not indexed", { reason, ...(error instanceof Error ? { errorName: error.name } : {}) });
      return { status: "failed", reason };
    }
  }
}
