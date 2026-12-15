/** Shared, FIFO capacity for workflows that use a model. */
export class ModelCapacity {
  readonly #limit: number;
  #active = 0;
  readonly #queue: Array<{ resolve: (release: () => void) => void; reject: (reason: unknown) => void; signal?: AbortSignal; abort: () => void }> = [];

  constructor(limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("capacity must be a positive integer");
    this.#limit = limit;
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve, reject, signal,
        abort: () => {
          const index = this.#queue.indexOf(waiter);
          if (index >= 0) this.#queue.splice(index, 1);
          reject(signal?.reason);
        },
      };
      this.#queue.push(waiter);
      signal?.addEventListener("abort", waiter.abort, { once: true });
      this.#drain();
    });
  }

  async run<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    const release = await this.acquire(signal);
    try {
      signal?.throwIfAborted();
      return await work();
    } finally {
      release();
    }
  }

  #drain(): void {
    while (this.#active < this.#limit && this.#queue.length > 0) {
      const waiter = this.#queue.shift()!;
      waiter.signal?.removeEventListener("abort", waiter.abort);
      this.#active++;
      let released = false;
      waiter.resolve(() => {
        if (released) return;
        released = true;
        this.#active--;
        this.#drain();
      });
    }
  }
}
