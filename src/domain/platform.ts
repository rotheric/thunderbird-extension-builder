export interface Clock {
  /** Epoch milliseconds. */
  now(): number;
}

export interface AlarmInfo {
  name: string;
  /** Epoch milliseconds of the next firing. */
  scheduledTime: number;
  periodInMinutes?: number;
}

/** Thin port over `browser.alarms`. Alarms survive event-page suspension; JavaScript state does not. */
export interface AlarmsPort {
  get(name: string): Promise<AlarmInfo | undefined>;
  create(name: string, info: { periodInMinutes: number; delayInMinutes?: number }): Promise<void>;
  clear(name: string): Promise<boolean>;
  /** Registers the single alarm listener. The adapter calls it synchronously at event-page start-up. */
  onAlarm(listener: (name: string) => void): void;
}

/** Time-based execution while Thunderbird runs (AC-WF-1). Nothing is scheduled unless `schedule` is called. */
export interface Scheduler {
  schedule(id: string, everyMinutes: number, fn: () => void | Promise<void>): Promise<void>;
  cancel(id: string): Promise<void>;
  isScheduled(id: string): Promise<boolean>;
}

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

/** Runtime permission requests (`browser.permissions`), from a user gesture in an extension page. */
export interface PermissionGate {
  has(permissions: string[]): Promise<boolean>;
  request(permissions: string[]): Promise<boolean>;
}

/**
 * Host (origin) permissions of the configured model, embedding and MCP endpoints (`browser.permissions` with `origins`).
 * An origin is a match pattern as `originPattern` builds it (`scheme://host/*`; Firefox match patterns carry no port).
 * `request` must be the first call a click handler makes, before any `await`: the browser honours it only while the user
 * gesture is live. It never throws synchronously for a missing API: that is a rejected promise (a denial for the caller).
 */
export interface OriginPermissions {
  has(origin: string): Promise<boolean>;
  request(origin: string): Promise<boolean>;
  /** Gives the permission up again (an endpoint or server was removed and nothing else uses its origin). */
  remove(origin: string): Promise<boolean>;
  /** Every endpoint origin pattern (one literal host) granted now (`permissions.getAll()`), so an origin granted for a test or a save that never completed can be found and given up. Absent: the host cannot enumerate. */
  grantedOrigins?(): Promise<string[]>;
}

/** What `permissions.onRemoved` reports: the named permissions and the origins that are no longer granted. */
export interface PermissionRemoval {
  permissions: string[];
  origins: string[];
}

/**
 * Registers the permission listeners of the event page. `onRemoved` fires when the user revokes a permission (in the add-on
 * manager) or the extension removes it itself; `onAdded` when one is granted. Both are registered synchronously at start-up.
 */
export interface PermissionEvents {
  onRemoved(listener: (removed: PermissionRemoval) => void): void;
  onAdded(listener: (added: PermissionRemoval) => void): void;
}

/** Persistent JSON key/value storage (`browser.storage.local`). Credentials live here (Decision 9): it is not an OS vault. */
export interface SettingsStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  /**
   * Writes several keys in ONE call: all of them or none (`storage.local.set({a, b})` is atomic for one call). State that must
   * never be seen half-written (the onboarding completion and the consent it activates) is written with it, never with two `set`s.
   */
  setMany(items: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
  /** Every key that is stored (for "clear all local data", which deletes a namespace without knowing every name in it). */
  keys(): Promise<string[]>;
}

/** Opens this extension's own pages. `path` is relative to the extension root (`ui/pages/onboarding.html`). */
export interface PageOpener {
  openTab(path: string): Promise<void>;
  /** The settings page (`runtime.openOptionsPage`). */
  openSettings(): Promise<void>;
}
