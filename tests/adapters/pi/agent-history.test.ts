// AC-CHAT-5 at the runtime: the earlier turns of a conversation travel with the next run, in every provider's wire format,
// and a failed run carries its structured failure (AC-CHAT-4 needs the provider, the kind and the hint, not just a message).
import { describe, expect, it } from "vitest";
import { PiAgentRuntime } from "../../../src/adapters/pi";
import { OLLAMA_ORIGINS_HINT } from "../../../src/adapters/models";
import type { AgentEvent, ModelConfig, ToolDefinition } from "../../../src/domain";
import { countingFetch } from "../models/fetch-double";
import { PROVIDERS } from "../models/providers";
import { scriptedFetch, sse, streamResponse } from "./recorded";

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}
const history = [
  { role: "user", text: "FIRST-QUESTION-TEXT" },
  { role: "assistant", text: "FIRST-ANSWER-TEXT" },
] as const;

describe("a run carries the earlier turns of its conversation (AC-CHAT-5)", () => {
  it.each(PROVIDERS.map((p) => [p.name, p] as const))("%s: the request holds the first turn's user and assistant messages before the new question", async (_name, p) => {
    const inner = countingFetch({ [p.origin]: () => p.chat() });
    const run = new PiAgentRuntime(p.config, { fetch: inner.fetch, sleep: async () => {} }).run({ systemPrompt: "be brief", history: [...history], prompt: "SECOND-QUESTION-TEXT", tools: [] });
    await collect(run.events);
    expect(await run.result).toMatchObject({ status: "completed", text: "Hello there." });
    expect(inner.requests).toHaveLength(1);
    const wire = JSON.stringify(inner.requests[0]!.body);
    const at = (text: string) => wire.indexOf(text);
    expect(at("FIRST-QUESTION-TEXT")).toBeGreaterThan(-1);
    expect(at("FIRST-ANSWER-TEXT")).toBeGreaterThan(at("FIRST-QUESTION-TEXT"));
    expect(at("SECOND-QUESTION-TEXT")).toBeGreaterThan(at("FIRST-ANSWER-TEXT"));
    expect(wire).toContain("be brief");
  });

  it("a run without history sends exactly the prompt (no leftover state)", async () => {
    const { fetch, requests } = scriptedFetch([streamResponse([sse.role(), sse.text("x"), sse.finish("stop"), sse.done()])]);
    const run = new PiAgentRuntime({ provider: "ollama", model: "m" }, { fetch }).run({ prompt: "ONLY", tools: [] });
    await collect(run.events);
    expect(requests[0]!.body.messages.filter((m: any) => m.role === "user" || m.role === "assistant")).toHaveLength(1);
  });

  it("under a tight context budget the newest question stays whole while the older turns and a large tool result give way", async () => {
    const config: ModelConfig = { provider: "ollama", baseUrl: "http://localhost:11434/v1", model: "m", contextBudget: 1_200, capabilities: { maxOutputTokens: 100 } };
    const lookup: ToolDefinition = { name: "lookup", description: "look", inputSchema: { type: "object", properties: {}, additionalProperties: false }, execute: async () => ({ text: "R".repeat(40_000) }) };
    const { fetch, requests } = scriptedFetch([
      streamResponse([sse.role(), sse.toolCallStart("call_1", "lookup", "{}"), sse.finish("tool_calls"), sse.done()]),
      streamResponse([sse.role(), sse.text("done"), sse.finish("stop"), sse.done()]),
    ]);
    const long = [...history, { role: "user", text: "MIDDLE-QUESTION" }, { role: "assistant", text: "A".repeat(4_000) }] as const;
    const run = new PiAgentRuntime(config, { fetch }).run({ history: [...long], prompt: "NEWEST-QUESTION-KEPT-WHOLE", tools: [lookup] });
    await collect(run.events);
    expect(await run.result).toMatchObject({ status: "completed", truncated: true });
    const second = JSON.stringify(requests[1]!.body.messages);
    expect(second).toContain("NEWEST-QUESTION-KEPT-WHOLE");
    expect(second).not.toContain("A".repeat(4_000)); // the old long answer went first,
    expect(second).not.toContain("MIDDLE-QUESTION"); // with its question,
    expect(second).not.toContain("FIRST-QUESTION-TEXT"); // and the older turn behind it (the first question is not pinned in a conversation)
    expect(second).toContain("tool_call_id"); // the tool exchange is still there
  });
});

describe("a failed run carries its structured failure", () => {
  const failing = (p: (typeof PROVIDERS)[number], status: number) => {
    const inner = countingFetch({ [p.origin]: () => p.error(status) });
    return new PiAgentRuntime({ ...p.config, maxRetries: 0 }, { fetch: inner.fetch, sleep: async () => {} }).run({ prompt: "x", tools: [] });
  };

  it.each(PROVIDERS.map((p) => [p.name, p] as const))("%s 401: the result and the error event name the provider, the kind and the status", async (_name, p) => {
    const run = failing(p, 401);
    const events = await collect(run.events);
    const result = await run.result;
    expect(result.status).toBe("error");
    expect(result.failure).toMatchObject({ kind: "unauthorized", provider: p.config.provider, status: 401 });
    expect(result.failure!.detail).not.toBe("");
    const last = events.at(-1) as Extract<AgentEvent, { type: "error" }>;
    expect(last.type).toBe("error");
    expect(last.failure).toEqual(result.failure);
  });

  it("an Ollama 403 carries the OLLAMA_ORIGINS hint", async () => {
    const run = failing(PROVIDERS[0]!, 403);
    await collect(run.events);
    expect((await run.result).failure).toMatchObject({ kind: "forbidden", provider: "ollama", status: 403, hint: OLLAMA_ORIGINS_HINT });
  });

  it("no answer at all is `network` (with the Ollama hint)", async () => {
    const fetch = (async () => {
      throw new TypeError("NetworkError when attempting to fetch resource.");
    }) as unknown as typeof globalThis.fetch;
    const run = new PiAgentRuntime({ provider: "ollama", model: "m", maxRetries: 0 }, { fetch, sleep: async () => {} }).run({ prompt: "x", tools: [] });
    await collect(run.events);
    expect((await run.result).failure).toMatchObject({ kind: "network", provider: "ollama", hint: OLLAMA_ORIGINS_HINT });
  });

  it("a redirect is `redirect_blocked`", async () => {
    const inner = countingFetch({ "http://localhost:11434": () => new Response(null, { status: 307, headers: { location: "https://elsewhere.example/v1/chat/completions" } }) });
    const run = new PiAgentRuntime({ provider: "ollama", model: "m" }, { fetch: inner.fetch }).run({ prompt: "x", tools: [] });
    await collect(run.events);
    expect((await run.result).failure).toMatchObject({ kind: "redirect_blocked", provider: "ollama" });
  });

  it("a transcript that cannot be fitted ends the run as `context_exceeded`, not as a generic provider error", async () => {
    const config: ModelConfig = { provider: "ollama", baseUrl: "http://localhost:11434/v1", model: "m", contextBudget: 700, capabilities: { maxOutputTokens: 100 } };
    const lookup: ToolDefinition = { name: "lookup", description: "look", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] }, execute: async () => ({ text: "x" }) };
    const { fetch } = scriptedFetch([streamResponse([sse.role(), sse.toolCallStart("call_1", "lookup", JSON.stringify({ query: "q".repeat(3_000) })), sse.finish("tool_calls"), sse.done()])]);
    const run = new PiAgentRuntime(config, { fetch }).run({ prompt: "find my mail", tools: [lookup] });
    await collect(run.events);
    const result = await run.result;
    expect(result.status).toBe("error");
    expect(result.failure).toMatchObject({ kind: "context_exceeded", provider: "ollama" });
    expect(result.errorMessage).toMatch(/context budget/);
  });

  it("a model without tool calling refuses before anything is sent (unsupported_capability)", () => {
    const { fetch, requests } = scriptedFetch([]);
    const config: ModelConfig = { provider: "ollama", model: "m", capabilities: { toolCalling: false } };
    const tool: ToolDefinition = { name: "lookup", description: "look", inputSchema: { type: "object", properties: {} }, execute: async () => ({ text: "x" }) };
    expect(() => new PiAgentRuntime(config, { fetch }).run({ prompt: "x", tools: [tool] })).toThrowError(expect.objectContaining({ kind: "unsupported_capability", provider: "ollama" }));
    expect(requests).toEqual([]);
  });
});
