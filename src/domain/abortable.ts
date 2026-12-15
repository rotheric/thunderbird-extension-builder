/**
 * Stops WAITING for `work` when `signal` fires: the returned promise rejects with the signal's reason at once, whether or not `work` ever
 * settles (an extension or network promise that takes no signal, a fetch that never answers). `work` itself is not cancelled, only left
 * behind: its late result or failure is discarded (never an unhandled rejection) and the caller must not act on it. Resolves and rejects
 * exactly as `work` does while the signal has not fired.
 */
export function untilAborted<T>(work: Promise<T> | (() => Promise<T>), signal: AbortSignal | undefined): Promise<T> {
  // A signal that has fired already: a function is never started (nothing is sent for work that was abandoned before it began).
  if (signal?.aborted) {
    if (typeof work !== "function") work.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  const promise = typeof work === "function" ? Promise.resolve().then(work) : work;
  if (signal === undefined) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** The `AbortError` a store or an adapter rejects with when `signal` stopped its work; `cause` is the signal's reason (a timeout, a clear, a cancel). */
export const abortError = (signal: AbortSignal): Error => Object.assign(new DOMException("The operation was aborted.", "AbortError"), { cause: signal.reason as unknown });

/** The longest the background waits for one extension-API housekeeping call (`permissions.remove`, ...) while it holds a lock or a latch. */
export const EXTENSION_CALL_TIMEOUT_MS = 10_000;

/** Rejects with a `TimeoutError` when `work` has not settled after `ms`; the work is left behind and its late result is discarded. */
export function withTimeout<T>(work: () => Promise<T>, ms: number = EXTENSION_CALL_TIMEOUT_MS): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(Object.assign(new Error(`no answer within ${ms} ms`), { name: "TimeoutError" })), ms);
  return untilAborted(work, controller.signal).finally(() => clearTimeout(timer));
}
