// Gate-remediation tests (round 3): a run that cannot record its state is held back and retried only by the wake alarm or
// runner start, boundedly; the execution log's retention holds across event-page restarts.
import { describe, expect, it } from "vitest";
import { EXECUTION_LOG_LIMIT, EXECUTION_LOG_PRUNE_EVERY, QUARANTINE_MAX_ATTEMPTS, createExecutionLog, type JobBatchContext, type JobHandler } from "../../src/application";
import type { JobStore } from "../../src/domain";
import { FakeClock } from "../doubles/ports";
import { createInMemoryRecordStore } from "../doubles/record-store";
import { rig } from "./index-rig";

const ticks = async (n = 40) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

describe("a job whose record cannot be written", () => {
  it("is held back after a failed checkpoint AND a failed failure write: bounded attempts, recovered only by resumeAll after a backoff", async () => {
    let broken = false;
    const wrap = (inner: JobStore): JobStore => ({
      ...inner,
      // Every write that moves the checkpoint or finishes the job fails; the status moves queued -> running still work.
      update: (id, fn) =>
        inner.update(id, (cur) => {
          const next = fn(cur);
          if (broken && cur && next && (next.status === "failed" || next.status === "done" || JSON.stringify(next.checkpoint) !== JSON.stringify(cur.checkpoint))) throw new Error("disk full");
          return next;
        }),
    });
    const r = rig({ wrapJobStore: wrap });
    let batches = 0;
    const handler: JobHandler = {
      kind: "spin",
      async runBatch(ctx: JobBatchContext) {
        batches++;
        return { checkpoint: { n: batches }, counts: { ...ctx.job.counts, processed: batches }, done: false };
      },
    };
    r.jobs.register(handler);
    broken = true;
    await r.jobs.submit({ id: "spin:1", kind: "spin", params: {} });
    await r.jobs.idle();
    await ticks();
    // The first run sent one batch, could not record it, could not record the failure: it is held, not re-pumped.
    expect(batches).toBe(1);
    expect((await r.jobs.get("spin:1"))!.status).toBe("running");
    expect(await r.jobs.idle()).toBeUndefined();

    // Nothing else starts it within this instant, however often something asks: the pump never re-runs it, and a resumeAll before the delay passes does not either.
    for (let i = 0; i < 5; i++) await r.jobs.resumeAll();
    await r.jobs.idle();
    await ticks();
    expect(batches).toBe(1);

    // Recovery attempts follow the wake alarm / runner start, after a doubling delay, at most QUARANTINE_MAX_ATTEMPTS in all.
    for (let step = 0; step < 10; step++) {
      r.clock.advanceMinutes(2 ** step);
      await r.jobs.resumeAll();
      await r.jobs.idle();
      await ticks();
    }
    expect(batches).toBe(QUARANTINE_MAX_ATTEMPTS);
    r.clock.advanceMinutes(10_000);
    await r.jobs.resumeAll();
    await r.jobs.idle();
    await ticks();
    expect(batches).toBe(QUARANTINE_MAX_ATTEMPTS);
    // The job is still `running` in the store, so the wake alarm stays and the next runner instance starts it fresh.
    expect((await r.jobs.get("spin:1"))!.status).toBe("running");
    const next = r.build();
    next.jobs.register(handler);
    await next.jobs.resumeAll();
    await next.jobs.idle();
    await ticks();
    expect(batches).toBe(QUARANTINE_MAX_ATTEMPTS + 1);
  });

  it("calls the embedding provider a bounded number of times when every checkpoint write fails", async () => {
    let broken = false;
    const r = rig({
      batchSize: 4,
      wrapJobStore: (inner) => ({
        ...inner,
        update: (id, fn) =>
          inner.update(id, (cur) => {
            const next = fn(cur);
            if (broken && cur && next && (next.status === "failed" || next.status === "done" || JSON.stringify(next.checkpoint) !== JSON.stringify(cur.checkpoint))) throw new Error("disk full");
            return next;
          }),
      }),
    });
    r.addMessages(20);
    broken = true;
    await r.indexing.start({ scope: r.scope() }, r.interactive());
    await r.jobs.idle();
    await ticks();
    const afterFirst = r.embedder.calls.length;
    expect(afterFirst).toBeLessThanOrEqual(QUARANTINE_MAX_ATTEMPTS);
    for (let step = 0; step < 12; step++) {
      r.clock.advanceMinutes(2 ** step);
      await r.jobs.resumeAll();
      await r.jobs.idle();
      await ticks();
    }
    expect(r.embedder.calls.length).toBeLessThanOrEqual(QUARANTINE_MAX_ATTEMPTS);
    broken = false;
    await r.indexing.clear();
    await r.indexing.start({ scope: r.scope() }, r.interactive());
    await r.jobs.idle();
    expect((await r.jobs.list()).map((job) => job.status)).toEqual(["done"]);
  });
});

describe("the execution log across event-page restarts", () => {
  it("holds the retention limit (plus the documented batch slack) when every instance appends fewer entries than the prune interval", async () => {
    const records = createInMemoryRecordStore();
    const clock = new FakeClock();
    const perInstance = EXECUTION_LOG_PRUNE_EVERY - 30;
    for (let instance = 0; instance < 40; instance++) {
      const log = createExecutionLog({ records, clock }); // a fresh instance: its counter starts at zero
      for (let i = 0; i < perInstance; i++) {
        clock.time += 1;
        await log.append({ source: "job", event: "start", id: `job:${instance}:${i}` });
      }
    }
    expect(40 * perInstance).toBeGreaterThan(EXECUTION_LOG_LIMIT + EXECUTION_LOG_PRUNE_EVERY);
    const entries = await createExecutionLog({ records, clock }).list();
    expect(entries.length).toBeLessThanOrEqual(EXECUTION_LOG_LIMIT + EXECUTION_LOG_PRUNE_EVERY - 1);
    expect(entries.length).toBeGreaterThanOrEqual(EXECUTION_LOG_LIMIT);
    // The newest entries are the ones kept.
    expect(entries[entries.length - 1]!.id).toBe(`job:39:${perInstance - 1}`);
  });
});
