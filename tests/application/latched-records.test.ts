// AC-HARD-5: maintenance writes never recreate records after "Clear all local data". The records a module gets send every creating write (put,
// putIfAbsent, update) through the clear latch: refused once a Clear all began, drained before the clear deletes the records. Deletes pass through
// (they recreate nothing, and the clear's own module cleanup deletes ledger entries). A background lifecycle hook (`started`, `modelChanged`,
// `permissionsRemoved`) is told to stop when a Clear all begins, so a maintenance pass that began before the clear writes nothing after it. (The classifier's own pass is pinned with its tests.)
import { describe, expect, it } from "vitest";
import { ClearInProgressError, ClearLatch, latchedRecords, moduleLifecycle, type ModuleContext, type ModuleRegistration } from "../../src/application";
import type { RecordStore } from "../../src/domain";
import { createInMemoryRecordStore } from "../doubles/record-store";
import { world } from "./onboarding-rig";

const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

describe("AC-HARD-5: latchedRecords", () => {
  it("refuses put, putIfAbsent and update once a Clear all began; reads and deletes pass; an index-only clear refuses nothing", async () => {
    const latch = new ClearLatch();
    const base = createInMemoryRecordStore();
    const records = latchedRecords(base, latch);
    await records.put("c", "a", 1);
    const index = latch.hold("index");
    await records.put("c", "b", 2);
    index();
    const release = latch.hold();
    await expect(records.put("c", "x", 1)).rejects.toBeInstanceOf(ClearInProgressError);
    await expect(records.putIfAbsent("c", "x", 1)).rejects.toBeInstanceOf(ClearInProgressError);
    await expect(records.update("c", "a", () => 9)).rejects.toBeInstanceOf(ClearInProgressError);
    expect(await records.get("c", "a")).toBe(1);
    expect(await records.listKeys("c")).toEqual(["a", "b"]);
    expect(await records.delete("c", "a")).toBe(true);
    expect(await records.deleteIf("c", "b", () => false)).toBe(true);
    expect(await base.get("c", "x")).toBeUndefined();
    release();
    await records.put("c", "y", 3);
    expect(await base.get("c", "y")).toBe(3);
  });

  it("a write already handed to the store when the clear begins is drained before the clear deletes records", async () => {
    const latch = new ClearLatch();
    let land!: () => void;
    const slow: RecordStore = { ...createInMemoryRecordStore(), put: () => new Promise<void>((r) => (land = r)) };
    const records = latchedRecords(slow, latch);
    let landed = false;
    void records.put("c", "k", 1).then(() => (landed = true));
    latch.hold();
    let drained = false;
    const draining = latch.drainWrites().then(() => (drained = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(drained).toBe(false);
    land();
    await draining;
    expect(landed).toBe(true);
  });

  it("composition: a module's write while Clear all runs is refused, and nothing it wrote outlives the clear", async () => {
    const w = world();
    let ctx!: ModuleContext;
    let during: unknown;
    const c = w.startBackground({
      modules: [(context) => {
        ctx = context;
        return {
          id: "keeper",
          workflows: [],
          lifecycle: {
            tagKeys: ["tbas_keeper"],
            // Runs inside the clear (step 2): a write here would be a record the clear's delete step may or may not see.
            clearMailEffects: async () => {
              during = await ctx.records.put("keeper", "during", { at: 1 }).then(() => "written", (e: unknown) => e);
              return { removed: 0, remaining: 0 };
            },
          },
        } as unknown as ModuleRegistration;
      }],
    });
    await ctx.records.put("keeper", "before", { at: 0 });
    expect(await c.cleaner.run({ force: true })).toMatchObject({ status: "cleared" });
    expect(during).toBeInstanceOf(ClearInProgressError);
    expect(await c.records.get("keeper", "before")).toBeUndefined();
    expect(await c.records.get("keeper", "during")).toBeUndefined();
    // After the clear the module writes again.
    await ctx.records.put("keeper", "after", { at: 2 });
    expect(await c.records.get("keeper", "after")).toEqual({ at: 2 });
  });
});

describe("AC-HARD-5: a background lifecycle hook stops when a Clear all begins", () => {
  it("started, modelChanged and permissionsRemoved see their signal fire when the latch is taken for everything", async () => {
    const latch = new ClearLatch();
    const fired: string[] = [];
    const waitFor = (name: string) => ({ signal }: { signal: AbortSignal }) => new Promise<void>((resolve) => signal.addEventListener("abort", () => (fired.push(name), resolve()), { once: true }));
    const lifecycle = moduleLifecycle(() => [{ started: waitFor("started"), modelChanged: waitFor("modelChanged"), permissionsRemoved: (_r, o) => waitFor("permissionsRemoved")(o) }], { untagScope: () => ({ actions: {} as never, revoke: () => {} }) as never, logger: silent, latch, timeoutMs: 60_000 });
    const all = Promise.all([lifecycle.started(), lifecycle.modelChanged(), lifecycle.permissionsRemoved({ permissions: [], origins: [], generativeOriginRemoved: false })]);
    await new Promise((r) => setTimeout(r, 5));
    latch.hold();
    // Well before the hooks' own deadline.
    expect(await Promise.race([all.then(() => "stopped"), new Promise((r) => setTimeout(() => r("still running"), 500))])).toBe("stopped");
    expect(fired.sort()).toEqual(["modelChanged", "permissionsRemoved", "started"]);
  });
});
