// The scheduler reads the runnable jobs, never the history: with many finished jobs in the store, the pump, the wake, the hold settlement and the
// cancel paths load only the queued, running and paused rows (the store's status index), in scheduling order.
import { describe, expect, it } from "vitest";
import { AlarmScheduler, DefaultExecutionPolicy, JobRunner, createGuardedActions, type JobBatchContext, type JobHandler } from "../../src/application";
import { emptyCounts, type JobRecord, type JobStatus, type JobStore } from "../../src/domain";
import { createInMemoryJobStore } from "../doubles/job-store";
import { FakeAlarms, FakeClock, RecordingMailActions, RecordingMcpClient, ScriptedConfirmation, rawExtras } from "../doubles/ports";

const record = (id: string, status: JobStatus, createdAt: number, extra: Partial<JobRecord> = {}): JobRecord => ({ id, kind: "step", status, checkpoint: null, params: {}, counts: emptyCounts(), createdAt, updatedAt: createdAt, ...extra });
const tick = async () => {
  for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0));
};

function build(maxConcurrent = 1) {
  const clock = new FakeClock();
  const inner = createInMemoryJobStore();
  const reads: Array<JobStatus | undefined> = [];
  const store: JobStore = { ...inner, list: async (status) => (reads.push(status), inner.list(status)) };
  const policy = new DefaultExecutionPolicy();
  policy.allowWorkflow("job-x", []);
  const guarded = createGuardedActions({ ...rawExtras(), policy, confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() });
  const started: string[] = [];
  const handler: JobHandler = {
    kind: "step",
    async runBatch(ctx: JobBatchContext) {
      started.push(ctx.job.id);
      return { checkpoint: { n: 1 }, counts: { ...ctx.job.counts }, done: true };
    },
  };
  const jobs = new JobRunner({ store, scheduler: new AlarmScheduler({ alarms: new FakeAlarms(new Map(), clock), clock }), clock, authority: () => guarded.workflowScope("job-x"), maxConcurrent });
  jobs.register(handler);
  return { jobs, store, reads, started, seed: (j: JobRecord) => inner.put(j), status: async (id: string) => (await inner.get(id))?.status };
}

describe("the job runner never loads finished history to schedule", () => {
  it("with 300 done jobs, a wake runs only the queued and running ones, oldest first, and reads no unfiltered list", async () => {
    const { jobs, seed, status, reads, started } = build(1);
    for (let i = 0; i < 300; i++) await seed(record(`done-${i}`, "done", 1 + i));
    await seed(record("b-queued", "queued", 1000));
    await seed(record("a-running", "running", 500));
    await seed(record("c-queued", "queued", 1001));

    await jobs.resumeAll();
    await jobs.idle();
    await tick();

    expect(started).toEqual(["a-running", "b-queued", "c-queued"]);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((status) => status === "queued" || status === "running" || status === "paused")).toBe(true);
    expect(await status("done-0")).toBe("done");
  });

  it("cancelAll and the hold settlement read only the active rows", async () => {
    const { jobs, seed, status, reads } = build();
    for (let i = 0; i < 50; i++) await seed(record(`done-${i}`, "done", 1 + i));
    await seed(record("p", "paused", 900));
    reads.length = 0;
    await jobs.cancelAll();
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((status) => status !== undefined)).toBe(true);
    expect(await status("p")).toBe("cancelled");
  });
});
