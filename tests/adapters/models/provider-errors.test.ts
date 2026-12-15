import { describe, expect, it } from "vitest";
import { PiModelClient } from "../../../src/adapters/pi";
import { OLLAMA_ORIGINS_HINT, REDIRECT_HINT, failureFromTrace, resolveCapabilities } from "../../../src/adapters/models";
import { ModelError } from "../../../src/domain";
import { countingFetch } from "./fetch-double";
import { PROVIDERS } from "./providers";

describe("Retry outcomes", () => {
  // Gate remediation: a failed attempt does not inherit the last attempt's status; embedding indices must be a permutation.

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
});

describe("Trace interpretation", () => {
  // Gate remediation, round 4: a stream that fails after HTTP 200 keeps that status, and a blocked redirect says what to change.

  describe("failureFromTrace", () => {
    const ctx = { provider: "openai" as const, secrets: [] };
    it("a stream that died after HTTP 200 is provider_error and keeps the status the transport saw", () => {
      const error = failureFromTrace(ctx, { status: 200 }, "stream ended unexpectedly", false);
      expect(error.kind).toBe("provider_error");
      expect(error.status).toBe(200);
      expect(error.message).toContain("HTTP 200");
    });
    it("without any status there is none to keep", () => {
      expect(failureFromTrace(ctx, {}, "unreadable", false).status).toBeUndefined();
    });
  });

  describe("a blocked redirect carries an actionable hint", () => {
    it("the hint is the documented text", () => {
      expect(REDIRECT_HINT).toBe("the endpoint redirected; set the base URL to the final address (check http vs https, a trailing slash, or a proxy path)");
    });
    it.each(PROVIDERS.map((p) => [p.name, p] as const))("%s: the error has the hint, shown in the message in parentheses like the Ollama hint", async (_name, p) => {
      const inner = countingFetch({ [p.origin]: () => new Response(null, { status: 301, headers: { location: `${p.origin}/v1/` } }) });
      const error = await new PiModelClient(p.config, { fetch: inner.fetch, sleep: async () => {} }).complete({ messages: [{ role: "user", text: "hi" }] }).then(
        () => undefined,
        (e: unknown) => e as ModelError,
      );
      expect(error?.kind).toBe("redirect_blocked");
      expect(error?.hint).toBe(REDIRECT_HINT);
      expect(error?.message).toContain(`(${REDIRECT_HINT})`);
      expect(error?.message).not.toContain(OLLAMA_ORIGINS_HINT);
    });
  });

  // Lead fix after Codex round-4 review: scrub before truncating; overrides must be at least 1.
  describe("embedding error detail is scrubbed before it is truncated", () => {
    it("a key echoed across the 500-character cut leaves no partial credential in the message", async () => {
      const openai = PROVIDERS.find((p) => p.name === "openai")!;
      const apiKey = "sk-live-" + "K".repeat(60);
      const body = "x".repeat(470) + apiKey; // the key straddles character 500
      const f = countingFetch({ [openai.origin]: () => new Response(body, { status: 400 }) });
      const error = await new PiModelClient({ ...openai.config, apiKey, model: "text-embedding-3-small", dimensions: 2 }, { fetch: f.fetch, sleep: async () => {} })
        .embed({ input: ["hi"] })
        .then(() => undefined, (e: unknown) => e as ModelError);
      expect(error).toBeInstanceOf(ModelError);
      expect(error!.message).not.toContain("sk-live-");
      expect(error!.message).not.toContain("KKKKKKKKKK");
    });
  });

  describe("capability overrides below 1 are ignored", () => {
    it.each(["embeddingInputLimit", "maxOutputTokens"] as const)("%s: 0.5 keeps the provider default", (field) => {
      const base = resolveCapabilities({ provider: "ollama" })[field];
      expect(resolveCapabilities({ provider: "ollama", capabilities: { [field]: 0.5 } })[field]).toBe(base);
      expect(resolveCapabilities({ provider: "ollama", capabilities: { [field]: 1.5 } })[field]).toBe(1);
    });
    it("contextBudget 0.5 keeps the provider default", () => {
      expect(resolveCapabilities({ provider: "ollama", contextBudget: 0.5 }).contextBudget).toBe(resolveCapabilities({ provider: "ollama" }).contextBudget);
    });
  });
});
