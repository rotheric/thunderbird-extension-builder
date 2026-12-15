// `SettingsStorage` over `browser.storage.local` (Decision 9: credentials live here; it is not an OS vault).
import type { SettingsStorage } from "../../domain";

interface StorageArea {
  get(keys: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string): Promise<void>;
  /** `get(null)` returns every stored item. */
  get(keys: null): Promise<Record<string, unknown>>;
}

/** `area` defaults to `browser.storage.local`, looked up at call time: building the composition does not need the `browser` global. */
export function createBrowserSettingsStorage(area?: StorageArea): SettingsStorage {
  const local = (): StorageArea => area ?? (browser.storage.local as unknown as StorageArea);
  return {
    get: async (key) => (await local().get(key))[key],
    set: (key, value) => local().set({ [key]: value }),
    setMany: (items) => local().set({ ...items }),
    remove: (key) => local().remove(key),
    keys: async () => Object.keys(await local().get(null)),
  };
}
