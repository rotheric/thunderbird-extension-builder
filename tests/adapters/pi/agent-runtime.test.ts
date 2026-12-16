import { describe, expect, it } from "vitest";
import { PiAgentRuntime, PiModelClient } from "../../../src/adapters/pi";
import type { AgentEvent, ModelConfig, ToolDefinition } from "../../../src/domain";
import { scriptedFetch, sse, streamResponse } from "./recorded";

const config: ModelConfig = { provider: "ollama", baseUrl: "http://localhost:11434/v1", model: "recorded-model" };

const lookupSchema = {
  type: "object",
  properties: { query: { type: "string" }, limit: { type: "integer", minimum: 1 } },
  required: ["query"],
  additionalProperties: false,
};

function lookupTool(calls: unknown[]): ToolDefinition {
  return {
    name: "lookup",
    description: "Look a thing up",
    inputSchema: lookupSchema,
    execute: async (args) => {
      calls.push(args);
      return { text: `found:${String(args.query)}` };
    },
  };
}

const toolTurn = () =>
  streamResponse([
    sse.role(),
    sse.text("Let me "),
    sse.text("check."),
    sse.toolCallStart("call_1", "lookup", '{"query":"inbox",'),
    sse.toolCallArgs('"limit":"3"}'),
    sse.finish("tool_calls"),
    sse.usage(),
    sse.done(),
  ]);
const finalTurn = () => streamResponse([sse.role(), sse.text("Two "), sse.text("results."), sse.finish("stop"), sse.usage(), sse.done()]);

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

describe("AC-FEAS-3: candidate AgentRuntime (Pi) over a recorded stream", () => {
  it("observes deltas, the validated tool call, the fed-back result and the final answer in order", async () => {
    const calls: unknown[] = [];
    const { fetch, requests } = scriptedFetch([toolTurn(), finalTurn()]);
    const run = new PiAgentRuntime(config, { fetch }).run({ systemPrompt: "be brief", prompt: "find my mail", tools: [lookupTool(calls)] });
    const events = await collect(run.events);

    expect(events.map((e) => e.type)).toEqual(["delta", "delta", "tool_start", "tool_end", "delta", "delta", "final"]);
    expect(events.filter((e) => e.type === "delta").map((e) => (e as { text: string }).text)).toEqual(["Let me ", "check.", "Two ", "results."]);
    // The tool ran once, with the arguments validated and coerced against the JSON Schema ("3" -> 3).
    expect(calls).toEqual([{ query: "inbox", limit: 3 }]);
    // tool_start reports the call as the model sent it; the gate and execute() see validated ones.
    expect(events[2]).toEqual({ type: "tool_start", toolCallId: "call_1", name: "lookup", args: { query: "inbox", limit: "3" } });
    expect(events[3]).toEqual({ type: "tool_end", toolCallId: "call_1", name: "lookup", text: "found:inbox", isError: false });
    // The tool result is in the body of the next request.
    expect(requests).toHaveLength(2);
    const second = JSON.stringify(requests[1]!.body.messages);
    expect(second).toContain("found:inbox");
    expect(requests[1]!.body.messages.some((m: any) => m.role === "tool")).toBe(true);
    // The first request carried the tool declaration and went to the configured Ollama endpoint.
    expect(requests[0]!.url).toBe("http://localhost:11434/v1/chat/completions");
    expect(requests[0]!.body.tools[0].function.name).toBe("lookup");
    expect(requests[0]!.body.stream).toBe(true);

    const result = await run.result;
    expect(result).toEqual({ status: "completed", text: "Two results." });
    expect(events.at(-1)).toEqual({ type: "final", text: "Two results." });
  });

  it("does not execute a tool whose arguments fail validation; the error goes back to the model", async () => {
    const calls: unknown[] = [];
    const badTurn = streamResponse([sse.role(), sse.toolCallStart("call_9", "lookup", '{"limit":0}'), sse.finish("tool_calls"), sse.done()]);
    const { fetch, requests } = scriptedFetch([badTurn, finalTurn()]);
    const run = new PiAgentRuntime(config, { fetch }).run({ prompt: "x", tools: [lookupTool(calls)] });
    const events = await collect(run.events);
    expect(calls).toEqual([]);
    const end = events.find((e) => e.type === "tool_end") as Extract<AgentEvent, { type: "tool_end" }>;
    expect(end.isError).toBe(true);
    expect(JSON.stringify(requests[1]!.body.messages)).toMatch(/query|limit|valid/i);
  });

  it("consults the gate before every tool call and reports a denial as an error result", async () => {
    const calls: unknown[] = [];
    const { fetch } = scriptedFetch([toolTurn(), finalTurn()]);
    const gated: string[] = [];
    const gatedArgs: unknown[] = [];
    const run = new PiAgentRuntime(config, { fetch }).run({
      prompt: "x",
      tools: [lookupTool(calls)],
      gate: async ({ name, args }) => {
        gated.push(name);
        gatedArgs.push(args);
        return { allow: false, reason: "denied by policy" };
      },
    });
    const events = await collect(run.events);
    expect(gated).toEqual(["lookup"]);
    expect(gatedArgs).toEqual([{ query: "inbox", limit: 3 }]); // the gate sees validated arguments
    expect(calls).toEqual([]);
    expect(events.find((e) => e.type === "tool_end")).toMatchObject({ isError: true, text: expect.stringContaining("denied by policy") });
  });

  it("cancel after the first delta ends the run as cancelled and delivers no further delta", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // The provider keeps talking after the cancel (a stream that ignores the abort), so the
    // adapter itself has to drop what arrives late.
    const slow = streamResponse([sse.role(), sse.text("first "), sse.text("second ")], { gate, afterGate: [sse.text("late "), sse.finish("stop"), sse.done()] });
    const { fetch } = scriptedFetch([slow]);
    const run = new PiAgentRuntime(config, { fetch }).run({ prompt: "x", tools: [] });

    const seen: AgentEvent[] = [];
    for await (const e of run.events) {
      seen.push(e);
      if (e.type === "delta" && seen.filter((s) => s.type === "delta").length === 1) {
        run.cancel();
        release();
      }
    }
    expect(seen.filter((e) => e.type === "delta")).toHaveLength(1);
    expect(seen.at(-1)).toEqual({ type: "cancelled" });
    expect((await run.result).status).toBe("cancelled");
    run.cancel(); // idempotent
  });

  it("tool events carry the model's call id: two parallel calls of one tool finish in reverse order and each end is paired with its own start", async () => {
    let release!: () => void;
    const secondDone = new Promise<void>((r) => (release = r));
    const tool: ToolDefinition = {
      name: "lookup",
      description: "Look a thing up",
      inputSchema: lookupSchema,
      execute: async (args) => {
        if (args.query === "first") {
          await secondDone; // the first call completes only after the second one has, and after its end has been published
          await new Promise((r) => setTimeout(r, 20));
        }
        else release();
        return { text: `found:${String(args.query)}` };
      },
    };
    const twoCalls = streamResponse([sse.role(), sse.toolCallAt(0, "call_A", "lookup", '{"query":"first"}'), sse.toolCallAt(1, "call_B", "lookup", '{"query":"second"}'), sse.finish("tool_calls"), sse.usage(), sse.done()]);
    const { fetch } = scriptedFetch([twoCalls, finalTurn()]);
    const events = await collect(new PiAgentRuntime(config, { fetch }).run({ prompt: "find", tools: [tool] }).events);
    const tools = events.filter((e): e is Extract<AgentEvent, { type: "tool_start" | "tool_end" }> => e.type === "tool_start" || e.type === "tool_end");
    expect(tools.map((e) => `${e.type}:${e.toolCallId}`)).toEqual(["tool_start:call_A", "tool_start:call_B", "tool_end:call_B", "tool_end:call_A"]);
    const ends = Object.fromEntries(tools.filter((e) => e.type === "tool_end").map((e) => [e.toolCallId, (e as Extract<AgentEvent, { type: "tool_end" }>).text]));
    expect(ends).toEqual({ call_A: "found:first", call_B: "found:second" });
  });

  it("tool arguments are published as copies: a consumer editing tool_start's args, or a gate editing its own, changes neither the transcript sent back to the model nor what is executed", async () => {
    const executed: unknown[] = [];
    let consumerDone!: () => void;
    const mutated = new Promise<void>((r) => (consumerDone = r));
    const tool: ToolDefinition = {
      name: "lookup",
      description: "Look a thing up",
      inputSchema: lookupSchema,
      execute: async (args) => {
        await mutated; // the consumer has edited the event before the tool runs and the next request is built
        executed.push(structuredClone(args));
        return { text: `found:${String(args.query)}` };
      },
    };
    const { fetch, requests } = scriptedFetch([toolTurn(), finalTurn()]);
    const run = new PiAgentRuntime(config, { fetch }).run({
      prompt: "find my mail",
      tools: [tool],
      gate: async ({ args }) => {
        args.query = "gate-edit";
        args.limit = 99;
        return { allow: true };
      },
    });
    const seen: AgentEvent[] = [];
    for await (const e of run.events) {
      seen.push(e);
      if (e.type === "tool_start") {
        e.args.query = "consumer-edit";
        delete e.args.limit;
        e.args.extra = { added: true };
        consumerDone();
      }
    }
    expect(executed).toEqual([{ query: "inbox", limit: 3 }]);
    const secondRequest = JSON.stringify(requests[1]!.body.messages);
    expect(secondRequest).toContain('\\"query\\":\\"inbox\\"');
    expect(secondRequest).not.toContain("consumer-edit");
    expect(secondRequest).not.toContain("extra");
    expect((await run.result).status).toBe("completed");
  });

  it("cancel() drops events that were queued but not yet consumed: only the terminal cancelled event remains", async () => {
    // Nobody iterates run.events until after the cancel, so the two deltas and the tool_start
    // are sitting in the queue when cancel() is called (the tool is held open at that point).
    let toolEntered!: () => void;
    const entered = new Promise<void>((r) => (toolEntered = r));
    let releaseTool!: () => void;
    const held = new Promise<void>((r) => (releaseTool = r));
    const tool: ToolDefinition = {
      name: "lookup",
      description: "Look a thing up",
      inputSchema: lookupSchema,
      execute: async () => {
        toolEntered();
        await held;
        return { text: "late result" };
      },
    };
    const { fetch } = scriptedFetch([toolTurn(), finalTurn()]);
    const run = new PiAgentRuntime(config, { fetch }).run({ prompt: "x", tools: [tool] });
    await entered; // delta, delta, tool_start are queued, unconsumed
    run.cancel();
    releaseTool();
    const events = await collect(run.events);
    expect(events).toEqual([{ type: "cancelled" }]);
    expect((await run.result).status).toBe("cancelled");
  });

  it("cancel aborts the in-flight request through the AbortSignal", async () => {
    let aborted = false;
    const { fetch } = scriptedFetch([
      (req) => {
        void req;
        return streamResponse([sse.role(), sse.text("one ")], { gate: new Promise<void>(() => {}) });
      },
    ]);
    const wrapped: typeof fetch = (input, init) => {
      init?.signal?.addEventListener("abort", () => (aborted = true));
      return fetch(input, init);
    };
    const run = new PiAgentRuntime(config, { fetch: wrapped }).run({ prompt: "x", tools: [] });
    for await (const e of run.events) {
      if (e.type === "delta") run.cancel();
    }
    expect((await run.result).status).toBe("cancelled");
    expect(aborted).toBe(true);
  });

  it("reports a provider HTTP error as status error", async () => {
    const { fetch } = scriptedFetch([new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404, headers: { "content-type": "application/json" } })]);
    const run = new PiAgentRuntime(config, { fetch }).run({ prompt: "x", tools: [] });
    const events = await collect(run.events);
    expect(events.at(-1)?.type).toBe("error");
    expect((await run.result).status).toBe("error");
  });
});

describe("candidate ModelClient (Pi)", () => {
  it("streams deltas then done, with an Ollama dummy key and no credentials leaking elsewhere", async () => {
    const { fetch, requests } = scriptedFetch([finalTurn()]);
    const client = new PiModelClient(config, { fetch });
    const out: string[] = [];
    for await (const e of client.stream({ systemPrompt: "s", messages: [{ role: "user", text: "hi" }] })) out.push(e.type === "delta" ? `d:${e.text}` : e.type === "done" ? `done:${e.text}` : e.type);
    expect(out).toEqual(["d:Two ", "d:results.", "done:Two results."]);
    expect(requests[0]!.headers.authorization).toBe("Bearer ollama");
    expect(requests[0]!.body.messages[0]).toEqual({ role: "system", content: "s" });
  });

  it("complete() returns the whole response and rejects with a ModelError on a failed request", async () => {
    const ok = scriptedFetch([finalTurn()]);
    expect((await new PiModelClient(config, { fetch: ok.fetch }).complete({ messages: [{ role: "user", text: "hi" }] })).text).toBe("Two results.");
    const bad = scriptedFetch([new Response("nope", { status: 500 })]);
    await expect(new PiModelClient(config, { fetch: bad.fetch }).complete({ messages: [{ role: "user", text: "hi" }] })).rejects.toThrow();
  });

  it("uses the configured openai-compatible endpoint and bearer key", async () => {
    const { fetch, requests } = scriptedFetch([finalTurn()]);
    const client = new PiModelClient({ provider: "openai-compatible", baseUrl: "http://127.0.0.1:9000/v1", model: "m", apiKey: "sk-test-SENTINEL" }, { fetch });
    await client.complete({ messages: [{ role: "user", text: "hi" }] });
    expect(requests[0]!.url).toBe("http://127.0.0.1:9000/v1/chat/completions");
    expect(requests[0]!.headers.authorization).toBe("Bearer sk-test-SENTINEL");
  });
});

describe("provider browser access (recorded requests, no network)", () => {
  const anthropicStream = () => {
    const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    return streamResponse([
      ev("message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } }),
      ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi " } }),
      ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "there." } }),
      ev("content_block_stop", { type: "content_block_stop", index: 0 }),
      ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }),
      ev("message_stop", { type: "message_stop" }),
    ]);
  };

  it("Anthropic: Pi sends anthropic-dangerous-direct-browser-access without being asked, and the key only in x-api-key", async () => {
    const { anthropicProvider } = await import("@earendil-works/pi-ai/providers/anthropic");
    const modelId = anthropicProvider().getModels()[0]!.id;
    const { fetch, requests } = scriptedFetch([anthropicStream()]);
    const client = new PiModelClient({ provider: "anthropic", model: modelId, apiKey: "sk-test-SENTINEL-anthropic" }, { fetch });
    const out: string[] = [];
    for await (const e of client.stream({ messages: [{ role: "user", text: "hi" }] })) out.push(e.type === "delta" ? e.text : e.type);
    expect(out).toEqual(["Hi ", "there.", "done"]);
    expect(requests[0]!.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
    expect(requests[0]!.headers["anthropic-dangerous-direct-browser-access"]).toBe("true");
    expect(requests[0]!.headers["x-api-key"]).toBe("sk-test-SENTINEL-anthropic");
    // The credential appears in exactly one header and nowhere in the body.
    expect(JSON.stringify(requests[0]!.body)).not.toContain("SENTINEL");
  });

  it("Ollama / openai-compatible: the request carries no Anthropic header and the key is a bearer token", async () => {
    const { fetch, requests } = scriptedFetch([finalTurn()]);
    await new PiModelClient(config, { fetch }).complete({ messages: [{ role: "user", text: "hi" }] });
    expect(requests[0]!.headers["anthropic-dangerous-direct-browser-access"]).toBeUndefined();
    expect(requests[0]!.headers.authorization).toBe("Bearer ollama");
  });
});

describe("configured baseUrl for openai and anthropic is honoured", () => {
  it("openai: the request goes to the configured endpoint, not api.openai.com", async () => {
    const { openaiProvider } = await import("@earendil-works/pi-ai/providers/openai");
    const modelId = openaiProvider().getModels()[0]!.id;
    // openai speaks the Responses API, so the chat-completions body is not a valid reply: only the
    // request URL matters here.
    const { fetch, requests } = scriptedFetch([finalTurn()]);
    const client = new PiModelClient({ provider: "openai", baseUrl: "http://127.0.0.1:9100/v1", model: modelId, apiKey: "sk-test-SENTINEL" }, { fetch });
    await client.complete({ messages: [{ role: "user", text: "hi" }] }).catch(() => undefined);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.startsWith("http://127.0.0.1:9100/v1")).toBe(true);
    expect(requests[0]!.url).not.toContain("api.openai.com");
  });

  it("anthropic: the request goes to the configured endpoint, not api.anthropic.com", async () => {
    const { anthropicProvider } = await import("@earendil-works/pi-ai/providers/anthropic");
    const modelId = anthropicProvider().getModels()[0]!.id;
    const { fetch, requests } = scriptedFetch([new Response("nope", { status: 500 })]);
    const client = new PiModelClient({ provider: "anthropic", baseUrl: "http://127.0.0.1:9200", model: modelId, apiKey: "sk-test-SENTINEL" }, { fetch });
    await client.complete({ messages: [{ role: "user", text: "hi" }] }).catch(() => undefined);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.startsWith("http://127.0.0.1:9200/")).toBe(true);
    expect(requests[0]!.url).not.toContain("api.anthropic.com");
  });

  it("without a baseUrl the catalog endpoint is kept", async () => {
    const { openaiProvider } = await import("@earendil-works/pi-ai/providers/openai");
    const modelId = openaiProvider().getModels()[0]!.id;
    const { fetch, requests } = scriptedFetch([finalTurn()]);
    await new PiModelClient({ provider: "openai", model: modelId, apiKey: "k" }, { fetch }).complete({ messages: [{ role: "user", text: "hi" }] }).catch(() => undefined);
    expect(requests[0]!.url).toContain("api.openai.com");
  });
});

describe("cancel() interrupts a pending gate and a finished producer", () => {
  it("a gate that never resolves does not keep a cancelled run alive; the gate sees the abort signal", async () => {
    const calls: unknown[] = [];
    const { fetch } = scriptedFetch([toolTurn(), finalTurn()]);
    let gateEntered!: () => void;
    const entered = new Promise<void>((r) => (gateEntered = r));
    let gateSignal: AbortSignal | undefined;
    const run = new PiAgentRuntime(config, { fetch }).run({
      prompt: "x",
      tools: [lookupTool(calls)],
      gate: (_call, context) => {
        gateSignal = context?.signal;
        gateEntered();
        return new Promise(() => {}); // never resolves
      },
    });
    await entered;
    run.cancel();
    const events = await Promise.race([collect(run.events), new Promise<"hung">((r) => setTimeout(() => r("hung"), 2000))]);
    expect(events).not.toBe("hung");
    expect((events as AgentEvent[]).at(-1)).toEqual({ type: "cancelled" });
    expect(await Promise.race([run.result, new Promise((r) => setTimeout(() => r("hung"), 2000))])).toMatchObject({ status: "cancelled" });
    expect(gateSignal?.aborted).toBe(true);
    expect(calls).toEqual([]); // the tool never ran
  });

  it("cancel() after the producer has settled drops the undelivered deltas and delivers cancelled", async () => {
    const { fetch } = scriptedFetch([finalTurn()]);
    const run = new PiAgentRuntime(config, { fetch }).run({ prompt: "x", tools: [] });
    expect((await run.result).status).toBe("completed"); // the producer is done; nothing has been consumed
    const iterator = run.events[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value).toEqual({ type: "delta", text: "Two " });
    run.cancel();
    const rest: AgentEvent[] = [];
    for (let n = await iterator.next(); !n.done; n = await iterator.next()) rest.push(n.value);
    expect(rest).toEqual([{ type: "cancelled" }]);
    run.cancel(); // idempotent
  });

  it("cancel() after everything was consumed is a no-op", async () => {
    const { fetch } = scriptedFetch([finalTurn()]);
    const run = new PiAgentRuntime(config, { fetch }).run({ prompt: "x", tools: [] });
    const events = await collect(run.events);
    run.cancel();
    expect(events.at(-1)).toEqual({ type: "final", text: "Two results." });
  });
});

describe("S7.1: an answer the model cut off at its output limit is reported as incomplete, never as a complete answer", () => {
  const cutOff = () => streamResponse([sse.role(), sse.text("The first half "), sse.text("of the"), sse.finish("length"), sse.usage(), sse.done()]);

  it("the final event and the result carry the partial text and the `length` marker", async () => {
    const { fetch } = scriptedFetch([cutOff()]);
    const run = new PiAgentRuntime(config, { fetch }).run({ prompt: "tell me everything", tools: [] });
    const events = await collect(run.events);
    expect(events.at(-1)).toEqual({ type: "final", text: "The first half of the", incomplete: "length" });
    expect(await run.result).toEqual({ status: "completed", text: "The first half of the", incomplete: "length" });
  });

  it("an answer that stopped on its own carries no marker", async () => {
    const { fetch } = scriptedFetch([finalTurn()]);
    const run = new PiAgentRuntime(config, { fetch }).run({ prompt: "q", tools: [] });
    const events = await collect(run.events);
    expect(events.at(-1)).toEqual({ type: "final", text: "Two results." });
    expect(await run.result).not.toHaveProperty("incomplete");
  });
});
