// Round 9: a moved message's unchanged vector is re-keyed to where the message is; the rate-limit wait runs under the keep-alive; a rebuild is a fresh
// generation (it forgets the dimensions the old one learned) while a resume is a continuation.
import { describe, expect, it } from "vitest";
import { INDEX_WORKFLOW_ID } from "../../src/application";
import { ModelError } from "../../src/domain";
import { rig } from "./index-rig";
import { createInMemoryJobStore } from "../doubles/job-store";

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
  it("a 429 with a long Retry-After: the sleep happens inside the keep-alive and the keep-alive is over when the retry is sent", async () => {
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
    expect(events).toEqual(["keep-alive start", "sleep 25000", "keep-alive end", "send"]);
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
