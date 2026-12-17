// AC-HARD-5: the finished history of a module job kind is bounded (a classification job per delivery holds message refs and would otherwise
// grow until Clear all). When a module job is submitted and when one completes, the host prunes that kind's `done` jobs: it keeps the newest
// `MODULE_DONE_KEPT` and every one that finished within `MODULE_DONE_MIN_AGE_MS`. Another kind's jobs, and jobs that are not done, stay.
import { describe, expect, it } from "vitest";
import { MODULE_DONE_KEPT, MODULE_DONE_MIN_AGE_MS, type ModuleContext, type ModuleRegistration } from "../../src/application";
import { world } from "./onboarding-rig";

const DAY = 24 * 60 * 60 * 1000;

function rig() {
  const w = world();
  let ctx!: ModuleContext;
  const c = w.startBackground({
    modules: [(context) => {
      ctx = context;
      return {
        id: "hist",
        workflows: [{ id: "hist", allowedActions: [], run: async () => {} }, { id: "hist-other", allowedActions: [], run: async () => {} }],
        jobs: [
          { workflowId: "hist", handler: { runBatch: async () => ({ checkpoint: 1, counts: {}, done: true }) } as never },
          { workflowId: "hist-other", handler: { runBatch: async () => ({ checkpoint: 1, counts: {}, done: true }) } as never },
        ],
      } as ModuleRegistration;
    }],
  });
  const submitDone = async (kind: string, id: string) => {
    await ctx.background.submitJob(kind, { id, params: {} });
    await c.jobs.idle();
  };
  const doneOf = async (kind: string) => (await c.jobs.list(kind)).filter((j) => j.status === "done").map((j) => j.id);
  return { w, c, submitDone, doneOf };
}

describe("AC-HARD-5: the finished history of a module job kind is pruned", () => {
  it("keeps one day and at least 25: the constants", () => {
    expect(MODULE_DONE_KEPT).toBe(25);
    expect(MODULE_DONE_MIN_AGE_MS).toBe(DAY);
  });

  it("finished jobs older than a day beyond the newest 25 are deleted when the kind's next job is submitted and completes; another kind's are kept", async () => {
    const { w, submitDone, doneOf } = rig();
    for (let i = 0; i < 30; i++) {
      w.clock.time += 1_000;
      await submitDone("hist", `old-${String(i).padStart(2, "0")}`);
    }
    for (let i = 0; i < 3; i++) await submitDone("hist-other", `other-${i}`);
    // Everything finished within a day: nothing goes yet.
    expect(await doneOf("hist")).toHaveLength(30);
    w.clock.time += 2 * DAY;
    await submitDone("hist", "new");
    const kept = await doneOf("hist");
    expect(kept).toHaveLength(MODULE_DONE_KEPT);
    expect(kept).toContain("new");
    // The oldest went first.
    expect(kept).not.toContain("old-00");
    expect(kept).toContain("old-29");
    expect(await doneOf("hist-other")).toHaveLength(3);
  });

  it("jobs that finished within a day are kept however many there are", async () => {
    const { w, submitDone, doneOf } = rig();
    for (let i = 0; i < 30; i++) {
      w.clock.time += 1_000;
      await submitDone("hist", `j-${i}`);
    }
    w.clock.time += DAY / 2;
    await submitDone("hist", "next");
    expect(await doneOf("hist")).toHaveLength(31);
  });
});
