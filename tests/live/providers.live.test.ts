// AC-MODEL-5: live, NON-GATING checks against real providers. Each block runs only when its environment variable is set;
// otherwise it is reported as skipped. Nothing here is part of the gate (the recorded tests in tests/adapters/models are).
//
//   LIVE_OLLAMA_URL=http://localhost:11434 LIVE_OLLAMA_MODEL=llama3.2 [LIVE_OLLAMA_EMBED_MODEL=nomic-embed-text LIVE_OLLAMA_EMBED_DIMENSIONS=768] npx vitest run tests/live
//   LIVE_OPENAI_KEY=sk-...  [LIVE_OPENAI_MODEL=gpt-4.1-mini] [LIVE_OPENAI_EMBED_MODEL=text-embedding-3-small LIVE_OPENAI_EMBED_DIMENSIONS=1536]
//   LIVE_ANTHROPIC_KEY=sk-ant-...  [LIVE_ANTHROPIC_MODEL=<an Anthropic model id>]
//
// Per configured provider: chat, stream, tool calling, and the structured-output bar of AC-MODEL-5 (5 structured runs, at least 4
// of them schema-valid); for Ollama and OpenAI also `embed()`, which must return vectors of the configured dimension.
import { describe, expect, it } from "vitest";
import { PiModelClient, createJsonSchemaValidator } from "../../src/adapters/pi";
import type { ModelConfig } from "../../src/domain";

/** The live checks talk to the real providers on purpose; the shipped extension never builds a client over the bare global `fetch`. */
const liveFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init);

const env = process.env;
const ask = { messages: [{ role: "user" as const, text: "Reply with the single word: pong" }] };
const TIMEOUT = 60_000;
const STRUCTURED_RUNS = 5;
const STRUCTURED_MIN_VALID = 4;
const pongSchema = { type: "object", properties: { word: { type: "string" } }, required: ["word"], additionalProperties: false };

function liveChecks(name: string, config: ModelConfig | undefined, options: { structured: boolean; tools: boolean }) {
  describe.skipIf(!config)(`live: ${name}`, () => {
    const client = () => new PiModelClient(config!, { fetch: liveFetch });
    it("chat completes", async () => {
      const response = await client().complete(ask);
      expect(response.text.toLowerCase()).toContain("pong");
    }, TIMEOUT);
    it("streams deltas then done", async () => {
      const types: string[] = [];
      for await (const e of client().stream(ask)) types.push(e.type);
      expect(types.at(-1)).toBe("done");
      expect(types).toContain("delta");
    }, TIMEOUT);
    it.skipIf(!options.structured)(`native structured output: at least ${STRUCTURED_MIN_VALID} of ${STRUCTURED_RUNS} runs are schema-valid`, async () => {
      const validator = createJsonSchemaValidator();
      let valid = 0;
      for (let run = 0; run < STRUCTURED_RUNS; run++) {
        const response = await client().complete({ ...ask, responseSchema: { name: "pong", schema: pongSchema } });
        try {
          if (validator.validate(pongSchema, JSON.parse(response.text)).ok) valid++;
        } catch {
          // not JSON: counts as invalid
        }
      }
      expect(valid).toBeGreaterThanOrEqual(STRUCTURED_MIN_VALID);
    }, TIMEOUT * STRUCTURED_RUNS);
    it.skipIf(!options.tools)("tool calling returns an assembled call", async () => {
      const response = await client().complete({
        messages: [{ role: "user", text: "Call the tool `echo` with text set to hello." }],
        tools: [{ name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }],
      });
      expect(response.toolCalls[0]).toMatchObject({ name: "echo" });
    }, TIMEOUT);
  });
}

liveChecks("Ollama", env.LIVE_OLLAMA_URL ? { provider: "ollama", baseUrl: `${env.LIVE_OLLAMA_URL.replace(/\/$/, "")}/v1`, model: env.LIVE_OLLAMA_MODEL ?? "llama3.2" } : undefined, { structured: true, tools: true });
liveChecks("OpenAI", env.LIVE_OPENAI_KEY ? { provider: "openai", apiKey: env.LIVE_OPENAI_KEY, model: env.LIVE_OPENAI_MODEL ?? "gpt-4.1-mini" } : undefined, { structured: true, tools: true });
liveChecks("Anthropic", env.LIVE_ANTHROPIC_KEY ? { provider: "anthropic", apiKey: env.LIVE_ANTHROPIC_KEY, model: env.LIVE_ANTHROPIC_MODEL ?? "claude-haiku-4-5" } : undefined, { structured: true, tools: true });

/** The embedding role is configured separately from the chat model (spec 5.2): its own model and the vector length it must return. */
function embeddingChecks(name: string, config: ModelConfig | undefined) {
  describe.skipIf(!config)(`live embeddings: ${name}`, () => {
    it("embed() returns one vector per input, each of the configured dimension", async () => {
      const response = await new PiModelClient(config!, { fetch: liveFetch }).embed({ input: ["first live check", "second live check"] });
      expect(response.vectors).toHaveLength(2);
      expect(response.dimensions).toBe(config!.dimensions);
      for (const vector of response.vectors) expect(vector).toHaveLength(config!.dimensions!);
    }, TIMEOUT);
  });
}

const dimensions = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};
embeddingChecks(
  "Ollama",
  env.LIVE_OLLAMA_URL ? { provider: "ollama", baseUrl: `${env.LIVE_OLLAMA_URL.replace(/\/$/, "")}/v1`, model: env.LIVE_OLLAMA_EMBED_MODEL ?? "nomic-embed-text", dimensions: dimensions(env.LIVE_OLLAMA_EMBED_DIMENSIONS, 768) } : undefined,
);
embeddingChecks("OpenAI", env.LIVE_OPENAI_KEY ? { provider: "openai", apiKey: env.LIVE_OPENAI_KEY, model: env.LIVE_OPENAI_EMBED_MODEL ?? "text-embedding-3-small", dimensions: dimensions(env.LIVE_OPENAI_EMBED_DIMENSIONS, 1536) } : undefined);
