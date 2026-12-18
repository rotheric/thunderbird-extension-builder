// Counts scoped to accounts are index counts (no vector is loaded), and the version-4 upgrade gives the vectors of version 3 their account.
import { IDBFactory, IDBIndex, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DB_NAME, VECTORS_STORE } from "../../../src/adapters/indexeddb/database";
import { createIndexedDbVectorStore } from "../../../src/adapters/indexeddb/vector-store";
import { spaceKey, type EmbeddingSpace, type JsonValue } from "../../../src/domain";
import { record } from "../../contracts/vector-store.contract";

const s2: EmbeddingSpace = { providerId: "p", modelId: "m", dimensions: 2 };
const of = (accountId: string, n: number) => ({ metadata: { ref: { accountId, folderPath: "/Inbox", messageId: `m${n}@x`, fingerprint: `f${n}`, lastNumericId: n } as unknown as JsonValue } });

afterEach(() => vi.restoreAllMocks());

describe("scoped vector counts", () => {
  it("count and countSpaces over accounts open no value cursor", async () => {
    const store = createIndexedDbVectorStore({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    await store.upsert([record("a1", s2, [1, 0], of("a", 1)), record("b1", s2, [0, 1], of("b", 2))]);
    const storeCursor = vi.spyOn(IDBObjectStore.prototype, "openCursor");
    const indexCursor = vi.spyOn(IDBIndex.prototype, "openCursor");
    expect(await store.count(s2, ["a"])).toBe(1);
    expect(await store.countSpaces(s2, ["a", "b"])).toEqual({ total: 2, active: 2 });
    expect(await store.countSpaces({ providerId: "p", modelId: "m" }, ["b"])).toEqual({ total: 1, active: 1 });
    expect(storeCursor).not.toHaveBeenCalled();
    expect(indexCursor).not.toHaveBeenCalled();
  });

  it("the version-4 upgrade fills in the account of the vectors stored by version 3", async () => {
    const indexedDB = new IDBFactory();
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open(DB_NAME, 3);
      open.onupgradeneeded = () => {
        const db = open.result;
        db.createObjectStore("records");
        db.createObjectStore("jobs").createIndex("byStatus", "status");
        const v = db.createObjectStore(VECTORS_STORE);
        v.createIndex("bySpace", "spaceKey");
        v.createIndex("byHash", ["spaceKey", "contentHash"]);
      };
      open.onsuccess = () => {
        const tx = open.result.transaction([VECTORS_STORE], "readwrite");
        const put = (id: string, metadata: JsonValue) => tx.objectStore(VECTORS_STORE).put({ id, spaceKey: spaceKey(s2), space: s2, values: Float32Array.of(1, 0), norm: 1, contentHash: `h-${id}`, metadata }, id);
        put("a1", of("a", 1).metadata);
        put("b1", of("b", 2).metadata);
        put("none", {});
        tx.oncomplete = () => {
          open.result.close();
          resolve();
        };
      };
      open.onerror = () => reject(open.error);
    });
    const store = createIndexedDbVectorStore({ indexedDB, keyRange: IDBKeyRange });
    expect(await store.count(s2, ["a"])).toBe(1);
    expect(await store.countSpaces(s2, ["a", "b"])).toEqual({ total: 2, active: 2 });
    expect(await store.count(s2)).toBe(3);
    expect((await store.search({ space: s2, query: Float32Array.of(1, 0), limit: 5 })).map((h) => h.id).sort()).toEqual(["a1", "b1", "none"]);
  });
});
