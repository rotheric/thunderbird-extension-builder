// AC-HARD-4: "Clear all local data" waits for the background work it cancelled (the job runner's runs and pending capped batches, the direct
// indexing work) under ONE deadline. At the deadline it reports `work_running` (its own outcome: a forced clear cannot help, so the page offers a plain
// retry), removes and deletes nothing, also when forced (a batch may still write), and gives the latch back as usual.
import { describe, expect, it } from "vitest";
import { AlarmScheduler, ClearLatch, DefaultExecutionPolicy, INDEX_WORKFLOW_ID, JobRunner, LocalDataCleaner, createGuardedActions, type JobBatchContext, type ModuleContext, type ModuleRegistration } from "../../src/application";
import type { JobStore, RecordStore, SettingsStorage, VectorStore } from "../../src/domain";
import { createInMemoryJobStore } from "../doubles/job-store";
import { FakeAlarms, FakeClock, RecordingMailActions, RecordingMcpClient, ScriptedConfirmation, rawExtras } from "../doubles/ports";
import { rig } from "./index-rig";
import { world } from "./onboarding-rig";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe("AC-HARD-4: the Clear all job wait has a deadline", () => {
  it("a job wait that never ends: work_running at the deadline, nothing removed or deleted even when forced, the latch released", async () => {
    const log: string[] = [];
    const latch = new ClearLatch();
    const cleaner = new LocalDataCleaner({
      indexing: { cancelAll: () => (log.push("cancelAll"), new Promise<void>(() => {})), deleteStores: async () => void log.push("deleteStores") },
      latch,
      newMail: { drain: async () => void log.push("drain") },
      projection: { cleanup: async () => (log.push("projection.cleanup"), { removed: 0, missing: 0, ambiguous: 0, failed: 0, remaining: 0 }) },
      modules: { clearMailEffects: async () => (log.push("modules.clearMailEffects"), { removed: 0, remaining: 0 }) },
      mutations: { settled: async () => (log.push("mutations.settled"), 0) },
      actions: () => ({}) as never,
      records: { delete: async () => (log.push("records.delete"), true), clear: async () => void log.push("records.clear") } as unknown as RecordStore,
      mcp: { clearAll: async () => void log.push("mcp.clearAll") },
      storage: { keys: async () => ["tbas.x"], remove: async () => void log.push("storage.remove") } as unknown as SettingsStorage,
      jobWaitMs: 30,
    });
    const outcome = await cleaner.run({ force: true });
    expect(outcome).toMatchObject({ status: "work_running", steps: [] });
    expect((outcome as { message: string }).message).toMatch(/background work had not stopped/i);
    expect((outcome as { message: string }).message).toMatch(/nothing was (removed or )?deleted/i);
    // Work that never stops holds every retry: the way out is a restart, which ends it.
    expect((outcome as { message: string }).message).toMatch(/keeps happening, restart Thunderbird/i);
    // Past the deadline nothing more is awaited: not even the new-mail drain (it may wait for the same stalled work).
    expect(log).toEqual(["cancelAll"]);
    expect(latch.held()).toBe(false);
  });

  it("composition: a capped module batch that never settles holds Clear all at the deadline (forced too); once it settled, Clear all clears", async () => {
    const w = world();
    let release!: () => void;
    const hang = new Promise<void>((r) => (release = r));
    let ctx!: ModuleContext;
    const c = w.startBackground({
      moduleBatchCapMs: 20,
      workSettleGraceMs: 20,
      clearJobWaitMs: 60,
      modules: [(context) => {
        ctx = context;
        return {
          id: "hang",
          workflows: [{ id: "hang", allowedActions: [], run: async () => {} }],
          // The batch ignores its signal and writes once it is let go: an orphan for the runner.
          jobs: [{ workflowId: "hang", handler: { runBatch: async () => (await hang, await c.records.put("hang", "late", { at: 1 }), { checkpoint: 1, counts: {}, done: true }) } as never }],
        } as ModuleRegistration;
      }],
    });
    await c.records.put("keep", "k", { v: 1 });
    await ctx.background.submitJob("hang", { id: "h", params: {} });
    await tick(100);
    const outcome = await c.cleaner.run({ force: true });
    expect(outcome).toMatchObject({ status: "work_running" });
    expect(await c.records.get("keep", "k")).toEqual({ v: 1 });
    expect(await c.jobs.get("h")).toBeDefined();
    // The latch is free again: a new job is accepted.
    await expect(ctx.background.submitJob("hang", { id: "after", params: {} })).resolves.toMatchObject({ id: "after" });
    release();
    await c.jobs.idle();
    expect(await c.records.get("hang", "late")).toEqual({ at: 1 });
    expect(await c.cleaner.run({ force: true })).toMatchObject({ status: "cleared" });
    expect(await c.records.get("hang", "late")).toBeUndefined();
    expect(await c.records.get("keep", "k")).toBeUndefined();
  });

  it("the cancellation the deadline left behind cancels no job submitted after the clear gave the latch back", async () => {
    const latch = new ClearLatch();
    let entered = false;
    let letGo!: () => void;
    const gate = new Promise<void>((r) => (letGo = r));
    // A direct indexing operation whose vector lookup ignores its signal: step 1 waits for it past the deadline.
    const r = rig({
      latch,
      wrapVectors: (inner: VectorStore) =>
        new Proxy(inner, {
          get(target, key) {
            const value = Reflect.get(target, key, target) as unknown;
            if (typeof value !== "function") return value;
            if (key !== "findByContentHash") return (value as (...a: unknown[]) => unknown).bind(target);
            return async (...args: unknown[]) => ((entered = true), await gate, (value as (...a: unknown[]) => Promise<unknown>).apply(target, args));
          },
        }),
    });
    r.addMessages(1);
    const direct = r.indexing.indexMessages(await r.refsOf(), { actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID) }).catch(() => undefined);
    for (let i = 0; i < 100 && !entered; i++) await r.flush();
    expect(entered).toBe(true);
    const cleaner = new LocalDataCleaner({
      indexing: r.indexing,
      latch,
      newMail: { drain: async () => {} },
      projection: { cleanup: async () => ({ removed: 0, missing: 0, ambiguous: 0, failed: 0, remaining: 0 }) },
      actions: () => ({}) as never,
      records: { delete: async () => true, clear: async () => {} } as unknown as RecordStore,
      mcp: { clearAll: async () => {} },
      storage: { keys: async () => [], remove: async () => {} } as unknown as SettingsStorage,
      jobWaitMs: 30,
    });
    expect(await cleaner.run({ force: true })).toMatchObject({ status: "work_running" });
    expect(latch.held()).toBe(false);
    let finish!: () => void;
    const finished = new Promise<void>((done) => (finish = done));
    r.jobs.register({ kind: "after", runBatch: async (ctx) => (await finished, { checkpoint: null, counts: ctx.job.counts, done: true }) });
    await r.jobs.submit({ id: "after", kind: "after", params: null });
    await tick();
    letGo();
    await direct;
    await r.flush();
    expect((await r.jobs.get("after"))?.status).not.toBe("cancelled");
    finish();
    await r.jobs.idle();
    expect((await r.jobs.get("after"))?.status).toBe("done");
  });
});

// The cancellation a clear abandoned at its deadline (`JobRunner.cancelAll(signal)` with the signal fired, the latch given back) touches no job that
// is not the one it listed while the clear held the latch: it checks the signal after listing and before each cancellation, and cancels only a job
// still in the stage it was listed in.
describe("AC-HARD-4: JobRunner.cancelAll after the clear's deadline", () => {
  const flush = async () => {
    for (let i = 0; i < 15; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>((r) => (open = r));
    return { opened, open };
  };
  function build() {
    const clock = new FakeClock();
    const inner = createInMemoryJobStore();
    const latch = new ClearLatch();
    // One-shot gates: the next list call, or the next update of one job, waits until the test opens it.
    const gates: { list?: Promise<void>; update?: { id: string; until: Promise<void> } } = {};
    const store: JobStore = {
      ...inner,
      list: async (status) => {
        const until = gates.list;
        gates.list = undefined;
        if (until) await until;
        return inner.list(status);
      },
      update: async (id, fn) => {
        const held = gates.update?.id === id ? gates.update.until : undefined;
        if (held) (gates.update = undefined), await held;
        return inner.update(id, fn);
      },
    };
    const policy = new DefaultExecutionPolicy();
    policy.allowWorkflow("job-x", []);
    const guarded = createGuardedActions({ ...rawExtras(), policy, confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() });
    const jobs = new JobRunner({ store, scheduler: new AlarmScheduler({ alarms: new FakeAlarms(new Map(), clock), clock }), clock, authority: () => guarded.workflowScope("job-x"), latch });
    const finish = gate();
    // A batch that runs until it is stopped or the test lets it finish.
    jobs.register({ kind: "step", runBatch: async (ctx: JobBatchContext) => (await Promise.race([finish.opened, new Promise((r) => ctx.signal.addEventListener("abort", r))]), { checkpoint: null, counts: ctx.job.counts, done: true }) });
    return { jobs, latch, inner, gates, finish };
  }

  it("a job submitted after the latch was released, read by a listing that resolved after the deadline, is not cancelled", async () => {
    const { jobs, latch, inner, gates, finish } = build();
    const release = latch.hold();
    const stop = new AbortController();
    const g = gate();
    gates.list = g.opened;
    const cancelling = jobs.cancelAll(stop.signal);
    await flush(); // the listing is pending
    stop.abort(); // the deadline
    release();
    await jobs.submit({ id: "after", kind: "step", params: null });
    await flush();
    g.open();
    await cancelling;
    await flush();
    expect((await inner.get("after"))?.status).toBe("running");
    finish.open();
    await jobs.idle();
    expect((await inner.get("after"))?.status).toBe("done");
  });

  it("the deadline fires while the pass is cancelling: a listed job that was resumed or resubmitted meanwhile is not cancelled", async () => {
    const { jobs, latch, inner, gates, finish } = build();
    await jobs.submit({ id: "a", kind: "step", params: null });
    await jobs.submit({ id: "b", kind: "step", params: null });
    await jobs.submit({ id: "c", kind: "step", params: null });
    await flush();
    await jobs.pause("b");
    const release = latch.hold();
    const stop = new AbortController();
    const g = gate();
    gates.update = { id: "a", until: g.opened };
    const cancelling = jobs.cancelAll(stop.signal);
    await flush(); // listed a (running), b (paused), c (running); the cancel of a is pending
    stop.abort();
    release();
    await jobs.resume("b"); // listed as paused, running again
    await jobs.cancel("c");
    await jobs.submit({ id: "c", kind: "step", params: null }); // resubmitted: a run the clear never saw
    await flush();
    g.open();
    await cancelling;
    await flush();
    // Still active (queued or running: the runner's concurrency decides which), not cancelled.
    expect(["queued", "running"]).toContain((await inner.get("b"))?.status);
    expect(["queued", "running"]).toContain((await inner.get("c"))?.status);
    finish.open();
    await jobs.idle();
  });

  it("without a deadline every job listed while the clear holds the latch is cancelled", async () => {
    const { jobs, latch, inner } = build();
    await jobs.submit({ id: "a", kind: "step", params: null });
    await jobs.submit({ id: "b", kind: "step", params: null });
    await flush();
    await jobs.pause("b");
    const release = latch.hold();
    await jobs.cancelAll(new AbortController().signal);
    release();
    expect((await inner.get("a"))?.status).toBe("cancelled");
    expect((await inner.get("b"))?.status).toBe("cancelled");
  });
});
