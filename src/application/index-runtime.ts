import { ModelNotConfiguredError, untilAborted, vectorVersion, type EmbeddingProvider, type JsonValue, type MailRef, type VectorRecord, type VectorStore } from "../domain";
import { DestinationChangedError } from "./consent";
import { type GuardedActions } from "./guarded-actions";
import { JobFailureError } from "./job-runner";
import { refInFuture } from "./onboarding-store";
import { READ_PERMISSIONS } from "./permission-requests";
import { INDEX_JOB_KIND, INDEX_WORKFLOW_ACTIONS, INDEX_SELECTION_COLLECTION, type FutureConsent, type FutureOrigin, vectorId, INDEX_SCAN_COLLECTION, type IndexingServiceOptions, type Gate } from "./index-contracts";

/** One generation and egress gate shared by every component of an index. */
export class IndexRuntime {
  readonly #o: IndexingServiceOptions;
  constructor(options: IndexingServiceOptions) {
    this.#o = options;
  }

  get generation(): number { return this.#generation; }
  /** The operation generation: `clear()` moves it, and every effect checks that it is unchanged (invariant (c)). */
  #generation = 0;
  /**
   * Fires when the generation moves (`cancelAll`, a clear's first synchronous step), then is replaced: every egress of the generation it belongs to
   * sends with it (`#sendSignal`), so a request still on its way when a clear begins (the transport's permission read) is not sent, although the
   * job runner aborts its jobs only later in the clear.
   */
  #epoch = new AbortController();
  /** Direct `indexMessages` calls and scans in flight: `clear()` aborts them and waits for them. */
  readonly #direct = new Set<{ controller: AbortController; settled: Promise<void>; future: boolean }>();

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
   * vectors, the jobs and the persisted selections stay until `deleteStores`, the store-deletion step. `signal`: the caller stopped waiting (the
   * clear's deadline) and has given the latch back, so the jobs that exist from then on are not this cancellation's and are left alone.
   */
  async cancelAll(signal?: AbortSignal): Promise<void> {
    await this.#cancelWork(false, signal);
  }

  async #cancelWork(indexOnly: boolean, signal?: AbortSignal): Promise<void> {
    this.#generation++;
    const inflight = [...this.#direct];
    for (const run of inflight) run.controller.abort(new Error("cleared"));
    // After the direct operations (their own abort reason stands): the epoch stops every other egress of the old generation, the job batches'.
    this.#epoch.abort(new JobFailureError("cleared"));
    this.#epoch = new AbortController();
    // In-flight work settles before anything is deleted: a start that passed its generation check just before the bump
    // has its submit land before the job store is emptied, which then removes it, instead of after.
    await Promise.all(inflight.map((run) => run.settled));
    if (!indexOnly) await this.#o.jobs.cancelAll(signal);
  }

  /**
   * Deletes every vector, every job, every persisted selection and the scan cursor (AC-EMB-6; the index part of AC-SEC-5's store deletion). Idempotent.
   * `signal` (Clear all's deadline): checked right before each deletion, so once it fired no further one starts (it rejects with the signal's reason).
   */
  async deleteStores(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.#o.jobs.clearAll(signal);
    await this.#deleteIndex(signal);
  }

  async #deleteIndex(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.#o.vectors.clear();
    signal?.throwIfAborted();
    await this.#o.records.clear(INDEX_SELECTION_COLLECTION);
    signal?.throwIfAborted();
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
  async tracked<T>(external: AbortSignal | undefined, body: (signal: AbortSignal, generation: number) => Promise<T>, options: { future?: boolean } = {}): Promise<T> {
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
  async egress<T>(gate: Gate, effect: () => Promise<T>, refs?: readonly MailRef[]): Promise<T> {
    // the permission read ends with the work's signal even when the extension promise never settles.
    if (!(await untilAborted(this.#o.permissions.has([...READ_PERMISSIONS]), gate.wait ?? gate.signal))) throw new JobFailureError("permission_denied");
    // E2': work sourced from the opt-in re-reads the consent record here, next to the permission, and checks it in the same synchronous step as the rest.
    const consent = gate.future ? await this.readConsent() : undefined;
    if (this.#o.mail.isAccountActive && refs) {
      const ids = new Set(refs.map(ref => ref.accountId));
      const active = await untilAborted(Promise.all([...ids].map(id => this.#o.mail.isAccountActive!(id))), gate.wait ?? gate.signal);
      if (active.some(enabled => !enabled)) throw new JobFailureError("account_inactive");
    }
    gate.signal?.throwIfAborted();
    if (!gate.actions.isLive()) throw new JobFailureError("revoked");
    if (gate.generation !== this.#generation) throw new JobFailureError("cleared");
    if (gate.future && consent) this.checkConsent(gate.future, consent, refs);
    // A failure of the effect after the generation moved, while the work's own signal is still live (the epoch of `sendSignal` aborted its request),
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
  sendSignal(gate: Pick<Gate, "signal" | "generation">): AbortSignal {
    const epoch = gate.generation === this.#generation ? this.#epoch.signal : AbortSignal.abort(new JobFailureError("cleared"));
    return gate.signal ? AbortSignal.any([gate.signal, epoch]) : epoch;
  }

  async readConsent(): Promise<FutureConsent> {
    // No consent source: nothing sourced from the opt-in may send (fail closed).
    if (!this.#o.futureConsent) throw new JobFailureError("future_indexing_off");
    return this.#o.futureConsent();
  }

  /**
   * E2': the four checks, synchronous. The opt-in is on; the epoch is the one the operation was created under; the destination is
   * the one it was created for; and every message of the batch is in a folder the opt-in names now.
   */
  checkConsent(origin: FutureOrigin, consent: FutureConsent, refs?: readonly MailRef[]): void {
    if (!consent.enabled) throw new JobFailureError("future_indexing_off");
    if (consent.epoch !== origin.epoch || consent.destination !== origin.destination) throw new JobFailureError("future_consent_changed");
    if (refs?.some((ref) => !refInFuture(consent, ref))) throw new JobFailureError("future_out_of_scope");
  }

  async ready(actions: GuardedActions, signal: AbortSignal | undefined, expectedDestination?: string): Promise<EmbeddingProvider> {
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
  /**
   * Re-keys a vector to the current ref of its message: the same values and content hash under `vectorId(space, ref)` (the record's own space), carrying
   * the metadata of the place the message is at now, and the old key dropped, as ONE conditional `vectors.replaceIf` (one transaction): a failure or a
   * suspension can never leave the vector under both keys (a duplicate hit in search) or under neither. A vector the destination already has (the moved
   * copy was indexed on its own) is left as it is and the old one is simply dropped.
   *
   * The change expects, in its own transaction, that the source is still the record that was read (`from`: space, content hash, metadata with
   * its `indexedAt`) and that the destination is still what this call read (absent, or the record it found). When either changed meanwhile (a job wrote
   * a fresh vector at the destination, or re-embedded the source) the change is a no-op, and the decision is taken once more from fresh reads: a source
   * that changed is left to its newer writer, a destination that appeared keeps its record and only the source is dropped. Returns the id written,
   * or `undefined` when nothing was written. Used by the batch refresh and by the scan.
   */
  async rekey(gate: Gate, from: VectorRecord, ref: MailRef, consentRefs?: readonly MailRef[]): Promise<string | undefined> {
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
      const [outcome] = await this.egress(gate, () => vectors.replaceIf([change]), consentRefs);
      if (outcome === "applied") return (change.put?.length ?? 0) === 0 ? undefined : to;
    }
    return undefined;
  }
}
