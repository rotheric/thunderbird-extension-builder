import type { AssistantMessage, SimpleStreamOptions } from "@earendil-works/pi-ai";
import {
  ModelError,
  type EmbedRequest,
  type EmbedResponse,
  type Logger,
  type ModelCapabilities,
  type ModelClient,
  type ModelConfig,
  type ModelEvent,
  type ModelRequest,
  type ModelResponse,
  type ModelToolCall,
} from "../../domain";
import {
  abortedFailure,
  createRetryingFetch,
  embedOverHttp,
  estimateTokens,
  failureFromTrace,
  fitToBudget,
  resolveCapabilities,
  unsupported,
  type FailureContext,
  type FetchFn,
  type RequestTrace,
} from "../models";
import { bindModel } from "./models";
import { adjustPayload, structuredStrategy } from "./payload";

export type { FetchFn };

export interface PiClientOptions {
  /**
   * The `fetch` every request goes through, REQUIRED (invariant E1): there is no default to `globalThis.fetch`, so a client is never
   * built over an unguarded transport. The composition root passes `permittedModelFetch(...)`; tests pass a recorded double.
   */
  fetch: FetchFn;
  /** Backoff wait between 429 retries; tests inject one that never sleeps. */
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
  /** Structured fields only; credentials are never passed. */
  logger?: Logger;
}

/** `ModelClient` over pi-ai. One instance serves one configured provider and contacts no other (AC-MODEL-3). */
export class PiModelClient implements ModelClient {
  readonly #config: ModelConfig;
  readonly #capabilities: ModelCapabilities;
  #bound: ReturnType<typeof bindModel> | undefined;
  readonly #options: PiClientOptions;
  readonly #ctx: FailureContext;

  constructor(config: ModelConfig, options: PiClientOptions) {
    this.#config = config;
    this.#options = options;
    this.#capabilities = resolveCapabilities(config);
    this.#ctx = { provider: config.provider, secrets: [config.apiKey] };
  }

  /** Pi's model for chat, bound on first use: an embedding-only configuration names a model Pi's chat catalog does not list. */
  #binding(): ReturnType<typeof bindModel> {
    if (this.#bound) return this.#bound;
    try {
      this.#bound = bindModel(this.#config, this.#capabilities);
      return this.#bound;
    } catch (error) {
      throw new ModelError({ kind: "invalid_request", provider: this.#config.provider, message: error instanceof Error ? error.message : String(error), cause: error });
    }
  }

  capabilities(): ModelCapabilities {
    return { ...this.#capabilities };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelEvent> {
    const caps = this.#capabilities;
    const ctx = this.#ctx;
    // Capability and shape checks come first: nothing is sent for a request the model cannot serve.
    const wantsTools = (request.tools?.length ?? 0) > 0;
    if (wantsTools && request.responseSchema) throw new ModelError({ kind: "invalid_request", provider: ctx.provider, message: "tools and responseSchema cannot be combined in one request" });
    if (wantsTools && !caps.toolCalling) throw unsupported(ctx, "native tool calling", this.#config.model);
    if (request.responseSchema && !caps.structuredOutput) throw unsupported(ctx, "native structured output", this.#config.model);
    if (request.signal?.aborted) throw abortedFailure(ctx);
    const { models, model, apiKey } = this.#binding();

    const structured = request.responseSchema ? structuredStrategy(model, request.responseSchema) : undefined;
    if (request.responseSchema && !structured) throw unsupported(ctx, `native structured output over ${model.api}`, this.#config.model);

    const piTools = request.tools?.map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema }));
    // The tool definitions and the response schema travel with every request: their serialized size is reserved first.
    const definitionTokens = (piTools ? estimateTokens(JSON.stringify(piTools)) : 0) + (structured ? estimateTokens(JSON.stringify(structured.sent)) : 0);
    const fit = fitToBudget({ ...(request.systemPrompt === undefined ? {} : { systemPrompt: request.systemPrompt }), messages: request.messages }, caps.contextBudget, caps.maxOutputTokens, definitionTokens);
    if ("tooLarge" in fit) throw new ModelError({ kind: "context_exceeded", provider: ctx.provider, message: `the instructions, tool definitions, response schema and pinned input alone exceed the ${caps.contextBudget}-token context budget` });
    if (fit.truncated) this.#options.logger?.warn("model input truncated to the context budget", { provider: ctx.provider, model: this.#config.model, contextBudget: caps.contextBudget });

    const trace: RequestTrace = {};
    const fetchFn = createRetryingFetch({
      fetch: request.onSent ? reportingSends(this.#options.fetch, request.onSent) : this.#options.fetch,
      provider: ctx.provider,
      ...(this.#config.maxRetries === undefined ? {} : { maxRetries: this.#config.maxRetries }),
      trace,
      ...(this.#options.sleep ? { sleep: this.#options.sleep } : {}),
      ...(this.#options.logger ? { logger: this.#options.logger } : {}),
    });

    const options: SimpleStreamOptions = {
      apiKey,
      fetch: fetchFn,
      maxTokens: caps.maxOutputTokens,
      ...(request.signal ? { signal: request.signal } : {}),
      onPayload: (payload: unknown) => adjustPayload(model, payload, structured),
    };
    const events = models.streamSimple(
      model,
      {
        ...(fit.systemPrompt === undefined ? {} : { systemPrompt: fit.systemPrompt }),
        messages: fit.messages.map((m) =>
          m.role === "user"
            ? { role: "user" as const, content: m.text, timestamp: Date.now() }
            : { role: "assistant" as const, content: [{ type: "text" as const, text: m.text }], api: model.api, provider: model.provider, model: model.id, usage: ZERO_USAGE, stopReason: "stop" as const, timestamp: Date.now() },
        ),
        ...(piTools ? { tools: piTools } : {}),
      },
      options,
    );

    for await (const event of events) {
      if (event.type === "text_delta") yield { type: "delta", text: event.delta };
      else if (event.type === "toolcall_end") yield { type: "tool_call", call: toToolCall(event.toolCall) };
      else if (event.type === "done") {
        yield { type: "done", ...this.#response(event.reason, event.message, fit.truncated) };
        return;
      } else if (event.type === "error") {
        throw failureFromTrace(ctx, trace, event.error.errorMessage ?? event.error.stopReason, event.reason === "aborted" || request.signal?.aborted === true);
      }
    }
    throw failureFromTrace(ctx, trace, "the stream ended without a final message", request.signal?.aborted === true);
  }

  #response(reason: "stop" | "length" | "toolUse" | "deferred", message: AssistantMessage, truncated: boolean): ModelResponse {
    const calls = message.content.filter((c) => c.type === "toolCall").map(toToolCall);
    const text = textOf(message.content);
    const usage = message.usage ? { inputTokens: message.usage.input, outputTokens: message.usage.output } : undefined;
    return { text, toolCalls: calls, stopReason: reason === "toolUse" ? "tool_calls" : reason === "length" ? "length" : "stop", truncated, ...(usage ? { usage } : {}) };
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    for await (const event of this.stream(request)) {
      if (event.type === "done") {
        const { type: _type, ...response } = event;
        return response;
      }
    }
    throw new ModelError({ kind: "provider_error", provider: this.#ctx.provider, message: "the stream ended without a final message" });
  }

  embed(request: EmbedRequest): Promise<EmbedResponse> {
    return embedOverHttp(
      { config: this.#config, capabilities: this.#capabilities, fetch: this.#options.fetch, ...(this.#options.sleep ? { sleep: this.#options.sleep } : {}), ...(this.#options.logger ? { logger: this.#options.logger } : {}) },
      request,
    );
  }
}

function toToolCall(call: { id: string; name: string; arguments: Record<string, unknown>; argumentsError?: string }): ModelToolCall {
  return { id: call.id, name: call.name, args: call.arguments, ...(call.argumentsError === undefined ? {} : { argumentsError: call.argumentsError }) };
}

const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

export function textOf(content: readonly { type: string; text?: string }[]): string {
  return content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
}

/** `fetch` that reports each attempt that may have reached the endpoint: every outcome but the host transport's typed refusal before the send. */
function reportingSends(fetchFn: FetchFn, onSent: () => void): FetchFn {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      const response = await fetchFn(input, init);
      onSent();
      return response;
    } catch (error) {
      if (!(error instanceof ModelError)) onSent();
      throw error;
    }
  }) as FetchFn;
}
