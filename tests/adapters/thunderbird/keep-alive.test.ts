import { afterEach, describe, expect, it, vi } from "vitest";
import { KEEP_ALIVE_INTERVAL_MS, createBrowserWebAuthFlow, keepAliveWhile } from "../../../src/adapters/thunderbird";

afterEach(() => vi.useRealTimers());

const deferred = <T>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};

describe("keepAliveWhile: the background is kept alive while a promise is pending", () => {
  it("calls the API every interval while pending, and stops once it resolves", async () => {
    vi.useFakeTimers();
    const ping = vi.fn();
    const work = deferred<string>();
    const result = keepAliveWhile(work.promise, { ping });
    expect(ping).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS * 3);
    expect(ping).toHaveBeenCalledTimes(3);
    work.resolve("done");
    expect(await result).toBe("done");
    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_INTERVAL_MS * 5);
    expect(ping).toHaveBeenCalledTimes(3); // nothing keeps the page alive after the wait
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops when the work rejects, passes the rejection on, and a failing ping never fails the work", async () => {
    vi.useFakeTimers();
    const ping = vi.fn(() => {
      throw new Error("api gone");
    });
    const work = deferred<void>();
    const result = keepAliveWhile(work.promise, { ping, intervalMs: 1000 });
    const settled = result.then(() => "resolved", (e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(2500);
    expect(ping).toHaveBeenCalledTimes(2);
    work.reject(new Error("consent denied"));
    expect(await settled).toBe("consent denied");
    await vi.advanceTimersByTimeAsync(5000);
    expect(ping).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("defaults to browser.runtime.getPlatformInfo, every 20 s", async () => {
    vi.useFakeTimers();
    const getPlatformInfo = vi.fn(async () => ({ os: "linux" }));
    vi.stubGlobal("browser", { runtime: { getPlatformInfo } });
    try {
      const work = deferred<void>();
      const result = keepAliveWhile(work.promise);
      await vi.advanceTimersByTimeAsync(41_000);
      expect(getPlatformInfo).toHaveBeenCalledTimes(2);
      work.resolve();
      await result;
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("the browser web-auth flow keeps the background alive while launchWebAuthFlow is pending", () => {
  it("a consent screen open for 70 s: the API is called at 20, 40 and 60 s, and no more once the flow settles", async () => {
    vi.useFakeTimers();
    const flow = deferred<string>();
    const ping = vi.fn();
    const auth = createBrowserWebAuthFlow({ getRedirectURL: () => "https://x.example/redirect", launchWebAuthFlow: () => flow.promise }, { ping });
    const result = auth.launch("https://provider.example/authorize", { interactive: true });
    await vi.advanceTimersByTimeAsync(70_000);
    expect(ping).toHaveBeenCalledTimes(3);
    flow.resolve("https://x.example/redirect?code=1");
    expect(await result).toBe("https://x.example/redirect?code=1");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ping).toHaveBeenCalledTimes(3);
  });
});
