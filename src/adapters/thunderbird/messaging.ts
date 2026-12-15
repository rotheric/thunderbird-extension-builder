interface RuntimeApi {
  runtime?: { sendMessage(message: unknown): Promise<unknown> };
}

/** `runtime.sendMessage` as a plain function, looked up per call (a page uses it to reach the background; nothing is read at start-up). */
export function createBrowserMessenger(api: RuntimeApi | undefined = undefined): (message: unknown) => Promise<unknown> {
  return (message) => {
    const runtime = (api ?? (globalThis as unknown as { browser?: RuntimeApi }).browser)?.runtime;
    return runtime ? runtime.sendMessage(message) : Promise.reject(new Error("browser.runtime is not available in this context"));
  };
}
