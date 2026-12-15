// Recorded provider bodies for the four configurations (decision 19: canned SSE through a stubbed `fetch`), and what each
// provider's request looks like, so one table drives the AC-MODEL-1 assertions for all of them.
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import type { ModelConfig } from "../../../src/domain";
import { sse, streamResponse } from "../pi/recorded";

export const SECRET = {
  ollama: "ollama",
  compat: "sk-test-SENTINEL-compat-0001",
  openai: "sk-test-SENTINEL-openai-0002",
  anthropic: "sk-ant-test-SENTINEL-anthropic-0003",
} as const;

const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

/** The same two-delta reply, a tool call, and an error body, in each provider's wire format. */
export interface ProviderCase {
  name: "ollama" | "openai-compatible" | "openai" | "anthropic";
  config: ModelConfig;
  origin: string;
  url: string;
  /** Header name and value the credential travels in. */
  auth: [string, string];
  /** The configured key (undefined for Ollama's dummy). */
  key: string | undefined;
  chat(): Response;
  /** The first delta, then the connection stays open and silent (for a mid-stream abort). */
  hanging(): Response;
  toolCall(): Response;
  /** Names of the tools declared in a recorded request body. */
  toolNames(body: any): string[];
  /** The user text in a recorded request body. */
  hasUserText(body: any, text: string): boolean;
  error(status: number, headers?: Record<string, string>): Response;
}

const jsonError = (status: number, message: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error: { message, type: "test_error" } }), { status, headers: { "content-type": "application/json", ...headers } });

const never = () => new Promise<void>(() => {});

const chatCompletions = {
  hanging: () => streamResponse([sse.role(), sse.text("Hello ")], { gate: never() }),
  chat: () => streamResponse([sse.role(), sse.text("Hello "), sse.text("there."), sse.finish("stop"), sse.usage(), sse.done()]),
  toolCall: () => streamResponse([sse.role(), sse.toolCallStart("call_1", "lookup", '{"query":"in'), sse.toolCallArgs('box","limit":3}'), sse.finish("tool_calls"), sse.usage(), sse.done()]),
  toolNames: (body: any) => (body.tools ?? []).map((t: any) => t.function.name),
  hasUserText: (body: any, text: string) => body.messages.some((m: any) => m.role === "user" && JSON.stringify(m.content).includes(text)),
};

export function openAiModelId(): string {
  return openaiProvider().getModels().find((m) => m.id === "gpt-4.1-mini")?.id ?? openaiProvider().getModels()[0]!.id;
}
export function anthropicModelId(): string {
  return anthropicProvider().getModels()[0]!.id;
}

const responses = {
  hanging: () =>
    streamResponse(
      [
        ev("response.created", { type: "response.created", response: { id: "resp_1", status: "in_progress" } }),
        ev("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } }),
        ev("response.output_text.delta", { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "msg_1", delta: "Hello " }),
      ],
      { gate: never() },
    ),
  chat: () =>
    streamResponse([
      ev("response.created", { type: "response.created", response: { id: "resp_1", status: "in_progress" } }),
      ev("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } }),
      ev("response.output_text.delta", { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "msg_1", delta: "Hello " }),
      ev("response.output_text.delta", { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "msg_1", delta: "there." }),
      ev("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello there.", annotations: [] }] } }),
      ev("response.completed", { type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 }, output: [] } }),
    ]),
  toolCall: () =>
    streamResponse([
      ev("response.created", { type: "response.created", response: { id: "resp_2", status: "in_progress" } }),
      ev("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: "", status: "in_progress" } }),
      ev("response.function_call_arguments.delta", { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: '{"query":"in' }),
      ev("response.function_call_arguments.delta", { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: 'box","limit":3}' }),
      ev("response.function_call_arguments.done", { type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_1", arguments: '{"query":"inbox","limit":3}' }),
      ev("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: '{"query":"inbox","limit":3}', status: "completed" } }),
      ev("response.completed", { type: "response.completed", response: { id: "resp_2", status: "completed", usage: { input_tokens: 5, output_tokens: 7, total_tokens: 12 }, output: [] } }),
    ]),
  toolNames: (body: any) => (body.tools ?? []).map((t: any) => t.name),
  hasUserText: (body: any, text: string) => JSON.stringify(body.input).includes(text),
};

const anthropic = {
  hanging: () =>
    streamResponse(
      [
        ev("message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } }),
        ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } }),
      ],
      { gate: never() },
    ),
  chat: () =>
    streamResponse([
      ev("message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } }),
      ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } }),
      ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "there." } }),
      ev("content_block_stop", { type: "content_block_stop", index: 0 }),
      ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }),
      ev("message_stop", { type: "message_stop" }),
    ]),
  toolCall: () =>
    streamResponse([
      ev("message_start", { type: "message_start", message: { id: "msg_2", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } }),
      ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "lookup", input: {} } }),
      ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"query":"in' } }),
      ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: 'box","limit":3}' } }),
      ev("content_block_stop", { type: "content_block_stop", index: 0 }),
      ev("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } }),
      ev("message_stop", { type: "message_stop" }),
    ]),
  // Pi adds a reserved, never-available placeholder tool for cache stability.
  toolNames: (body: any) => (body.tools ?? []).map((t: any) => t.name).filter((n: string) => !n.startsWith("__pi_")),
  hasUserText: (body: any, text: string) => JSON.stringify(body.messages).includes(text),
};

export const PROVIDERS: ProviderCase[] = [
  {
    name: "ollama",
    config: { provider: "ollama", model: "llama3.2" },
    origin: "http://localhost:11434",
    url: "http://localhost:11434/v1/chat/completions",
    auth: ["authorization", `Bearer ${SECRET.ollama}`],
    key: undefined,
    ...chatCompletions,
    error: (status, headers) => jsonError(status, "ollama says no", headers),
  },
  {
    name: "openai-compatible",
    config: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9000/v1", model: "my-model", apiKey: SECRET.compat },
    origin: "http://127.0.0.1:9000",
    url: "http://127.0.0.1:9000/v1/chat/completions",
    auth: ["authorization", `Bearer ${SECRET.compat}`],
    key: SECRET.compat,
    ...chatCompletions,
    error: (status, headers) => jsonError(status, "compat says no", headers),
  },
  {
    name: "openai",
    config: { provider: "openai", model: openAiModelId(), apiKey: SECRET.openai },
    origin: "https://api.openai.com",
    url: "https://api.openai.com/v1/responses",
    auth: ["authorization", `Bearer ${SECRET.openai}`],
    key: SECRET.openai,
    ...responses,
    error: (status, headers) => jsonError(status, "openai says no", headers),
  },
  {
    name: "anthropic",
    config: { provider: "anthropic", model: anthropicModelId(), apiKey: SECRET.anthropic },
    origin: "https://api.anthropic.com",
    url: "https://api.anthropic.com/v1/messages?beta=true",
    auth: ["x-api-key", SECRET.anthropic],
    key: SECRET.anthropic,
    ...anthropic,
    error: (status, headers) => jsonError(status, "anthropic says no", headers),
  },
];

export const lookupTool = {
  name: "lookup",
  description: "Look a thing up",
  inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer" } }, required: ["query"], additionalProperties: false },
};
