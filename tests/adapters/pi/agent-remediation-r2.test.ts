// Gate remediation, round 2: the agent's transcript is never dispatched oversized.
import { describe, expect, it } from "vitest";
import { PiAgentRuntime } from "../../../src/adapters/pi";
import type { AgentEvent, ModelConfig, ToolDefinition } from "../../../src/domain";
import { scriptedFetch, sse, streamResponse } from "./recorded";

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
