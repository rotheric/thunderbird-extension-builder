// Job-runner invariant (b'): a job starts only where one synchronous predicate holds (alive, latch not held, clear generation unchanged), re-evaluated after
// EVERY await of the start path (the enumeration, the start write, the record read before the batch). Class (vii): check-then-act across an await.
// And `settleHold` cancels by compare-and-set on the hold it decided about, so a submit that took the job over during the settlement survives.
import { describe, expect, it } from "vitest";
import { AlarmScheduler, ClearLatch, DefaultExecutionPolicy, JobRunner, createGuardedActions, type JobBatchContext, type JobHandler } from "../../src/application";
import { emptyCounts, type JobHold, type JobRecord, type JobStore } from "../../src/domain";
import { createInMemoryJobStore } from "../doubles/job-store";
import { FakeAlarms, FakeClock, RecordingMailActions, RecordingMcpClient, ScriptedConfirmation, rawExtras } from "../doubles/ports";

const tick = async () => {
  for (let i = 0; i < 15; i++) await new Promise((r) => setTimeout(r, 0));
};
const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open };
};

function build(options: { listGate?: Promise<void>; getGate?: Promise<void>; settleHold?: (hold: JobHold, job: JobRecord) => Promise<"release" | "cancel" | "wait"> } = {}) {
  const clock = new FakeClock();
  const inner = createInMemoryJobStore();
  const latch = new ClearLatch();
  let listGate = options.listGate;
  const gates: { update?: Promise<void> } = {};
  const store: JobStore = {
    ...inner,
    list: async (status) => {
      if (listGate && status === "queued") await listGate;
      return inner.list(status);
    },
    update: async (id, fn) => {
      if (gates.update) await gates.update;
      return inner.update(id, fn);
    },
    get: async (id) => {
      const job = await inner.get(id);
      if (options.getGate && job?.status === "running") await options.getGate;
      return job;
    },
  };
  const policy = new DefaultExecutionPolicy();
  policy.allowWorkflow("job-x", []);
  const guarded = createGuardedActions({ ...rawExtras(), policy, confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() });
  const batches: string[] = [];
  const handler: JobHandler = {
    kind: "step",
    async runBatch(ctx: JobBatchContext) {
      batches.push(ctx.job.id);
      return { checkpoint: { n: 1 }, counts: { ...ctx.job.counts }, done: true };
    },
  };
  const jobs = new JobRunner({ store, scheduler: new AlarmScheduler({ alarms: new FakeAlarms(new Map(), clock), clock }), clock, authority: () => guarded.workflowScope("job-x"), latch, ...(options.settleHold ? { settleHold: options.settleHold } : {}) });
  jobs.register(handler);
  return { jobs, latch, batches, inner, gates, release: () => (listGate = undefined) };
}

describe("invariant (b'): no job starts once a clear holds the latch, at any await of the start path", () => {
  it("the latch is taken while the enumeration is pending: nothing starts, reads or embeds; after the release the job runs", async () => {
    const g = gate();
    const { jobs, latch, batches, inner } = build({ listGate: g.opened });
    const submitting = jobs.submit({ id: "a", kind: "step", params: {} });
    await tick(); // submit's store write is done; its kick is stuck in the enumeration
    const release = latch.hold(); // "Clear all local data" takes the latch while #listIn is pending
    g.open();
    await submitting;
    await tick();
    expect(batches).toEqual([]);
    expect((await inner.get("a"))?.status).toBe("queued");
    release();
    await jobs.resumeAll();
    await jobs.idle();
    expect(batches).toEqual(["a"]); // not vacuous: the same job runs when no clear is in progress
  });

  it.each(["queued", "running"] as const)("%s: the latch is taken while the start write is pending: the compare-and-set does not start the job and no batch runs", async (status) => {
    const g = gate();
    const { jobs, latch, batches, inner, gates } = build({});
    await inner.put({ id: "a", kind: "step", status, checkpoint: null, params: {}, counts: emptyCounts(), createdAt: 1, updatedAt: 1 });
    gates.update = g.opened;
    const waking = jobs.resumeAll(); // the pump lists, starts the run, and the run's start write waits on the gate
    await tick();
    const release = latch.hold();
    g.open();
    await waking;
    await jobs.idle();
    expect(batches).toEqual([]);
    expect((await inner.get("a"))?.status).toBe(status);
    release();
  });

  it("the latch is taken after the start write, while the record is read before the batch: the run is cancelled and reads nothing", async () => {
    const g = gate();
    const { jobs, latch, batches, inner } = build({ getGate: g.opened });
    await jobs.submit({ id: "a", kind: "step", params: {} });
    await tick(); // the start write is done (running); the run waits for the record read
    expect((await inner.get("a"))?.status).toBe("running");
    const release = latch.hold();
    g.open();
    await jobs.idle();
    expect(batches).toEqual([]);
    expect((await inner.get("a"))?.status).toBe("cancelled");
    release();
  });

  it("a cancelAll that runs while the enumeration is pending moves the generation: the stale plan starts nothing", async () => {
    const g = gate();
    const { jobs, batches, inner } = build({ listGate: g.opened });
    const submitting = jobs.submit({ id: "a", kind: "step", params: {} });
    await tick();
    const clearing = jobs.cancelAll(); // step 1 of a clear (its own listing is also behind the gate)
    g.open();
    await Promise.all([submitting, clearing]);
    await tick();
    expect(batches).toEqual([]);
    expect((await inner.get("a"))?.status).toBe("cancelled");
  });
});

describe("settleHold cancels by compare-and-set on the hold it decided about", () => {
  it("a submit that takes the job over during the settlement keeps its job", async () => {
    const decided = gate();
    const proceed = gate();
    let calls = 0;
    const { jobs, inner } = build({
      settleHold: async () => {
        calls++;
        decided.open();
        await proceed.opened; // the settlement is in flight
        return "cancel";
      },
    });
    await jobs.submitDetailed({ id: "a", kind: "step", params: {} }, { hold: { requires: "onboarding", token: 1 } });
    const settling = jobs.resumeAll();
    await decided.opened;
    // A new wizard attempt takes the held job over with its own token while the old settlement is deciding.
    await jobs.submitDetailed({ id: "a", kind: "step", params: {} }, { hold: { requires: "onboarding", token: 2 } });
    proceed.open();
    await settling;
    expect(calls).toBeGreaterThan(0);
    const after = await inner.get("a");
    expect(after?.status).toBe("queued");
    expect(after?.hold).toMatchObject({ requires: "onboarding", token: 2 });
  });
});

describe("creating or restarting a job refuses once a clear holds the latch, at every await of the operation", () => {
  async function sweeping() {
    const g = gate();
    const rig = build({});
    rig.jobs.register({ kind: "swept", runBatch: async () => ({ checkpoint: null, counts: emptyCounts(), done: true }), sweep: async () => void (await g.opened) });
    const startup = rig.jobs.resumeAll({ startup: true }); // the start-up sweep is pending: user operations wait for it
    await tick();
    return { ...rig, g, startup };
  }

  it("a submit waiting for the start-up sweep is refused when the latch was taken meanwhile, and stores nothing", async () => {
    const { jobs, latch, inner, g, startup, batches } = await sweeping();
    const submitting = jobs.submit({ id: "a", kind: "step", params: {} }).then(() => "accepted", (e: unknown) => (e as Error).name);
    await tick();
    const release = latch.hold();
    g.open();
    expect(await submitting).toBe("ClearInProgressError");
    await startup;
    expect(await inner.get("a")).toBeUndefined();
    expect(batches).toEqual([]);
    release();
  });

  it("a resume and a rebuild waiting for the sweep are refused the same way and leave the job as it was", async () => {
    const { jobs, latch, inner, g, startup } = await sweeping();
    await inner.put({ id: "p", kind: "step", status: "paused", checkpoint: null, params: {}, counts: emptyCounts(), createdAt: 1, updatedAt: 1 });
    await inner.put({ id: "d", kind: "step", status: "done", checkpoint: null, params: {}, counts: emptyCounts(), createdAt: 2, updatedAt: 2 });
    const resuming = jobs.resume("p").then(() => "accepted", (e: unknown) => (e as Error).name);
    const rebuilding = jobs.rebuild("d").then(() => "accepted", (e: unknown) => (e as Error).name);
    await tick();
    const release = latch.hold();
    g.open();
    expect([await resuming, await rebuilding]).toEqual(["ClearInProgressError", "ClearInProgressError"]);
    await startup;
    expect((await inner.get("p"))?.status).toBe("paused");
    expect((await inner.get("d"))?.status).toBe("done");
    release();
  });
});
