import type { FingerprintKey, SettingsStorage } from "../domain";
import { observeClear, refuseIfCleared, refuseWhileClearing, type ClearGate } from "./clear-latch";

/** Where the per-install fingerprint key lives. Under the extension's namespace, so "Clear all local data" removes it with everything else (the consents it keys are gone with it). */
export const INSTALL_KEY_STORAGE_KEY = "tbas.install.fingerprint-key";
const KEY_BYTES = 32;

const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (text: unknown): Uint8Array | undefined => {
  if (typeof text !== "string" || text.length !== KEY_BYTES * 2 || !/^[0-9a-f]+$/.test(text)) return undefined;
  return Uint8Array.from(text.match(/../g)!, (pair) => Number.parseInt(pair, 16));
};

export interface InstallKey {
  /** The key: read from storage; generated and stored when absent or malformed (concurrent callers share one generation). */
  key: FingerprintKey;
}

/**
 * The per-install random key that keys the fingerprints a consent surface shows and a consent key carries (`keyedFingerprint`). The same install gets the same key
 * for as long as it is stored, so equal addresses give equal fingerprints; "Clear all local data" deletes it (consents are gone then, nothing refers to the old
 * fingerprints) and the next call makes a new one. Storage is read on every call, so a key wiped behind a running instance is noticed and regenerated, never cached
 * past its deletion.
 *
 * `create: false` (a page: it may not write storage) never generates: an absent key is `undefined` there, and the caller asks the background to make it.
 *
 * `latch` (E4): no key is made while a clear holds it. "Clear all local data" deletes the key with the namespace; one made meanwhile could be written after that
 * deletion and outlive the clear, keying new fingerprints with a key the clear was meant to end. `key()` then rejects `ClearInProgressError` (checked before the
 * read and again right before the write); an existing key is still returned.
 */
export function createInstallKey(storage: SettingsStorage, options: { random?: (bytes: number) => Uint8Array; create?: boolean; latch?: ClearGate } = {}): InstallKey & { peek(): Promise<Uint8Array | undefined> } {
  const random = options.random ?? ((n: number) => crypto.getRandomValues(new Uint8Array(n)));
  let making: Promise<Uint8Array> | undefined;
  const peek = async (): Promise<Uint8Array | undefined> => fromHex(await storage.get(INSTALL_KEY_STORAGE_KEY));
  const make = async (): Promise<Uint8Array> => {
    refuseWhileClearing(options.latch, "making the install key");
    // (xxii) observed from here: a clear that starts AND finishes while storage is read is noticed at the write, though the latch is free again by then.
    const cleared = observeClear(options.latch);
    // Another writer (a second event-page instance) may have stored one meanwhile: that one wins, so there is one key per install.
    const existing = await peek();
    if (existing !== undefined) return existing;
    const fresh = random(KEY_BYTES);
    refuseIfCleared(cleared, options.latch, "making the install key"); // a clear may have started (and even finished) while storage was read
    await storage.set(INSTALL_KEY_STORAGE_KEY, toHex(fresh));
    return fresh;
  };
  return {
    peek,
    async key() {
      const existing = await peek();
      if (existing !== undefined) return existing;
      if (options.create === false) throw new Error("the install key is not made yet");
      making ??= make().finally(() => {
        making = undefined;
      });
      return making;
    },
  };
}
