import type { EmbeddingSpace, JsonValue, VectorChangeOutcome, VectorRecord, VectorStore } from "../../src/domain";
import { abortError, assertJson, assertSearchRequest, assertVectorRecord, cloneJson, cosineScore, inScope, spaceKey, topK, vectorNorm, vectorVersion } from "../../src/domain";

/** Backing storage shared by every store opened over it: a new instance "reopens" the same vectors. */
export type VectorBacking = Map<string, VectorRecord>;

const copy = (r: VectorRecord): VectorRecord => ({ id: r.id, space: { ...r.space }, values: new Float32Array(r.values), contentHash: r.contentHash, metadata: cloneJson(r.metadata) as Record<string, JsonValue> });

/** In-memory `VectorStore` double: a plain scan with the same math and ordering as the IndexedDB implementation. */
export function createInMemoryVectorStore(backing: VectorBacking = new Map()): VectorStore {
  /** A record counts for `accountIds` when its `metadata.ref` names one of them; with no list, every record counts. */
  const inAccounts = (r: VectorRecord, accountIds?: readonly string[]) => {
    if (accountIds === undefined) return true;
    const ref = r.metadata.ref;
    return typeof ref === "object" && ref !== null && !Array.isArray(ref) && typeof ref.accountId === "string" && accountIds.includes(ref.accountId);
  };
  const inSpace = (space: EmbeddingSpace) => [...backing.values()].filter((r) => spaceKey(r.space) === spaceKey(space));
  return {
    async upsert(records) {
      const copies = records.map((r) => {
        assertVectorRecord(r);
        assertJson(r.metadata);
        return copy(r);
      });
      for (const r of copies) backing.set(r.id, r);
    },
    get: async (id) => (backing.has(id) ? copy(backing.get(id)!) : null),
    async search(request) {
      assertSearchRequest(request);
      const { signal } = request;
      const best = topK<{ id: string; score: number; record: VectorRecord }>(request.limit);
      const qn = vectorNorm(request.query);
      // The signal is observed per record, as the IndexedDB cursor does: once it fired no further record is scored.
      for (const r of inSpace(request.space)) {
        if (signal?.aborted) throw abortError(signal);
        if (r.values.length !== request.query.length) throw new RangeError("dimension mismatch inside a space");
        if (inScope(r.metadata, request.scope)) best.add({ id: r.id, score: cosineScore(request.query, qn, r.values, vectorNorm(r.values)), record: r });
      }
      if (signal?.aborted) throw abortError(signal);
      // The records ranked, copied now (the same snapshot as the ranking).
      return best.result().map((h) => ({ id: h.id, score: h.score, record: copy(h.record) }));
    },
    async replaceIf(changes) {
      const prepared = changes.map((c) => ({
        expect: c.expect.map((e) => ({ ...e })),
        remove: [...(c.remove ?? [])],
        put: (c.put ?? []).map((r) => {
          assertVectorRecord(r);
          assertJson(r.metadata);
          return copy(r);
        }),
      }));
      // Synchronous from here: nothing can interleave, as in one IndexedDB transaction.
      const outcomes: VectorChangeOutcome[] = [];
      for (const change of prepared) {
        const holds = change.expect.every((e) => (backing.has(e.id) ? vectorVersion(backing.get(e.id)!) : null) === e.version);
        outcomes.push(holds ? "applied" : "conflict");
        if (!holds) continue;
        for (const id of change.remove) backing.delete(id);
        for (const r of change.put) backing.set(r.id, r);
      }
      return outcomes;
    },
    async delete(ids) {
      for (const id of ids) backing.delete(id);
    },
    async findByContentHash(space, contentHash) {
      const hit = inSpace(space)
        .filter((r) => r.contentHash === contentHash)
        .sort((a, b) => (a.id < b.id ? -1 : 1))[0];
      return hit ? copy(hit) : null;
    },
    async list(options = {}) {
      const { afterId, limit = 100 } = options;
      if (!Number.isInteger(limit) || limit < 0) throw new RangeError("limit must be a non-negative integer");
      return [...backing.values()]
        .filter((r) => afterId === undefined || r.id > afterId)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .slice(0, limit)
        .map(copy);
    },
    idsInSpace: async (space) => new Set(inSpace(space).map((r) => r.id)),
    count: async (space, accountIds) => [...backing.values()].filter((r) => inAccounts(r, accountIds) && (space === undefined || spaceKey(r.space) === spaceKey(space))).length,
    async countSpaces(space, accountIds) {
      let total = 0;
      let active = 0;
      for (const record of backing.values()) {
        if (!inAccounts(record, accountIds)) continue;
        total++;
        if (spaceKey(record.space) === spaceKey({ ...space, dimensions: space.dimensions ?? record.space.dimensions })) active++;
      }
      return { total, active };
    },
    clear: async () => void backing.clear(),
  };
}
