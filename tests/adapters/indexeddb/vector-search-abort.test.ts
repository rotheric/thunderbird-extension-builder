// The ranking observes its signal (VectorStore.search contract; S11 round 7, Codex P2): an abort while the records are ranked stops the scoring at
// once (counted as the records scored, through the one scoring function both stores use) and the search rejects with an AbortError; the IndexedDB
// read transaction ends promptly, so the store is usable right after.
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";

const scoring = vi.hoisted(() => ({ calls: 0, onScore: undefined as undefined | ((n: number) => void) }));
vi.mock("../../../src/domain", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/domain")>();
  return {
    ...real,
    cosineScore: (...args: Parameters<typeof real.cosineScore>) => {
      scoring.calls++;
      scoring.onScore?.(scoring.calls);
      return real.cosineScore(...args);
    },
  };
});

const { createIndexedDbVectorStore } = await import("../../../src/adapters/indexeddb/vector-store");
const { createInMemoryVectorStore } = await import("../../doubles/vector-store");
const { record, space } = await import("../../contracts/vector-store.contract");

const RECORDS = 200;
const ABORT_AT = 5;

for (const [name, open] of [
  ["IndexedDB (fake-indexeddb)", () => createIndexedDbVectorStore({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange })],
  ["in-memory double", () => createInMemoryVectorStore()],
] as const) {
  describe(`VectorStore.search observes its signal: ${name}`, () => {
    it(`an abort at the ${ABORT_AT}th record scored stops the ranking there and rejects with AbortError; the store answers the next search`, async () => {
      const store = open();
      const s2 = space(2);
      await store.upsert(Array.from({ length: RECORDS }, (_, i) => record(`r${String(i).padStart(4, "0")}`, s2, [1, i + 1])));
      const controller = new AbortController();
      scoring.calls = 0;
      scoring.onScore = (n) => {
        if (n === ABORT_AT) controller.abort(new Error("the search was stopped"));
      };
      const ranked = store.search({ space: s2, query: Float32Array.of(1, 0), limit: 3, signal: controller.signal });
      await expect(ranked).rejects.toMatchObject({ name: "AbortError", cause: { message: "the search was stopped" } });
      expect(scoring.calls).toBe(ABORT_AT);
      scoring.onScore = undefined;
      // The aborted read left nothing behind: the next search over the same store ranks everything.
      scoring.calls = 0;
      expect(await store.search({ space: s2, query: Float32Array.of(1, 0), limit: 3 })).toHaveLength(3);
      expect(scoring.calls).toBe(RECORDS);
    });

    // The in-memory double ranks synchronously inside the call, so there is no "opening" to abort; the contract's already-aborted case covers it.
    it.runIf(name.startsWith("IndexedDB"))("an abort while the transaction is being opened (before the first record) scores nothing and rejects with AbortError", async () => {
      const store = open();
      const s2 = space(2);
      await store.upsert([record("a", s2, [1, 0]), record("b", s2, [0, 1])]);
      const controller = new AbortController();
      scoring.calls = 0;
      const ranked = store.search({ space: s2, query: Float32Array.of(1, 0), limit: 3, signal: controller.signal });
      controller.abort();
      await expect(ranked).rejects.toMatchObject({ name: "AbortError" });
      expect(scoring.calls).toBe(0);
    });
  });
}

describe("VectorStore.search (IndexedDB): the wait for the database ends with the signal", () => {
  it("a database open that never answers (a blocked upgrade): the abort rejects the search with AbortError at once", async () => {
    // An open request whose events never fire.
    const never = { open: () => ({}) as IDBOpenDBRequest } as unknown as IDBFactory;
    const store = createIndexedDbVectorStore({ indexedDB: never, keyRange: IDBKeyRange });
    const controller = new AbortController();
    const ranked = store.search({ space: space(2), query: Float32Array.of(1, 0), limit: 1, signal: controller.signal });
    await new Promise((r) => setTimeout(r, 0));
    controller.abort(new Error("the search ended"));
    await expect(ranked).rejects.toMatchObject({ name: "AbortError", cause: { message: "the search ended" } });
  });
});

