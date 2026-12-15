import { isEndpointOriginPattern, type OriginPermissions, PermissionEvents, PermissionGate, PermissionRemoval } from "../../domain";

interface PermissionsApi {
  contains(permissions: { permissions?: string[]; origins?: string[] }): Promise<boolean>;
  request(permissions: { permissions?: string[]; origins?: string[] }): Promise<boolean>;
  remove(permissions: { permissions?: string[]; origins?: string[] }): Promise<boolean>;
  getAll?(): Promise<{ permissions?: string[]; origins?: string[] }>;
  onRemoved?: { addListener(listener: (removed: Partial<PermissionRemoval>) => void): void };
  onAdded?: { addListener(listener: (added: Partial<PermissionRemoval>) => void): void };
}

const lookup = (): PermissionsApi => {
  const p = (globalThis as unknown as { browser?: { permissions?: PermissionsApi } }).browser?.permissions;
  if (!p) throw new Error("browser.permissions is not available in this context");
  return p;
};

/**
 * `PermissionGate` over `browser.permissions` (needs no permission itself). The namespace is looked up per call, never at
 * start-up. `request` must be called from a user gesture in an extension page (a click handler): the caller makes it the
 * first thing the handler does, before any `await`, because Thunderbird honours a request only while the gesture is live.
 */
export function createBrowserPermissionGate(): PermissionGate {
  return {
    has: (permissions) => lookup().contains({ permissions }),
    request: (permissions) => lookup().request({ permissions }),
  };
}

/**
 * `OriginPermissions` over `browser.permissions` with `origins`. A match pattern is requested exactly as given (the
 * caller builds it with `originPattern`); the manifest's `optional_host_permissions` must cover it or the browser rejects the
 * request. The lookup failure is a rejected promise, never a synchronous throw: the click handler that calls `request`
 * first must not lose its gesture to an exception it did not expect.
 */
export function createBrowserOriginPermissions(): OriginPermissions {
  const call = <T>(fn: (api: PermissionsApi) => Promise<T>): Promise<T> => {
    try {
      return fn(lookup());
    } catch (error) {
      return Promise.reject(error);
    }
  };
  // The narrowest point before the platform: only the exact patterns `originPattern` builds (one literal host, https or loopback http) reach it. A wildcard or
  // any other pattern is refused here whatever the caller did, so the extension can never ask for, probe or drop a broader origin than one host.
  const only = <T>(origin: string, fn: (api: PermissionsApi) => Promise<T>): Promise<T> => (isEndpointOriginPattern(origin) ? call(fn) : Promise.reject(new Error("refused: not a single-host endpoint origin pattern")));
  return {
    has: (origin) => only(origin, (p) => p.contains({ origins: [origin] })),
    request: (origin) => only(origin, (p) => p.request({ origins: [origin] })),
    remove: (origin) => only(origin, (p) => p.remove({ origins: [origin] })),
    // Only the single-host endpoint patterns this extension asks for (never the manifest's own required hosts or anything broader).
    grantedOrigins: () => call(async (p) => (p.getAll === undefined ? [] : ((await p.getAll()).origins ?? []).filter((o) => typeof o === "string" && isEndpointOriginPattern(o)))),
  };
}

const normalize = (value: Partial<PermissionRemoval> | undefined): PermissionRemoval => ({
  permissions: Array.isArray(value?.permissions) ? value.permissions.filter((p): p is string => typeof p === "string") : [],
  origins: Array.isArray(value?.origins) ? value.origins.filter((p): p is string => typeof p === "string") : [],
});

/**
 * `permissions.onRemoved` / `onAdded`, registered synchronously by the composition root while the event page starts (an event
 * page is woken only by listeners it registered then). A host without the namespace or the events registers nothing: the
 * permission checks in front of every effect still stop the work (invariant (b)), the events only make it prompt.
 */
export function createBrowserPermissionEvents(): PermissionEvents {
  const api = (): PermissionsApi | undefined => (globalThis as unknown as { browser?: { permissions?: PermissionsApi } }).browser?.permissions;
  return {
    onRemoved: (listener) => api()?.onRemoved?.addListener((removed) => listener(normalize(removed))),
    onAdded: (listener) => api()?.onAdded?.addListener((added) => listener(normalize(added))),
  };
}
