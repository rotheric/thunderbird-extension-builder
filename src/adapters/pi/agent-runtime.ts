import { Agent, type AgentEvent as PiAgentEvent, type AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Message, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { AsyncQueue } from "./async-queue";
import { ModelError, type AgentEvent, type AgentFailure, type AgentHistoryMessage, type AgentRun, AgentRunRequest, AgentRunResult, AgentRuntime, Logger, ModelConfig, ToolDefinition } from "../../domain";
import { createRetryingFetch, estimateTokens, failureFromTrace, resolveCapabilities, unsupported, type RequestTrace } from "../models";
import { fitTurn } from "./context-fit";
import { adjustPayload } from "./payload";
import { textOf, type FetchFn } from "./model-client";
import { bindModel } from "./models";

/**
 * `AgentRuntime` over pi-agent-core. Pi's `Agent` owns the loop (stream, validate tool
 * arguments, execute, feed the result back, stream again); this adapter maps its events onto the
 * port's, enforces the gate before each tool call and guarantees that nothing but the terminal
 * `cancelled` event is delivered after `cancel()`: events emitted afterwards are dropped, and so
 * are non-terminal events that were queued but not yet consumed when `cancel()` was called.
 *
 * Cancellation does not depend on anyone's cooperation: `result` and the terminal `cancelled` event are raced against the
 * cancel signal, so a tool whose `execute` ignores its abort signal (a tool awaiting a confirmation nobody answers) or a
 * provider call that never returns cannot keep a cancelled run alive. What such a straggler later returns or throws is
 * dropped.
 */
export class PiAgentRuntime implements AgentRuntime {
  readonly #config: ModelConfig;
  readonly #fetch: FetchFn;
  readonly #sleep: ((ms: number, signal?: AbortSignal | null) => Promise<void>) | undefined;
  readonly #logger: Logger | undefined;

  /** `fetch` is REQUIRED (invariant E1): no default to `globalThis.fetch`; the composition root passes the permission-guarded one. */
  constructor(config: ModelConfig, options: { fetch: FetchFn; sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>; logger?: Logger }) {
    this.#config = config;
    this.#fetch = options.fetch;
    this.#sleep = options.sleep;
    this.#logger = options.logger;
  }

  run(request: AgentRunRequest): AgentRun {
    const capabilities = resolveCapabilities(this.#config);
    const ctx = { provider: this.#config.provider, secrets: [this.#config.apiKey] };
    // Refused before anything is sent: a model without tool calling cannot serve a run that declares tools, and instructions
    // that alone fill the context budget leave no room for a conversation.
    if (request.tools.length > 0 && !capabilities.toolCalling) throw unsupported(ctx, "native tool calling", this.#config.model);
    const available = Math.max(1, capabilities.contextBudget - capabilities.maxOutputTokens);
    const toolTokens = estimateTokens(JSON.stringify(request.tools.map((t) => [t.name, t.description, t.inputSchema])));
    if (estimateTokens(request.systemPrompt ?? "") + toolTokens >= available) throw new ModelError({ kind: "context_exceeded", provider: this.#config.provider, message: `the instructions alone exceed the ${capabilities.contextBudget}-token context budget` });
    const { models, model, apiKey } = bindModel(this.#config, capabilities);
    let truncated = false;
    const trace: RequestTrace = {};
    const fetchFn = createRetryingFetch({
      fetch: this.#fetch,
      provider: this.#config.provider,
      ...(this.#config.maxRetries === undefined ? {} : { maxRetries: this.#config.maxRetries }),
      trace,
      ...(this.#sleep ? { sleep: this.#sleep } : {}),
      ...(this.#logger ? { logger: this.#logger } : {}),
    });
    const queue = new AsyncQueue<AgentEvent>();
    /** The `ModelError` the transcript fit threw, kept so the run reports THAT failure (context_exceeded), not a generic provider error built from its text. */
    let fitFailure: ModelError | undefined;
    let cancelled = false;
    let settled = false;
    let lastAssistant: AssistantMessage | undefined;
    // Aborts on cancel(): forwarded to the gate and raced against it, so a gate that never
    // resolves cannot keep a cancelled run alive.
    const cancelController = new AbortController();
    const cancelSignalled = new Promise<"cancelled">((resolve) => cancelController.signal.addEventListener("abort", () => resolve("cancelled"), { once: true }));
    /** Waits for `work`, or for the cancel, whichever comes first; a cancelled straggler's later result or rejection is swallowed. */
    const unlessCancelled = <T,>(work: Promise<T>): Promise<T | "cancelled"> => {
      work.catch(() => undefined);
      return Promise.race([work, cancelSignalled]);
    };

    const agent = new Agent({
      initialState: {
        systemPrompt: request.systemPrompt ?? "",
        model,
        tools: request.tools.map((t) => toAgentTool(t, cancelController.signal, unlessCancelled)),
        // Earlier turns of the conversation, before the prompt (the system prompt and tool declarations are put in front of them).
        ...(request.history && request.history.length > 0 ? { messages: historyMessages(request.history, model) } : {}),
      },
      // The transcript is fitted to the context budget before every model call (the agent loop keeps appending to it).
      transformContext: async (messages) => {
        // The system prompt is the transcript's first message, so only the tool definitions are subtracted here.
        const fit = fitTurn(messages as { role: string }[], available - toolTokens);
        if ("tooLarge" in fit) {
          fitFailure = new ModelError({ kind: "context_exceeded", provider: this.#config.provider, message: `the conversation cannot be fitted into the ${capabilities.contextBudget}-token context budget: what must stay (the user message being answered and the latest tool call) is too large` });
          throw fitFailure;
        }
        if (fit.truncated && !truncated) this.#logger?.warn("agent transcript truncated to the context budget", { provider: this.#config.provider, model: this.#config.model, contextBudget: capabilities.contextBudget });
        truncated ||= fit.truncated;
        return fit.messages as typeof messages;
      },
      streamFn: (m, context, options) => {
        const opts: SimpleStreamOptions = {
          ...options,
          apiKey,
          fetch: fetchFn,
          maxTokens: options?.maxTokens ?? capabilities.maxOutputTokens,
          // The same payload rules as the single-shot client (no server-side model `fallbacks`).
          onPayload: async (payload, pm) => adjustPayload(m, (await options?.onPayload?.(payload, pm)) ?? payload),
        };
        return models.streamSimple(m, context, opts);
      },
      beforeToolCall: async ({ toolCall, args }) => {
        if (cancelled) return { block: true, reason: "cancelled" };
        if (!request.gate) return undefined;
        // A copy: a gate that edits its arguments must not change what is executed (`args` is the object `execute` receives).
        const pending = request.gate({ name: toolCall.name, args: structuredClone(args ?? {}) as Record<string, unknown> }, { signal: cancelController.signal });
        pending.catch(() => undefined); // a gate that fails after losing the race must not surface as unhandled
        const verdict = await unlessCancelled(pending);
        if (verdict === "cancelled") return { block: true, reason: "cancelled" };
        return verdict.allow ? undefined : { block: true, reason: verdict.reason };
      },
    });

    const emit = (event: AgentEvent) => {
      if (settled) return;
      if (cancelled && event.type !== "cancelled") return; // nothing after a cancel but the terminal event
      queue.push(event);
    };

    agent.subscribe((event: PiAgentEvent) => {
      switch (event.type) {
        case "message_update":
          if (event.assistantMessageEvent.type === "text_delta") emit({ type: "delta", text: event.assistantMessageEvent.delta });
          break;
        case "message_end":
          if (event.message.role === "assistant") lastAssistant = event.message;
          break;
        case "tool_execution_start":
          // Published as a deep copy: `event.args` is the tool call held in Pi's transcript (it goes back to the model in
          // the next request), so a consumer that edits what it was handed must not alter the run.
          emit({ type: "tool_start", toolCallId: event.toolCallId, name: event.toolName, args: structuredClone(event.args ?? {}) as Record<string, unknown> });
          break;
        case "tool_execution_end":
          emit({ type: "tool_end", toolCallId: event.toolCallId, name: event.toolName, text: textOf(event.result?.content ?? []), isError: event.isError });
          break;
        default:
      }
    });

    const failed = (detail: string): AgentRunResult => {
      const error = fitFailure ?? failureFromTrace({ provider: this.#config.provider, secrets: [this.#config.apiKey] }, trace, detail, false);
      return { status: "error", text: "", errorMessage: error.message, failure: failureOf(error) };
    };
    const finish = (result: AgentRunResult): AgentRunResult => {
      if (!settled) {
        if (result.status === "cancelled") queue.push({ type: "cancelled" });
        else if (result.status === "error") queue.push({ type: "error", message: result.errorMessage ?? "error", ...(result.failure ? { failure: result.failure } : {}) });
        else queue.push({ type: "final", text: result.text, ...(result.incomplete ? { incomplete: result.incomplete } : {}) });
        settled = true;
        queue.close();
      }
      return result;
    };

    // The loop is raced against the cancel: if cancel() fires while Pi is stuck (a tool or a provider call that ignores
    // its signal), `result` settles as cancelled anyway and the stuck loop is left to finish or fail unobserved.
    const loop = (async () => {
      await agent.prompt(request.prompt);
      await agent.waitForIdle();
    })().then(
      () => ({ kind: "idle" }) as const,
      (error: unknown) => ({ kind: "threw", error }) as const,
    );
    const result = (async (): Promise<AgentRunResult> => {
      const outcome = await Promise.race([loop, cancelSignalled.then(() => ({ kind: "cancelled" }) as const)]);
      if (outcome.kind === "cancelled") return finish({ status: "cancelled", text: "" });
      if (outcome.kind === "threw") {
        const detail = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
        return finish(cancelled ? { status: "cancelled", text: "" } : failed(detail));
      }
      if (cancelled || lastAssistant?.stopReason === "aborted") return finish({ status: "cancelled", text: "" });
      if (!lastAssistant || lastAssistant.stopReason === "error") {
        const detail = lastAssistant?.errorMessage ?? "no assistant message";
        return finish(failed(detail));
      }
      // S7.1: an answer that stopped at the output limit is a cut-off answer: completed, but marked so no consumer takes it as whole.
      const incomplete = lastAssistant.stopReason === "length" ? { incomplete: "length" as const } : {};
      return finish({ status: "completed", text: textOf(lastAssistant.content), ...incomplete, ...(truncated ? { truncated: true } : {}) });
    })();

    return {
      events: queue,
      result,
      cancel: () => {
        if (cancelled) return;
        if (settled) {
          // The producer is done, but the consumer may not have read everything: the run was not
          // fully delivered, so drop what is undelivered (the final/error too) and end on `cancelled`.
          if (!queue.hasPending()) return;
          cancelled = true;
          queue.replacePending([{ type: "cancelled" }]);
          return;
        }
        cancelled = true;
        queue.drop((event) => !isTerminal(event));
        cancelController.abort();
        agent.abort();
      },
    };
  }
}

/** The structured form of a model failure, for the port's `error` event and `result.failure`. */
const failureOf = (error: ModelError): AgentFailure => ({
  kind: error.kind,
  provider: error.provider,
  ...(error.status === undefined ? {} : { status: error.status }),
  ...(error.hint === undefined ? {} : { hint: error.hint }),
  detail: error.detail,
});

const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/**
 * Earlier turns as Pi messages: text only. An assistant turn is stamped as produced by the model bound for this run (a
 * replayed turn carries no thinking block or signature, so no provider can reject it as foreign).
 */
function historyMessages(history: readonly AgentHistoryMessage[], model: Pick<Model<Api>, "api" | "provider" | "id">): Message[] {
  const timestamp = 0;
  return history.map((h): Message =>
    h.role === "user"
      ? { role: "user", content: h.text, timestamp }
      : { role: "assistant", content: [{ type: "text", text: h.text }], api: model.api, provider: model.provider, model: model.id, usage: ZERO_USAGE, stopReason: "stop", timestamp },
  );
}

const isTerminal = (event: AgentEvent) => event.type === "final" || event.type === "error" || event.type === "cancelled";

function toAgentTool(tool: ToolDefinition, cancelSignal: AbortSignal, unlessCancelled: <T>(work: Promise<T>) => Promise<T | "cancelled">): AgentTool<any> {
  return {
    name: tool.name,
    label: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
    execute: async (_id, params, signal) => {
      // The tool sees an abort from either source. Whether or not it honours it, the run does not wait for it once cancelled.
      const merged = signal ? AbortSignal.any([signal, cancelSignal]) : cancelSignal;
      const out = await unlessCancelled(Promise.resolve().then(() => tool.execute(params as Record<string, unknown>, { signal: merged })));
      if (out === "cancelled") return { content: [{ type: "text", text: "cancelled" }], details: undefined, isError: true };
      return { content: [{ type: "text", text: out.text }], details: undefined, isError: out.isError === true };
    },
  };
}
