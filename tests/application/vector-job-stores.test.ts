import { IDBDatabase, IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { DB_NAME, DB_VERSION, JOBS_STORE, RECORDS_STORE, VECTORS_STORE } from "../../src/adapters/indexeddb/database";
import { createIndexedDbJobStore } from "../../src/adapters/indexeddb/job-store";
import { createIndexedDbRecordStore } from "../../src/adapters/indexeddb/record-store";
import { createIndexedDbVectorStore } from "../../src/adapters/indexeddb/vector-store";
import { jobStoreContract } from "../contracts/job-store.contract";
import { vectorStoreContract } from "../contracts/vector-store.contract";
import { createInMemoryJobStore, type JobBacking } from "../doubles/job-store";
import { createInMemoryVectorStore, type VectorBacking } from "../doubles/vector-store";

vectorStoreContract("in-memory double", () => {
  const backing: VectorBacking = new Map();
  return { open: () => createInMemoryVectorStore(backing) };
});
vectorStoreContract("IndexedDB (fake-indexeddb)", () => {
  const indexedDB = new IDBFactory();
  return { open: () => createIndexedDbVectorStore({ indexedDB, keyRange: IDBKeyRange }) };
});
jobStoreContract("in-memory double", () => {
  const backing: JobBacking = new Map();
  return { open: () => createInMemoryJobStore(backing) };
});
jobStoreContract("IndexedDB (fake-indexeddb)", () => {
  const indexedDB = new IDBFactory();
  return { open: () => createIndexedDbJobStore({ indexedDB, keyRange: IDBKeyRange }) };
});

describe("IndexedDB schema and durability (S9)", () => {
  it("upgrades a version-1 database in place: the records store keeps its data, jobs and vectors appear", async () => {
    const indexedDB = new IDBFactory();
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open(DB_NAME, 1);
      open.onupgradeneeded = () => open.result.createObjectStore(RECORDS_STORE);
      open.onsuccess = () => {
        const tx = open.result.transaction(RECORDS_STORE, "readwrite");
        tx.objectStore(RECORDS_STORE).put("old", ["c", "k"]);
        tx.oncomplete = () => {
          open.result.close();
          resolve();
        };
      };
      open.onerror = () => reject(open.error);
    });
    const records = createIndexedDbRecordStore({ indexedDB, keyRange: IDBKeyRange });
    expect(await records.get("c", "k")).toBe("old");
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const r = indexedDB.open(DB_NAME);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    expect(db.version).toBe(DB_VERSION);
    expect([...db.objectStoreNames].sort()).toEqual([JOBS_STORE, RECORDS_STORE, VECTORS_STORE].sort());
    db.close();
  });

  it("upgrading a version-2 database clears the vectors stored under message-only ids (vector ids now name their space) and keeps every other store", async () => {
    const indexedDB = new IDBFactory();
    // A version-2 database as S9 made it: the three stores with their indexes, one vector under an old id, one record, one job.
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open(DB_NAME, 2);
      open.onupgradeneeded = () => {
        const db = open.result;
        db.createObjectStore(RECORDS_STORE);
        db.createObjectStore(JOBS_STORE).createIndex("byStatus", "status");
        const v = db.createObjectStore(VECTORS_STORE);
        v.createIndex("bySpace", "spaceKey");
        v.createIndex("byHash", ["spaceKey", "contentHash"]);
      };
      open.onsuccess = () => {
        const tx = open.result.transaction([RECORDS_STORE, JOBS_STORE, VECTORS_STORE], "readwrite");
        tx.objectStore(RECORDS_STORE).put("kept", ["c", "k"]);
        tx.objectStore(JOBS_STORE).put({ id: "j", status: "done" }, "j");
        tx.objectStore(VECTORS_STORE).put({ id: '["acct","/Inbox","m@x","fp"]', spaceKey: '["p","m",2,""]', space: { providerId: "p", modelId: "m", dimensions: 2 }, values: Float32Array.of(1, 0), norm: 1, contentHash: "h", metadata: {} }, '["acct","/Inbox","m@x","fp"]');
        tx.oncomplete = () => {
          open.result.close();
          resolve();
        };
      };
      open.onerror = () => reject(open.error);
    });
    expect(DB_VERSION).toBeGreaterThan(2);
    const vectors = createIndexedDbVectorStore({ indexedDB, keyRange: IDBKeyRange });
    expect(await vectors.count()).toBe(0);
    expect(await createIndexedDbRecordStore({ indexedDB, keyRange: IDBKeyRange }).get("c", "k")).toBe("kept");
    // Later opens at the same version clear nothing.
    await vectors.upsert([{ id: "new", space: { providerId: "p", modelId: "m", dimensions: 2 }, values: Float32Array.of(1, 0), contentHash: "h", metadata: {} }]);
    expect(await createIndexedDbVectorStore({ indexedDB, keyRange: IDBKeyRange }).count()).toBe(1);
  });

  it("idsInSpace is ONE read-only transaction however many records the space holds, and listKeys is one as well", async () => {
    const indexedDB = new IDBFactory();
    const vectors = createIndexedDbVectorStore({ indexedDB, keyRange: IDBKeyRange });
    const records = createIndexedDbRecordStore({ indexedDB, keyRange: IDBKeyRange });
    const s = { providerId: "p", modelId: "m", dimensions: 2 };
    await vectors.upsert(Array.from({ length: 300 }, (_, i) => ({ id: `v${i}`, space: s, values: Float32Array.of(i + 1, 1), contentHash: `h${i}`, metadata: {} })));
    for (let i = 0; i < 40; i++) await records.put("sel", `k${i}`, i);
    const seen: Array<{ mode: string; stores: string }> = [];
    const original = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (this: IDBDatabase, stores: string | string[], mode?: IDBTransactionMode, options?: IDBTransactionOptions) {
      seen.push({ mode: mode ?? "readonly", stores: String(stores) });
      return original.call(this, stores, mode, options);
    } as never;
    try {
      expect((await vectors.idsInSpace(s)).size).toBe(300);
      expect(seen).toEqual([{ mode: "readonly", stores: VECTORS_STORE }]);
      seen.length = 0;
      expect(await records.listKeys("sel")).toHaveLength(40);
      expect(seen).toEqual([{ mode: "readonly", stores: RECORDS_STORE }]);
    } finally {
      IDBDatabase.prototype.transaction = original;
    }
  });

  it("every read-write transaction of the vector and job stores asks for strict durability, reads do not", async () => {
    const indexedDB = new IDBFactory();
    const seen: Array<{ mode: string; durability: string | undefined }> = [];
    const original = IDBDatabase.prototype.transaction;
    const spy = function (this: IDBDatabase, stores: string | string[], mode?: IDBTransactionMode, options?: IDBTransactionOptions) {
      seen.push({ mode: mode ?? "readonly", durability: options?.durability });
      return original.call(this, stores, mode, options);
    };
    IDBDatabase.prototype.transaction = spy as never;
    try {
      const vectors = createIndexedDbVectorStore({ indexedDB, keyRange: IDBKeyRange });
      const jobs = createIndexedDbJobStore({ indexedDB, keyRange: IDBKeyRange });
      const s = { providerId: "p", modelId: "m", dimensions: 1 };
      await vectors.upsert([{ id: "a", space: s, values: Float32Array.of(1), contentHash: "h", metadata: {} }]);
      await vectors.delete(["a"]);
      await vectors.clear();
      await jobs.put({ id: "j", kind: "index", status: "queued", checkpoint: null, params: null, counts: { total: 0, processed: 0, embedded: 0, reused: 0, skipped: 0 }, createdAt: 1, updatedAt: 1 });
      await jobs.update("j", (c) => c);
      await jobs.delete("j");
      await jobs.clear();
      await vectors.get("a");
      await jobs.list();
    } finally {
      IDBDatabase.prototype.transaction = original;
    }
    const writes = seen.filter((t) => t.mode === "readwrite");
    expect(writes.length).toBe(7);
    expect(writes.every((t) => t.durability === "strict")).toBe(true);
    expect(seen.filter((t) => t.mode === "readonly").every((t) => t.durability === undefined)).toBe(true);
  });
});
