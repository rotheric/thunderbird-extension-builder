// The version-3 upgrade of the IndexedDB database clears the vectors (their ids now name their space). The index jobs are reset in the SAME
// transaction, so a job that was mid-flight at version 2 embeds again everything it covers instead of resuming past a checkpoint whose
// vectors are gone (docs: the header of src/adapters/indexeddb/database.ts).
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { DB_NAME, DB_VERSION, JOBS_STORE, RECORDS_STORE, VECTORS_STORE } from "../../src/adapters/indexeddb/database";
import { createIndexedDbJobStore } from "../../src/adapters/indexeddb/job-store";
import { createIndexedDbRecordStore } from "../../src/adapters/indexeddb/record-store";
import { createIndexedDbVectorStore } from "../../src/adapters/indexeddb/vector-store";
import { INDEX_SELECTION_COLLECTION } from "../../src/application";
import type { JobRecord, JsonValue } from "../../src/domain";
import { createInMemoryJobStore } from "../doubles/job-store";
import { rig } from "./index-rig";

/** A version-2 database as S9 made it, holding the given jobs, records ([collection, key] -> value) and one vector under an old (message-only) id. */
async function version2(jobs: JobRecord[], records: Array<[[string, string], unknown]> = []): Promise<IDBFactory> {
  const indexedDB = new IDBFactory();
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
      for (const job of jobs) tx.objectStore(JOBS_STORE).put(job, job.id);
      for (const [key, value] of records) tx.objectStore(RECORDS_STORE).put(value, key);
      tx.objectStore(VECTORS_STORE).put({ id: "old", spaceKey: '["p","m",2,""]', space: { providerId: "p", modelId: "m", dimensions: 2 }, values: Float32Array.of(1, 0), norm: 1, contentHash: "h", metadata: {} }, "old");
      tx.oncomplete = () => {
        open.result.close();
        resolve();
      };
    };
    open.onerror = () => reject(open.error);
  });
  return indexedDB;
}

const jobAt = (extra: Partial<JobRecord>): JobRecord => ({
  id: "job",
  kind: "index",
  status: "paused",
  checkpoint: { after: "x" },
  params: {},
  counts: { total: 9, processed: 5, embedded: 4, reused: 1, skipped: 0 },
  epoch: 2,
  runAttempts: 1,
  createdAt: 1,
  updatedAt: 2,
  ...extra,
});

const waitDone = async (r: ReturnType<typeof rig>) => {
  await r.jobs.idle();
  await r.flush();
};
const subjectNumbers = (inputs: string[]) => inputs.map((t) => Number(/^Subject (\d+)/.exec(t)![1])).sort((a, b) => a - b);

describe("the version-3 upgrade resets the index jobs it just orphaned from their vectors", () => {
  it("a limited job that was mid-flight at version 2 embeds its whole selection again after the upgrade", async () => {
    // A real job and selection, caught after the first of two batches.
    const before = rig({ batchSize: 2 });
    before.addMessages(6);
    let release = () => {};
    before.embedder.hold = async (call, signal) => {
      if (call === 2) await new Promise<void>((resolve, reject) => { release = resolve; signal?.addEventListener("abort", () => reject(signal.reason), { once: true }); });
    };
    const started = await before.indexing.start({ scope: before.scope(), limit: 4 }, before.interactive());
    if (started.status !== "started") throw new Error("not started");
    for (let i = 0; i < 50 && before.embedder.calls.length < 2; i++) await before.flush();
    const stored = (await createInMemoryJobStore(before.jobBacking).get(started.job.id))!;
    const selection = (await before.records.get(INDEX_SELECTION_COLLECTION, started.job.id)) as unknown as { epoch: number; items: JsonValue[] };
    release();
    await before.jobs.cancel(started.job.id);
    await waitDone(before);
    expect(stored.checkpoint).not.toBeNull();
    expect(selection.items).toHaveLength(4);
    const job: JobRecord = { ...stored, status: "paused", epoch: 2 };

    const indexedDB = await version2([job], [[[INDEX_SELECTION_COLLECTION, job.id], { ...selection, epoch: 2 }]]);
    expect(DB_VERSION).toBeGreaterThan(2);
    const upgraded = (await createIndexedDbJobStore({ indexedDB, keyRange: IDBKeyRange }).get(job.id))!;
    expect(await createIndexedDbVectorStore({ indexedDB, keyRange: IDBKeyRange }).count()).toBe(0);
    expect(await createIndexedDbRecordStore({ indexedDB, keyRange: IDBKeyRange }).get(INDEX_SELECTION_COLLECTION, job.id)).toBeUndefined();
    expect(upgraded).toMatchObject({ status: "paused", checkpoint: null, epoch: 3, counts: { processed: 0, embedded: 0, reused: 0, skipped: 0 } });

    // The runtime over the upgraded store; a selection that survived somewhere (as of the stored epoch) is stale for the new epoch.
    const after = rig({ mailbox: before.mailbox, batchSize: 2 });
    await createInMemoryJobStore(after.jobBacking).put(upgraded);
    await after.records.put(INDEX_SELECTION_COLLECTION, job.id, { ...selection, epoch: 2 });
    await after.jobs.resume(job.id);
    await waitDone(after);
    expect((await after.jobs.get(job.id))!.status).toBe("done");
    expect(subjectNumbers(after.embedder.inputs)).toEqual([3, 4, 5, 6]); // the newest 4 of 6: every message the scope covers, not the 2 after the old checkpoint
    expect(await after.vectors.count()).toBe(4);
  });

  it("a done, cancelled or failed index job keeps its status (no new egress) with zeroed progress and its scope size; other jobs are untouched", async () => {
    const other = jobAt({ id: "other", kind: "something-else", status: "running" });
    const indexedDB = await version2([jobAt({ id: "a", status: "done", epoch: undefined }), jobAt({ id: "b", status: "cancelled", epoch: 0 }), jobAt({ id: "c", status: "failed" }), other]);
    const jobs = createIndexedDbJobStore({ indexedDB, keyRange: IDBKeyRange });
    for (const [id, status, epoch] of [["a", "done", 1], ["b", "cancelled", 1], ["c", "failed", 3]] as const) {
      const job = (await jobs.get(id))!;
      expect(job).toMatchObject({ status, checkpoint: null, epoch, counts: { total: 9, processed: 0, embedded: 0, reused: 0, skipped: 0 } });
      expect(job.runAttempts).toBeUndefined();
    }
    expect(await jobs.get("other")).toEqual(other);
  });

  it("a later open at the same version resets nothing", async () => {
    const indexedDB = await version2([jobAt({})]);
    const jobs = createIndexedDbJobStore({ indexedDB, keyRange: IDBKeyRange });
    await jobs.update("job", (cur) => ({ ...cur!, checkpoint: { after: "y" }, counts: { ...cur!.counts, processed: 2 } }));
    expect(await createIndexedDbJobStore({ indexedDB, keyRange: IDBKeyRange }).get("job")).toMatchObject({ checkpoint: { after: "y" }, epoch: 3, counts: { processed: 2 } });
  });
});
