import { describe, expect, it } from "vitest";
import { IndexingService, JobRunner, INDEX_WORKFLOW_ID } from "../../src/application";
import { ModelCapacity } from "../../src/application/model-capacity";
import { emptyCounts, type JobRecord } from "../../src/domain";
import { createInMemoryJobStore } from "../doubles/job-store";
import { grantAll, rig } from "./index-rig";

function setup(capacity: ModelCapacity, future = false) {
  const r = rig();
  let consentReads = 0;
  const indexing = new IndexingService({
    capacity, mail: r.mail, resolver: r.resolver, vectors: r.vectors, records: r.records,
    jobs: new JobRunner({ store: createInMemoryJobStore(new Map()), scheduler: r.scheduler, clock: r.clock, log: r.log, authority: () => r.guarded.workflowScope(INDEX_WORKFLOW_ID) }), clock: r.clock, permissions: grantAll,
    provider: async () => r.embedder, plannedSpace: async () => r.embedder.space,
    futureConsent: async () => { consentReads++; return { enabled: false, epoch: 0, folders: [] }; },
  });
  const job: JobRecord = {
    id: "test", kind: "index", status: "running", checkpoint: null,
    params: { scope: r.scope(), space: { ...r.embedder.space }, ...(future ? { source: "future", epoch: 0 } : {}) },
    counts: emptyCounts(), createdAt: 0, updatedAt: 0,
  };
  const actions = r.guarded.workflowScope(INDEX_WORKFLOW_ID).actions;
  return { r, indexing, consentReads: () => consentReads, batch: (signal: AbortSignal) => indexing.runBatch({ job, signal, actions, bindParams: async () => undefined }) };
}

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};

describe("model workflow capacity", () => {
  it("orders real index batches and other model work FIFO, holding capacity until the batch finishes", async () => {
    const capacity = new ModelCapacity(1);
    const { r, batch } = setup(capacity);
    r.addMessages(1);
    const entered = deferred();
    const finish = deferred();
    r.embedder.hold = async () => { entered.resolve(); await finish.promise; };
    const order: string[] = [];
    const first = batch(new AbortController().signal);
    await entered.promise;
    const other = capacity.run(undefined, async () => { expect(await r.vectors.count()).toBe(1); order.push("other"); });
    const last = capacity.run(undefined, async () => { order.push("last"); });
    expect(order).toEqual([]);
    finish.resolve();
    await Promise.all([first, other, last]);
    expect(order).toEqual(["other", "last"]);
  });

  it("removes aborted waiters and releases permits exactly once", async () => {
    const capacity = new ModelCapacity(1);
    const release = await capacity.acquire();
    const cancelled = new AbortController();
    const waiting = capacity.acquire(cancelled.signal);
    const next = capacity.acquire();
    const reason = new Error("cancelled");
    cancelled.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    release();
    const nextRelease = await next;
    release();
    let ran = false;
    const later = capacity.run(undefined, async () => { ran = true; });
    await Promise.resolve();
    expect(ran).toBe(false);
    nextRelease();
    await later;
    expect(ran).toBe(true);
  });

  it.each(["caller", "clear"] as const)("aborts a waiting batch on %s before it checks consent or reaches the provider", async (cause) => {
    const capacity = new ModelCapacity(1);
    const release = await capacity.acquire();
    const { r, indexing, batch, consentReads } = setup(capacity, true);
    const controller = new AbortController();
    const pending = batch(controller.signal);
    const outcome = pending.then(() => undefined, (error: unknown) => error);
    if (cause === "caller") controller.abort(new Error("cancelled"));
    else await indexing.clear();
    expect(await outcome).toBeInstanceOf(Error);
    expect(r.embedder.reached).toBe(0);
    expect(consentReads()).toBe(0);
    release();
    await capacity.run(undefined, async () => undefined);
  });
});
