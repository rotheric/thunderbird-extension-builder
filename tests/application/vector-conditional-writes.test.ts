// Vector-store writes are conditional (docs/architecture.md, "Vector-store writes are conditional", class (xxi)): every write that depends on a
// read checks, in its own read-write transaction, that what it read is still there. Pinned here against the real IndexingService and SearchService:
// - a re-key (scan or batch refresh) that read its destination as absent never clobbers a vector a job wrote there meanwhile, in the active space
//   or when the record re-keyed belongs to an obsolete space;
// - a job batch never clobbers a record a newer writer put at its destination while it embedded;
// - vector ids name their space, so model A -> B -> A keeps A's vectors, and coverage is never `complete` for vectors that are gone;
// - a search reads ONE snapshot: a hit's ref and metadata are those of the record it ranked;
// - a limited job's persisted selection is written conditionally: it never overwrites a selection of a newer generation, and of its own
//   generation the first one written is the one.
import { describe, expect, it } from "vitest";
import { INDEX_SELECTION_COLLECTION, INDEX_WORKFLOW_ID, SearchService, indexCoverage, vectorId } from "../../src/application";
import type { EmbeddingProvider, EmbeddingSpace, JobRecord, JsonValue, MailRef, RecordStore, VectorRecord, VectorStore } from "../../src/domain";
import { createInMemoryJobStore } from "../doubles/job-store";
import { createInMemoryVectorStore } from "../doubles/vector-store";
import { record } from "../contracts/vector-store.contract";
import { rig } from "./index-rig";

const settle = async (r: ReturnType<typeof rig>) => {
  await r.jobs.idle();
  await r.flush();
};

/** A store whose next `get` of an absent id lets "another writer" put `fresh(id)` there right after the read: the read saw nothing, the write lands next. */
function racingGets() {
  const state: { arm?: (id: string) => VectorRecord | undefined; hit?: string } = {};
  const wrap = (inner: VectorStore): VectorStore => ({
    ...inner,
    get: async (id) => {
      const found = await inner.get(id);
      const fresh = found === null && state.hit === undefined ? state.arm?.(id) : undefined;
      if (fresh !== undefined) {
        state.hit = id;
        await inner.upsert([fresh]);
      }
      return found;
    },
  });
  return { state, wrap };
}

async function indexedThenMoved(options: Parameters<typeof rig>[0] = {}) {
  const r = rig(options);
  const [uid] = r.addMessages(1);
  await r.indexing.start({ scope: r.scope(["/Inbox", "/Archive"]) }, r.interactive());
  await settle(r);
  const [before] = await r.vectors.list();
  const oldRef = before!.metadata.ref as unknown as MailRef;
  r.mailbox.moveUid(uid!, "acct", "/Archive");
  const resolution = await r.resolver.resolve(oldRef);
  if (resolution.status !== "resolved") throw new Error("the fixture's move must resolve");
  return { r, before: before!, newRef: resolution.ref };
}

describe("a re-key never clobbers a vector written at its destination after it read it (xxi)", () => {
  it("scan: the destination read as absent, a job writes a fresh vector there, the scan's change conflicts and the fresh vector survives; the old key is dropped", async () => {
    const race = racingGets();
    const { r, before, newRef } = await indexedThenMoved({ wrapVectors: race.wrap });
    const target = vectorId(before.space, newRef);
    race.state.arm = (id) => (id === target ? { ...before, id, contentHash: "fresh-by-job", metadata: { ref: newRef as never, indexedAt: 9_999 } } : undefined);
    const report = await r.indexing.scan({ actions: r.interactive() });
    expect(race.state.hit).toBe(target); // the race happened
    expect(report).toMatchObject({ moved: 1 });
    expect((await r.vectors.get(target))?.contentHash).toBe("fresh-by-job");
    expect(await r.vectors.get(before.id)).toBeNull(); // decided again from fresh reads: the destination has its vector, the source goes
    expect(await r.vectors.count()).toBe(1);
  });

  it("scan of an OBSOLETE space's record: a job of the active space writes the moved message's fresh vector meanwhile, and it survives", async () => {
    const race = racingGets();
    const { r, before, newRef } = await indexedThenMoved({ wrapVectors: race.wrap });
    const obsolete = before.space;
    r.embedder.space = { ...r.embedder.space, modelId: "fake-2" }; // the user changed the model: `before` is now of an obsolete space
    const active = r.embedder.space;
    const fresh: VectorRecord = { id: vectorId(active, newRef), space: active, values: Float32Array.of(0, 0, 1, 0), contentHash: "fresh-active", metadata: { ref: newRef as never, indexedAt: 9_999 } };
    // The job's write lands right after the scan read its destination (whatever id that is).
    race.state.arm = () => fresh;
    await r.indexing.scan({ actions: r.interactive() });
    expect(race.state.hit).toBeDefined();
    const kept = await r.vectors.get(fresh.id);
    expect(kept?.contentHash).toBe("fresh-active");
    expect(kept?.space.modelId).toBe("fake-2");
    expect(await r.vectors.count(active)).toBe(1);
    // The obsolete record was re-keyed within its own space, not onto the active space's record.
    const old = (await r.vectors.list()).filter((v) => v.space.modelId === obsolete.modelId);
    expect(old.map((v) => (v.metadata.ref as unknown as MailRef).folderPath)).toEqual(["/Archive"]);
  });

  it("batch refresh: a re-key whose destination appeared meanwhile keeps that record and drops only the old key", async () => {
    const race = racingGets();
    const { r, before, newRef } = await indexedThenMoved({ wrapVectors: race.wrap });
    const target = vectorId(before.space, newRef);
    race.state.arm = (id) => (id === target ? { ...before, id, contentHash: "fresh-by-job", metadata: { ref: newRef as never, indexedAt: 9_999 } } : undefined);
    await r.indexing.indexMessages([before.metadata.ref as unknown as MailRef], { actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID) });
    expect(race.state.hit).toBe(target);
    expect((await r.vectors.get(target))?.contentHash).toBe("fresh-by-job");
    expect(await r.vectors.get(before.id)).toBeNull();
  });
});

describe("a job batch never clobbers a newer record at its destination (xxi)", () => {
  it("a newer writer puts the message's vector at the destination while the batch embeds: the batch's change conflicts, the newer record stands, and the message is not counted as indexed by the batch", async () => {
    const r = rig();
    r.addMessages(1);
    const ref = (await r.refsOf())[0]!;
    const target = vectorId(r.embedder.space, ref);
    const newer: VectorRecord = { id: target, space: r.embedder.space, values: Float32Array.of(0, 1, 0, 0), contentHash: "newer", metadata: { ref: ref as never, indexedAt: 9_999 } };
    r.embedder.hold = async () => {
      await r.vectors.upsert([newer]);
    };
    const outcome = await r.indexing.indexMessages([ref], { actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID) });
    expect(outcome).toMatchObject({ embedded: 0, reused: 0, skipped: 1 });
    expect((await r.vectors.get(target))?.contentHash).toBe("newer");
  });

  it("without a race the batch writes as before (embedded counts the message once)", async () => {
    const r = rig();
    r.addMessages(1);
    const ref = (await r.refsOf())[0]!;
    expect(await r.indexing.indexMessages([ref], { actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID) })).toMatchObject({ embedded: 1, reused: 0, skipped: 0 });
    expect(await r.vectors.count(r.embedder.space)).toBe(1);
  });

  it("two messages of one batch with the same id (the same message given twice): each change expects what the change before it leaves, so the second is not taken for a newer writer", async () => {
    const r = rig();
    r.addMessages(1);
    const ref = (await r.refsOf())[0]!;
    expect(await r.indexing.indexMessages([ref, ref], { actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID) })).toMatchObject({ embedded: 1, reused: 1, skipped: 0 });
    expect(await r.vectors.count(r.embedder.space)).toBe(1);
  });
});

describe("vector ids name their space: model A -> B -> A keeps A's vectors, and coverage reconciles with what remains", () => {
  it("A indexes 3, B indexes 1 of them, back to A: A still holds 3 vectors and its coverage is complete with x = what remains", async () => {
    const r = rig();
    r.addMessages(3);
    const a: EmbeddingSpace = { ...r.embedder.space };
    await r.indexing.start({ scope: r.scope() }, r.interactive());
    await settle(r);
    r.embedder.space = { ...a, modelId: "fake-B" };
    await r.indexing.start({ scope: r.scope(), limit: 1 }, r.interactive());
    await settle(r);
    r.embedder.space = a;
    const jobs = (await createInMemoryJobStore(r.jobBacking).list()) as JobRecord[];
    expect(jobs.every((j) => j.status === "done")).toBe(true);
    const coverage = indexCoverage({ space: a, activeVectors: await r.vectors.count(a), allVectors: await r.vectors.count(), jobs });
    expect(coverage).toEqual({ state: "complete", indexed: 3, eligible: 3, inIndex: 3 });
  });

  it("A's vectors that ARE gone (a scan dropped them, a store cleared by the id migration): the notice is partial, never complete, and x is what remains", async () => {
    const r = rig();
    r.addMessages(3);
    const a: EmbeddingSpace = { ...r.embedder.space };
    await r.indexing.start({ scope: r.scope() }, r.interactive());
    await settle(r);
    const [first] = await r.vectors.list();
    await r.vectors.delete([first!.id]);
    const jobs = (await createInMemoryJobStore(r.jobBacking).list()) as JobRecord[];
    const coverage = indexCoverage({ space: a, activeVectors: await r.vectors.count(a), allVectors: await r.vectors.count(), jobs });
    expect(coverage).toEqual({ state: "partial", indexed: 2, eligible: 3, inIndex: 2 });
  });
});

describe("a search reads ONE snapshot: each hit's ref and metadata come from the record it ranked", () => {
  const space: EmbeddingSpace = { providerId: "p", modelId: "a", dimensions: 2 };
  const provider: EmbeddingProvider = { space, maxInputChars: 100, embed: async (texts) => texts.map(() => Float32Array.of(1, 0)) };
  const ref = (n: number, folderPath = "/Inbox") => ({ accountId: "a", folderPath, messageId: `m${n}`, fingerprint: `f${n}`, lastNumericId: n });
  /** Runs `after` once, right after the ranking read: a concurrent writer that lands between the ranking and anything read after it. */
  const racing = (inner: VectorStore, after: () => Promise<void>): VectorStore => ({
    ...inner,
    search: async (request) => {
      const hits = await inner.search(request);
      await after();
      return hits;
    },
  });

  it("a concurrent re-key after the ranking does not turn the valid hit into one without a ref (it would show as missing)", async () => {
    const vectors = createInMemoryVectorStore();
    await vectors.upsert([record("old-key", space, [1, 0], { metadata: { ref: ref(1) as never, date: "2026-12-01" } })]);
    const store = racing(vectors, async () => {
      const r = (await vectors.get("old-key"))!;
      await vectors.replaceIf([{ expect: [], remove: ["old-key"], put: [{ ...r, id: "new-key", metadata: { ...r.metadata, ref: ref(1, "/Archive") as never } }] }]);
    });
    const out = await new SearchService({ vectors: store, provider: async () => provider }).search({ query: "q" });
    expect(out).toMatchObject({ status: "ok", results: [{ id: "old-key", ref: { messageId: "m1", folderPath: "/Inbox" }, metadata: { date: "2026-12-01" } }] });
  });

  it("a record re-embedded for another message after the ranking: the hit keeps the ranked record's metadata, never pairs the score with the new one", async () => {
    const vectors = createInMemoryVectorStore();
    await vectors.upsert([record("k", space, [1, 0], { metadata: { ref: ref(1) as never, date: "2026-12-01" } })]);
    const store = racing(vectors, () => vectors.upsert([record("k", space, [0, 1], { contentHash: "other", metadata: { ref: ref(2) as never, date: "2020-01-01" } })]));
    const out = await new SearchService({ vectors: store, provider: async () => provider }).search({ query: "q" });
    expect(out).toMatchObject({ status: "ok", results: [{ id: "k", ref: { messageId: "m1" }, metadata: { date: "2026-12-01" } }] });
    if (out.status === "ok") expect(out.results[0]!.score).toBeCloseTo(1, 6);
  });
});

describe("a limited job's selection is written conditionally (xxi)", () => {
  /** After the job read its selection as absent, another writer puts `selection(epoch)` there. */
  const racingSelection = (selection: (epoch: number) => JsonValue) => {
    let fired = false;
    return (inner: RecordStore): RecordStore => ({
      ...inner,
      get: (async (collection: string, key: string) => {
        const found = await inner.get(collection, key);
        if (collection === INDEX_SELECTION_COLLECTION && found === undefined && !fired) {
          fired = true;
          await inner.put(collection, key, selection(0));
        }
        return found;
      }) as RecordStore["get"],
    });
  };

  it("a selection of a NEWER generation that lands between the read and the write is never overwritten; the older run ends and sends nothing", async () => {
    const newer = { epoch: 1, items: [["2026-01-01", "acct", "/Inbox", "other@x", "fp-other", 1]] };
    const r = rig({ wrapRecords: racingSelection(() => newer) });
    r.addMessages(3);
    await r.indexing.start({ scope: r.scope(), limit: 2 }, r.interactive());
    await settle(r);
    const [job] = (await createInMemoryJobStore(r.jobBacking).list()) as JobRecord[];
    expect(job).toMatchObject({ status: "failed", failure: { kind: "superseded" } });
    expect(r.embedder.calls).toEqual([]);
    expect(await r.records.get(INDEX_SELECTION_COLLECTION, job!.id)).toEqual(newer);
  });

  it("a selection of the SAME generation that lands first is the one: the job indexes exactly it", async () => {
    let only: MailRef | undefined;
    const r = rig({
      wrapRecords: racingSelection((epoch) => ({ epoch, items: [["2026-01-01", only!.accountId, only!.folderPath, only!.messageId ?? null, only!.fingerprint, only!.lastNumericId]] })),
    });
    r.addMessages(3);
    only = (await r.refsOf()).at(-1)!;
    await r.indexing.start({ scope: r.scope(), limit: 2 }, r.interactive());
    await settle(r);
    const [job] = (await createInMemoryJobStore(r.jobBacking).list()) as JobRecord[];
    expect(job).toMatchObject({ status: "done", counts: { total: 1, embedded: 1 } });
    expect((await r.vectors.list()).map((v) => (v.metadata.ref as unknown as MailRef).fingerprint)).toEqual([only!.fingerprint]);
  });
});
