import type { SettingsStorage } from "../../src/domain";

/** `browser.storage.local` as a map; values are structured-cloned like the real area does. */
export class MemorySettingsStorage implements SettingsStorage {
  readonly data = new Map<string, unknown>();
  readonly writes: string[] = [];

  constructor(activeAccounts: string[] = []) {
    if (activeAccounts.length) this.data.set("tbas.accounts.active", [...activeAccounts]);
  }
  async get(key: string) {
    return this.data.has(key) ? structuredClone(this.data.get(key)) : undefined;
  }
  async set(key: string, value: unknown) {
    this.writes.push(key);
    this.data.set(key, structuredClone(value));
  }
  /** All of the keys or none: the values are cloned first, so a value that cannot be cloned fails before anything is written. */
  async setMany(items: Record<string, unknown>) {
    const cloned = Object.entries(items).map(([k, v]) => [k, structuredClone(v)] as const);
    for (const [k, v] of cloned) {
      this.writes.push(k);
      this.data.set(k, v);
    }
  }
  async remove(key: string) {
    this.writes.push(key);
    this.data.delete(key);
  }
  async keys() {
    return [...this.data.keys()];
  }
}
