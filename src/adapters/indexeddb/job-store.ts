import type { JobRecord, JobStatus, JobStore, JsonValue } from "../../domain";
import { assertJson, cloneJson } from "../../domain";
import { createConnection, runTransaction, type IndexedDbOptions } from "./connection";
import { JOBS_BY_STATUS, JOBS_STORE } from "./database";

const needId = (value: unknown): string => {
  if (typeof value !== "string" || value === "") throw new TypeError("a job id must be a non-empty string");
  return value;
};

/** A job as it is stored: JSON all through (so a record round-trips exactly), validated before any transaction opens. */
function checked(job: JobRecord): JobRecord {
  needId(job.id);
  if (typeof job.kind !== "string" || job.kind === "") throw new TypeError("a job kind must be a non-empty string");
  assertJson(job);
  return cloneJson(job as unknown as JsonValue) as unknown as JobRecord;
}

const ordered = (jobs: JobRecord[]): JobRecord[] => jobs.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** `JobStore` over the `jobs` object store of the `tbas` database. Writes are strict-durability transactions: a checkpoint on disk is what a resume reads. */
export function createIndexedDbJobStore(options: IndexedDbOptions = {}): JobStore {
  const connection = createConnection(options);
  const tx = <T>(mode: IDBTransactionMode, body: (store: IDBObjectStore, resolve: (value: T) => void, fail: (error: unknown) => void) => void) =>
    runTransaction<T>(connection, [JOBS_STORE], mode, ([store], resolve, fail) => body(store!, resolve, fail));

  return {
    async put(job) {
      const stored = checked(job);
      await tx<void>("readwrite", (store) => {
        store.put(stored, stored.id);
      });
    },

    get: async (id) =>
      tx<JobRecord | undefined>("readonly", (store, done) => {
        const request = store.get(needId(id));
        request.onsuccess = () => done(request.result === undefined ? undefined : cloneJson(request.result as never));
      }),

    list: (status?: JobStatus) =>
      tx<JobRecord[]>("readonly", (store, done) => {
        const request = status === undefined ? store.getAll() : store.index(JOBS_BY_STATUS).getAll(status);
        request.onsuccess = () => done(ordered((request.result as JobRecord[]).map((j) => cloneJson(j as never))));
      }),

    update: async (id, fn) =>
      tx<JobRecord | undefined>("readwrite", (store, done, fail) => {
        needId(id);
        const read = store.get(id);
        read.onsuccess = () => {
          try {
            const current = read.result === undefined ? undefined : (cloneJson(read.result as never) as JobRecord);
            const next = fn(current);
            if (next === undefined) {
              done(current);
              return;
            }
            const stored = checked(next);
            if (stored.id !== id) throw new TypeError("update must keep the job id");
            store.put(stored, id);
            done(cloneJson(stored as never));
          } catch (error) {
            fail(error);
          }
        };
      }),

    delete: async (id, ifMatches) =>
      tx<boolean>("readwrite", (store, done, fail) => {
        needId(id);
        const read = store.get(id);
        read.onsuccess = () => {
          try {
            // Compare-and-delete: the predicate sees the record as it is inside this transaction, so nothing can change it between the check and the delete.
            const matches = read.result !== undefined && (ifMatches === undefined || ifMatches(cloneJson(read.result as never) as JobRecord));
            if (matches) store.delete(id);
            done(matches);
          } catch (error) {
            fail(error);
          }
        };
      }),

    clear: () =>
      tx<void>("readwrite", (store) => {
        store.clear();
      }),
  };
}
