import { describe, expect, it } from "vitest";
import { PiAgentRuntime } from "../../../src/adapters/pi";
import { ModelError, type AgentEvent, type ModelConfig, type ToolDefinition } from "../../../src/domain";
import { countingFetch } from "../models/fetch-double";
import { PROVIDERS } from "../models/providers";
import { scriptedFetch, sse, streamResponse } from "./recorded";

describe("Request shaping", () => {
  // Gate remediation for the agent runtime: the shared payload rules, the capability refusal, the per-turn context budget.

  async function drain(events: AsyncIterable<AgentEvent>): Promise<void> {
    for await (const _ of events) void _;
  }
  const lookup: ToolDefinition = { name: "lookup", description: "Look a thing up", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] }, execute: async () => ({ text: "x".repeat(1200) }) };

  describe("the agent's provider request goes through the same payload rules as the client", () => {
    it.each(["claude-fable-5", "claude-fable-5-2"])("Anthropic %s: the agent body has no server-side `fallbacks`", async (model) => {
      const p = PROVIDERS[3]!;
      const f = countingFetch({ [p.origin]: () => p.chat() });
      const run = new PiAgentRuntime({ ...p.config, model }, { fetch: f.fetch }).run({ systemPrompt: "s", prompt: "hi", tools: [] });
      await drain(run.events);
      expect((await run.result).status).toBe("completed");
      expect(f.requests).toHaveLength(1);
      expect(f.requests[0]!.body.fallbacks).toBeUndefined();
    });
  });

  describe("a tool-bearing run on a model without tool calling", () => {
    it("is refused with unsupported_capability before any fetch", () => {
      const f = countingFetch({});
      const runtime = new PiAgentRuntime({ provider: "ollama", baseUrl: "http://localhost:11434/v1", model: "m", capabilities: { toolCalling: false } }, { fetch: f.fetch });
      let error: unknown;
      try {
        runtime.run({ prompt: "hi", tools: [lookup] });
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(ModelError);
      expect((error as ModelError).kind).toBe("unsupported_capability");
      expect(f.requests).toEqual([]);
    });

    it("a tool-free run on the same model is served", async () => {
      const { fetch, requests } = scriptedFetch([streamResponse([sse.role(), sse.text("ok"), sse.finish("stop"), sse.usage(), sse.done()])]);
      const run = new PiAgentRuntime({ provider: "ollama", baseUrl: "http://localhost:11434/v1", model: "m", capabilities: { toolCalling: false } }, { fetch }).run({ prompt: "hi", tools: [] });
      await drain(run.events);
      expect(await run.result).toMatchObject({ status: "completed", text: "ok" });
      expect(requests).toHaveLength(1);
    });
  });

  describe("the context budget is enforced on every agent turn", () => {
    const config: ModelConfig = { provider: "ollama", baseUrl: "http://localhost:11434/v1", model: "m", contextBudget: 700, capabilities: { maxOutputTokens: 100 } };
    const toolTurn = (n: number) => streamResponse([sse.role(), sse.toolCallStart(`call_${n}`, "lookup", '{"query":"q"}'), sse.finish("tool_calls"), sse.usage(), sse.done()]);
    const finalTurn = () => streamResponse([sse.role(), sse.text("done"), sse.finish("stop"), sse.usage(), sse.done()]);
    const approxTokens = (body: unknown) => Math.ceil(JSON.stringify((body as { messages: unknown }).messages).length / 3.5);

    it("drops older turns whole (a tool call never loses its result), keeps the task, and reports the truncation", async () => {
      const { fetch, requests } = scriptedFetch([toolTurn(1), toolTurn(2), toolTurn(3), toolTurn(4), finalTurn()]);
      const run = new PiAgentRuntime(config, { fetch }).run({ systemPrompt: "be brief", prompt: "find my mail", tools: [lookup] });
      await drain(run.events);
      const result = await run.result;
      expect(result).toMatchObject({ status: "completed", text: "done", truncated: true });
      const last = requests.at(-1)!.body.messages as { role: string; content?: unknown; tool_calls?: { id: string }[]; tool_call_id?: string }[];
      expect(JSON.stringify(last)).toContain("find my mail");
      // every tool message answers a tool call that is still in the request, and the other way round
      const calls = last.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? []);
      const answers = last.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
      expect([...calls].sort()).toEqual([...answers].sort());
      expect(calls.length).toBeLessThan(4);
      expect(calls.length).toBeGreaterThan(0);
      // no request outgrows the budget (less the reserved output)
      for (const r of requests) expect(approxTokens(r.body)).toBeLessThanOrEqual(600);
    });

    it("a run that fits is not marked truncated", async () => {
      const { fetch } = scriptedFetch([finalTurn()]);
      const run = new PiAgentRuntime(config, { fetch }).run({ prompt: "hi", tools: [] });
      await drain(run.events);
      expect((await run.result).truncated).toBeUndefined();
    });

    it("fails with context_exceeded, before any fetch, when the instructions alone exceed the budget", () => {
      const f = countingFetch({});
      let error: unknown;
      try {
        new PiAgentRuntime(config, { fetch: f.fetch }).run({ systemPrompt: "x".repeat(5000), prompt: "hi", tools: [] });
      } catch (e) {
        error = e;
      }
      expect((error as ModelError).kind).toBe("context_exceeded");
      expect(f.requests).toEqual([]);
    });
  });
});

describe("Transcript limits", () => {
  // Gate remediation, round 2: the agent's transcript is never dispatched oversized.

  async function drain(events: AsyncIterable<AgentEvent>): Promise<void> {
    for await (const _ of events) void _;
  }
  const lookup: ToolDefinition = { name: "lookup", description: "Look a thing up", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] }, execute: async () => ({ text: "x".repeat(1200) }) };
  const toolTurn = (n: number, query = "q") => streamResponse([sse.role(), sse.toolCallStart(`call_${n}`, "lookup", JSON.stringify({ query })), sse.finish("tool_calls"), sse.usage(), sse.done()]);
  const finalTurn = () => streamResponse([sse.role(), sse.text("done"), sse.finish("stop"), sse.usage(), sse.done()]);

  describe("agent transcript budget", () => {
    it("oversized tool-call arguments cannot be cut: the run fails (context_exceeded) and nothing oversized is dispatched", async () => {
      const config: ModelConfig = { provider: "ollama", baseUrl: "http://localhost:11434/v1", model: "m", contextBudget: 700, capabilities: { maxOutputTokens: 100 } };
      const { fetch, requests } = scriptedFetch([toolTurn(1, "q".repeat(3_000)), finalTurn()]);
      const run = new PiAgentRuntime(config, { fetch }).run({ prompt: "find my mail", tools: [lookup] });
      await drain(run.events);
      const result = await run.result;
      expect(result.status).toBe("error");
      expect(result.errorMessage).toMatch(/context budget/);
      expect(requests).toHaveLength(1); // only the first, small request was sent
    });
  });
});
