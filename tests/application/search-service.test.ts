import { describe, expect, it } from "vitest";
import { SearchService } from "../../src/application";
import { ModelNotConfiguredError, type EmbeddingProvider, type EmbeddingSpace } from "../../src/domain";
import { createInMemoryVectorStore } from "../doubles/vector-store";
import { record } from "../contracts/vector-store.contract";

const spaceA: EmbeddingSpace = { providerId: "p", modelId: "a", dimensions: 2 };
const spaceB: EmbeddingSpace = { providerId: "p", modelId: "b", dimensions: 2 };
const provider = (space: EmbeddingSpace, answer: number[]): EmbeddingProvider & { queries: string[] } => {
  const queries: string[] = [];
  return { space, maxInputChars: 20, queries, embed: async (texts) => (queries.push(...texts), texts.map(() => Float32Array.from(answer))) };
};

describe("SearchService (AC-EMB-2, AC-EMB-3)", () => {
  it("embeds the query in the active space and ranks that space's records by exact cosine, with each hit's ref", async () => {
    const vectors = createInMemoryVectorStore();
    const ref = (n: number) => ({ accountId: "a", folderPath: "/Inbox", messageId: `m${n}`, fingerprint: `f${n}`, lastNumericId: n }) as never;
    await vectors.upsert([record("north", spaceA, [0, 1], { metadata: { ref: ref(1) } }), record("east", spaceA, [1, 0], { metadata: { ref: ref(2) } }), record("diag", spaceA, [1, 1], { metadata: { ref: ref(3) } }), record("elsewhere", spaceB, [1, 0])]);
    const p = provider(spaceA, [1, 0.2]);
    const out = await new SearchService({ vectors, provider: async () => p }).search({ query: "q".repeat(50), limit: 2 });
    // by hand: cos((1,.2),(1,0)) = .981 ; cos((1,.2),(1,1)) = 1.2/(1.0198*1.4142) = .832 ; cos((1,.2),(0,1)) = .196
    expect(out).toMatchObject({ status: "ok", results: [{ id: "east", ref: { messageId: "m2" } }, { id: "diag", ref: { messageId: "m3" } }] });
    if (out.status === "ok") {
      expect(out.results[0]!.score).toBeCloseTo(0.9806, 3);
      expect(out.results[1]!.score).toBeCloseTo(0.832, 3);
    }
    expect(p.queries).toEqual(["q".repeat(20)]); // the query is cut to the provider's limit, like an input
  });

  it("keeps a complete surrogate pair at the query limit and omits a pair that straddles it", async () => {
    const vectors = createInMemoryVectorStore();
    await vectors.upsert([record("a1", spaceA, [1, 0])]);
    const p = provider(spaceA, [1, 0]);
    const service = new SearchService({ vectors, provider: async () => p });
    const prefix = "q".repeat(p.maxInputChars - 2);
    await service.search({ query: prefix + "📬extra" });
    await service.search({ query: prefix + "x📬extra" });
    expect(p.queries).toEqual([prefix + "📬", prefix + "x"]);
  });

  it("answers reindex_required when the active space holds no vectors (never indexed, or the model changed), and not_configured with no provider", async () => {
    const vectors = createInMemoryVectorStore();
    const search = (p: EmbeddingProvider) => new SearchService({ vectors, provider: async () => p }).search({ query: "x" });
    expect(await search(provider(spaceA, [1, 0]))).toEqual({ status: "reindex_required" });
    await vectors.upsert([record("a1", spaceA, [1, 0])]);
    expect((await search(provider(spaceA, [1, 0]))).status).toBe("ok");
    const b = provider(spaceB, [1, 0]);
    expect(await search(b)).toEqual({ status: "reindex_required" });
    expect(b.queries).toEqual([]); // nothing is embedded for a space with nothing in it
    const none = new SearchService({ vectors, provider: async () => { throw new ModelNotConfiguredError("embedding"); } });
    expect(await none.search({ query: "x" })).toEqual({ status: "not_configured" });
  });

  it("a dimension mismatch inside one space throws instead of returning a wrong ranking", async () => {
    const vectors = createInMemoryVectorStore();
    await vectors.upsert([record("a1", spaceA, [1, 0])]);
    const wrongQuery = provider(spaceA, [1, 0, 0]);
    await expect(new SearchService({ vectors, provider: async () => wrongQuery }).search({ query: "x" })).rejects.toThrow(RangeError);
  });
});
