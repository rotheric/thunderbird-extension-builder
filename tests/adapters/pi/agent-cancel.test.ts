// S3 carry-over (P1): cancel must settle `run.result` and end the event stream with `cancelled` even when a tool ignores its
// abort signal, and a straggler's late result or rejection must change nothing.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PiAgentRuntime } from "../../../src/adapters/pi";
import { createJsonSchemaValidator } from "../../../src/adapters/pi";
import { DefaultExecutionPolicy, ModuleHost, PROVIDER_WIRE_CONSTRAINTS, ToolRegistryImpl } from "../../../src/application";
import type { AgentEvent, ModelConfig, ToolDefinition, ToolResult } from "../../../src/domain";
import { ScriptedConfirmation, hostDeps, refs } from "../../doubles/ports";
import { scriptedFetch, sse, streamResponse } from "./recorded";

const config: ModelConfig = { provider: "ollama", baseUrl: "http://localhost:11434/v1", model: "recorded-model" };
const schema = { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", minimum: 1 } }, required: ["query"], additionalProperties: false };
const toolTurn = () => streamResponse([sse.role(), sse.text("Let me check."), sse.toolCallStart("call_1", "lookup", '{"query":"inbox",'), sse.toolCallArgs('"limit":"3"}'), sse.finish("tool_calls"), sse.usage(), sse.done()]);
const finalTurn = () => streamResponse([sse.role(), sse.text("Done."), sse.finish("stop"), sse.usage(), sse.done()]);

const HUNG = Symbol("hung");
const within = <T>(promise: Promise<T>, ms = 1500): Promise<T | typeof HUNG> => Promise.race([promise, new Promise<typeof HUNG>((r) => setTimeout(() => r(HUNG), ms))]);
async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

let unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
beforeEach(() => {
  unhandled = [];
  process.on("unhandledRejection", onUnhandled);
});
afterEach(() => {
  process.off("unhandledRejection", onUnhandled);
});

describe("cancel with a tool that ignores its abort signal (S3 carry-over, P1)", () => {
  it("settles run.result as cancelled and ends the stream with `cancelled`, without waiting for the tool; the late result is dropped", async () => {
    let started!: () => void;
    const toolStarted = new Promise<void>((r) => (started = r));
    let finishTool!: (result: ToolResult) => void;
    const tool: ToolDefinition = {
      name: "lookup",
      description: "d",
      inputSchema: schema,
      // Never looks at `context.signal`, and does not return until the test says so.
      execute: () => {
        started();
        return new Promise<ToolResult>((resolve) => (finishTool = resolve));
      },
    };
    const { fetch, requests } = scriptedFetch([toolTurn(), finalTurn()]);
    const run = new PiAgentRuntime(config, { fetch }).run({ prompt: "x", tools: [tool] });
    await toolStarted;
    run.cancel();

    const events = await within(collect(run.events));
    expect(events).not.toBe(HUNG);
    expect((events as AgentEvent[]).at(-1)).toEqual({ type: "cancelled" });
    expect((events as AgentEvent[]).filter((e) => e.type === "tool_end")).toEqual([]);
    expect(await within(run.result)).toMatchObject({ status: "cancelled" });

    // The straggler finishes afterwards: nothing changes, and the model is not asked again.
    finishTool({ text: "late result" });
    await new Promise((r) => setTimeout(r, 50));
    expect(await run.result).toMatchObject({ status: "cancelled" });
    expect(requests).toHaveLength(1);
    expect(unhandled).toEqual([]);
  });

  it("a tool that rejects after the cancel is not an unhandled rejection and changes nothing", async () => {
    let started!: () => void;
    const toolStarted = new Promise<void>((r) => (started = r));
    let failTool!: (error: Error) => void;
    const tool: ToolDefinition = {
      name: "lookup",
      description: "d",
      inputSchema: schema,
      execute: () => {
        started();
        return new Promise<ToolResult>((_, reject) => (failTool = reject));
      },
    };
    const { fetch } = scriptedFetch([toolTurn(), finalTurn()]);
    const run = new PiAgentRuntime(config, { fetch }).run({ prompt: "x", tools: [tool] });
    await toolStarted;
    run.cancel();
    expect(await within(run.result)).toMatchObject({ status: "cancelled" });
    failTool(new Error("late failure"));
    await new Promise((r) => setTimeout(r, 50));
    expect(await run.result).toMatchObject({ status: "cancelled" });
    expect(unhandled).toEqual([]);
  });

  it("a tool awaiting a confirmation nobody answers (the real GuardedActions, a handler that does not pass its signal) does not keep a cancelled run alive", async () => {
    const registry = new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS });
    const policy = new DefaultExecutionPolicy();
    const unanswered = new ScriptedConfirmation(() => new Promise<boolean>(() => { asked(); }));
    const deps = hostDeps(policy, unanswered);
    const host = new ModuleHost({ registry, workflows: policy, guarded: deps.guarded, scheduler: deps.scheduler });
    let asked!: () => void;
    const prompted = new Promise<void>((r) => (asked = r));
    host.register({
      id: "t",
      tools: [
        {
          name: "lookup",
          description: "tags a message after asking",
          inputSchema: schema,
          // `work` is not an extension-owned key: the policy confirms it, and the answer never comes. The signal is not passed on.
          handler: async (_args, ctx) => {
            const pending = (ctx.actions as ReturnType<typeof deps.guarded.interactive>).mail.addTag(refs(1), "work");
            await pending;
            return { text: "tagged" };
          },
        },
      ],
    });
    const { fetch } = scriptedFetch([toolTurn(), finalTurn()]);
    const run = new PiAgentRuntime(config, { fetch }).run({ prompt: "tag it", tools: registry.toAgentTools("ollama", deps.guarded.interactive()) });
    expect(await within(prompted)).not.toBe(HUNG);
    expect(unanswered.requests).toHaveLength(1);
    run.cancel();
    const events = await within(collect(run.events));
    expect(events).not.toBe(HUNG);
    expect((events as AgentEvent[]).at(-1)).toEqual({ type: "cancelled" });
    expect(await within(run.result)).toMatchObject({ status: "cancelled" });
    expect(deps.mail.calls).toEqual([]); // the approval never came: the raw port was never reached
    expect(unhandled).toEqual([]);
  });

  it("a provider call that never returns does not keep a cancelled run alive either", async () => {
    const { fetch } = scriptedFetch([() => new Promise<Response>(() => {}) as unknown as Response]);
    const run = new PiAgentRuntime(config, { fetch: ((input, init) => (fetch as (a: unknown, b: unknown) => Promise<Response>)(input, init)) as typeof globalThis.fetch }).run({ prompt: "x", tools: [] });
    await new Promise((r) => setTimeout(r, 20));
    run.cancel();
    expect(await within(run.result)).toMatchObject({ status: "cancelled" });
    expect((await within(collect(run.events))) as AgentEvent[]).toEqual([{ type: "cancelled" }]);
  });
});
