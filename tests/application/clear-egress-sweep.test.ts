// S11 round 7 sweep: once a clear has begun (index or all), no egress of index work leaves. The clear's first synchronous step
// (`IndexingService.cancelAll`) aborts the signal every egress of the index jobs and direct operations sends with, so a batch whose embedding
// request is still on its way (the transport's permission read; modelled by the embedder's `gate`, awaited before the request leaves) sends
// nothing, even though the job runner aborts its jobs only later in the clear.
import { describe, expect, it } from "vitest";
import { ClearLatch } from "../../src/application";
import { rig } from "./index-rig";

describe("a clear that begins while an index batch's embedding is on its way sends nothing (sweep: indexing batch embed)", () => {
  for (const how of ["Clear index", "cancelAll (Clear all's step 1)"] as const) {
    it(`${how}: the batch's request never leaves`, async () => {
      const latch = new ClearLatch();
      const r = rig({ latch });
      r.addMessages(3);
      let entered!: () => void;
      const reached = new Promise<void>((res) => (entered = res));
      let open!: () => void;
      const opened = new Promise<void>((res) => (open = res));
      r.embedder.gate = async () => {
        entered();
        await opened;
      };
      expect((await r.indexing.start({ scope: r.scope() }, r.interactive())).status).toBe("started");
      await reached;
      // The clear begins; the request's permission read answers right after, before the clear's later steps have run.
      const clearing = how === "Clear index" ? r.indexing.clear() : (() => {
        const release = latch.hold("all");
        return r.indexing.cancelAll().finally(release);
      })();
      open();
      await clearing;
      await r.jobs.idle();
      await r.flush();
      expect(r.embedder.calls).toEqual([]);
    });
  }
});

describe("a clear that begins while a job batch builds its provider stops the build's dimension probe (sweep: indexing probe)", () => {
  it("the batch's provider build is given a signal that the clear's first step fires, and nothing is probed", async () => {
    const latch = new ClearLatch();
    let builds = 0;
    let probes = 0;
    let entered!: () => void;
    const reached = new Promise<void>((res) => (entered = res));
    let open!: () => void;
    const opened = new Promise<void>((res) => (open = res));
    let seen: AbortSignal | undefined;
    const r = rig({
      latch,
      provider: async (o) => {
        if (++builds === 2) {
          // The batch's build (the first is the start's): it would probe here, after its own awaits.
          seen = o?.signal;
          entered();
          await opened;
          o?.signal?.throwIfAborted();
          probes++;
        }
        return r.embedder;
      },
    });
    r.addMessages(2);
    expect((await r.indexing.start({ scope: r.scope() }, r.interactive())).status).toBe("started");
    await reached;
    const clearing = r.indexing.clear();
    expect(seen?.aborted).toBe(true); // fired synchronously, as the clear began
    open();
    await clearing;
    await r.jobs.idle();
    await r.flush();
    expect(probes).toBe(0);
    expect(r.embedder.calls).toEqual([]);
  });
});
