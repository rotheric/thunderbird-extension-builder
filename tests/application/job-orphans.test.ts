// AC-HARD-4: a capped batch that is still pending after its grace may still write. The runner tracks it as an orphan WHATEVER the run's own abort
// state (a cancel, a pause or Clear all that aborted the run first), so `idle()`, `cancelAll()` (and so Clear all) and `dispose()` wait for it, and
// no second batch of the job starts in this page while it is pending. The module keep-alive ends a run with `BatchCappedError` once the cap fired,
// whatever the batch does in the grace that follows.
import { describe, expect, it } from "vitest";
import { AlarmScheduler, BatchCappedError, DefaultExecutionPolicy, JobRunner, createGuardedActions, keptAliveJobHandler, type JobBatchContext, type JobBatchResult, type JobHandler } from "../../src/application";
import { createInMemoryJobStore } from "../doubles/job-store";
import { FakeAlarms, FakeClock, RecordingMailActions, RecordingMcpClient, ScriptedConfirmation, rawExtras } from "../doubles/ports";

const KIND = "job-x";
const tick = async (rounds = 20) => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 0));
};
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

/**
 * A kind whose first batch stays pending after its cap: `capped` ends that run with `BatchCappedError(pending)` (what the keep-alive does after the
 * grace), either when the run's signal fires (`onAbort`) or right away (`now`). Later batches finish at once.
 */
function rig(mode: "onAbort" | "now") {
  const clock = new FakeClock();
  const policy = new DefaultExecutionPolicy();
  policy.allowWorkflow(KIND, []);
  const guarded = createGuardedActions({ ...rawExtras(), policy, confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() });
  const jobs = new JobRunner({ store: createInMemoryJobStore(), scheduler: new AlarmScheduler({ alarms: new FakeAlarms(new Map(), clock), clock }), clock, authority: () => guarded.workflowScope(KIND) });
  const pending = deferred();
  const started: string[] = [];
  const handler: JobHandler = {
    kind: KIND,
    runBatch(ctx: JobBatchContext): Promise<JobBatchResult> {
      started.push(ctx.job.id);
      if (started.length > 1) return Promise.resolve({ checkpoint: 1, counts: ctx.job.counts, done: true });
      if (mode === "now") return Promise.reject(new BatchCappedError(pending.promise));
      return new Promise((_resolve, reject) => ctx.signal.addEventListener("abort", () => reject(new BatchCappedError(pending.promise)), { once: true }));
    },
  };
  jobs.register(handler);
  const settledFlag = (p: Promise<unknown>) => {
    const state = { done: false };
    void p.then(() => (state.done = true), () => (state.done = true));
    return state;
  };
  return { jobs, pending, started, clock, settledFlag };
}

describe("AC-HARD-4: a capped batch still pending is an orphan whatever the run's abort state", () => {
  it.each(["cancel", "pause"] as const)("after a %s aborted the run first, idle() and cancelAll() wait for the pending batch", async (control) => {
    const { jobs, pending, started, settledFlag } = rig("onAbort");
    await jobs.submit({ id: "j", kind: KIND, params: null });
    await tick();
    expect(started).toEqual(["j"]);
    await (control === "cancel" ? jobs.cancel("j") : jobs.pause("j"));
    await tick();
    const idle = settledFlag(jobs.idle());
    const cancelled = settledFlag(jobs.cancelAll());
    await tick();
    expect(idle.done).toBe(false);
    expect(cancelled.done).toBe(false);
    pending.resolve();
    await tick();
    expect(idle.done).toBe(true);
    expect(cancelled.done).toBe(true);
  });

  it("a job paused and resumed while its capped batch is still pending starts no second batch until that batch settled", async () => {
    const { jobs, pending, started } = rig("onAbort");
    await jobs.submit({ id: "j", kind: KIND, params: null });
    await tick();
    await jobs.pause("j");
    await tick();
    await jobs.resume("j");
    await tick();
    expect(started).toEqual(["j"]);
    pending.resolve();
    await jobs.idle();
    await tick();
    expect(started).toEqual(["j", "j"]);
    expect(await jobs.get("j")).toMatchObject({ status: "done" });
  });

  it("dispose() waits for a pending capped batch as it waits for an active run", async () => {
    const { jobs, pending, started, settledFlag } = rig("now");
    await jobs.submit({ id: "j", kind: KIND, params: null });
    await tick();
    expect(started).toEqual(["j"]);
    const disposed = settledFlag(jobs.dispose());
    await tick();
    expect(disposed.done).toBe(false);
    pending.resolve();
    await tick();
    expect(disposed.done).toBe(true);
  });
});

describe("AC-HARD-4: once the cap fired, the keep-alive ends the run with BatchCappedError", () => {
  const capped = (batch: (signal: AbortSignal) => Promise<JobBatchResult>) =>
    keptAliveJobHandler({ kind: KIND, runBatch: (ctx) => batch(ctx.signal) }, (work) => work(), 10, 200).runBatch({ job: {} as never, signal: new AbortController().signal, actions: {} as never, bindParams: async () => {} });
  const afterAbort = <T>(signal: AbortSignal, value: () => T): Promise<Awaited<T>> =>
    new Promise((resolve, reject) => signal.addEventListener("abort", () => setTimeout(() => {
      try {
        resolve(value() as Awaited<T>);
      } catch (error) {
        reject(error);
      }
    }, 5), { once: true }));

  it("a batch that resolves during the grace does not commit its checkpoint: the run ends with BatchCappedError (settled)", async () => {
    const outcome = await capped((signal) => afterAbort(signal, () => ({ checkpoint: 99, counts: {} as never, done: true }))).then((r) => r, (e: unknown) => e);
    expect(outcome).toBeInstanceOf(BatchCappedError);
    expect((outcome as BatchCappedError).unsettled).toBeUndefined();
  });

  it("a batch that rejects with an ordinary error during the grace ends with BatchCappedError, not as a failure of the job", async () => {
    const outcome = await capped((signal) => afterAbort(signal, () => {
      throw new Error("aborted somewhere inside");
    })).then((r) => r, (e: unknown) => e);
    expect(outcome).toBeInstanceOf(BatchCappedError);
    expect((outcome as BatchCappedError).unsettled).toBeUndefined();
  });

  it("a batch that settles before the cap keeps its own outcome", async () => {
    await expect(capped(async () => ({ checkpoint: 1, counts: {} as never, done: true }))).resolves.toMatchObject({ checkpoint: 1 });
    await expect(capped(async () => Promise.reject(new Error("own failure")))).rejects.toThrow("own failure");
  });
});
