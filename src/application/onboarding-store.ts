import type { MailFolderRef, MailRef, SettingsStorage } from "../domain";
import { ClearInProgressError, type ClearGate } from "./clear-latch";

/** `storage.local` keys of the onboarding and the future-indexing opt-in. Both sit under `tbas.`, so "clear all local data" removes them. */
export const ONBOARDING_KEY = "tbas.onboarding";
export const FUTURE_INDEXING_KEY = "tbas.indexing.future";
/**
 * The `JobHold.requires` of a job the wizard's confirmation creates: it may run only once the completion record (`OnboardingState.completedAt`,
 * equal to the hold's `token`) is durably stored.
 */
export const ONBOARDING_COMMIT_HOLD = "onboarding-commit";

interface OnboardingState {
  /** The onboarding tab was opened by the install event (so a second event opens nothing). */
  opened: boolean;
  /** The user confirmed the review step: until then nothing runs on its own (AC-ONB-6). */
  completed: boolean;
  completedAt?: number;
}

/** Why a feature the user switched on was switched off again, for the label the settings page shows (AC-PERM-2). */
type DisabledReason = "mail_permission_removed" | "endpoint_permission_removed" | "embedding_not_configured" | "embedding_changed";

/**
 * The user's opt-in to index new mail (AC-ONB-4), stored at the review step's confirmation and nowhere else: the folders
 * (exact account and path pairs) whose new mail is embedded. It is a persisted activation of a defined scope (spec 11.1), not
 * a grant of authority: every new message still goes through `GuardedActions` under the `index-job` workflow's allow-list.
 */
export interface FutureIndexing {
  enabled: boolean;
  folders: MailFolderRef[];
  /**
   * The consent epoch (E2'): one counter for the whole record `{epoch, destination, folders}`. Every change of the opt-in (it is
   * switched off, its folders change, its destination changes, or it is switched on again) increments it. Everything that sends mail
   * text on the strength of the opt-in (a queued or resumed job, a direct small batch) carries the epoch it was created under and
   * is refused at the egress gate once the epoch is no longer the current one. A record written before epochs existed reads as 0.
   */
  epoch: number;
  enabledAt?: number;
  /**
   * The `consentKey` of the embedding configuration the user reviewed when they opted in (invariant E2): the provider, the endpoint
   * and the model that were shown on the review step. A new-mail event is embedded only while the configuration is still this one.
   */
  destination?: string;
  /** Set when the feature was switched off because something it depends on went away; cleared when the user enables it again. */
  disabled?: { reason: DisabledReason; at: number };
}

/** The input of `complete`: the epoch is the store's to assign. */
type FutureIndexingInput = Omit<FutureIndexing, "epoch"> & { epoch?: number };

const sameFolders = (a: readonly MailFolderRef[], b: readonly MailFolderRef[]): boolean => {
  const key = (f: MailFolderRef) => JSON.stringify([f.accountId, f.path]);
  const left = new Set(a.map(key));
  const right = new Set(b.map(key));
  return left.size === right.size && [...left].every((k) => right.has(k));
};

const isRecord = (candidate: unknown): candidate is Record<string, unknown> => typeof candidate === "object" && candidate !== null && !Array.isArray(candidate);

function parseFolders(value: unknown): MailFolderRef[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((f) => (isRecord(f) && typeof f.accountId === "string" && f.accountId !== "" && typeof f.path === "string" && f.path !== "" ? [{ accountId: f.accountId, path: f.path }] : []));
}

/** Whether a new message's folder is one the user chose. Exact account and path: `/Inbox` of another account is out of scope. */
export const refInFuture = (future: Pick<FutureIndexing, "folders">, ref: Pick<MailRef, "accountId" | "folderPath">): boolean => future.folders.some((f) => f.accountId === ref.accountId && f.path === ref.folderPath);

/**
 * The onboarding flags and the future-indexing opt-in, in `storage.local`. Nothing here is a secret. A damaged record reads as
 * the default (not onboarded, no future indexing): the default never starts anything.
 */
export class OnboardingStore {
  /** Finish unrelated setup without touching indexing consent or the token of a held indexing job. */
  finishWithoutIndexing(): Promise<void> {
    const under = this.#barrier;
    return this.#serial(async () => {
      const state = await this.state();
      this.#current(under);
      await this.#storage.set(ONBOARDING_KEY, { ...state, completed: true });
    });
  }

  readonly #storage: SettingsStorage;
  /** Called after the opt-in CHANGED or ended up off (the wizard completed without it, it was switched off, its folders or destination changed) with the epoch it SUPERSEDED: the new-mail jobs of that epoch or an older one are cancelled there, never a job of a newer epoch. A failure of it never fails the write. */
  readonly #onWithdrawn: ((supersededEpoch: number) => Promise<unknown>) | undefined;
  /** Called synchronously BEFORE a change of the opt-in is written (and so before its epoch can be read by anything): the direct new-mail operations of the old epoch are aborted there, with no await between the decision and the abort. */
  readonly #onChanging: (() => void) | undefined;
  readonly #latch: ClearGate | undefined;
  /** Writes of the state record run one at a time: two events cannot both read "not opened" and both open a tab. */
  #queue: Promise<unknown> = Promise.resolve();
  /**
   * The clear barrier's epoch (E4): `barrier()` moves it. A mutation remembers the value it was ENQUEUED under and checks it again, inside
   * the serialized write and right before the storage call, so an operation older than the barrier can never commit after it.
   */
  #barrier = 0;

  constructor(storage: SettingsStorage, options: { onFutureWithdrawn?: (supersededEpoch: number) => Promise<unknown>; onFutureChanging?: () => void; latch?: ClearGate } = {}) {
    this.#storage = storage;
    this.#onWithdrawn = options.onFutureWithdrawn;
    this.#onChanging = options.onFutureChanging;
    this.#latch = options.latch;
  }

  async #withdrawn(supersededEpoch: number): Promise<void> {
    await this.#onWithdrawn?.(supersededEpoch).catch(() => undefined);
  }

  /** The clear barrier (E4): every mutation enqueued before this call is refused when its turn comes (`ClearInProgressError`) and commits nothing. */
  barrier(): void {
    this.#barrier++;
  }

  /** Resolves when every mutation enqueued so far has settled (committed, refused or failed): "Clear all local data" awaits it before it sweeps the namespace. */
  async idle(): Promise<void> {
    await this.#queue;
  }

  /** Throws unless this mutation is still current: not older than the barrier and not inside a clear. */
  #current(enqueuedUnder: number): void {
    if (enqueuedUnder !== this.#barrier || this.#latch?.held()) throw new ClearInProgressError("storing the onboarding state");
  }

  async state(): Promise<OnboardingState> {
    const candidate = await this.#storage.get(ONBOARDING_KEY);
    if (!isRecord(candidate)) return { opened: false, completed: false };
    return { opened: candidate.opened === true, completed: candidate.completed === true, ...(typeof candidate.completedAt === "number" ? { completedAt: candidate.completedAt } : {}) };
  }

  /** Claims the right to open the onboarding tab: true once, and only the first time (the claim is persisted before the tab opens). */
  claimOpen(): Promise<boolean> {
    return this.#serial(async () => {
      const state = await this.state();
      if (state.opened) return false;
      await this.#storage.set(ONBOARDING_KEY, { ...state, opened: true });
      return true;
    });
  }

  /** Gives the claim back when opening the tab failed, so the user is not left without an onboarding. */
  releaseOpen(): Promise<void> {
    return this.#serial(async () => {
      const state = await this.state();
      await this.#storage.set(ONBOARDING_KEY, { ...state, opened: false });
    });
  }

  /**
   * Records the confirmation: the wizard is complete and the future-indexing choice (`undefined`: off) takes effect. The consent record
   * is written with the epoch of the change (E2'): the previous epoch when nothing about the opt-in changed (the same folders and
   * destination, still on), one more otherwise. The completion flag and the consent record are written in ONE `storage.local.set`
   * (`setMany`), which is atomic: a failed write leaves the previous flag and the previous consent exactly as they were, and there is
   * never a moment where the new consent is active under the old flag or the reverse. A change aborts the direct new-mail operations of
   * the old epoch before it is written and cancels the new-mail jobs of the old epoch (not of a newer one) after.
   */
  complete(options: { future?: FutureIndexingInput; at: number }): Promise<void> {
    const under = this.#barrier;
    return this.#serial(async () => {
      this.#current(under);
      const state = await this.state();
      const before = await this.future();
      const next: FutureIndexingInput = options.future ?? { enabled: false, folders: [] };
      const changed = before.enabled !== next.enabled || before.destination !== next.destination || !sameFolders(before.folders, next.folders);
      // Checked again right before the write: nothing that was enqueued before a clear barrier commits after it.
      this.#current(under);
      if (changed) this.#onChanging?.();
      await this.#storage.setMany({
        [FUTURE_INDEXING_KEY]: { ...next, epoch: changed ? before.epoch + 1 : before.epoch },
        [ONBOARDING_KEY]: { ...state, completed: true, completedAt: options.at },
      });
      if (changed || next.enabled !== true) await this.#withdrawn(before.epoch);
    });
  }

  async future(): Promise<FutureIndexing> {
    const candidate = await this.#storage.get(FUTURE_INDEXING_KEY);
    if (!isRecord(candidate)) return { enabled: false, folders: [], epoch: 0 };
    const epoch = typeof candidate.epoch === "number" && Number.isSafeInteger(candidate.epoch) && candidate.epoch >= 0 ? candidate.epoch : 0;
    const disabled = isRecord(candidate.disabled) && typeof candidate.disabled.reason === "string" && typeof candidate.disabled.at === "number" ? { reason: candidate.disabled.reason as DisabledReason, at: candidate.disabled.at } : undefined;
    return { enabled: candidate.enabled === true, folders: parseFolders(candidate.folders), epoch, ...(typeof candidate.enabledAt === "number" ? { enabledAt: candidate.enabledAt } : {}), ...(typeof candidate.destination === "string" && candidate.destination !== "" ? { destination: candidate.destination } : {}), ...(disabled ? { disabled } : {}) };
  }

  /**
   * Switches future indexing off and says why. A no-op (nothing written) when it is not on.
   *
   * `observedEpoch`: the consent epoch the caller's decision was based on (the record it read before it judged the destination, the permission or a
   * failure). It is compared with the stored epoch INSIDE the serialized mutation, after the read of the current record: a decision made about an
   * older consent is stale, and it must not switch off a newer one (the user may have re-confirmed the wizard in between). A mismatch writes nothing and
   * answers `false`. It is REQUIRED: a caller states which consent it judged, so a stale read can never mutate a newer record. The one user action that
   * has no earlier read to name (a settings change that moves the destination) uses `disableFutureIfDestinationDiffers`, which decides inside the mutation.
   */
  disableFuture(reason: DisabledReason, at: number, observedEpoch: number): Promise<boolean> {
    const under = this.#barrier;
    return this.#serial(async () => {
      this.#current(under);
      const future = await this.future();
      if (!future.enabled) return false;
      if (future.epoch !== observedEpoch) return false;
      return this.#switchOff(future, reason, at, under);
    });
  }

  /**
   * The embedding configuration was saved or removed: if the opt-in is on for a destination other than `destination` (`undefined`: no embedding endpoint
   * is configured now), it is switched off at once (a new epoch, `embedding_changed`, or `embedding_not_configured` when nothing is configured), so what
   * the settings page says and what new mail does agree from the moment of the change and not only at the next delivery. The comparison is made inside the
   * serialized mutation against the record as it is then: a consent the user re-confirmed for this very destination is left alone. Answers whether it switched off.
   */
  disableFutureIfDestinationDiffers(destination: string | undefined, at: number): Promise<boolean> {
    const under = this.#barrier;
    return this.#serial(async () => {
      this.#current(under);
      const future = await this.future();
      if (!future.enabled || future.destination === destination) return false;
      return this.#switchOff(future, destination === undefined ? "embedding_not_configured" : "embedding_changed", at, under);
    });
  }

  /** The one write that switches the opt-in off (inside a serialized mutation, after the caller's checks): the consent epoch moves and the old epoch's jobs are withdrawn. */
  async #switchOff(future: FutureIndexing, reason: DisabledReason, at: number, under: number): Promise<boolean> {
    this.#current(under);
    this.#onChanging?.();
    await this.#storage.set(FUTURE_INDEXING_KEY, { ...future, enabled: false, epoch: future.epoch + 1, disabled: { reason, at } });
    await this.#withdrawn(future.epoch);
    return true;
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => undefined);
    return run;
  }
}
