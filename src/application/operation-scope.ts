import { ClearInProgressError, type ClearGate } from "./clear-latch";

/** One request owns its timer, cancellation and cooperating child tasks. Wrap an
 * uninterruptible external wait in untilAborted before registering it here. */
export class OperationScope {
  readonly #controller = new AbortController();
  readonly #tasks: Promise<unknown>[] = [];
  readonly #release: (() => void) | undefined;
  readonly #timer: ReturnType<typeof setTimeout>;
  readonly signal: AbortSignal;

  constructor(options: { latch?: ClearGate | undefined; index?: boolean; signal?: AbortSignal | undefined; timeoutMs: number }) {
    const { latch, signal } = options;
    this.signal = signal ? AbortSignal.any([signal, this.#controller.signal]) : this.#controller.signal;
    const stop = (reason: "index" | "all") => {
      if (options.index || reason === "all") this.#controller.abort(new ClearInProgressError("request", reason));
    };
    this.#release = latch?.onHold?.(stop);
    if (latch?.held()) stop(latch.reason?.() ?? "all");
    this.#timer = setTimeout(() => this.#controller.abort(new DOMException("Request timed out", "TimeoutError")), options.timeoutMs);
  }

  track<T>(task: Promise<T>): Promise<T> {
    this.#tasks.push(task.catch(() => undefined));
    return task;
  }

  async close(): Promise<void> {
    this.#controller.abort();
    clearTimeout(this.#timer);
    this.#release?.();
    await Promise.all(this.#tasks);
  }
}
