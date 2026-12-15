/** How long an event page may sit idle before the browser stops it (Firefox/Thunderbird MV3: about 30 s); pinging at two thirds of it keeps one beat spare. */
export const KEEP_ALIVE_INTERVAL_MS = 20_000;

export interface KeepAliveOptions {
  /** A cheap extension-API call; any call resets the idle timer. Default: `browser.runtime.getPlatformInfo()`, looked up per beat. A failure of it never fails the work. */
  ping?: () => unknown;
  intervalMs?: number;
  /** Test seam; the global timers by default. */
  timers?: { setInterval(handler: () => void, ms: number): unknown; clearInterval(handle: unknown): void };
}

const platformPing = (): unknown => (globalThis as unknown as { browser?: { runtime?: { getPlatformInfo?: () => unknown } } }).browser?.runtime?.getPlatformInfo?.();

/**
 * Keeps the background (an event page) alive while `work` is pending: calls an extension API every `intervalMs` until `work` settles,
 * then stops, whichever way it settled. The browser stops an idle event page, and a promise that is only waiting (an OAuth consent
 * screen the user reads for minutes, a slow embedding batch) does not count as activity. The result of `work` is returned unchanged,
 * and so is its rejection.
 *
 * Use it around one long wait, never around a loop of short ones; the beat stops with the wait, so nothing keeps the page alive afterwards.
 */
export async function keepAliveWhile<T>(work: Promise<T> | (() => Promise<T>), options: KeepAliveOptions = {}): Promise<T> {
  const ping = options.ping ?? platformPing;
  const timers = options.timers ?? { setInterval: (handler, ms) => globalThis.setInterval(handler, ms), clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>) };
  const handle = timers.setInterval(() => {
    try {
      void Promise.resolve(ping()).catch(() => undefined);
    } catch {
      /* the beat is best-effort */
    }
  }, options.intervalMs ?? KEEP_ALIVE_INTERVAL_MS);
  try {
    return await (typeof work === "function" ? work() : work);
  } finally {
    timers.clearInterval(handle);
  }
}
