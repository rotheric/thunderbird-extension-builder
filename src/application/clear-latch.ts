import type { RecordStore } from "../domain";

/** What a clear is clearing: the index only (settings' "Clear index"), or all local data. */
export type ClearReason = "index" | "all";

/** The words for what is being cleared, as a clause that starts a sentence once capitalised ("local data is being cleared"). */
const clearingPhrase = (reason: ClearReason | undefined): string => (reason === "index" ? "the index is being cleared" : "local data is being cleared");
/** `clearingPhrase` as the start of a sentence. */
export const clearingSentence = (reason: ClearReason | undefined): string => {
  const phrase = clearingPhrase(reason);
  return phrase[0]!.toUpperCase() + phrase.slice(1);
};

/**
 * The clearing latch (invariant E4): set by "Clear all local data" before its first step and released after its last. While it is
 * set no NEW work starts in the background: the new-mail indexer, `IndexingService.start` / `indexMessages` / `submitRefs`,
 * `JobRunner.submit` / `resume` / `rebuild` (and the runner starts no queued job) and the MCP restore and sync all refuse.
 * Nested holds are counted, so two overlapping clears cannot release each other's latch. Every hold says WHAT is being cleared (`ClearReason`), so a refusal
 * tells the truth: "Clear index" holds it for the index (jobs and vectors) only, "Clear all local data" for everything; while both hold it, it is everything.
 */
export class ClearLatch {
  readonly #holds: ClearReason[] = [];
  readonly #listeners = new Set<(reason: ClearReason) => void>();
  #generation = 0;
  #all = new AbortController();
  readonly #writes = new Set<Promise<unknown>>();
  #revokerTaken = false;

  /** Capture at dispatch. A completed clear never revives a signal held by an earlier operation. */
  allSignal(): AbortSignal {
    return this.#all.signal;
  }

  /** A write already handed to storage cannot be aborted. Drain it before deleting local records. */
  async write<T>(commit: () => Promise<T>): Promise<T> {
    this.#all.signal.throwIfAborted();
    return this.#tracked(commit);
  }

  /**
   * The one latch-exempt write, as a capability handed out once (the composition gives it to `WorkflowGrants`): a write that only takes consent
   * away (a workflow grant switched off) is not refused while a clear holds the latch, so it is durable whatever the clear ends with (an unforced
   * clear that stops early deletes nothing). Drained like every write. No other code can obtain one.
   */
  revoker(): <T>(commit: () => Promise<T>) => Promise<T> {
    if (this.#revokerTaken) throw new Error("the clear latch's revoker was already handed out");
    this.#revokerTaken = true;
    return (commit) => this.#tracked(commit);
  }

  async #tracked<T>(commit: () => Promise<T>): Promise<T> {
    const pending = commit();
    this.#writes.add(pending);
    try {
      return await pending;
    } finally {
      this.#writes.delete(pending);
    }
  }

  async drainWrites(): Promise<void> {
    await Promise.allSettled(this.#writes);
  }

  /**
   * How many clears have started (every `hold` counts, released or not). It only grows, so "a clear started since I looked" is a comparison
   * of two numbers that stays true after the latch is released.
   */
  generation(): number {
    return this.#generation;
  }

  /** True while any clear holds the latch. */
  held(): boolean {
    return this.#holds.length > 0;
  }

  /** What is being cleared: everything when any hold is for everything, the index when only index holds are there, `undefined` when nothing is. */
  reason(): ClearReason | undefined {
    return this.#holds.length === 0 ? undefined : this.#holds.includes("all") ? "all" : "index";
  }

  /** Takes the latch for `reason` (default: everything); the returned function gives it back (once). */
  hold(reason: ClearReason = "all"): () => void {
    this.#generation++;
    this.#holds.push(reason);
    if (reason === "all") this.#all.abort(new ClearInProgressError("background work"));
    // Synchronously, before the clear's first await: work registered with `onHold` (an in-flight search) is aborted while the hold is taken, so
    // it cannot send anything once a clear has begun. A listener that throws does not keep the others from running, nor the clear from starting.
    for (const listener of [...this.#listeners]) {
      try {
        listener(reason);
      } catch {
        // a listener's failure is its own
      }
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#holds.splice(this.#holds.indexOf(reason), 1);
      if (reason === "all" && !this.#holds.includes("all")) this.#all = new AbortController();
    };
  }

  /** Calls `listener` synchronously inside every `hold` (any reason) until the returned function is called. */
  onHold(listener: (reason: ClearReason) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }
}

/** What a gate sees of the latch: whether it is set, and (when the gate says) what is being cleared. */
export interface ClearGate {
  allSignal?(): AbortSignal;
  held(): boolean;
  reason?(): ClearReason | undefined;
  /** The count of clears started so far (`ClearLatch.generation`); see `observeClear`. */
  generation?(): number;
  /** Registers work to abort, synchronously, when a clear takes the latch (`ClearLatch.onHold`). */
  onHold?(listener: (reason: ClearReason) => void): () => void;
}

/**
 * The rule for an operation that reads stores across awaits and must not show what a clear emptied or half-emptied: it OBSERVES the latch
 * from its start, it does not sample it. A boolean check ("is it held now?") misses a clear that started AND finished between two check
 * points: the latch is free again, yet the data the operation read before, during or after is from before the wipe. Use generations, not booleans:
 * `const cleared = observeClear(gate)` before the first await, then `cleared()` wherever the operation would have asked `held()`; it is true when
 * a clear holds the latch now OR any clear started since `observeClear` was called. A gate without `generation` can only answer `held()`.
 * Read the clear generation at the request site, before any await, including the wait in a queue: an observation taken when a queued job
 * starts misses a clear that ran while the job waited, and the job then writes back what that clear deleted.
 */
export function observeClear(gate: ClearGate | undefined): () => boolean {
  if (gate === undefined) return () => false;
  const since = gate.generation?.();
  return () => gate.held() || (since !== undefined && gate.generation?.() !== since);
}

/** Thrown by an operation that refuses to start while local data (or only the index) is being cleared. */
export class ClearInProgressError extends Error {
  override readonly name = "ClearInProgressError";
  constructor(what: string, readonly reason: ClearReason = "all") {
    super(`${what} was refused: ${clearingPhrase(reason)}`);
  }
}

/** `refuseWhileClearing` for an observation (`observeClear`): throws `ClearInProgressError` when a clear holds the latch now or started since the observation. */
export function refuseIfCleared(cleared: () => boolean, gate: ClearGate | undefined, what: string): void {
  if (cleared()) throw new ClearInProgressError(what, gate?.reason?.() ?? "all");
}

/** Throws `ClearInProgressError` when `gate` is set. */
export function refuseWhileClearing(gate: ClearGate | undefined, what: string): void {
  if (gate?.held()) throw new ClearInProgressError(what, gate.reason?.() ?? "all");
}

/**
 * The records view the host hands to modules (AC-HARD-5): every write that can create a record (`put`, `putIfAbsent`, `update`) goes through
 * `ClearLatch.write`, so it is refused once a Clear all began and one already handed to the store is drained before the clear deletes the records.
 * Reads and deletes pass through: a delete recreates nothing, and Clear all's own module cleanup deletes ledger entries while the clear runs.
 */
export function latchedRecords(base: RecordStore, latch: Pick<ClearLatch, "write">): RecordStore {
  return {
    get: (c, k) => base.get(c, k),
    put: (c, k, v) => latch.write(() => base.put(c, k, v)),
    putIfAbsent: (c, k, v) => latch.write(() => base.putIfAbsent(c, k, v)),
    update: (c, k, fn) => latch.write(() => base.update(c, k, fn)),
    delete: (c, k) => base.delete(c, k),
    list: (c, o) => base.list(c, o),
    listKeys: (c, o) => base.listKeys(c, o),
    deleteIf: (c, k, keep) => base.deleteIf(c, k, keep),
    clear: (c) => base.clear(c),
  };
}
