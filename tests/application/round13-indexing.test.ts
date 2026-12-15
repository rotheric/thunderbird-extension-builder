// Round 13: a moved message that is re-embedded leaves no vector under its old key (one atomic `replace`), and a batch boundary inside a group of
// equal (date, key) items neither skips nor repeats an item.
import { describe, expect, it } from "vitest";
import { INDEX_WORKFLOW_ID } from "../../src/application";
import type { MailRef, VectorStore } from "../../src/domain";
import { rig } from "./index-rig";

const settle = async (r: ReturnType<typeof rig>) => {
  await r.jobs.idle();
  await r.flush();
};

async function indexedOne(options: Parameters<typeof rig>[0] = {}) {
  const r = rig(options);
  const [uid] = r.addMessages(1);
  await r.indexing.start({ scope: r.scope(["/Inbox", "/Archive"]) }, r.interactive());
  await settle(r);
  const [before] = await r.vectors.list();
  return { r, uid: uid!, before: before!, oldRef: before!.metadata.ref as unknown as MailRef };
}

const searchAll = (r: ReturnType<typeof rig>) => r.vectors.search({ space: r.embedder.space, query: Float32Array.from([1, 1, 1, 1]), limit: 10 });

describe("a moved message that is re-embedded keeps no vector under its old key", () => {
  it("changed content found at its new place by the read: one vector, under the new key, in one replace", async () => {
    const calls: string[] = [];
    const { r, uid, before, oldRef } = await indexedOne({ wrapVectors: (inner: VectorStore) => ({ ...inner, upsert: async (rs) => (calls.push("upsert"), inner.upsert(rs)), replaceIf: async (changes) => (calls.push("replace"), inner.replaceIf(changes)) }) });
    r.mailbox.moveUid(uid, "acct", "/Archive");
    r.mailbox.setText(uid, "A completely different body.");
    calls.length = 0;
    const outcome = await r.indexing.indexMessages([oldRef], { actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID) });
    expect(outcome.embedded).toBe(1);
    expect(calls).toEqual(["replace"]);
    const after = await r.vectors.list();
    expect(after).toHaveLength(1);
    expect(after[0]!.id).not.toBe(before.id);
    expect(await r.vectors.get(before.id)).toBeNull();
    expect(await searchAll(r)).toHaveLength(1); // no duplicate search hit
  });

  it("changed embedding space (same content), message moved: one vector in the new space at the new key; the old space's vector is not the new space's to drop", async () => {
    const { r, uid, before, oldRef } = await indexedOne();
    r.mailbox.moveUid(uid, "acct", "/Archive");
    r.embedder.space = { ...r.embedder.space, modelId: "fake-2" };
    const outcome = await r.indexing.indexMessages([oldRef], { actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID) });
    expect(outcome.embedded).toBe(1);
    const fresh = (await r.vectors.list()).filter((v) => v.space.modelId === "fake-2");
    expect(fresh).toHaveLength(1);
    expect(fresh[0]!.id).not.toBe(before.id);
    expect((fresh[0]!.metadata.ref as unknown as MailRef).folderPath).toBe("/Archive");
    expect(await searchAll(r)).toHaveLength(1); // no duplicate hit in the space searched
    // Vector ids name their space: the old space's vector stays under its own id (the scan re-keys it within that space).
    expect((await r.vectors.get(before.id))?.space.modelId).toBe(before.space.modelId);
  });

  it("a move detected by the last look before the send (#stillInScope): the old key is dropped with the write of the new one", async () => {
    let moveNow: (() => void) | undefined;
    const { r, uid, before, oldRef } = await indexedOne({ wrapVectors: (inner: VectorStore) => ({ ...inner, findByContentHash: async (space, hash) => (moveNow?.(), moveNow = undefined, inner.findByContentHash(space, hash)) }) });
    r.mailbox.setText(uid, "Changed while it sat in the inbox.");
    moveNow = () => r.mailbox.moveUid(uid, "acct", "/Archive"); // after the read (still in /Inbox), before the final resolution
    const outcome = await r.indexing.indexMessages([oldRef], { actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID) });
    expect(outcome.embedded).toBe(1);
    const after = await r.vectors.list();
    expect(after).toHaveLength(1);
    expect(after[0]!.id).not.toBe(before.id);
    expect(after[0]!.metadata.ref).toMatchObject({ folderPath: "/Archive" });
    expect(await r.vectors.get(before.id)).toBeNull();
    expect(await searchAll(r)).toHaveLength(1);
  });
});

describe("a batch boundary inside a group of identical (date, key) items", () => {
  const copies = async (n: number, batchSize: number) => {
    const totals: number[] = [];
    const r = rig({
      batchSize,
      wrapJobStore: (inner) => ({
        ...inner,
        update: async (id, fn) => {
          const out = await inner.update(id, fn);
          if (out !== undefined && out.status !== "queued") totals.push(out.counts.total);
          return out;
        },
      }),
    });
    const [uid] = r.addMessages(1);
    for (let i = 1; i < n; i++) r.mailbox.copy(uid!, "acct", "/Inbox"); // identical copies: the same date and the same vector id
    const started = await r.indexing.start({ scope: r.scope(["/Inbox"]) }, r.interactive());
    expect(started.status).toBe("started");
    await settle(r);
    const id = (started as { job: { id: string } }).job.id;
    return { job: (await r.jobs.get(id))!, totals };
  };

  it("3 identical copies, batch size 2: all three are processed, none skipped over, and the total never changes", async () => {
    const { job, totals } = await copies(3, 2);
    expect(job.status).toBe("done");
    expect(job.counts).toMatchObject({ processed: 3, total: 3 });
    expect(new Set(totals.filter((t) => t > 0))).toEqual(new Set([3]));
  });

  it("every group size against every batch size: processed equals the number of copies and the total is constant", async () => {
    for (let n = 1; n <= 6; n++) {
      for (let size = 1; size <= 4; size++) {
        const { job, totals } = await copies(n, size);
        expect(job.counts, `${n} copies, batch ${size}`).toMatchObject({ processed: n, total: n });
        expect(new Set(totals.filter((t) => t > 0)), `${n} copies, batch ${size}`).toEqual(new Set([n]));
      }
    }
  });
});
