/** Single-consumer async queue: `push` never blocks, iteration ends after `close`. */
export class AsyncQueue<T> implements AsyncIterable<T> {
  #items: T[] = [];
  #waiting: ((r: IteratorResult<T>) => void) | null = null;
  #closed = false;

  push(item: T): void {
    if (this.#closed) return;
    if (this.#waiting) {
      const resolve = this.#waiting;
      this.#waiting = null;
      resolve({ value: item, done: false });
    } else this.#items.push(item);
  }

  /** Removes the items not yet consumed for which `drop` is true. */
  drop(drop: (item: T) => boolean): void {
    this.#items = this.#items.filter((item) => !drop(item));
  }

  /** Whether items are queued that no consumer has taken yet. */
  hasPending(): boolean {
    return this.#items.length > 0;
  }

  /** Replaces everything not yet consumed, also after `close`: the consumer drains `items`, then ends. */
  replacePending(items: T[]): void {
    this.#items = [...items];
  }

  close(): void {
    this.#closed = true;
    if (this.#waiting) {
      const resolve = this.#waiting;
      this.#waiting = null;
      resolve({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const item = this.#items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.#closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          this.#waiting = resolve;
        });
      },
    };
  }
}
