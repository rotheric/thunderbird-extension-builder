// "Clear index" is one operation: job admission is refused from the first cancel to the last deletion (the same latch as E4), so no job
// or checkpoint can appear that references vectors the clear is about to delete.
import { describe, expect, it } from "vitest";
import { ClearInProgressError, ClearLatch } from "../../src/application";
import type { VectorStore } from "../../src/domain";
import { rig } from "./index-rig";

/** A vector store whose `clear` is held until `release()`: the window between `cancelAll` and the end of `deleteStores`. */
function holdingClear() {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const entered = new Promise<void>((r) => (reached = r));
  const wrap = (inner: VectorStore): VectorStore => ({
    ...inner,
    clear: async () => {
      reached();
      await gate;
      return inner.clear();
    },
  });
  return { wrap, entered, release };
}

describe("Clear index serialises job admission against the whole operation", () => {
  it("a submit, a resume, a rebuild, a start and a new-mail submit during the clear are refused; afterwards no job, checkpoint or vector remains", async () => {
    const latch = new ClearLatch();
    const held = holdingClear();
    const r = rig({ latch, wrapVectors: held.wrap });
    r.addMessages(3);
    const started = await r.indexing.start({ scope: r.scope() }, r.interactive());
    expect(started.status).toBe("started");
    await r.jobs.idle();
    expect(await r.vectors.count()).toBe(3);
    const refs = await r.refsOf();

    const clearing = r.indexing.clear();
    await held.entered; // cancelAll is done; the vectors are not deleted yet
    expect(latch.held()).toBe(true);

    await expect(r.jobs.submit({ id: "late", kind: "index", params: {} })).rejects.toBeInstanceOf(ClearInProgressError);
    await expect(r.indexing.submitRefs(refs, { actions: r.interactive(), future: { epoch: 1 } })).rejects.toBeInstanceOf(ClearInProgressError);
    expect(await r.indexing.start({ scope: r.scope() }, r.interactive())).toEqual({ status: "denied", reason: "cleared" });
    for (const id of (await r.jobs.list()).map((j) => j.id)) {
      await expect(r.jobs.resume(id)).rejects.toBeInstanceOf(ClearInProgressError);
      await expect(r.jobs.rebuild(id)).rejects.toBeInstanceOf(ClearInProgressError);
    }

    held.release();
    await clearing;
    expect(latch.held()).toBe(false); // released
    await r.jobs.idle();
    expect(await r.jobs.list()).toEqual([]);
    expect(r.jobBacking.size).toBe(0);
    expect(await r.vectors.count()).toBe(0);
  });

  it("the latch is released when the clear fails, and a second clear still works", async () => {
    const latch = new ClearLatch();
    let fail = true;
    const r = rig({ latch, wrapVectors: (inner) => ({ ...inner, clear: async () => (fail ? Promise.reject(new Error("disk")) : inner.clear()) }) });
    await expect(r.indexing.clear()).rejects.toThrow("disk");
    expect(latch.held()).toBe(false);
    fail = false;
    await r.indexing.clear();
    expect(latch.held()).toBe(false);
  });
});
