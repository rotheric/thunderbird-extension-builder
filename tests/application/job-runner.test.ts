import { OnboardingStore, PermissionWatcher } from "../../src/application";
import { MemorySettingsStorage } from "../doubles/settings-storage";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ALARM_PREFIX, AlarmScheduler, ClearLatch, DefaultExecutionPolicy, JOB_WAKE_ID, JobFailureError, JobRunner, createExecutionLog, createGuardedActions, handleJobRequest, isExtensionPage, type JobBatchContext, type JobHandler } from "../../src/application";
import { JOB_STATUSES, JOB_TRANSITIONS, canTransition, emptyCounts, type JobRecord, type JobStatus, type JobStore } from "../../src/domain";
import { createInMemoryJobStore, type JobBacking } from "../doubles/job-store";
import { FakeAlarms, FakeClock, RecordingMailActions, RecordingMcpClient, ScriptedConfirmation, rawExtras } from "../doubles/ports";
import { createInMemoryRecordStore, type RecordBacking } from "../doubles/record-store";
import { rig } from "./index-rig";

const WAKE_ALARM = ALARM_PREFIX + JOB_WAKE_ID;
const tick = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};

/** A job kind with `batches` batches, each of which waits for the test to let it finish. */
class StepHandler implements JobHandler {
  kind: string = "step";
  runs: Array<{ job: string; batch: number; signal: AbortSignal }> = [];
  private waiters: Array<() => void> = [];
  autoRelease = false;
  constructor(public batches: number) {}
  async runBatch(ctx: JobBatchContext) {
    const batch = ((ctx.job.checkpoint as { n: number } | null)?.n ?? 0) + 1;
    this.runs.push({ job: ctx.job.id, batch, signal: ctx.signal });
    if (!this.autoRelease) {
      await new Promise<void>((resolve, reject) => {
        this.waiters.push(resolve);
        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true });
      });
    }
    ctx.signal.throwIfAborted();
    return { checkpoint: { n: batch }, counts: { ...ctx.job.counts, processed: batch, total: this.batches }, done: batch >= this.batches };
  }
  release() {
    this.waiters.shift()?.();
  }
}

function setup(batches = 3, opts: { maxConcurrent?: number } = {}) {
  const clock = new FakeClock();
  const jobBacking: JobBacking = new Map();
  const recordBacking: RecordBacking = new Map();
  const alarmStore = new Map<string, import("../../src/domain").AlarmInfo>();
  const policy = new DefaultExecutionPolicy();
  policy.allowWorkflow("job-x", []);
  const guarded = createGuardedActions({ ...rawExtras(), policy, confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() });
  const log = createExecutionLog({ records: createInMemoryRecordStore(recordBacking), clock });
  const transitions: Array<[JobStatus | undefined, JobStatus]> = [];
  const store = (): JobStore => {
    const inner = createInMemoryJobStore(jobBacking);
    return {
      ...inner,
      update: async (id, fn) => {
        const before = await inner.get(id);
        const after = await inner.update(id, fn);
        if (after && after.status !== before?.status) transitions.push([before?.status, after.status]);
        return after;
      },
      put: async (j) => {
        const before = await inner.get(j.id);
        await inner.put(j);
        if (before?.status !== j.status) transitions.push([before?.status, j.status]);
      },
    };
  };
  const handler = new StepHandler(batches);
  const scopes: Array<ReturnType<typeof guarded.workflowScope>> = [];
  const build = () => {
    const alarms = new FakeAlarms(alarmStore, clock);
    const jobs = new JobRunner({ store: store(), scheduler: new AlarmScheduler({ alarms, clock }), clock, log, authority: () => (scopes.push(guarded.workflowScope("job-x")), scopes.at(-1)!), ...opts });
    const h = new StepHandler(batches);
    h.autoRelease = false;
    jobs.register(h);
    return { jobs, handler: h, alarms };
  };
  const first = build();
  void handler;
  return { clock, jobBacking, alarmStore, log, transitions, scopes, build, ...first, store };
}

const spec = (id = "j1") => ({ id, kind: "step", params: null });

describe("AC-JOB-3: statuses and transitions", () => {
  it("the statuses are exactly queued, running, paused, cancelled, failed and done, and the transition table is closed over them", () => {
    expect([...JOB_STATUSES].sort()).toEqual(["cancelled", "done", "failed", "paused", "queued", "running"]);
    for (const [, tos] of Object.entries(JOB_TRANSITIONS)) for (const to of tos) expect(JOB_STATUSES).toContain(to);
    expect(Object.keys(JOB_TRANSITIONS).sort()).toEqual([...JOB_STATUSES].sort());
    // paused is reachable only from queued and running, which is the user's pause; nothing leaves done/cancelled/failed except a restart (queued).
    expect(JOB_STATUSES.filter((s) => canTransition("running", s)).sort()).toEqual(["cancelled", "done", "failed", "paused"]);
    for (const s of ["done", "cancelled", "failed"] as const) expect(JOB_TRANSITIONS[s]).toEqual(["queued"]);
    expect(canTransition("paused", "running")).toBe(false);
  });

  it("status and counts are retrievable and carry no checkpoint or scope", async () => {
    const t = setup(3);
    t.handler.autoRelease = true;
    await t.jobs.submit({ id: "j1", kind: "step", params: { scope: "secret-ish" } });
    await t.jobs.idle();
    await tick();
    const view = (await t.jobs.get("j1"))!;
    expect(view).toMatchObject({ id: "j1", kind: "step", status: "done", counts: { processed: 3, total: 3 } });
    expect(Object.keys(view).sort()).toEqual(["counts", "createdAt", "id", "kind", "status", "updatedAt"]);
    expect((await t.jobs.list()).map((j) => j.id)).toEqual(["j1"]);
  });

  it("property (state machine): under any sequence of user actions, batches, suspensions and revocations, only legal transitions occur, `paused` only follows a pause, and a cancel stops within one batch", async () => {
    type Action = "submit" | "pause" | "resume" | "cancel" | "rebuild" | "step" | "suspend" | "wake" | "revoke";
    await fc.assert(
      fc.asyncProperty(fc.array(fc.constantFrom<Action>("submit", "submit", "pause", "resume", "cancel", "rebuild", "step", "step", "step", "suspend", "wake", "revoke"), { maxLength: 24 }), fc.integer({ min: 1, max: 4 }), async (actions, batches) => {
        const t = setup(batches);
        let { jobs, handler } = t;
        const pauses: number[] = [];
        let userPausedNow = false;
        let cancelledAt: number | undefined;
        for (const action of actions) {
          await tick();
          const before = (await jobs.get("j1"))?.status;
          if (action === "submit") await jobs.submit(spec());
          else if (action === "pause") {
            const v = await jobs.pause("j1");
            if (v?.status === "paused" && before !== "paused") pauses.push(1);
          } else if (action === "resume") await jobs.resume("j1");
          else if (action === "cancel") {
            const runsBefore = handler.runs.length;
            const v = await jobs.cancel("j1");
            await tick();
            if (v?.status === "cancelled" && before !== "cancelled") {
              cancelledAt = runsBefore;
              // Within one batch: after the cancel, no batch STARTS (the one in flight is aborted, never checkpointed).
              expect(handler.runs.length).toBe(runsBefore);
              expect((await jobs.get("j1"))!.status).toBe("cancelled");
            }
          } else if (action === "rebuild") await jobs.rebuild("j1");
          else if (action === "step") handler.release();
          else if (action === "suspend") {
            await jobs.dispose();
            ({ jobs, handler } = t.build());
            await jobs.resumeAll();
          } else if (action === "wake") await jobs.resumeAll();
          else if (action === "revoke") t.scopes.at(-1)?.revoke();
          await tick();
          const after = (await jobs.get("j1"))?.status;
          if (after === "paused" && before !== "paused") expect(action).toBe("pause");
          if (before === "paused" && after !== "paused") expect(["resume", "cancel", "submit", "rebuild"]).toContain(action); // only the user moves a paused job
          userPausedNow = after === "paused";
        }
        void userPausedNow;
        void cancelledAt;
        void pauses;
        for (const [from, to] of t.transitions) {
          if (from === undefined) expect(to).toBe("queued");
          else expect(canTransition(from, to), `${from} -> ${to}`).toBe(true);
          expect(JOB_STATUSES).toContain(to);
        }
        const entered = t.transitions.filter(([, to]) => to === "paused").length;
        expect(entered).toBeLessThanOrEqual(pauses.length);
      }),
      { numRuns: 80 },
    );
  });
});

describe("AC-JOB-1: a checkpoint or finish never overwrites a user's cancel or pause", () => {
  /** A handler that ignores its abort signal and returns after the user's action, as a late batch would. */
  const stubborn = (_t: ReturnType<typeof setup>, batches: number) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const h: JobHandler = {
      kind: "stubborn",
      runBatch: async (ctx) => {
        await gate;
        const n = ((ctx.job.checkpoint as { n: number } | null)?.n ?? 0) + 1;
        return { checkpoint: { n }, counts: { ...ctx.job.counts, processed: n, total: batches }, done: n >= batches };
      },
    };
    return { h, release };
  };

  it.each([["cancel", "cancelled"], ["pause", "paused"]] as const)("a final batch that returns after a %s leaves the job %s, with its old checkpoint", async (action, status) => {
    const t = setup(1);
    const s = stubborn(t, 1);
    const jobs = t.build().jobs;
    jobs.register(s.h);
    await jobs.submit({ id: "j1", kind: "stubborn", params: null });
    await tick();
    await (action === "cancel" ? jobs.cancel("j1") : jobs.pause("j1"));
    s.release();
    await jobs.idle();
    await tick();
    expect(await jobs.get("j1")).toMatchObject({ status, counts: { processed: 0 } });
  });

  it("a non-final batch that returns after a cancel does not write its checkpoint", async () => {
    const t = setup(3);
    const s = stubborn(t, 3);
    const jobs = t.build().jobs;
    jobs.register(s.h);
    await jobs.submit({ id: "j1", kind: "stubborn", params: null });
    await tick();
    await jobs.cancel("j1");
    s.release();
    await jobs.idle();
    await tick();
    const job = (await createInMemoryJobStore(t.jobBacking).get("j1"))!;
    expect(job).toMatchObject({ status: "cancelled", checkpoint: null, counts: { processed: 0 } });
  });
});

describe("AC-JOB-5: the wake alarm and the fresh start", () => {
  it("while a job is running a wake alarm is registered; it is cleared when none is running", async () => {
    const t = setup(2);
    expect(t.alarmStore.size).toBe(0);
    await t.jobs.submit(spec());
    await tick();
    expect((await t.jobs.get("j1"))!.status).toBe("running");
    expect(t.alarmStore.has(WAKE_ALARM)).toBe(true);
    expect(t.alarmStore.get(WAKE_ALARM)!.periodInMinutes).toBe(1);
    t.handler.release();
    await tick();
    t.handler.release();
    await t.jobs.idle();
    await tick();
    expect((await t.jobs.get("j1"))!.status).toBe("done");
    expect(t.alarmStore.has(WAKE_ALARM)).toBe(false);
  });

  it("a fresh start resumes running jobs with no user action, leaves paused jobs paused, and clears the alarm once none is running", async () => {
    const t = setup(3);
    await t.jobs.submit(spec("running-one"));
    await t.jobs.submit(spec("paused-one"));
    await tick();
    await t.jobs.pause("paused-one");
    t.handler.release(); // running-one: batch 1 done
    await tick();
    await t.jobs.dispose(); // the event page is suspended; the alarm stays
    expect(t.alarmStore.has(WAKE_ALARM)).toBe(true);

    const next = t.build();
    next.handler.autoRelease = true;
    await next.jobs.resumeAll();
    await next.jobs.idle();
    await tick();
    expect((await next.jobs.get("running-one"))!).toMatchObject({ status: "done", counts: { processed: 3 } });
    expect((await next.jobs.get("paused-one"))!.status).toBe("paused");
    expect(next.handler.runs.filter((r) => r.job === "paused-one")).toHaveLength(0);
    expect(next.handler.runs.filter((r) => r.job === "running-one").map((r) => r.batch)).toEqual([2, 3]); // from the checkpoint, not from the start
    expect(t.alarmStore.has(WAKE_ALARM)).toBe(false);
  });

  it("with only paused (or no) jobs, a start leaves no alarm behind, even one a crashed run left", async () => {
    const t = setup(2);
    await t.jobs.submit(spec());
    await tick();
    await t.jobs.dispose(); // crash while running: the alarm is persisted
    expect(t.alarmStore.has(WAKE_ALARM)).toBe(true);
    const next = t.build();
    await next.jobs.pause("j1");
    await next.jobs.resumeAll();
    await tick();
    expect(t.alarmStore.has(WAKE_ALARM)).toBe(false);
    expect((await next.jobs.get("j1"))!.status).toBe("paused");
  });

  it("the alarm firing wakes a suspended page: the new instance resumes the job when the alarm is delivered", async () => {
    const t = setup(2);
    await t.jobs.submit(spec());
    await tick();
    await t.jobs.dispose();
    const next = t.build();
    next.handler.autoRelease = true;
    next.alarms.deliver(WAKE_ALARM); // held until a handler is attached, i.e. until the start-up resume re-attaches it
    await next.jobs.resumeAll();
    await next.jobs.idle();
    await tick();
    expect((await next.jobs.get("j1"))!.status).toBe("done");
  });

  it("a start with no job touches nothing but the jobs store and the alarm (no handler runs, no authority is minted)", async () => {
    const t = setup(2);
    await t.jobs.resumeAll();
    await tick();
    expect(t.handler.runs).toHaveLength(0);
    expect(t.scopes).toHaveLength(0);
  });
});

describe("AC-JOB-4: the execution log", () => {
  it("records job start, finish and failure with structured fields only", async () => {
    const t = setup(2);
    t.handler.autoRelease = true;
    await t.jobs.submit(spec("ok"));
    await t.jobs.idle();
    await tick();
    const failing = new (class extends StepHandler {
      override kind: string = "boom";
      override async runBatch(): Promise<never> {
        throw new JobFailureError("policy_denied");
      }
    })(1);
    t.jobs.register(failing);
    await t.jobs.submit({ id: "bad", kind: "boom", params: null });
    await t.jobs.idle();
    await tick();
    const entries = await t.log.list();
    expect(entries.map((e) => [e.id, e.event])).toEqual([["ok", "start"], ["ok", "finish"], ["bad", "start"], ["bad", "failure"]]);
    expect(entries[1]).toMatchObject({ source: "job", kind: "step", status: "done", counts: { processed: 2 } });
    expect(entries[3]).toMatchObject({ source: "job", kind: "boom", failure: { kind: "policy_denied" } });
    for (const e of entries) expect(Object.keys(e).every((k) => ["at", "source", "event", "id", "kind", "status", "counts", "failure"].includes(k))).toBe(true);
  });

  it("records a user cancel and pause as finishes with the status reached", async () => {
    const t = setup(3);
    await t.jobs.submit(spec("a"));
    await t.jobs.submit(spec("b"));
    await tick();
    await t.jobs.cancel("a");
    await tick();
    await t.jobs.pause("b");
    await tick();
    const finishes = (await t.log.list()).filter((e) => e.event === "finish").map((e) => [e.id, e.status]);
    expect(finishes).toEqual([["a", "cancelled"], ["b", "paused"]]);
  });

  it("never records anything but its whitelisted fields: a message, mail text or a credential handed in has no place to go", async () => {
    const records = createInMemoryRecordStore();
    const log = createExecutionLog({ records, clock: new FakeClock() });
    await log.append({ source: "job", event: "failure", id: "j", kind: "index", failure: { kind: "bad kind with spaces and sk-SECRET1234", status: 500, message: "Dear Bob, BODY-SENTINEL", token: "tbas-bearer-abc" } as never, counts: { total: 1, processed: 1, embedded: 0, reused: 0, skipped: 0, text: "BODY-SENTINEL" } as never, prompt: "BODY-SENTINEL", embedding: [1, 2] } as never);
    const dump = JSON.stringify(await log.list());
    expect(dump).not.toMatch(/BODY-SENTINEL|Dear Bob|SECRET|bearer|prompt|embedding|message|token/i);
    expect((await log.list())[0]!.failure).toEqual({ kind: "error", status: 500 });
  });

  it("a failing log never fails the work", async () => {
    const t = setup(1);
    const broken = { append: async () => { throw new Error("disk full"); }, list: async () => [], clear: async () => {} };
    const jobs = new JobRunner({ store: createInMemoryJobStore(), scheduler: new AlarmScheduler({ alarms: new FakeAlarms(new Map(), t.clock), clock: t.clock }), clock: t.clock, log: broken, authority: () => t.scopes.at(-1) ?? createGuardedActions({ ...rawExtras(), policy: new DefaultExecutionPolicy(), confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() }).workflowScope("x") });
    const h = new StepHandler(1);
    h.autoRelease = true;
    jobs.register(h);
    await jobs.submit(spec());
    await jobs.idle();
    await tick();
    expect((await jobs.get("j1"))!.status).toBe("done");
  });
});

describe("workflow start, finish and failure are logged by the module host (AC-JOB-4)", () => {
  it("through ModuleHost.workflows.run, by workflow id and error name only", async () => {
    const { ModuleHost, ToolRegistryImpl, PROVIDER_WIRE_CONSTRAINTS } = await import("../../src/application");
    const { createJsonSchemaValidator } = await import("../../src/adapters/pi");
    const clock = new FakeClock();
    const policy = new DefaultExecutionPolicy();
    const guarded = createGuardedActions({ ...rawExtras(), policy, confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() });
    const log = createExecutionLog({ records: createInMemoryRecordStore(), clock });
    const alarms = new FakeAlarms(new Map(), clock);
    const host = new ModuleHost({ registry: new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS }), workflows: policy, guarded, scheduler: new AlarmScheduler({ alarms, clock }), executionLog: log });
    let ctx!: import("../../src/application").ModuleContext;
    host.instantiate(
      (c) => {
        ctx = c;
        return {
          id: "m",
          workflows: [
            { id: "wf-ok", allowedActions: [], run: async () => {} },
            { id: "wf-bad", allowedActions: [], run: async () => { throw new TypeError("leaks BODY-SENTINEL"); } },
          ],
        };
      },
      { mail: undefined as never, resolver: undefined as never, records: createInMemoryRecordStore(), clock, logger: { debug() {}, info() {}, warn() {}, error() {} }, promptExecutor: undefined as never, selection: undefined as never, agent: undefined as never, projection: undefined as never, requestReadAccess: undefined as never, search: undefined as never, background: undefined as never },
    );
    await ctx.workflows.run("wf-ok");
    await expect(ctx.workflows.run("wf-bad")).rejects.toThrow(TypeError);
    const entries = await log.list();
    expect(entries.map((e) => [e.source, e.id, e.event, e.failure?.kind])).toEqual([["workflow", "wf-ok", "start", undefined], ["workflow", "wf-ok", "finish", undefined], ["workflow", "wf-bad", "start", undefined], ["workflow", "wf-bad", "failure", "TypeError"]]);
    expect(JSON.stringify(entries)).not.toContain("BODY-SENTINEL");
  });
});

describe("runtime messaging (AC-JOB-3)", () => {
  it("answers status and counts to any extension sender; control and start only to the extension's own pages", async () => {
    const r = rig();
    r.addMessages(2);
    const deps = { jobs: r.jobs, indexing: r.indexing, interactive: r.interactive };
    const started = await handleJobRequest(deps, { type: "tbas.jobs.start-index", scope: r.scope() }, true);
    expect(started).toMatchObject({ ok: true, start: { status: "started" } });
    await r.jobs.idle();
    await r.flush();
    const list = (await handleJobRequest(deps, { type: "tbas.jobs.list" }, false)) as { jobs: Array<{ id: string; status: string; counts: { processed: number } }> };
    expect(list.jobs).toMatchObject([{ status: "done", counts: { processed: 2 } }]);
    const id = list.jobs[0]!.id;
    expect(await handleJobRequest(deps, { type: "tbas.jobs.get", id }, false)).toMatchObject({ ok: true, job: { id, status: "done" } });
    expect(await handleJobRequest(deps, { type: "tbas.jobs.cancel", id }, false)).toEqual({ ok: false, error: "forbidden" });
    expect(await handleJobRequest(deps, { type: "tbas.jobs.start-index", scope: r.scope() }, false)).toEqual({ ok: false, error: "forbidden" });
    expect(await handleJobRequest(deps, { type: "tbas.jobs.pause", id: 5 }, true)).toEqual({ ok: false, error: "invalid_request" });
    expect(await handleJobRequest(deps, { type: "tbas.jobs.start-index", scope: "x" }, true)).toMatchObject({ ok: false, error: "invalid_request" });
    expect(await handleJobRequest(deps, { type: "other" }, true)).toBeUndefined();
    expect(await handleJobRequest(deps, "tbas.jobs.list", true)).toBeUndefined();
    expect(await handleJobRequest(deps, { type: "tbas.jobs.nonsense" }, true)).toBeUndefined();
  });

  it("only a sender with this extension's id and a URL under its own base URL is an extension page", () => {
    const base = "moz-extension://abc-123/";
    expect(isExtensionPage({ id: "me@x", url: `${base}pages/settings.html` }, "me@x", base)).toBe(true);
    expect(isExtensionPage({ id: "me@x", url: "mailbox:///Inbox?number=3", tab: {} }, "me@x", base)).toBe(false); // a message-display script
    expect(isExtensionPage({ id: "other@x", url: `${base}p.html` }, "me@x", base)).toBe(false);
    expect(isExtensionPage({ id: "me@x" }, "me@x", base)).toBe(false);
    expect(isExtensionPage({ id: "me@x", url: "moz-extension://abc-123.evil/p.html" }, "me@x", base)).toBe(false);
    expect(isExtensionPage(undefined, "me@x", base)).toBe(false);
    expect(isExtensionPage({ id: "me@x", url: base }, "me@x", "")).toBe(false);
  });
});

describe("JobRunner details", () => {
  it("runs at most maxConcurrent jobs at once", async () => {
    const t = setup(1, { maxConcurrent: 2 });
    for (const id of ["a", "b", "c"]) await t.jobs.submit(spec(id));
    await tick();
    expect(t.handler.runs.map((r) => r.job).sort()).toEqual(["a", "b"]);
    t.handler.release();
    await tick();
    expect(new Set(t.handler.runs.map((r) => r.job))).toEqual(new Set(["a", "b", "c"]));
  });

  it("submit never restarts a running or done job; a cancelled one resumes from its checkpoint; rebuild resets it", async () => {
    const t = setup(3);
    await t.jobs.submit(spec());
    await tick();
    t.handler.release();
    await tick();
    expect((await t.jobs.get("j1"))!.counts.processed).toBe(1);
    expect((await t.jobs.submit(spec())).status).toBe("running"); // untouched
    await t.jobs.cancel("j1");
    await tick();
    await t.jobs.submit(spec());
    await tick();
    expect(t.handler.runs.at(-1)).toMatchObject({ batch: 2 }); // resumed after batch 1
    t.handler.autoRelease = true;
    t.handler.release();
    await t.jobs.idle();
    await tick();
    expect((await t.jobs.rebuild("j1"))!.status).toBe("queued");
    expect((await t.jobs.get("j1"))!.counts).toEqual({ ...emptyCounts() });
  });

  it("a job of an unregistered kind is refused at submit; a stored one with no handler fails no_handler", async () => {
    const t = setup(1);
    await expect(t.jobs.submit({ id: "x", kind: "nope", params: null })).rejects.toThrow();
    const record: JobRecord = { id: "y", kind: "nope", status: "queued", checkpoint: null, params: null, counts: emptyCounts(), createdAt: 1, updatedAt: 1 };
    await createInMemoryJobStore(t.jobBacking).put(record);
    await t.jobs.resumeAll();
    await tick();
    expect((await t.jobs.get("y"))).toMatchObject({ status: "failed", failure: { kind: "no_handler" } });
  });

  it("clearAll cancels, waits and deletes every job and the alarm", async () => {
    const t = setup(3);
    await t.jobs.submit(spec());
    await tick();
    await t.jobs.clearAll();
    expect(await t.jobs.list()).toEqual([]);
    expect(t.alarmStore.has(WAKE_ALARM)).toBe(false);
  });
});

describe("job kinds share scheduling without sharing authority", () => {
  it("resolves authority by kind across restart, shares concurrency, and leaves paused work paused", async () => {
    const clock = new FakeClock();
    const backing: JobBacking = new Map();
    const alarms = new FakeAlarms(new Map(), clock);
    const policy = new DefaultExecutionPolicy();
    policy.allowWorkflow("alpha", ["mail_search"]);
    policy.allowWorkflow("beta", ["mail_read"]);
    const guarded = createGuardedActions({ ...rawExtras(), policy, confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() });
    const seen: Array<[string, string, string]> = [];
    const swept = new Map<string, string[]>();
    const handler = (kind: string, wait: boolean): JobHandler => ({ kind,
      async sweep(list) { swept.set(kind, (await list()).map((j) => j.id).sort()); },
      async runBatch(ctx) {
      seen.push([kind, ctx.actions.decide("mail_search"), ctx.actions.decide("mail_read")]);
      if (wait) await new Promise<void>((_resolve, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true }));
      return { checkpoint: null, counts: ctx.job.counts, done: true };
    } });
    const build = (wait: boolean) => {
      const jobs = new JobRunner({ store: createInMemoryJobStore(backing), scheduler: new AlarmScheduler({ alarms, clock }), clock, authority: (kind) => guarded.workflowScope(kind), maxConcurrent: 1 });
      jobs.register(handler("alpha", wait));
      jobs.register(handler("beta", wait));
      return jobs;
    };
    const first = build(true);
    await first.submit({ id: "a", kind: "alpha", params: null });
    await tick();
    await first.submit({ id: "b", kind: "beta", params: null });
    await first.submit({ id: "paused", kind: "beta", params: null });
    await first.pause("paused");
    await tick();
    expect(seen).toEqual([["alpha", "allow", "deny"]]);
    expect(alarms.store.has(WAKE_ALARM)).toBe(true);
    await first.dispose();
    const second = build(false);
    await second.resumeAll({ startup: true });
    await second.idle();
    await tick();
    expect(swept).toEqual(new Map([["alpha", ["a"]], ["beta", ["b", "paused"]]]));
    expect(seen).toEqual([["alpha", "allow", "deny"], ["alpha", "allow", "deny"], ["beta", "deny", "allow"]]);
    expect((await second.get("paused"))?.status).toBe("paused");
    await second.clearAll();
    expect(await second.list()).toEqual([]);
  });

  it("keeps other kinds out of index controls and preserves their active and paused jobs on index clear", async () => {
    const latch = new ClearLatch();
    const r = rig({ latch });
    let stopped = false;
    r.jobs.register({ kind: "other", async runBatch(ctx) {
      await new Promise<void>((_resolve, reject) => {
        ctx.signal.addEventListener("abort", () => { stopped = true; reject(ctx.signal.reason); }, { once: true });
      });
      return { checkpoint: null, counts: ctx.job.counts, done: true };
    } });
    await r.jobs.submit({ id: "other-active", kind: "other", params: null });
    await tick();
    await r.jobs.submit({ id: "other-paused", kind: "other", params: null });
    await r.jobs.pause("other-paused");
    r.addMessages(1);
    const started = await r.indexing.start({ scope: r.scope() }, r.interactive());
    expect(started.status).toBe("started");
    const deps = { jobs: r.jobs, indexing: r.indexing, interactive: r.interactive };
    expect(await handleJobRequest(deps, { type: "tbas.jobs.list" }, false)).toMatchObject({ jobs: [expect.objectContaining({ kind: "index" })] });
    expect(await handleJobRequest(deps, { type: "tbas.jobs.get", id: "other-active" }, false)).toEqual({ ok: true, job: null });
    for (const action of ["pause", "resume", "cancel", "rebuild"]) {
      expect(await handleJobRequest(deps, { type: `tbas.jobs.${action}`, id: "other-paused", expect: "paused" }, true)).toEqual({ ok: true, job: null, outcome: "gone" });
    }
    const release = latch.hold("index");
    await r.jobs.submit({ id: "other-new", kind: "other", params: null });
    expect((await r.jobs.get("other-new"))?.status).toBe("queued");
    release();
    await r.indexing.clear();
    expect(stopped).toBe(false);
    expect((await r.jobs.list()).map((j) => [j.id, j.status])).toEqual(expect.arrayContaining([["other-active", "running"], ["other-paused", "paused"]]));
    expect((await r.jobs.list("index"))).toEqual([]);
    await r.jobs.cancel("other-new");
    const origin = "https://emb.example.test/*";
    const watcher = new PermissionWatcher({ store: new OnboardingStore(new MemorySettingsStorage()), jobs: r.jobs, embeddingOrigin: async () => origin, clock: r.clock });
    expect(await watcher.handleRemoved({ origins: [origin], permissions: [] })).toMatchObject({ embeddingOriginRemoved: true, stoppedJobs: 0 });
    await r.indexing.cancelAll();
    expect(stopped).toBe(true);
    await r.indexing.deleteStores();
    expect(await r.jobs.list()).toEqual([]);
  });
});
