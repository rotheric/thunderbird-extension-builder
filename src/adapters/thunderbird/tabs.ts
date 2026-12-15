import type { PageOpener } from "../../domain";

interface TabsApi {
  tabs?: { create(properties: { url: string; active?: boolean }): Promise<unknown> };
  runtime?: { getURL(path: string): string; openOptionsPage?: () => Promise<void> };
}

/**
 * Opens this extension's own pages: `tabs.create` with a `moz-extension://` URL (no permission needed) and
 * `runtime.openOptionsPage` for the settings (it follows `options_ui`). Looked up per call, never at start-up.
 */
export function createBrowserPageOpener(api: TabsApi | undefined = undefined): PageOpener {
  const host = (): TabsApi => api ?? (globalThis as unknown as { browser?: TabsApi }).browser ?? {};
  return {
    async openTab(path) {
      const { tabs, runtime } = host();
      if (!tabs || !runtime) throw new Error("browser.tabs is not available in this context");
      await tabs.create({ url: runtime.getURL(path), active: true });
    },
    async openSettings() {
      const { runtime } = host();
      if (!runtime?.openOptionsPage) throw new Error("browser.runtime.openOptionsPage is not available in this context");
      await runtime.openOptionsPage();
    },
  };
}
