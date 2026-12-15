// Re-keying a vector (a message moved) is ONE store step, a conditional `VectorStore.replaceIf` change: the batch refresh and the scan share it, and
// no failure between "write the new key" and "drop the old key" can exist, so an interrupted job never leaves a vector under two keys (a duplicate hit).
import { describe, expect, it } from "vitest";
import { INDEX_WORKFLOW_ID, vectorId } from "../../src/application";
import type { MailRef, VectorStore } from "../../src/domain";
import { rig } from "./index-rig";

const settle = async (r: ReturnType<typeof rig>) => {
  await r.jobs.idle();
  await r.flush();
};

/** Counts the store calls the service makes and can fail the next `replace` (as an interruption between the two old steps would). */
function spying() {
  const calls: string[] = [];
  const state = { failReplace: false };
  const wrap = (inner: VectorStore): VectorStore => ({
    ...inner,
    upsert: async (records) => (calls.push("upsert"), inner.upsert(records)),
    delete: async (ids) => (calls.push("delete"), inner.delete(ids)),
    replaceIf: async (changes) => {
      calls.push("replace");
      if (state.failReplace) throw new Error("interrupted");
      return inner.replaceIf(changes);
    },
  });
  return { calls, state, wrap };
}

async function indexedAndMoved(spy: ReturnType<typeof spying>) {
  const r = rig({ wrapVectors: spy.wrap });
  const [uid] = r.addMessages(1);
  await r.indexing.start({ scope: r.scope(["/Inbox", "/Archive"]) }, r.interactive());
  await settle(r);
  const [before] = await r.vectors.list();
  r.mailbox.moveUid(uid!, "acct", "/Archive");
  spy.calls.length = 0;
  return { r, before: before! };
}

describe("the scan re-keys a moved vector in one atomic step", () => {
  it("one replace, no separate upsert and delete; the new key holds the vector and the old key is gone", async () => {
    const spy = spying();
    const { r, before } = await indexedAndMoved(spy);
    expect(await r.indexing.scan({ actions: r.interactive() })).toMatchObject({ moved: 1 });
    expect(spy.calls).toEqual(["replace"]);
    const left = await r.vectors.list();
    expect(left).toHaveLength(1);
    expect(left[0]!.id).not.toBe(before.id);
    expect(left[0]!.id).toBe(vectorId(left[0]!.space, left[0]!.metadata.ref as unknown as MailRef));
    expect(left[0]!.contentHash).toBe(before.contentHash);
  });

  it("a failure of the step leaves exactly the old vector: never a duplicate, never none; the next scan completes it", async () => {
    const spy = spying();
    const { r, before } = await indexedAndMoved(spy);
    spy.state.failReplace = true;
    await expect(r.indexing.scan({ actions: r.interactive() })).rejects.toThrow("interrupted");
    expect((await r.vectors.list()).map((v) => v.id)).toEqual([before.id]);
    spy.state.failReplace = false;
    expect(await r.indexing.scan({ actions: r.interactive() })).toMatchObject({ moved: 1 });
    const left = await r.vectors.list();
    expect(left).toHaveLength(1);
    expect(left[0]!.id).not.toBe(before.id);
  });
});

describe("the batch refresh re-keys a moved vector in the same one atomic step", () => {
  it("re-indexing unchanged mail after a move: one replace, one vector under the new key, no embedding request", async () => {
    const spy = spying();
    const { r, before } = await indexedAndMoved(spy);
    const embeds = r.embedder.calls.length;
    await r.indexing.indexMessages([before.metadata.ref as unknown as MailRef], { actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID) });
    expect(spy.calls.filter((c) => c !== "replace")).toEqual([]);
    expect(spy.calls).toContain("replace");
    expect(r.embedder.calls.length).toBe(embeds);
    const left = await r.vectors.list();
    expect(left).toHaveLength(1);
    expect(left[0]!.id).not.toBe(before.id);
  });

  it("a job interrupted at the re-key step leaves no duplicate; the resumed job finishes it", async () => {
    const spy = spying();
    const { r, before } = await indexedAndMoved(spy);
    const oldRef = before.metadata.ref as unknown as MailRef;
    spy.state.failReplace = true;
    await expect(r.indexing.indexMessages([oldRef], { actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID) })).rejects.toThrow("interrupted");
    expect((await r.vectors.list()).map((v) => v.id)).toEqual([before.id]); // old key only: one vector, not two
    spy.state.failReplace = false;
    await r.indexing.indexMessages([oldRef], { actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID) });
    const after = await r.vectors.list();
    expect(after).toHaveLength(1);
    expect(after[0]!.id).not.toBe(before.id);
  });
});
