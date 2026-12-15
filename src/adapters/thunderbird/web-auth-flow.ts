import { untilAborted, type WebAuthFlow } from "../../domain";
import { keepAliveWhile, type KeepAliveOptions } from "./keep-alive";

/** The two `browser.identity` members used (Permission table row: `identity`, required; needs no user prompt). */
export interface IdentityApi {
  getRedirectURL(path?: string): string | Promise<string>;
  launchWebAuthFlow(details: { url: string; interactive?: boolean }): Promise<string>;
}

/**
 * `WebAuthFlow` over `browser.identity` (https://webextension-api.thunderbird.net/en/mv3/identity.html: `launchWebAuthFlow`
 * and `getRedirectURL`, both needing the `identity` permission). The namespace is looked up per call, never at start-up, so
 * building the composition touches no identity API. `launch` is called from the background (invariant E3'): the reference states no
 * user-gesture or page-only rule for it. The consent screen may stay open for minutes, which the browser does not count as activity of the
 * event page: `launch` keeps the background alive with `keepAliveWhile` until the flow settles or the caller's signal fires (the window cannot be closed from here: a late answer is discarded).
 */
export function createBrowserWebAuthFlow(api?: IdentityApi, keepAlive: KeepAliveOptions = {}): WebAuthFlow {
  const identity = (): IdentityApi => {
    const i = api ?? (globalThis as unknown as { browser?: { identity?: IdentityApi } }).browser?.identity;
    if (!i) throw new Error("browser.identity is not available (the manifest needs the identity permission)");
    return i;
  };
  return {
    redirectUrl: () => identity().getRedirectURL(),
    launch: (url, { interactive, signal }) => keepAliveWhile(() => untilAborted(() => identity().launchWebAuthFlow({ url, interactive }), signal), keepAlive),
  };
}
