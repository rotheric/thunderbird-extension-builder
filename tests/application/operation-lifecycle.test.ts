import fc from "fast-check";
import { expect, it } from "vitest";
import { ClearLatch, createExecutionLog, type GuardedActions, type ModuleContext } from "../../src/application";
import { OperationScope } from "../../src/application/operation-scope";
import { FakeClock } from "../doubles/ports";
import { createInMemoryRecordStore } from "../doubles/record-store";
import { world } from "./onboarding-rig";

it("nested clears invalidate only the relevant generations, including after release", () => {
  fc.assert(fc.property(fc.array(fc.constantFrom("index", "all", "release"), { maxLength: 30 }), (events) => {
    const latch = new ClearLatch();
    const held: Array<{ reason: string; release: () => void }> = [];
    for (const event of events) {
      const previous = latch.allSignal();
      const wasAborted = previous.aborted;
      if (event === "release") held.shift()?.release();
      else held.push({ reason: event, release: latch.hold(event === "index" ? "index" : "all") });
      expect(previous.aborted).toBe(wasAborted || event === "all");
      expect(latch.allSignal().aborted).toBe(held.some((h) => h.reason === "all"));
    }
  }));
});

it("closing an index operation aborts immediately and waits for its workers to finish", async () => {
  const latch = new ClearLatch();
  const scope = new OperationScope({ latch, index: true, timeoutMs: 1000 });
  let release!: () => void;
  scope.track(new Promise<void>((resolve) => { release = resolve; }));
  latch.hold("index")();
  expect(scope.signal.aborted).toBe(true);
  let done = false;
  const closing = scope.close().then(() => { done = true; });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(done).toBe(false);
  release();
  await closing;
  expect(done).toBe(true);
});

it("a stalled log commit drains before deletion and no append starts during clear", async () => {
  const records = createInMemoryRecordStore();
  const latch = new ClearLatch();
  let resume!: () => void;
  const barrier = new Promise<void>((resolve) => { resume = resolve; });
  let writes = 0;
  const log = createExecutionLog({ latch, clock: new FakeClock(), records: { ...records, async putIfAbsent(...args) {
    writes++;
    await barrier;
    return records.putIfAbsent(...args);
  } } });
  const entry = { source: "workflow", id: "example", event: "start" } as const;
  const append = log.append(entry);
  const release = latch.hold();
  const clearing = latch.drainWrites().then(() => records.clear());
  await log.append(entry);
  expect(writes).toBe(1);
  resume();
  await Promise.all([append, clearing]);
  release();
  expect(await log.list()).toEqual([]);
});

it.each(["finish", "failure"])("a workflow's late %s after a full wipe cannot recreate the log", async (event) => {
  let context!: ModuleContext;
  let actions!: GuardedActions;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const background = world().startBackground({ modules: [(ctx) => {
    context = ctx;
    return { id: "example", workflows: [{ id: "run", allowedActions: [], async run(a) {
      actions = a;
      await barrier;
      if (event === "failure") throw new Error("failed");
    } }] };
  }] });
  const pending = context.workflows.run("run");
  await background.indexing.clear();
  expect(actions.isLive()).toBe(true);
  const clearing = background.cleaner.run();
  expect(actions.isLive()).toBe(false);
  expect((await clearing).status).toBe("cleared");
  release();
  if (event === "failure") await expect(pending).rejects.toThrow("failed");
  else await pending;
  expect(await background.executionLog.list()).toEqual([]);
});
