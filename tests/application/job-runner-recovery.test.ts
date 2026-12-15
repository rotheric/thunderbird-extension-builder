// Recovery paths of the job runner (class xvi: a rollback or recovery that can itself fail partway, or that relies on a trigger that is not guaranteed to fire).
//  - `cancelMatchingUndoable` is all-or-nothing: a cancel write that fails in the middle puts back what was cancelled before it, and `restore` goes on past a failure.
//  - A held job schedules the wake alarm when it is stored, so a holder whose release fails (or that dies) is recovered by `settleHold` even on an idle install.
//  - An abandoned hold puts back the record its write replaced (`JobHold.previous`), from the store alone.
//  - `pruneDone` deletes by compare-and-delete: a job that was rebuilt between the listing and the delete survives.
import { describe, expect, it } from "vitest";
import { ALARM_PREFIX, AlarmScheduler, ClearLatch, DefaultExecutionPolicy, JOB_WAKE_ID, JobRestoreIncompleteError, JobRunner, createGuardedActions, type JobBatchContext, type JobHandler } from "../../src/application";
import { emptyCounts, type JobHold, type JobRecord, type JobStore } from "../../src/domain";
import { createInMemoryJobStore } from "../doubles/job-store";
import { FakeAlarms, FakeClock, RecordingMailActions, RecordingMcpClient, ScriptedConfirmation, rawExtras } from "../doubles/ports";

const WAKE = ALARM_PREFIX + JOB_WAKE_ID;
const tick = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

function build(options: { settleHold?: (hold: JobHold, job: JobRecord) => Promise<"release" | "cancel" | "wait"> } = {}) {
  const clock = new FakeClock();
  const inner = createInMemoryJobStore();
  const alarmStore = new Map();
  const alarms = new FakeAlarms(alarmStore, clock);
  const failing = { update: undefined as undefined | ((id: string, current: JobRecord | undefined) => boolean), afterListDone: undefined as undefined | (() => Promise<void>) };
  const store: JobStore = {
    ...inner,
    list: async (status) => {
      const found = await inner.list(status);
      if (status === "done" && failing.afterListDone) {
        const hook = failing.afterListDone;
        failing.afterListDone = undefined;
        await hook();
      }
      return found;
    },
    // The injected failure is decided on the record AS IT IS in the store (the write is rejected, so it changes nothing, like a failed IndexedDB transaction).
    update: async (id, fn) => {
      if (failing.update && failing.update(id, await inner.get(id))) throw new Error("the store rejected the write");
      return inner.update(id, fn);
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
  const jobs = new JobRunner({ store, scheduler: new AlarmScheduler({ alarms, clock }), clock, authority: () => guarded.workflowScope("job-x"), latch: new ClearLatch(), ...(options.settleHold ? { settleHold: options.settleHold } : {}) });
  jobs.register(handler);
  return { jobs, inner, alarms, alarmStore, failing, batches, clock };
}

const record = (id: string, extra: Partial<JobRecord> = {}): JobRecord => ({ id, kind: "step", status: "queued", checkpoint: null, params: {}, counts: emptyCounts(), createdAt: Number(id.charCodeAt(0)), updatedAt: 1, ...extra });

describe("cancelMatchingUndoable is all-or-nothing", () => {
  it("three matching jobs, the second cancel write fails: the first is back in its exact prior state, the error is raised, the third was never touched", async () => {
    const { jobs, inner, failing } = build();
    const a = record("a", { status: "paused", checkpoint: { n: 7 }, counts: { ...emptyCounts(), total: 4, processed: 2 } });
    const b = record("b");
    const c = record("c");
    for (const j of [a, b, c]) await inner.put(j);
    failing.update = (id, cur) => id === "b" && cur?.status === "queued";
    await expect(jobs.cancelMatchingUndoable(() => true)).rejects.toThrow("the store rejected the write");
    failing.update = undefined;
    expect(await inner.get("a")).toEqual(a); // cancelled, then put back by compare-and-set: exactly what it was
    expect(await inner.get("b")).toEqual(b);
    expect(await inner.get("c")).toEqual(c);
  });

  it("a restore that fails for one record still restores the others, says which could not be restored, and a second ask retries only that one", async () => {
    const { jobs, inner, failing } = build();
    const [a, b, c] = [record("a", { status: "paused" }), record("b", { status: "paused" }), record("c", { status: "paused" })];
    for (const j of [a, b, c]) await inner.put(j);
    const undoable = await jobs.cancelMatchingUndoable(() => true);
    expect(undoable.count).toBe(3);
    expect((await inner.get("a"))?.status).toBe("cancelled");
    failing.update = (id) => id === "b";
    const first = await undoable.restore().then(() => undefined, (error: unknown) => error);
    expect(first).toBeInstanceOf(JobRestoreIncompleteError);
    expect(first).toMatchObject({ restored: 2, failed: 1 });
    expect(await inner.get("a")).toEqual(a);
    expect((await inner.get("b"))?.status).toBe("cancelled"); // the one that could not be written stays stopped (visible, startable), not half-restored
    expect(await inner.get("c")).toEqual(c);
    failing.update = undefined;
    expect(await undoable.restore()).toBe(1); // only b is left to restore
    expect(await inner.get("b")).toEqual(b);
  });

  it("a rollback that cannot finish says so: the original error is wrapped in JobRestoreIncompleteError, with what is still cancelled", async () => {
    const { jobs, inner, failing } = build();
    for (const j of [record("a", { status: "paused" }), record("b", { status: "paused" })]) await inner.put(j);
    // `a` cancels, `b`'s cancel fails, and the write that would put `a` back fails too.
    failing.update = (id, cur) => (id === "b" && cur?.status === "paused") || (id === "a" && cur?.status === "cancelled");
    const error = await jobs.cancelMatchingUndoable(() => true).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(JobRestoreIncompleteError);
    expect(error).toMatchObject({ restored: 0, failed: 1 });
    expect((error as Error & { cause?: Error }).cause?.message).toBe("the store rejected the write");
  });
});

describe("a held job schedules the wake alarm, so the recovery of a failed release does not depend on anything else waking the page", () => {
  const hold: JobHold = { requires: "commit", token: 7 };

  it("idle install, held submit, commit OK, release write fails: the alarm exists, and when it fires settleHold releases the job and it runs", async () => {
    const { jobs, inner, alarms, alarmStore, failing, batches, clock } = build({ settleHold: async (h) => (h.token === 7 ? "release" : "cancel") });
    expect(alarmStore.has(WAKE)).toBe(false); // idle
    const submitted = await jobs.submitDetailed({ id: "a", kind: "step", params: {} }, { hold });
    expect(submitted.how).toBe("started");
    expect(alarmStore.has(WAKE)).toBe(true); // the held job is not started, so nothing else would have scheduled it
    expect((await inner.get("a"))?.hold).toMatchObject(hold);
    // The holder commits, then its release fails.
    failing.update = (id, cur) => id === "a" && cur?.hold !== undefined;
    await expect(jobs.release("a", hold)).rejects.toThrow();
    failing.update = undefined;
    await tick();
    expect(batches).toEqual([]);
    expect((await inner.get("a"))?.hold).toBeDefined();
    // The wake: a period later the alarm fires.
    clock.advanceMinutes(1);
    alarms.fire(WAKE);
    await tick();
    await jobs.idle();
    expect(batches).toEqual(["a"]);
    expect((await inner.get("a"))?.status).toBe("done");
    expect(alarmStore.has(WAKE)).toBe(false); // nothing is held or runnable any more: the alarm is gone again
  });

  it("a held job that is cancelled by the settlement leaves no alarm behind", async () => {
    const { jobs, inner, alarmStore } = build({ settleHold: async () => "cancel" });
    await jobs.submitDetailed({ id: "a", kind: "step", params: {} }, { hold });
    expect(alarmStore.has(WAKE)).toBe(true);
    await jobs.resumeAll();
    await tick();
    expect((await inner.get("a"))?.status).toBe("cancelled");
    expect(alarmStore.has(WAKE)).toBe(false);
  });

  it("a PAUSED job that is still held counts as waiting for a wake (it is settled there, never by a user action)", async () => {
    const { jobs, alarmStore, inner } = build({ settleHold: async () => "wait" });
    await jobs.submitDetailed({ id: "a", kind: "step", params: {} }, { hold });
    await jobs.pause("a");
    expect((await inner.get("a"))?.status).toBe("paused");
    expect(alarmStore.has(WAKE)).toBe(true);
  });
});

describe("an abandoned hold puts back the record its write replaced, from the store alone", () => {
  const hold: JobHold = { requires: "commit", token: 9 };

  it("a done job rebuilt under a hold whose holder never committed (its own rollback failed too) is done again, with its counts and epoch", async () => {
    const { jobs, inner, failing, alarmStore } = build({ settleHold: async () => "cancel" });
    const done = record("a", { status: "done", checkpoint: { n: 3 }, counts: { ...emptyCounts(), total: 5, processed: 5, embedded: 5 }, epoch: 2, updatedAt: 4 });
    await inner.put(done);
    const submitted = await jobs.submitDetailed({ id: "a", kind: "step", params: {} }, { hold, restartDone: true });
    expect(submitted.how).toBe("restarted");
    expect((await inner.get("a"))?.hold?.previous).toEqual(done);
    // The holder's rollback (`restoreHeld`) fails; so does anything else it would do.
    failing.update = (id) => id === "a";
    await expect(jobs.restoreHeld("a", submitted.previous!, hold)).rejects.toThrow();
    failing.update = undefined;
    expect((await inner.get("a"))?.hold).toBeDefined();
    await jobs.resumeAll(); // the next wake: nothing carries this hold's token, so it is abandoned
    await tick();
    expect(await inner.get("a")).toEqual(done);
    expect(alarmStore.has(WAKE)).toBe(false);
  });

  it("a cancelled job resumed under a hold is cancelled again, not left as a husk with the hold's state", async () => {
    const { jobs, inner } = build({ settleHold: async () => "cancel" });
    const cancelled = record("a", { status: "cancelled", checkpoint: { n: 1 }, counts: { ...emptyCounts(), total: 9, processed: 3 }, updatedAt: 3 });
    await inner.put(cancelled);
    expect((await jobs.submitDetailed({ id: "a", kind: "step", params: {} }, { hold })).how).toBe("resumed");
    await jobs.resumeAll();
    await tick();
    expect(await inner.get("a")).toEqual(cancelled);
  });

  it("a hold that is released leaves no `previous` in the record", async () => {
    const { jobs, inner } = build();
    await inner.put(record("a", { status: "cancelled" }));
    await jobs.submitDetailed({ id: "a", kind: "step", params: {} }, { hold });
    await jobs.release("a", hold);
    await jobs.idle();
    expect(JSON.stringify(await inner.get("a"))).not.toContain("previous");
  });

  it("a job a later attempt took over restores the state before ANY attempt, not the abandoned attempt's held record", async () => {
    const { jobs, inner } = build({ settleHold: async () => "cancel" });
    const failed = record("a", { status: "failed", failure: { kind: "x" }, updatedAt: 2 });
    await inner.put(failed);
    await jobs.submitDetailed({ id: "a", kind: "step", params: {} }, { hold: { requires: "commit", token: 1 } });
    const second = await jobs.submitDetailed({ id: "a", kind: "step", params: {} }, { hold: { requires: "commit", token: 2 } });
    expect(second.how).toBe("resumed");
    expect((await inner.get("a"))?.hold).toMatchObject({ token: 2, previous: failed });
    await jobs.resumeAll();
    await tick();
    expect(await inner.get("a")).toEqual(failed);
  });
});

describe("pruneDone deletes by compare-and-delete", () => {
  it("a job rebuilt between the listing and the delete survives", async () => {
    const { jobs, inner, failing } = build();
    await inner.put(record("a", { status: "done", updatedAt: 1 }));
    await inner.put(record("b", { status: "done", updatedAt: 2 }));
    // After the listing, `a` is rebuilt (queued, a new epoch), as the user's Rebuild does.
    failing.afterListDone = async () => void (await inner.put(record("a", { status: "queued", epoch: 1, updatedAt: 5 })));
    expect(await jobs.pruneDone(() => true, { newest: 0, minAgeMs: 0 })).toBe(1);
    expect((await inner.get("a"))?.status).toBe("queued");
    expect(await inner.get("b")).toBeUndefined();
  });

  it("a job that was rebuilt AND finished again (done, another epoch) between the listing and the delete survives", async () => {
    const { jobs, inner, failing } = build();
    await inner.put(record("a", { status: "done", updatedAt: 1 }));
    failing.afterListDone = async () => void (await inner.put(record("a", { status: "done", epoch: 1, updatedAt: 9 })));
    expect(await jobs.pruneDone(() => true, { newest: 0, minAgeMs: 0 })).toBe(0);
    expect(await inner.get("a")).toMatchObject({ status: "done", epoch: 1 });
  });

  it("nothing changed in between: the job is deleted (the control)", async () => {
    const { jobs, inner } = build();
    await inner.put(record("a", { status: "done" }));
    expect(await jobs.pruneDone(() => true, { newest: 0, minAgeMs: 0 })).toBe(1);
    expect(await inner.get("a")).toBeUndefined();
  });
});
