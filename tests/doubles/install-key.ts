/** A fixed per-install fingerprint key for tests that build embedding spaces or bindings directly (the composition makes a random one per install). */
export const TEST_KEY = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
