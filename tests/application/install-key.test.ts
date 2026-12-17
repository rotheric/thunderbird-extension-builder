// The per-install fingerprint key: made once, stable while stored, shared by concurrent callers, regenerated after "Clear all local data" wiped it.
import { describe, expect, it } from "vitest";
import { embeddingProviderId } from "../../src/adapters/embeddings";
import { INSTALL_KEY_STORAGE_KEY, LocalDataCleaner, ClearLatch, STORAGE_NAMESPACE, createInstallKey } from "../../src/application";
import type { ModelConfig, RecordStore } from "../../src/domain";
import { MemorySettingsStorage } from "../doubles/settings-storage";

const counting = () => {
  let n = 0;
  return { random: (bytes: number) => Uint8Array.from({ length: bytes }, (_, i) => (n + i) % 256), made: () => n, next: () => void n++ };
};
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

describe("createInstallKey", () => {
  it("a missing key is generated and stored under the extension's namespace; the same install gets the same key afterwards", async () => {
    const storage = new MemorySettingsStorage();
    const k = createInstallKey(storage);
    const first = await k.key();
    expect(first).toHaveLength(32);
    expect(INSTALL_KEY_STORAGE_KEY.startsWith(STORAGE_NAMESPACE)).toBe(true);
    expect(await storage.get(INSTALL_KEY_STORAGE_KEY)).toBe(hex(first));
    expect(hex(await k.key())).toBe(hex(first));
    expect(hex(await createInstallKey(storage).key())).toBe(hex(first)); // a new event-page instance over the same storage
  });

  it("concurrent first calls share one generation", async () => {
    const storage = new MemorySettingsStorage();
    const c = counting();
    const k = createInstallKey(storage, { random: (n) => (c.next(), c.random(n)) });
    const keys = await Promise.all([k.key(), k.key(), k.key()]);
    expect(new Set(keys.map(hex)).size).toBe(1);
    expect(c.made()).toBe(1);
  });

  it("a malformed stored value is replaced; a wiped key is regenerated (never cached past its deletion)", async () => {
    const storage = new MemorySettingsStorage();
    const c = counting();
    const k = createInstallKey(storage, { random: (n) => (c.next(), c.random(n)) });
    await storage.set(INSTALL_KEY_STORAGE_KEY, "not a key");
    const first = await k.key();
    expect(await storage.get(INSTALL_KEY_STORAGE_KEY)).toBe(hex(first));
    await storage.remove(INSTALL_KEY_STORAGE_KEY);
    const second = await k.key();
    expect(hex(second)).not.toBe(hex(first));
    expect(await storage.get(INSTALL_KEY_STORAGE_KEY)).toBe(hex(second));
  });

  it("a page (create: false) never writes: an absent key is undefined to it, and key() refuses", async () => {
    const storage = new MemorySettingsStorage();
    const page = createInstallKey(storage, { create: false });
    expect(await page.peek()).toBeUndefined();
    await expect(page.key()).rejects.toThrow();
    expect(storage.writes).toEqual([]);
    const made = await createInstallKey(storage).key();
    expect(hex((await page.peek())!)).toBe(hex(made));
  });
});

describe("consent-key equality within an install", () => {
  const config: ModelConfig = { provider: "openai-compatible", model: "m", baseUrl: "https://emb.example.test/v1?api-version=1&key=abc" };
  it("the same configuration gives the same provider id under the install's key, another install's key another id, and the query never shows", async () => {
    const storage = new MemorySettingsStorage();
    const mine = await createInstallKey(storage).key();
    const [a, b] = [await embeddingProviderId(config, mine), await embeddingProviderId({ ...config }, await createInstallKey(storage).key())];
    expect(a).toBe(b);
    expect(a).toMatch(/#query-sha256=[0-9a-f]{32}$/);
    // The query never shows. Checked on the part before the digest: the digest is random hex and may contain "abc" by chance.
    expect(a.slice(0, a.indexOf("#query-sha256="))).not.toContain("abc");
    expect(a).not.toContain("key=");
    const elsewhere = await createInstallKey(new MemorySettingsStorage()).key();
    expect(await embeddingProviderId(config, elsewhere)).not.toBe(a);
    // The digest is not the unkeyed SHA-256 of the canonical query: a guessed `key=abc` cannot be confirmed from it.
    const plain = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("api-version=1&key=abc"))), (x) => x.toString(16).padStart(2, "0")).join("").slice(0, 32);
    expect(a.endsWith(plain)).toBe(false);
  });
});

describe("Clear all local data wipes the key", () => {
  it("the key is removed with the namespace and the next call makes a new one", async () => {
    const storage = new MemorySettingsStorage();
    const k = createInstallKey(storage);
    const before = await k.key();
    await storage.set("tbas.onboarding", { done: true });
    const cleaner = new LocalDataCleaner({
      indexing: { cancelAll: async () => {}, deleteStores: async () => {} },
      latch: new ClearLatch(),
      newMail: { drain: async () => {} },
      projection: { cleanup: async () => ({ removed: 0, missing: 0, ambiguous: 0, failed: 0, remaining: 0 }) as never },
      actions: () => ({}) as never,
      records: { delete: async () => true, clear: async () => {} } as unknown as RecordStore,
      mcp: { clearAll: async () => {} },
      storage,
    });
    expect((await cleaner.run()).status).toBe("cleared");
    expect(await storage.get(INSTALL_KEY_STORAGE_KEY)).toBeUndefined();
    expect(hex(await k.key())).not.toBe(hex(before));
  });
});
