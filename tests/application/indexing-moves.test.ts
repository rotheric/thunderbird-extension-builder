import { describe, expect, it } from "vitest";
import { INDEX_WORKFLOW_ID } from "../../src/application";
import { type MailRef, type VectorStore, ModelError } from "../../src/domain";
import { rig } from "./index-rig";
import { createInMemoryJobStore } from "../doubles/job-store";

describe("Replacing vectors", () => {
  // Round 13: a moved message that is re-embedded leaves no vector under its old key (one atomic `replace`), and a batch boundary inside a group of
  // equal (date, key) items neither skips nor repeats an item.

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
});

describe("Reusing vectors and resuming jobs", () => {
  // Round 9: a moved message's unchanged vector is re-keyed to where the message is; the rate-limit wait runs under the keep-alive; a rebuild is a fresh
  // generation (it forgets the dimensions the old one learned) while a resume is a continuation.

  describe("an unchanged message that moved: its vector follows it", () => {
    it("the content is the same, the message is in another folder now: the vector is re-keyed (old key gone, same values) and a lookup by the new folder finds it; reused is counted once it is written", async () => {
      const r = rig();
      const [uid] = r.addMessages(1);
      await r.indexing.start({ scope: { folders: [{ accountId: "acct", path: "/Inbox" }] } }, r.interactive());
      await r.jobs.idle();
      await r.flush();
      const [before] = await r.vectors.list();
      expect(before!.metadata.ref).toMatchObject({ folderPath: "/Inbox" });
      const oldRef = before!.metadata.ref as never; // the ref as it was stored: it carries the copy count, which is what lets a move be told from a deleted copy
      const calls = r.embedder.calls.length;

      r.mailbox.moveUid(uid!, "acct", "/Archive");
      const outcome = await r.indexing.indexMessages([oldRef], { actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID) });

      expect(outcome).toMatchObject({ embedded: 0, reused: 1 });
      expect(r.embedder.calls.length).toBe(calls); // no provider call
      const after = await r.vectors.list();
      expect(after).toHaveLength(1);
      expect(after[0]!.id).not.toBe(before!.id);
      expect(after[0]!.metadata.ref).toMatchObject({ folderPath: "/Archive" });
      expect([...after[0]!.values]).toEqual([...before!.values]);
      expect(after[0]!.contentHash).toBe(before!.contentHash);
      expect(await r.vectors.get(before!.id)).toBeNull();
      // A scoped search in the new folder finds it; in the old folder it finds nothing.
      const search = (path: string) => r.vectors.search({ space: r.embedder.space, query: Float32Array.from(before!.values), limit: 5, scope: { accountIds: ["acct"], folderPaths: [path] } });
      expect((await search("/Archive")).map((h) => h.id)).toEqual([after[0]!.id]);
      expect(await search("/Inbox")).toEqual([]);
    });
  });

  describe("the rate-limit wait runs under the keep-alive", () => {
    it("a 429 with a long Retry-After: the sleep happens inside the keep-alive and the batch stays alive through the retry", async () => {
      const events: string[] = [];
      const r = rig({
        sleep: async (ms) => void events.push(`sleep ${ms}`),
        keepAlive: async (work) => {
          events.push("keep-alive start");
          try {
            return await work();
          } finally {
            events.push("keep-alive end");
          }
        },
      });
      r.addMessages(1);
      let limited = 0;
      r.embedder.gate = async () => {
        if (limited++ === 0) throw new ModelError({ kind: "rate_limited", provider: "ollama", message: "slow down", retryAfterMs: 25_000 });
        events.push("send");
      };
      await r.indexing.start({ scope: { folders: [{ accountId: "acct", path: "/Inbox" }] } }, r.interactive());
      await r.jobs.idle();
      await r.flush();
      expect(events).toEqual(["keep-alive start", "sleep 25000", "send", "keep-alive end"]);
      expect(await r.vectors.count()).toBe(1);
    });
  });

  describe("a rebuild is a fresh generation; a resume is a continuation", () => {
    type Row = { id: string; status: string; failure?: { kind: string }; params: { space: { dimensions?: number; discovered?: true } } };
    it("discovered, bound to D1, the endpoint then answers D2: the job fails space_changed; Resume keeps failing; Rebuild binds D2 and finishes", async () => {
      let flip: (() => void) | undefined;
      let flipped = false;
      const r = rig({
        batchSize: 1,
        planned: async () => ({ providerId: "fake:embedder", modelId: "fake-1", discovered: true }),
        // right after batch 1 wrote its vectors the endpoint answers other dimensions (the user changed the model's output size)
        wrapVectors: (inner) => ({ ...inner, replaceIf: async (changes) => { const out = await inner.replaceIf(changes); if (!flipped) { flipped = true; flip?.(); } return out; } }),
      });
      // the endpoint's vectors have the length of the dimensions it answers with
      const embed = r.embedder.embed.bind(r.embedder);
      r.embedder.embed = async (texts, options) => (await embed(texts, options)).map((v) => Float32Array.from({ length: r.embedder.space.dimensions }, (_, i) => v[i % v.length]!));
      flip = () => void (r.embedder.space = { ...r.embedder.space, dimensions: 8 });
      const list = async (): Promise<Row[]> => (await createInMemoryJobStore(r.jobBacking).list()) as unknown as Row[];
      r.addMessages(2);
      await r.indexing.start({ scope: { folders: [{ accountId: "acct", path: "/Inbox" }] } }, r.interactive());
      await r.jobs.idle();
      await r.flush();
      const [failed] = await list();
      expect(failed).toMatchObject({ status: "failed", failure: { kind: "space_changed" }, params: { space: { discovered: true, dimensions: 4 } } });

      await r.jobs.resume(failed!.id);
      await r.jobs.idle();
      await r.flush();
      // a continuation keeps what it is bound to
      expect((await list())[0]).toMatchObject({ status: "failed", failure: { kind: "space_changed" }, params: { space: { dimensions: 4 } } });

      await r.jobs.rebuild(failed!.id);
      await r.jobs.idle();
      await r.flush();
      expect((await list())[0]).toMatchObject({ status: "done", params: { space: { discovered: true, dimensions: 8 } } });
    });
  });
});
