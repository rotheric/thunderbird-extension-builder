import { DB_NAME, openDatabase } from "./database";

export interface IndexedDbOptions {
  indexedDB?: IDBFactory;
  keyRange?: typeof IDBKeyRange;
  dbName?: string;
}

/**
 * A lazily opened, self-healing connection to the `tbas` database, shared by the record, job and vector stores (each
 * holds its own: the browser closes or upgrades a connection independently of the others). It reopens after the browser
 * closes the connection or another tab upgrades the database.
 */
export interface Connection {
  database(): Promise<IDBDatabase>;
  /** Forgets the handle (it was found closed); the next call reopens. */
  invalidate(): void;
  keyRange(): typeof IDBKeyRange;
}

export function createConnection(options: IndexedDbOptions): Connection {
  const factory = (): IDBFactory => options.indexedDB ?? globalThis.indexedDB;
  let opened: Promise<IDBDatabase> | undefined;
  return {
    database() {
      opened ??= openDatabase(factory(), options.dbName ?? DB_NAME, undefined, options.keyRange).then(
        (db) => {
          db.onversionchange = () => {
            opened = undefined;
            db.close();
          };
          db.onclose = () => {
            opened = undefined;
          };
          return db;
        },
        (error) => {
          opened = undefined;
          throw error;
        },
      );
      return opened;
    },
    invalidate() {
      opened = undefined;
    },
    keyRange: () => options.keyRange ?? globalThis.IDBKeyRange,
  };
}

/**
 * Runs `body` in one transaction over `storeNames` and resolves with its result after the transaction COMPLETED. A read-write
 * transaction asks for strict durability: these writes guard external effects (dedup keys, the tag ledger, a job's checkpoint
 * and the vectors it covers), so a write must be on disk before it resolves, or a crash after the effect started could lose
 * the record. Firefox's "default" may report completion before the flush. `fail` aborts the transaction and rejects with the
 * error given; a request error that a handler marked handled (`preventDefault`) does not abort.
 */
export async function runTransaction<T>(
  connection: Connection,
  storeNames: string[],
  mode: IDBTransactionMode,
  body: (stores: IDBObjectStore[], resolve: (value: T) => void, fail: (error: unknown) => void) => void,
): Promise<T> {
  const db = await connection.database();
  return new Promise<T>((resolve, reject) => {
    let result: T;
    let failure: unknown;
    let failed = false;
    let tx: IDBTransaction;
    try {
      tx = mode === "readwrite" ? db.transaction(storeNames, mode, { durability: "strict" }) : db.transaction(storeNames, mode);
    } catch (error) {
      connection.invalidate(); // a closed handle: reopen next time
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(result);
    tx.onerror = (event) => {
      if (!event.defaultPrevented) reject(tx.error ?? new Error("IndexedDB transaction failed"));
    };
    tx.onabort = () => reject(failed ? failure : (tx.error ?? new Error("IndexedDB transaction aborted")));
    try {
      body(
        storeNames.map((name) => tx.objectStore(name)),
        (value) => {
          result = value;
        },
        (error) => {
          failed = true;
          failure = error;
          tx.abort();
        },
      );
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
}
