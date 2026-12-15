// Gate remediation, round 2: a re-ask keeps the source item in the request (through the real client and the real budget fit),
// and the native schema is a transform of the schema while the reply is validated against the original.
import { describe, expect, it } from "vitest";
import { PiModelClient, createJsonSchemaValidator } from "../../src/adapters/pi";
import { estimateTokens } from "../../src/adapters/models";
import { MINIMAL_REASK, PromptExecutorImpl, outputSchemaFromJson } from "../../src/application";
import type { ModelConfig } from "../../src/domain";
import { countingFetch } from "../adapters/models/fetch-double";
import { PROVIDERS } from "../adapters/models/providers";
import { scriptedFetch, sse, streamResponse } from "../adapters/pi/recorded";

const verdict = { type: "object", properties: { label: { type: "string", enum: ["spam", "ham"] } }, required: ["label"], additionalProperties: false };
const schema = outputSchemaFromJson<{ label: string }>(verdict, createJsonSchemaValidator());
const text = (t: string) => streamResponse([sse.role(), sse.text(t), sse.finish("stop"), sse.usage(), sse.done()]);
const executorFor = (config: ModelConfig, fetch: typeof globalThis.fetch) => {
  const client = new PiModelClient(config, { fetch, sleep: async () => {} });
  return new PromptExecutorImpl({ models: async () => client });
};
const base = (contextBudget: number): ModelConfig => ({ provider: "ollama", model: "m", contextBudget, capabilities: { structuredOutput: false, maxOutputTokens: 100 } });
const ITEM = `Hello, this is the mail body. ${"lorem ipsum dolor ".repeat(150)} END-OF-ITEM`; // ~800 tokens

/** The prompt tokens of the first request of a plain run of `ITEM` (system prompt + item), as the client estimates them. */
async function firstRequestTokens(): Promise<number> {
  const { fetch, requests } = scriptedFetch([text('{"label":"spam"}')]);
  await executorFor(base(100_000), fetch).runOne({ schema, instructions: "classify", input: ITEM });
  const messages = requests[0]!.body.messages as { content: string }[];
  return messages.reduce((n, m) => n + estimateTokens(String(m.content)), 0);
}
const itemIn = (body: { messages: { content: unknown }[] }) => body.messages.some((m) => JSON.stringify(m.content).includes("END-OF-ITEM") && JSON.stringify(m.content).includes("Hello, this is the mail body."));

describe("a re-ask keeps the source item pinned", () => {
  it("an item that nearly fills the budget: the previous reply goes, the item stays in full in the second request", async () => {
    const t1 = await firstRequestTokens();
    const bad = "this is not json ".repeat(30); // ~150 tokens
    const { fetch, requests } = scriptedFetch([text(bad), text('{"label":"spam"}')]);
    const result = await executorFor(base(t1 + 100 + 60), fetch).runOne({ schema, instructions: "classify", input: ITEM });
    expect(result).toMatchObject({ status: "ok", attempts: 2 });
    expect(requests).toHaveLength(2);
    expect(itemIn(requests[0]!.body)).toBe(true);
    expect(itemIn(requests[1]!.body)).toBe(true);
    const second = JSON.stringify(requests[1]!.body.messages);
    expect(second).not.toContain("this is not json"); // the previous invalid reply was sacrificed first
    expect(second).toContain("Reply again with only the corrected JSON");
  });

  it("the item plus a minimal instruction cannot fit: the item fails context_exceeded and no second request is sent", async () => {
    const t1 = await firstRequestTokens();
    const { fetch, requests } = scriptedFetch([text("not json"), text('{"label":"spam"}')]);
    const result = await executorFor(base(t1 + 100 + Math.floor(estimateTokens(MINIMAL_REASK) / 2)), fetch).runOne({ schema, instructions: "classify", input: ITEM });
    expect(result).toMatchObject({ status: "error", error: { kind: "context_exceeded" } });
    expect(requests).toHaveLength(1);
  });

  it("when only a minimal instruction fits beside the item, the correction shrinks to it", async () => {
    const t1 = await firstRequestTokens();
    const { fetch, requests } = scriptedFetch([text("not json"), text('{"label":"spam"}')]);
    const result = await executorFor(base(t1 + 100 + estimateTokens(MINIMAL_REASK) + 1), fetch).runOne({ schema, instructions: "classify", input: ITEM });
    expect(result.status).toBe("ok");
    expect(itemIn(requests[1]!.body)).toBe(true);
    expect(JSON.stringify(requests[1]!.body.messages)).toContain(MINIMAL_REASK);
  });

  it("with room to spare nothing is dropped: the whole exchange travels", async () => {
    const { fetch, requests } = scriptedFetch([text("not json"), text('{"label":"ham"}')]);
    const result = await executorFor(base(100_000), fetch).runOne({ schema, instructions: "classify", input: ITEM });
    expect(result.status).toBe("ok");
    expect(JSON.stringify(requests[1]!.body.messages)).toContain("not json");
  });
});

describe("native structured output sends a transformed schema but validates against the original", () => {
  const constrained = { type: "object", properties: { n: { type: "integer", minimum: 10, maximum: 20 } }, required: ["n"], additionalProperties: false };
  const anthropic = PROVIDERS[3]!;
  const anthropicText = (t: string) => () => {
    const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    return streamResponse([
      ev("message_start", { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } }),
      ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } }),
      ev("content_block_stop", { type: "content_block_stop", index: 0 }),
      ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }),
      ev("message_stop", { type: "message_stop" }),
    ]);
  };

  it("a reply that violates a constraint the provider never saw is rejected and re-asked, then accepted", async () => {
    const f = countingFetch({ [anthropic.origin]: [anthropicText('{"n": 5}'), anthropicText('{"n": 12}')] });
    const executor = executorFor(anthropic.config, f.fetch);
    const result = await executor.runOne({ schema: outputSchemaFromJson<{ n: number }>(constrained, createJsonSchemaValidator()), instructions: "count", input: "x" });
    expect(result).toMatchObject({ status: "ok", mode: "native", attempts: 2, value: { n: 12 } });
    const sent = f.requests[0]!.body.output_config.format.schema;
    expect(sent.properties.n).toEqual({ type: "integer", description: "{minimum: 10, maximum: 20}" });
    expect(JSON.stringify(f.requests[1]!.body.messages)).toContain("not valid"); // the re-ask quotes the validation issue
  });

  it("a reply that keeps violating the original schema ends as invalid_output, with the raw text", async () => {
    const f = countingFetch({ [anthropic.origin]: anthropicText('{"n": 5}') });
    const result = await executorFor(anthropic.config, f.fetch).runOne({ schema: outputSchemaFromJson(constrained, createJsonSchemaValidator()), instructions: "count", input: "x" });
    expect(result).toMatchObject({ status: "invalid_output", raw: '{"n": 5}', attempts: 3 });
  });

  it("a recursive schema has no native form: the item falls back to prompt+validate and the mode says so", async () => {
    const recursive = { type: "object", properties: { v: { type: "string" }, next: { $ref: "#/$defs/node" } }, required: ["v"], $defs: { node: { type: "object", properties: { v: { type: "string" }, next: { $ref: "#/$defs/node" } }, required: ["v"] } } };
    const f = countingFetch({ [anthropic.origin]: anthropicText('{"v":"a","next":{"v":"b"}}') });
    const result = await executorFor(anthropic.config, f.fetch).runOne({ schema: outputSchemaFromJson(recursive, createJsonSchemaValidator()), instructions: "walk", input: "x" });
    expect(result).toMatchObject({ status: "ok", mode: "prompt+validate" });
    expect(f.requests).toHaveLength(1); // nothing was sent natively
    expect(f.requests[0]!.body.output_config).toBeUndefined();
  });
});
