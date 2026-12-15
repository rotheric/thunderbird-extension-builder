// Every retry is a new send and re-establishes its authority. Embeddings of mail text: the caller retries (`maxRetries: 0`, IndexingService re-checks consent,
// scope and permission before each send; tests/application/indexing-authority.test.ts). Every other retrying path (chat, agent, the dimension probe, a search
// query) re-sends a body the user's own action made, and what can change during the wait is the host permission, which the permitted transport asks again
// per attempt: these tests pin that for the transport, and the single send of `maxRetries: 0`.
import { describe, expect, it } from "vitest";
import { createRetryingFetch, embedOverHttp, permittedModelFetch, resolveCapabilities } from "../../../src/adapters/models";
import { ModelError, type ModelConfig } from "../../../src/domain";
import { countingFetch } from "./fetch-double";

const limited = () => new Response("{}", { status: 429, headers: { "retry-after": "1" } });
const config: ModelConfig = { provider: "openai-compatible", baseUrl: "https://emb.example.test/v1", model: "m", apiKey: "k", dimensions: 2 };

describe("a retry goes through the permission check again", () => {
  it("the host permission is withdrawn during the wait: the retry is refused permission_denied and nothing is sent again", async () => {
    const inner = countingFetch({ "https://emb.example.test": [limited] });
    let granted = true;
    const permitted = permittedModelFetch(inner.fetch, { has: async () => granted }, "openai-compatible");
    const retrying = createRetryingFetch({ fetch: permitted, provider: "openai-compatible", sleep: async () => void (granted = false) });
    await expect(retrying("https://emb.example.test/v1/chat", { method: "POST", body: "{}" })).rejects.toMatchObject({ kind: "permission_denied" });
    expect(inner.requests).toHaveLength(1);
  });
});

describe("maxRetries: 0 sends once", () => {
  it("a 429 is reported as rate_limited with the server's wait, after exactly one request, whatever the configuration says", async () => {
    const inner = countingFetch({ "https://emb.example.test": [limited] });
    const capabilities = resolveCapabilities(config);
    const request = { input: ["a"], maxRetries: 0 };
    const error = await embedOverHttp({ config: { ...config, maxRetries: 5 }, capabilities, fetch: inner.fetch, sleep: async () => undefined }, request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModelError);
    expect(error).toMatchObject({ kind: "rate_limited", retryAfterMs: 1000 });
    expect(inner.requests).toHaveLength(1);
  });
  it("without the override the configured retries apply (the dimension probe, a search query)", async () => {
    const inner = countingFetch({ "https://emb.example.test": [limited] });
    await embedOverHttp({ config: { ...config, maxRetries: 2 }, capabilities: resolveCapabilities(config), fetch: inner.fetch, sleep: async () => undefined }, { input: ["a"] }).catch(() => undefined);
    expect(inner.requests).toHaveLength(3);
  });
});
