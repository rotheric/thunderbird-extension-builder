// The host's record of guarded mail mutations still on their way (AC-CONS-15). A mail write that has reached the mail API cannot be called back: until
// it settles, nobody knows whether its effect (a tag) is on the message. `GuardedActions` registers here every raw mail mutation made under a workflow
// or a module scope, so "Clear all local data" can wait for them before it looks at any ledger, and count what has not settled as left. A module
// keeps no list of its own: what it writes through its host-minted actions is tracked for it.

/** How long Clear all waits for tracked mutations to settle before it counts the rest as left. */
const MUTATION_SETTLE_MS = 5_000;

export class InflightMutations {
  /** Each pending mutation and the number of messages it concerns. */
  readonly #pending = new Map<Promise<unknown>, number>();

  constructor(private readonly settleMs: number = MUTATION_SETTLE_MS) {}

  /** Runs `effect` (a raw mail mutation concerning `messages` messages) and keeps it registered until it settles, fulfilled or rejected. */
  track<T>(messages: number, effect: () => Promise<T>): Promise<T> {
    const running = Promise.resolve().then(effect);
    const entry = running.then(() => undefined, () => undefined);
    this.#pending.set(entry, Math.max(1, messages));
    void entry.then(() => this.#pending.delete(entry));
    return running;
  }

  /**
   * Waits until every mutation registered so far has settled, or the deadline passed, whichever is first. Resolves how many messages the mutations
   * that are still unsettled concern (0 when all settled). Never rejects. A mutation registered after the call is not waited for.
   */
  async settled(): Promise<number> {
    const waited = [...this.#pending.keys()];
    if (waited.length === 0) return 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(waited), new Promise<void>((resolve) => (timer = setTimeout(resolve, this.settleMs)))]);
    clearTimeout(timer);
    let left = 0;
    for (const entry of waited) left += this.#pending.get(entry) ?? 0;
    return left;
  }
}
