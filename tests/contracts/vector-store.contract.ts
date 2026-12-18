// The VectorStore contract suite (AC-ARCH-3b, AC-EMB-2/3/6). It is run, unmodified, against the in-memory double and the
// IndexedDB implementation (fake-indexeddb). `fixture.open()` returns a store over the SAME storage each time, which is how
// durability across instances is observed.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { vectorVersion, type EmbeddingSpace, type JsonValue, type MailRef, type VectorRecord, type VectorStore } from "../../src/domain";

export interface VectorStoreFixture {
  open(): VectorStore;
}

export const space = (dimensions: number, providerId = "p1", modelId = "m1"): EmbeddingSpace => ({ providerId, modelId, dimensions });
export const record = (id: string, s: EmbeddingSpace, values: number[], extra: Partial<VectorRecord> = {}): VectorRecord => ({ id, space: s, values: Float32Array.from(values), contentHash: `h-${id}`, metadata: {}, ...extra });
const ref = (accountId: string, folderPath: string, n: number): MailRef => ({ accountId, folderPath, messageId: `m${n}@x`, fingerprint: `fp${n}`, lastNumericId: n });

const cosine = (a: number[], b: number[]): number => {
  const dot = a.reduce((n, x, i) => n + x * b[i]!, 0);
  return dot / (Math.hypot(...a) * Math.hypot(...b));
};

export function vectorStoreContract(name: string, newFixture: () => VectorStoreFixture): void {
  describe(`VectorStore contract: ${name}`, () => {
    const fresh = () => newFixture().open();
    const s2 = space(2);

    it("search observes its signal: one that already fired rejects with an AbortError carrying its reason, and the store answers the next search", async () => {
      const store = fresh();
      await store.upsert([record("a", s2, [1, 0]), record("b", s2, [0, 1])]);
      const controller = new AbortController();
      const reason = new Error("stopped before the ranking");
      controller.abort(reason);
      await expect(store.search({ space: s2, query: Float32Array.of(1, 0), limit: 2, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError", cause: reason });
      // A signal that has not fired changes nothing.
      expect((await store.search({ space: s2, query: Float32Array.of(1, 0), limit: 2, signal: new AbortController().signal })).map((h) => h.id)).toEqual(["a", "b"]);
    });

    it("ranks by exact cosine similarity against a hand-computed order, highest first, at most `limit`", async () => {
      const store = fresh();
      // query (1, 0): cosines are exact by hand.
      await store.upsert([
        record("east", s2, [3, 0]), //  1
        record("north-east", s2, [1, 1]), //  1/sqrt2 = 0.7071
        record("north", s2, [0, 5]), //  0
        record("south-east", s2, [1, -1]), //  0.7071 as well: a tie, broken by id
        record("west", s2, [-2, 0]), // -1
      ]);
      const all = await store.search({ space: s2, query: Float32Array.of(1, 0), limit: 10 });
      expect(all.map((h) => h.id)).toEqual(["east", "north-east", "south-east", "north", "west"]);
      expect(all[0]!.score).toBeCloseTo(1, 6);
      expect(all[1]!.score).toBeCloseTo(Math.SQRT1_2, 6);
      expect(all[2]!.score).toBeCloseTo(Math.SQRT1_2, 6);
      expect(all[3]!.score).toBeCloseTo(0, 6);
      expect(all[4]!.score).toBeCloseTo(-1, 6);
      expect((await store.search({ space: s2, query: Float32Array.of(1, 0), limit: 2 })).map((h) => h.id)).toEqual(["east", "north-east"]);
    });

    it("property: scores are in [-1, 1], ordered, equal to the exact cosine, and limited", async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.array(fc.integer({ min: -9, max: 9 }), { minLength: 3, maxLength: 3 }).filter((v) => v.some((x) => x !== 0)), { minLength: 0, maxLength: 12 }),
          fc.array(fc.integer({ min: -9, max: 9 }), { minLength: 3, maxLength: 3 }).filter((v) => v.some((x) => x !== 0)),
          fc.integer({ min: 1, max: 15 }),
          async (vectors, query, limit) => {
            const store = fresh();
            const s3 = space(3);
            await store.upsert(vectors.map((v, i) => record(`v${String(i).padStart(2, "0")}`, s3, v)));
            const hits = await store.search({ space: s3, query: Float32Array.from(query), limit });
            expect(hits.length).toBe(Math.min(limit, vectors.length));
            for (const h of hits) {
              expect(h.score).toBeGreaterThanOrEqual(-1);
              expect(h.score).toBeLessThanOrEqual(1);
              expect(h.score).toBeCloseTo(cosine(vectors[Number(h.id.slice(1))]!, query), 5);
            }
            for (let i = 1; i < hits.length; i++) expect(hits[i - 1]!.score).toBeGreaterThanOrEqual(hits[i]!.score - 1e-9);
            // Nothing outside the result scores higher than its worst member.
            const inResult = new Set(hits.map((h) => h.id));
            const worst = hits.length === limit ? hits[hits.length - 1]!.score : -Infinity;
            vectors.forEach((v, i) => {
              if (!inResult.has(`v${String(i).padStart(2, "0")}`)) expect(cosine(v, query)).toBeLessThanOrEqual(worst + 1e-5);
            });
          },
        ),
        { numRuns: 40 },
      );
    });

    it("searches only the query's space: other providers, models and revisions are never compared; an empty space gives []", async () => {
      const store = fresh();
      const a = space(2, "p1", "m1");
      const b = space(2, "p2", "m1");
      const c = space(2, "p1", "m2");
      const d: EmbeddingSpace = { ...a, revision: "r2" };
      await store.upsert([record("a", a, [1, 0]), record("b", b, [1, 0]), record("c", c, [1, 0]), record("d", d, [1, 0])]);
      for (const [s, id] of [[a, "a"], [b, "b"], [c, "c"], [d, "d"]] as const) expect((await store.search({ space: s, query: Float32Array.of(1, 0), limit: 10 })).map((h) => h.id)).toEqual([id]);
      expect(await store.search({ space: space(2, "p3"), query: Float32Array.of(1, 0), limit: 10 })).toEqual([]);
      expect(await store.count(a)).toBe(1);
      expect(await store.count()).toBe(4);
    });

    it("counts matching spaces across lengths only when dimensions are omitted", async () => {
      const store = fresh();
      const model = { providerId: s2.providerId, modelId: s2.modelId };
      await store.upsert([
        record("a", s2, [1, 0]), record("b", s2, [0, 1]), record("c", space(3), [1, 0, 0]),
        record("d", { ...s2, revision: "r2" }, [1, 0]), record("e", space(2, "p2"), [1, 0]), record("f", space(2, "p1", "m2"), [1, 0]),
      ]);
      expect(await store.countSpaces(s2)).toEqual({ total: 6, active: 2 });
      expect(await store.countSpaces(model)).toEqual({ total: 6, active: 3 });
      expect(await store.countSpaces({ ...model, revision: "r2" })).toEqual({ total: 6, active: 1 });
    });

    it("counts only the records of the accounts asked for, by space, across lengths when dimensions are omitted", async () => {
      const store = fresh();
      const model = { providerId: s2.providerId, modelId: s2.modelId };
      const of = (accountId: string, n: number) => ({ metadata: { ref: ref(accountId, "/Inbox", n) as unknown as JsonValue } });
      await store.upsert([
        record("a1", s2, [1, 0], of("a", 1)), record("a2", space(3), [1, 0, 0], of("a", 2)), record("a3", space(2, "p2"), [1, 0], of("a", 3)),
        record("b1", s2, [0, 1], of("b", 4)), record("b2", s2, [0, 1], of("b", 5)), record("none", s2, [1, 1]),
      ]);
      expect(await store.count(s2, ["a"])).toBe(1);
      expect(await store.count(s2, ["a", "b"])).toBe(3);
      expect(await store.count(undefined, ["a"])).toBe(3);
      expect(await store.count(s2, [])).toBe(0);
      expect(await store.count(s2, ["c"])).toBe(0);
      expect(await store.countSpaces(s2, ["a"])).toEqual({ total: 3, active: 1 });
      expect(await store.countSpaces(model, ["a"])).toEqual({ total: 3, active: 2 });
      expect(await store.countSpaces(model, ["a", "b"])).toEqual({ total: 5, active: 4 });
      expect(await store.countSpaces(s2, [])).toEqual({ total: 0, active: 0 });
      expect(await store.countSpaces(s2)).toEqual({ total: 6, active: 4 });
    });

    it("a concurrent clear cannot split the active and total counts across snapshots", async () => {
      const store = fresh();
      for (const target of [s2, { providerId: s2.providerId, modelId: s2.modelId }]) {
        await store.upsert([record("a", s2, [1, 0]), record("b", space(2, "p2"), [1, 0])]);
        const [snapshot] = await Promise.all([store.countSpaces(target), store.clear()]);
        expect([{ total: 2, active: 1 }, { total: 0, active: 0 }]).toContainEqual(snapshot);
        expect(await store.countSpaces(target)).toEqual({ total: 0, active: 0 });
      }
    });

    it("property: a search never returns a record of another space, whatever the spaces and vectors", async () => {
      await fc.assert(
        fc.asyncProperty(fc.array(fc.tuple(fc.constantFrom("p1", "p2", "p3"), fc.constantFrom("m1", "m2"), fc.integer({ min: 1, max: 9 }), fc.integer({ min: 1, max: 9 })), { minLength: 1, maxLength: 15 }), fc.constantFrom("p1", "p2", "p3"), fc.constantFrom("m1", "m2"), async (rows, pid, mid) => {
          const store = fresh();
          const records = rows.map(([p, m, x, y], i) => record(`r${i}`, space(2, p, m), [x, y]));
          await store.upsert(records);
          const want = records.filter((r) => r.space.providerId === pid && r.space.modelId === mid).map((r) => r.id).sort();
          const hits = await store.search({ space: space(2, pid, mid), query: Float32Array.of(1, 1), limit: 100 });
          expect(hits.map((h) => h.id).sort()).toEqual(want);
        }),
        { numRuns: 30 },
      );
    });

    it("a dimension mismatch inside a space throws: on upsert (nothing of the batch is written) and as a query", async () => {
      const store = fresh();
      await store.upsert([record("ok", s2, [1, 0])]);
      await expect(store.upsert([record("fine", s2, [0, 1]), record("bad", s2, [1, 2, 3])])).rejects.toThrow(RangeError);
      expect(await store.get("fine")).toBeNull();
      await expect(store.search({ space: s2, query: Float32Array.of(1, 0, 0), limit: 5 })).rejects.toThrow(RangeError);
      await expect(store.upsert([record("nan", s2, [Number.NaN, 1])])).rejects.toThrow(RangeError);
      await expect(store.search({ space: s2, query: Float32Array.of(1, 0), limit: 0 })).rejects.toThrow(RangeError);
    });

    it("round-trips records as copies (values and metadata), and upsert replaces by id", async () => {
      const store = fresh();
      const input = record("r", s2, [1, 2], { metadata: { ref: ref("a", "/Inbox", 1) as never, n: [1, { b: "x" }] } });
      await store.upsert([input]);
      input.values[0] = 99;
      (input.metadata.n as unknown as unknown[]).push(2);
      const first = (await store.get("r"))!;
      expect(Array.from(first.values)).toEqual([1, 2]);
      expect(first.metadata.n).toEqual([1, { b: "x" }]);
      first.values[1] = -1;
      expect(Array.from((await store.get("r"))!.values)).toEqual([1, 2]);
      await store.upsert([record("r", s2, [5, 6], { contentHash: "new" })]);
      const again = (await store.get("r"))!;
      expect(Array.from(again.values)).toEqual([5, 6]);
      expect(again.contentHash).toBe("new");
      expect(await store.get("missing")).toBeNull();
      expect(await store.count()).toBe(1);
    });

    it("rejects metadata that is not JSON, writing nothing", async () => {
      const store = fresh();
      await expect(store.upsert([record("x", s2, [1, 0], { metadata: { when: new Date() as never } })])).rejects.toThrow(TypeError);
      await expect(store.upsert([record("y", s2, [1, 0], { metadata: { f: (() => 1) as never } })])).rejects.toThrow(TypeError);
      expect(await store.count()).toBe(0);
    });

    it("scope filters on metadata.ref: accounts, folders and refs; a record without a ref matches only an unscoped search; unreadOnly and lastDays are refused", async () => {
      const store = fresh();
      const r1 = ref("a", "/Inbox", 1);
      const r2 = ref("a", "/Archive", 2);
      const r3 = ref("b", "/Inbox", 3);
      await store.upsert([record("1", s2, [1, 0], { metadata: { ref: r1 as never } }), record("2", s2, [1, 0], { metadata: { ref: r2 as never } }), record("3", s2, [1, 0], { metadata: { ref: r3 as never } }), record("none", s2, [1, 0])]);
      const q = Float32Array.of(1, 0);
      const ids = async (scope?: Parameters<VectorStore["search"]>[0]["scope"]) => (await store.search({ space: s2, query: q, limit: 10, ...(scope ? { scope } : {}) })).map((h) => h.id).sort();
      expect(await ids()).toEqual(["1", "2", "3", "none"]);
      expect(await ids({})).toEqual(["1", "2", "3", "none"]);
      expect(await ids({ accountIds: ["a"] })).toEqual(["1", "2"]);
      expect(await ids({ folderPaths: ["/Inbox"] })).toEqual(["1", "3"]);
      expect(await ids({ accountIds: ["a"], folderPaths: ["/Inbox"] })).toEqual(["1"]);
      expect(await ids({ refs: [r3, r2] })).toEqual(["2", "3"]);
      await expect(ids({ unreadOnly: true })).rejects.toThrow(RangeError);
      await expect(ids({ lastDays: 3 })).rejects.toThrow(RangeError);
    });

    it("replaceIf applies a change as one atomic step: the re-keyed vector is never present twice or missing, a bad record changes nothing, an id in both ends up holding the record", async () => {
      const fixture = newFixture();
      const store = fixture.open();
      await store.upsert([record("old", s2, [1, 0], { contentHash: "h" }), record("keep", s2, [0, 1])]);
      const old = (await store.get("old"))!;
      expect(await store.replaceIf([{ expect: [{ id: "old", version: vectorVersion(old) }, { id: "new", version: null }], remove: ["old"], put: [record("new", s2, [1, 0], { contentHash: "h" })] }])).toEqual(["applied"]);
      expect(await store.get("old")).toBeNull();
      expect((await fixture.open().get("new"))?.contentHash).toBe("h");
      expect(await store.count()).toBe(2);
      // A record that fails validation: nothing of the call happens.
      await expect(store.replaceIf([{ expect: [], remove: ["new"], put: [record("ok", s2, [1, 1]), record("bad", s2, [Number.NaN, 1])] }])).rejects.toThrow(RangeError);
      expect(await store.get("new")).not.toBeNull();
      expect(await store.get("ok")).toBeNull();
      await expect(store.replaceIf([{ expect: [], remove: ["new"], put: [record("wrong", s2, [1, 2, 3])] }])).rejects.toThrow();
      expect(await store.get("new")).not.toBeNull();
      expect(await store.get("wrong")).toBeNull();
      // The same id removed and written: the write wins. Unknown ids are ignored. No change is a no-op.
      expect(await store.replaceIf([{ expect: [], remove: ["keep", "zzz"], put: [record("keep", s2, [5, 5], { contentHash: "again" })] }])).toEqual(["applied"]);
      expect((await store.get("keep"))?.contentHash).toBe("again");
      expect(await store.replaceIf([])).toEqual([]);
      expect(await store.replaceIf([{ expect: [], remove: ["keep"] }])).toEqual(["applied"]);
      expect(await store.get("keep")).toBeNull();
    });

    it("replaceIf is conditional: a change whose expectation no longer holds is a no-op that answers conflict; later changes see the earlier ones", async () => {
      const store = fresh();
      await store.upsert([record("src", s2, [1, 0], { contentHash: "h", metadata: { indexedAt: 1 } })]);
      const read = vectorVersion((await store.get("src"))!);
      // A writer read the destination as absent; meanwhile another writer put a fresh vector there.
      await store.upsert([record("dst", s2, [0, 1], { contentHash: "fresh", metadata: { indexedAt: 2 } })]);
      expect(await store.replaceIf([{ expect: [{ id: "src", version: read }, { id: "dst", version: null }], remove: ["src"], put: [record("dst", s2, [1, 0], { contentHash: "h" })] }])).toEqual(["conflict"]);
      expect((await store.get("dst"))?.contentHash).toBe("fresh");
      expect((await store.get("src"))?.contentHash).toBe("h");
      // The source changed since it was read (a newer write: another indexedAt): nothing of the change happens.
      await store.upsert([record("src", s2, [1, 0], { contentHash: "h", metadata: { indexedAt: 3 } })]);
      expect(await store.replaceIf([{ expect: [{ id: "src", version: read }], remove: ["src"] }])).toEqual(["conflict"]);
      expect(await store.get("src")).not.toBeNull();
      // Key order of the metadata does not matter; the version is what the record means.
      await store.upsert([record("o", s2, [1, 0], { metadata: { a: 1, b: { c: 2, d: 3 } } })]);
      expect(await store.replaceIf([{ expect: [{ id: "o", version: vectorVersion(record("o", s2, [1, 0], { metadata: { b: { d: 3, c: 2 }, a: 1 } })) }], remove: ["o"] }])).toEqual(["applied"]);
      // One call, several changes: each is decided on its own, after the ones before it.
      await store.upsert([record("x", s2, [1, 0])]);
      const x = vectorVersion((await store.get("x"))!);
      expect(await store.replaceIf([
        { expect: [{ id: "x", version: x }], remove: ["x"], put: [record("y", s2, [1, 0])] },
        { expect: [{ id: "x", version: x }], remove: ["x"] },
        { expect: [{ id: "x", version: null }, { id: "y", version: vectorVersion(record("y", s2, [1, 0])) }], put: [record("z", s2, [0, 1])] },
      ])).toEqual(["applied", "conflict", "applied"]);
      expect([...(await store.idsInSpace(s2))].sort()).toEqual(["dst", "src", "y", "z"]);
    });

    it("search returns the record each hit was ranked from (the same snapshot), as a copy", async () => {
      const store = fresh();
      await store.upsert([record("a", s2, [1, 0], { contentHash: "ha", metadata: { n: 1 } }), record("b", s2, [0, 1], { contentHash: "hb", metadata: { n: 2 } })]);
      const hits = await store.search({ space: s2, query: Float32Array.of(1, 0), limit: 2 });
      expect(hits.map((h) => [h.id, h.record.id, h.record.contentHash, h.record.metadata])).toEqual([["a", "a", "ha", { n: 1 }], ["b", "b", "hb", { n: 2 }]]);
      hits[0]!.record.metadata.n = 99;
      expect((await store.get("a"))!.metadata).toEqual({ n: 1 });
    });

    it("delete removes by id (unknown ids are ignored); findByContentHash is per space; list pages by id; clear removes everything", async () => {
      const store = fresh();
      const other = space(2, "p2");
      await store.upsert([record("a", s2, [1, 0], { contentHash: "same" }), record("b", s2, [0, 1], { contentHash: "same" }), record("c", other, [1, 1], { contentHash: "same" }), record("d", s2, [1, 1], { contentHash: "other" })]);
      expect((await store.findByContentHash(s2, "same"))!.id).toBe("a");
      expect((await store.findByContentHash(other, "same"))!.id).toBe("c");
      expect(await store.findByContentHash(s2, "nope")).toBeNull();
      expect((await store.list({ limit: 2 })).map((r) => r.id)).toEqual(["a", "b"]);
      expect((await store.list({ afterId: "b", limit: 10 })).map((r) => r.id)).toEqual(["c", "d"]);
      await store.delete(["a", "zzz"]);
      expect((await store.findByContentHash(s2, "same"))!.id).toBe("b");
      await store.clear();
      expect(await store.count()).toBe(0);
      expect(await store.list()).toEqual([]);
      expect(await store.search({ space: s2, query: Float32Array.of(1, 0), limit: 5 })).toEqual([]);
    });

    it("persists across store re-instantiation over the same storage (AC-EMB-6)", async () => {
      const fixture = newFixture();
      await fixture.open().upsert([record("kept", s2, [0.5, 0.25], { metadata: { note: "x" } })]);
      const reopened = fixture.open();
      const r = (await reopened.get("kept"))!;
      expect(Array.from(r.values)).toEqual([0.5, 0.25]);
      expect(r.metadata).toEqual({ note: "x" });
      expect((await reopened.search({ space: s2, query: Float32Array.of(1, 0), limit: 1 }))[0]!.id).toBe("kept");
      await reopened.clear();
      expect(await fixture.open().count()).toBe(0);
    });

    it("idsInSpace returns the ids of exactly the records of that space, and an empty set for a space with none", async () => {
      const store = fresh();
      const s3 = space(3);
      await store.upsert([record("a", s2, [1, 0]), record("b", s2, [0, 1]), record("c", s3, [1, 0, 0])]);
      expect([...(await store.idsInSpace(s2))].sort()).toEqual(["a", "b"]);
      expect([...(await store.idsInSpace(s3))]).toEqual(["c"]);
      expect((await store.idsInSpace(space(2, "p2"))).size).toBe(0);
      await store.delete(["a"]);
      expect([...(await store.idsInSpace(s2))]).toEqual(["b"]);
    });
  });
}
