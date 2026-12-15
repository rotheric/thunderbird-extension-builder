// Gate remediation: a failed attempt does not inherit the last attempt's status; embedding indices must be a permutation.
import { describe, expect, it } from "vitest";
import { PiModelClient } from "../../../src/adapters/pi";
import { OLLAMA_ORIGINS_HINT } from "../../../src/adapters/models";
import { ModelError } from "../../../src/domain";
import { countingFetch } from "./fetch-double";
import { PROVIDERS } from "./providers";

const failure = async (work: Promise<unknown>): Promise<ModelError> => {
  try {
    await work;
  } catch (error) {
    return error as ModelError;
  }
  throw new Error("expected a failure");
};

describe("a 429 followed by a network error is a network error", () => {
  it("reports `network` with the Ollama hint, not the stale rate-limit status", async () => {
    const p = PROVIDERS[0]!;
    const f = countingFetch({
      [p.origin]: [
        () => p.error(429, { "retry-after": "1" }),
        () => {
          throw new TypeError("fetch failed");
        },
      ],
    });
    const error = await failure(new PiModelClient(p.config, { fetch: f.fetch, sleep: async () => {} }).complete({ messages: [{ role: "user", text: "hi" }] }));
    expect(f.requests).toHaveLength(2);
    expect(error.kind).toBe("network");
    expect(error.status).toBeUndefined();
    expect(error.retryAfterMs).toBeUndefined();
    expect(error.hint).toBe(OLLAMA_ORIGINS_HINT);
  });
});

describe("embedding indices must be a complete permutation of the input positions", () => {
  const reply = (indices: number[]) => () =>
    new Response(JSON.stringify({ data: indices.map((index, i) => ({ index, embedding: [i, i + 1] })) }), { status: 200, headers: { "content-type": "application/json" } });
  const embed = (indices: number[]) => {
    const p = PROVIDERS[0]!;
    const f = countingFetch({ [p.origin]: reply(indices) });
    return new PiModelClient({ ...p.config, model: "embed", dimensions: 2 }, { fetch: f.fetch }).embed({ input: ["a", "b", "c"] });
  };

  it("an out-of-order permutation is placed by index", async () => {
    const out = await embed([2, 0, 1]);
    expect(out.vectors).toEqual([[1, 2], [2, 3], [0, 1]]);
  });

  it.each([
    ["duplicates", [0, 0, 1]],
    ["negatives", [-1, 0, 1]],
    ["a missing index", [0, 1, 3]],
    ["fractions", [0, 0.5, 1]],
  ])("%s: provider_error", async (_name, indices) => {
    const error = await failure(embed(indices));
    expect(error.kind).toBe("provider_error");
  });
});
