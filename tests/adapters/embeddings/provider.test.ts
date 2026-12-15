import { describe, expect, it } from "vitest";
import { DIMENSION_PROBE_INPUT, EMBEDDING_DIMENSIONS_COLLECTION, createEmbeddingProvider, embeddingProviderId } from "../../../src/adapters/embeddings";
import { CHARS_PER_TOKEN, DEFAULT_CAPABILITIES } from "../../../src/adapters/models";
import { PiModelClient } from "../../../src/adapters/pi";
import { ModelError, sameSpace, spaceKey, type ModelConfig } from "../../../src/domain";
import { TEST_KEY } from "../../doubles/install-key";
import { createInMemoryRecordStore } from "../../doubles/record-store";
import { countingFetch } from "../models/fetch-double";

const reply = (dims: number) => (request: { body: any }) => new Response(JSON.stringify({ data: (request.body.input as string[]).map((_, index) => ({ index, embedding: Array.from({ length: dims }, (_v, i) => i + 1) })) }), { status: 200, headers: { "content-type": "application/json" } });

const config: ModelConfig = { provider: "openai-compatible", baseUrl: "https://emb.example.test/v1", model: "emb-1", apiKey: "sk-test-SENTINEL-emb" };
const make = (cfg: ModelConfig, dims = 3) => {
  const fetch = countingFetch({ [new URL(cfg.baseUrl ?? "http://localhost:11434/v1").origin]: reply(dims) });
  const records = createInMemoryRecordStore();
  return { fetch, records, build: () => createEmbeddingProvider({ client: new PiModelClient(cfg, { fetch: fetch.fetch }), config: cfg, records, key: TEST_KEY }) };
};

describe("EmbeddingProvider over the embedding endpoint", () => {
  it("names the space by provider kind, endpoint path and model, never by key; a different endpoint or model is a different space", async () => {
    expect(await embeddingProviderId(config, TEST_KEY)).toBe("openai-compatible:https://emb.example.test/v1");
    expect(await embeddingProviderId({ provider: "ollama", model: "m" }, TEST_KEY)).toBe("ollama:http://localhost:11434/v1");
    expect(await embeddingProviderId({ ...config, baseUrl: "https://other.example.test/v1" }, TEST_KEY)).not.toBe(await embeddingProviderId(config, TEST_KEY));
    expect(await embeddingProviderId(config, TEST_KEY)).not.toContain("SENTINEL");
  });

  it("the endpoint's query is part of the space as a non-reversible digest: deployments selected by query are distinct spaces, the query text appears nowhere in the id", async () => {
    const a = { ...config, baseUrl: "https://emb.example.test/v1?deployment=alpha&key=QUERY-SECRET-1" };
    const b = { ...config, baseUrl: "https://emb.example.test/v1?deployment=beta&key=QUERY-SECRET-1" };
    const [none, ida, idb] = [await embeddingProviderId(config, TEST_KEY), await embeddingProviderId(a, TEST_KEY), await embeddingProviderId(b, TEST_KEY)];
    expect(new Set([none, ida, idb]).size).toBe(3);
    expect(ida).toMatch(/^openai-compatible:https:\/\/emb\.example\.test\/v1#query-sha256=[0-9a-f]{32}$/);
    for (const id of [ida, idb]) for (const leak of ["QUERY-SECRET", "alpha", "beta", "deployment", "key="]) expect(id).not.toContain(leak);
    // The order of the pairs is not an identity; an empty query is none.
    expect(await embeddingProviderId({ ...a, baseUrl: "https://emb.example.test/v1?key=QUERY-SECRET-1&deployment=alpha" }, TEST_KEY)).toBe(ida);
    expect(await embeddingProviderId({ ...config, baseUrl: "https://emb.example.test/v1?" }, TEST_KEY)).toBe(none);
    // Repeated parameters: the order of the values of ONE name is kept (a server may read the first, the last or the list), only the order of different names is not.
    const repeated = (query: string) => embeddingProviderId({ ...config, baseUrl: `https://emb.example.test/v1?${query}` }, TEST_KEY);
    expect(await repeated("d=A&d=B")).not.toBe(await repeated("d=B&d=A"));
    expect(await repeated("d=A&x=1&d=B")).toBe(await repeated("x=1&d=A&d=B"));
    expect(await repeated("d=A&x=1&d=B")).not.toBe(await repeated("d=B&x=1&d=A"));
    expect(await repeated("b=2&a=1&c=3")).toBe(await repeated("c=3&b=2&a=1"));
    // Both the space and the dimension cache tell them apart: each endpoint probes once, and the cache holds one entry per endpoint.
    const t = make(a, 4);
    const records = t.records;
    const build = (cfg: ModelConfig) => createEmbeddingProvider({ client: new PiModelClient(cfg, { fetch: t.fetch.fetch }), config: cfg, records, key: TEST_KEY });
    const pa = await build(a);
    const pb = await build(b);
    expect(pa.space.providerId).toBe(ida);
    expect(pb.space.providerId).toBe(idb);
    expect(t.fetch.requests).toHaveLength(2); // b did not take a's cached dimension
    expect(await records.list(EMBEDDING_DIMENSIONS_COLLECTION)).toHaveLength(2);
    expect(JSON.stringify(await records.list(EMBEDDING_DIMENSIONS_COLLECTION))).not.toContain("QUERY-SECRET");
    expect(spaceKey(pa.space)).not.toBe(spaceKey(pb.space));
    expect(sameSpace(pa.space, pb.space)).toBe(false);
    expect(sameSpace(pa.space, (await build(a)).space)).toBe(true);
    expect(t.fetch.requests).toHaveLength(2); // a again: cached
  });

  it("an abort signal reaches the dimension probe: the fetch sees it aborted, the build rejects as aborted, and nothing is cached", async () => {
    let seen: AbortSignal | undefined;
    const fetch = countingFetch({
      "https://emb.example.test": (_request, signal) => {
        seen = signal;
        return new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
      },
    });
    const records = createInMemoryRecordStore();
    const controller = new AbortController();
    const building = createEmbeddingProvider({ client: new PiModelClient(config, { fetch: fetch.fetch }), config, records, key: TEST_KEY, signal: controller.signal });
    const outcome = building.then(() => "built", (error: unknown) => error);
    for (let i = 0; i < 20 && fetch.requests.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
    expect(fetch.requests).toHaveLength(1);
    expect(seen?.aborted).toBe(false);
    controller.abort();
    const error = await outcome;
    expect(seen?.aborted).toBe(true);
    expect(error).toBeInstanceOf(ModelError);
    expect(error).toMatchObject({ kind: "aborted" });
    expect(await records.list(EMBEDDING_DIMENSIONS_COLLECTION)).toHaveLength(0);
  });

  it("takes the dimension from the configuration, makes no request to build, and cuts nothing silently: maxInputChars follows the capability table", async () => {
    const t = make({ ...config, dimensions: 3 });
    const p = await t.build();
    expect(t.fetch.requests).toHaveLength(0);
    expect(p.space).toEqual({ providerId: "openai-compatible:https://emb.example.test/v1", modelId: "emb-1", dimensions: 3 });
    expect(p.maxInputChars).toBe(Math.floor(DEFAULT_CAPABILITIES["openai-compatible"].embeddingInputLimit * CHARS_PER_TOKEN));
    const [v] = await p.embed(["hello"]);
    expect(v).toBeInstanceOf(Float32Array);
    expect(Array.from(v!)).toEqual([1, 2, 3]);
    expect(await p.embed([])).toEqual([]);
  });

  it("probes the dimension once with a fixed, mail-free input, caches it, and then needs no request to build", async () => {
    const t = make(config, 5);
    const p = await t.build();
    expect(p.space.dimensions).toBe(5);
    expect(t.fetch.requests).toHaveLength(1);
    expect((t.fetch.requests[0]!.body as { input: string[] }).input).toEqual([DIMENSION_PROBE_INPUT]);
    expect(await t.records.list(EMBEDDING_DIMENSIONS_COLLECTION)).toHaveLength(1);
    const again = await t.build();
    expect(again.space.dimensions).toBe(5);
    expect(t.fetch.requests).toHaveLength(1);
  });

  it("refuses a provider without an embedding API before any request, and a reply of the wrong shape", async () => {
    const anthropic = make({ provider: "anthropic", model: "claude" });
    await expect(anthropic.build()).rejects.toMatchObject({ kind: "unsupported_capability" });
    expect(anthropic.fetch.requests).toHaveLength(0);
    const t = make({ ...config, dimensions: 3 });
    const p = await t.build();
    const wrong = createEmbeddingProvider({ config: { ...config, dimensions: 3 }, records: t.records, key: TEST_KEY, client: { capabilities: () => DEFAULT_CAPABILITIES.openai, stream: () => (async function* () {})(), complete: async () => { throw new Error("x"); }, embed: async () => ({ vectors: [[1, 2, 3]], dimensions: 3, truncated: false }) } });
    await expect((await wrong).embed(["a", "b"])).rejects.toBeInstanceOf(ModelError);
    expect(p.space.dimensions).toBe(3);
  });

  it("passes its signal to the request: an aborted call sends nothing", async () => {
    const t = make({ ...config, dimensions: 3 });
    const p = await t.build();
    const c = new AbortController();
    c.abort();
    await expect(p.embed(["x"], { signal: c.signal })).rejects.toMatchObject({ kind: "aborted" });
    expect(t.fetch.requests).toHaveLength(0);
  });

  it("a confirmed dimension mismatch on DISCOVERED dimensions drops the cache entry: the next build re-probes and binds the new length (endpoint changed D1 -> D2)", async () => {
    let dims = 3;
    const fetch = countingFetch({ "https://emb.example.test": (request: { body: any }) => reply(dims)(request) });
    const records = createInMemoryRecordStore();
    const build = () => createEmbeddingProvider({ client: new PiModelClient(config, { fetch: fetch.fetch }), config, records, key: TEST_KEY });
    const first = await build();
    expect(first.space.dimensions).toBe(3);
    const key = `${first.space.providerId}\u0000${config.model}`;
    expect(await records.get(EMBEDDING_DIMENSIONS_COLLECTION, key)).toBe(3);
    dims = 5; // the endpoint's model now answers with D2
    await expect(first.embed(["x"])).rejects.toMatchObject({ kind: "provider_error" });
    expect(await records.get(EMBEDDING_DIMENSIONS_COLLECTION, key)).toBeUndefined();
    const probes = fetch.requests.length;
    const second = await build(); // what Rebuild / Clear index does
    expect(fetch.requests.length).toBe(probes + 1); // re-probed
    expect(second.space.dimensions).toBe(5);
    expect(await records.get(EMBEDDING_DIMENSIONS_COLLECTION, key)).toBe(5);
  });

  it("a mismatch against CONFIGURED dimensions stays an error and writes nothing to the cache", async () => {
    const configured = { ...config, dimensions: 3 };
    const fetch = countingFetch({ "https://emb.example.test": reply(5) });
    const records = createInMemoryRecordStore();
    const provider = await createEmbeddingProvider({ client: new PiModelClient(configured, { fetch: fetch.fetch }), config: configured, records, key: TEST_KEY });
    await expect(provider.embed(["x"])).rejects.toMatchObject({ kind: "provider_error" });
    expect(await records.get(EMBEDDING_DIMENSIONS_COLLECTION, `${provider.space.providerId}\u0000${config.model}`)).toBeUndefined();
  });

  it("an invalidation does not remove a cache entry that a newer probe already refreshed", async () => {
    let dims = 3;
    const fetch = countingFetch({ "https://emb.example.test": (request: { body: any }) => reply(dims)(request) });
    const records = createInMemoryRecordStore();
    const old = await createEmbeddingProvider({ client: new PiModelClient(config, { fetch: fetch.fetch }), config, records, key: TEST_KEY });
    const key = `${old.space.providerId}\u0000${config.model}`;
    dims = 5;
    await records.put(EMBEDDING_DIMENSIONS_COLLECTION, key, 5); // a newer provider has already cached D2
    await expect(old.embed(["x"])).rejects.toBeInstanceOf(ModelError);
    expect(await records.get(EMBEDDING_DIMENSIONS_COLLECTION, key)).toBe(5);
  });
});
