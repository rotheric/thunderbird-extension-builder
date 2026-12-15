import type { JsonValue, RecordEntry, RecordStore } from "../../domain";
import { cloneJson } from "../../domain";
import { createConnection, runTransaction, type IndexedDbOptions } from "./connection";
import { RECORDS_STORE } from "./database";

const needText = (what: string, value: unknown): string => {
  if (typeof value !== "string" || value === "") throw new TypeError(`${what} must be a non-empty string`);
  return value;
};

/**
 * `RecordStore` over one IndexedDB object store. Records are keyed `[collection, key]`, so a
 * collection is a key range and `list` order is IndexedDB's string order (UTF-16 code units). A write
 * resolves only after its transaction completed, which is what "durable" means in the port contract.
 * The database opens lazily on first use and reopens after the browser closes or upgrades it.
 */
export function createIndexedDbRecordStore(options: IndexedDbOptions = {}): RecordStore {
  const connection = createConnection(options);

  /** Runs `body` in one transaction; resolves with its result after the transaction completed (strict durability for writes: see `runTransaction`). */
  const transaction = <T>(mode: IDBTransactionMode, body: (store: IDBObjectStore, resolve: (value: T) => void, fail: (error: unknown) => void) => void): Promise<T> =>
    runTransaction<T>(connection, [RECORDS_STORE], mode, ([store], resolve, fail) => body(store!, resolve, fail));

  const idKey = (collection: string, key: string): IDBValidKey => [needText("collection", collection), needText("key", key)];
  const keyRange = (): typeof IDBKeyRange => connection.keyRange();
  const range = (collection: string, prefix = ""): IDBKeyRange => keyRange().bound([collection, prefix], [collection, []]);

  return {
    get: <T extends JsonValue>(collection: string, key: string) =>
      transaction<T | undefined>("readonly", (store, done) => {
        const request = store.get(idKey(collection, key));
        request.onsuccess = () => done(request.result === undefined ? undefined : cloneJson(request.result as T));
      }),

    put: async (collection, key, value) => {
      const stored = cloneJson(value);
      return transaction<void>("readwrite", (store) => {
        store.put(stored, idKey(collection, key));
      });
    },

    putIfAbsent: async (collection, key, value) => {
      const stored = cloneJson(value);
      return transaction<boolean>("readwrite", (store, done) => {
        const request = store.add(stored, idKey(collection, key));
        request.onsuccess = () => done(true);
        request.onerror = (event) => {
          if (request.error?.name === "ConstraintError") {
            event.preventDefault(); // keep the transaction alive: "already there" is an answer, not a failure
            event.stopPropagation(); // and keep it from reaching the transaction's error handler
            done(false);
          }
        };
      });
    },

    update: <T extends JsonValue>(collection: string, key: string, fn: (current: T | undefined) => T) =>
      transaction<T>("readwrite", (store, done, fail) => {
        const id = idKey(collection, key);
        const read = store.get(id);
        read.onsuccess = () => {
          try {
            const next = cloneJson(fn(read.result === undefined ? undefined : cloneJson(read.result as T)));
            store.put(next, id);
            done(cloneJson(next));
          } catch (error) {
            fail(error);
          }
        };
      }),

    delete: (collection, key) =>
      transaction<boolean>("readwrite", (store, done) => {
        const id = idKey(collection, key);
        const read = store.getKey(id);
        read.onsuccess = () => {
          done(read.result !== undefined);
          if (read.result !== undefined) store.delete(id);
        };
      }),

    list: async <T extends JsonValue>(collection: string, listOptions: { prefix?: string; limit?: number } = {}) => {
      const { prefix = "", limit } = listOptions;
      needText("collection", collection);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) throw new RangeError("limit must be a non-negative integer");
      return transaction<RecordEntry<T>[]>("readonly", (store, done) => {
        const entries: RecordEntry<T>[] = [];
        done(entries);
        if (limit === 0) return;
        const request = store.openCursor(range(collection, prefix));
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          const key = (cursor.key as [string, string])[1];
          if (!key.startsWith(prefix)) return; // past the prefix: keys are sorted, so nothing further matches
          entries.push({ key, value: cloneJson(cursor.value as T) });
          if (limit === undefined || entries.length < limit) cursor.continue();
        };
      });
    },

    listKeys: async (collection, listOptions = {}) => {
      const { prefix = "", limit } = listOptions;
      needText("collection", collection);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) throw new RangeError("limit must be a non-negative integer");
      return transaction<string[]>("readonly", (store, done) => {
        // `getAllKeys` returns primary keys only: no value is read or cloned.
        const request = store.getAllKeys(range(collection, prefix));
        request.onsuccess = () => {
          const keys = (request.result as Array<[string, string]>).map((k) => k[1]).filter((k) => k.startsWith(prefix));
          done(limit === undefined ? keys : keys.slice(0, limit));
        };
      });
    },

    deleteIf: async (collection, key, keep) =>
      transaction<boolean>("readwrite", (store, done, fail) => {
        const id = idKey(collection, key);
        const read = store.get(id);
        read.onsuccess = () => {
          if (read.result === undefined) {
            done(false);
            return;
          }
          try {
            if (keep(cloneJson(read.result as JsonValue))) {
              done(false);
              return;
            }
            store.delete(id);
            done(true);
          } catch (error) {
            fail(error);
          }
        };
      }),

    clear: async (collection) =>
      transaction<void>("readwrite", (store) => {
        if (collection === undefined) store.clear();
        else store.delete(range(needText("collection", collection)));
      }),
  };
}
