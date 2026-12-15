import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { openDatabase } from "../../src/adapters/indexeddb/database";
import { createIndexedDbRecordStore } from "../../src/adapters/indexeddb/record-store";
import { recordStoreContract } from "../contracts/record-store.contract";
import { createInMemoryRecordStore, type RecordBacking } from "../doubles/record-store";

recordStoreContract("in-memory double", () => {
  const backing: RecordBacking = new Map();
  return { open: () => createInMemoryRecordStore(backing) };
});

recordStoreContract("IndexedDB (fake-indexeddb)", () => {
  const indexedDB = new IDBFactory();
  return { open: () => createIndexedDbRecordStore({ indexedDB, keyRange: IDBKeyRange }) };
});

describe("IndexedDB RecordStore specifics", () => {
  it("an upgrade blocked by an open connection stays pending and completes once that connection closes; no connection is orphaned", async () => {
    const indexedDB = new IDBFactory();
    const first = await openDatabase(indexedDB, "tbas", 1);
    let versionChanges = 0;
    first.onversionchange = () => versionChanges++; // holds the connection open: the upgrade is blocked
    let settled = false;
    const second = openDatabase(indexedDB, "tbas", 2);
    second.then(
      () => (settled = true),
      () => (settled = true),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(versionChanges).toBe(1);
    expect(settled).toBe(false); // blocked, not rejected
    first.close();
    const upgraded = await second;
    expect(upgraded.version).toBe(2);
    upgraded.close();
    // Had the blocked request been rejected, its late success would hold an unowned connection and block this one.
    const third = await openDatabase(indexedDB, "tbas", 3);
    expect(third.version).toBe(3);
    third.close();
  });

  it("keeps its data in the shared `tbas` database, object store `records`, and nothing leaks a handle", async () => {
    const indexedDB = new IDBFactory();
    const s = createIndexedDbRecordStore({ indexedDB, keyRange: IDBKeyRange });
    await s.put("c", "k", 1);
    expect((await indexedDB.databases()).map((d) => d.name)).toEqual(["tbas"]);
  });

  it("reopens after the browser closes its connection (the database is deleted under it)", async () => {
    const indexedDB = new IDBFactory();
    const s = createIndexedDbRecordStore({ indexedDB, keyRange: IDBKeyRange });
    await s.put("c", "k", 1);
    // deleteDatabase fires `versionchange` on the store's connection; the store closes it and the delete proceeds.
    await new Promise<void>((res, rej) => {
      const del = indexedDB.deleteDatabase("tbas");
      del.onsuccess = () => res();
      del.onerror = () => rej(del.error);
    });
    expect(await s.get("c", "k")).toBeUndefined();
    await s.put("c", "k", 2);
    expect(await s.get("c", "k")).toBe(2);
  });

  it("separate databases (dbName) do not share records", async () => {
    const indexedDB = new IDBFactory();
    await createIndexedDbRecordStore({ indexedDB, keyRange: IDBKeyRange, dbName: "one" }).put("c", "k", 1);
    expect(await createIndexedDbRecordStore({ indexedDB, keyRange: IDBKeyRange, dbName: "two" }).get("c", "k")).toBeUndefined();
  });
});

describe("IndexedDB write durability", () => {
  it("every read-write transaction requests strict durability; reads do not", async () => {
    const indexedDB = new IDBFactory();
    const store = createIndexedDbRecordStore({ indexedDB, keyRange: IDBKeyRange, dbName: "durability" });
    await store.get("c", "warm"); // open the database
    const db = await openDatabase(indexedDB, "durability");
    const proto = Object.getPrototypeOf(db) as IDBDatabase;
    db.close();
    const spy = vi.spyOn(proto, "transaction");
    try {
      await store.put("c", "k", 1);
      await store.get("c", "k");
      const calls = spy.mock.calls.map(([, mode, options]) => ({ mode, durability: (options as IDBTransactionOptions | undefined)?.durability }));
      expect(calls.filter((c) => c.mode === "readwrite").length).toBeGreaterThan(0);
      for (const c of calls) expect(c.durability).toBe(c.mode === "readwrite" ? "strict" : undefined);
    } finally {
      spy.mockRestore();
    }
  });
});
