import type { JsonSchema } from "./schema";

export type ProviderKind = "ollama" | "openai-compatible" | "openai" | "anthropic";

/** The two independently configured roles (spec 5.2): a provider without an embedding API is never an embedding provider. */
export type ModelRole = "generative" | "embedding";

export interface ModelConfig {
  provider: ProviderKind;
  /** Endpoint root, e.g. `http://localhost:11434/v1`. Optional for openai/anthropic (the provider's own endpoint when omitted); when set it replaces the catalog endpoint. */
  baseUrl?: string;
  model: string;
  /** Local servers accept any non-empty key; Ollama gets a dummy one when this is omitted. Lives in `storage.local` (Decision 9), never in logs. */
  apiKey?: string;
  /** Retries on HTTP 429 (default 2). Other failures are never retried by the client. */
  maxRetries?: number;
  /** Prompt budget in tokens (default: the capability table). Input beyond it is truncated and flagged (AC-MODEL-6). */
  contextBudget?: number;
  /**
   * Per-model capability override. Honoured only for `ollama` and `openai-compatible` endpoints, whose models vary; the
   * cloud providers' capabilities come from the static table (AC-MODEL-2).
   */
  capabilities?: Partial<ModelCapabilities>;
  /** Embedding role: the vector length the endpoint must return (a different length is a `provider_error`). Sent as `dimensions` to OpenAI only. */
  dimensions?: number;
}

/** What a configured model can do. `ModelClient` reports unavailable capabilities instead of simulating them. */
export interface ModelCapabilities {
  /** Native tool calling (request `tools`, receive assembled `toolCalls`). */
  toolCalling: boolean;
  /** Provider-native schema output (`responseSchema`). When false, `PromptExecutor` validates and re-asks instead. */
  structuredOutput: boolean;
  /** An embedding endpoint exists (`embed`). Anthropic: false. */
  embeddings: boolean;
  /** Prompt budget in tokens; the output reserve is `maxOutputTokens`. */
  contextBudget: number;
  maxOutputTokens: number;
  /** The most tokens one embedding input may carry (the embedding model's own limit, not the generative budget); longer inputs are cut and flagged. 0 where `embeddings` is false. */
  embeddingInputLimit: number;
}

export interface ChatMessage {
  role: "user" | "assistant";
  text: string;
  /** Never dropped and never cut when the request is fitted to the context budget; when it cannot fit, the call fails `context_exceeded`. */
  pinned?: boolean;
  /**
   * A minimal stand-in used when the whole text does not fit and this is the newest unpinned message (older ones are
   * dropped, never shortened). When even this does not fit the call fails `context_exceeded`.
   */
  short?: string;
  /**
   * Kept verbatim at the end when the text is cut to its head (a closing delimiter such as `</item>`): the cut never
   * removes it, and its size is reserved from the budget.
   */
  closing?: string;
  /**
   * Kept verbatim at the start when the text is cut to its head (an opening delimiter such as `<item>`): the cut never
   * splits it, and its size is reserved from the budget. When the room cannot hold the whole opening delimiter, the marker,
   * the closing delimiter and a minimum of content, the call fails `context_exceeded` instead of emitting a partial tag.
   */
  opening?: string;
}

/** A tool declared to the model. `name` is the provider-facing wire name. */
interface ModelToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export interface ModelRequest {
  systemPrompt?: string;
  messages: ChatMessage[];
  /** Native tool calling. `unsupported_capability` when the model lacks it. Not combinable with `responseSchema`. */
  tools?: ModelToolSpec[];
  /** Native structured output: the reply text is JSON for this schema. `unsupported_capability` when the model lacks it. */
  responseSchema?: { name?: string; schema: JsonSchema };
  signal?: AbortSignal;
  /**
   * Called when a request of this call may have reached the endpoint: its transport answered, or failed other than by the host's own typed
   * refusal (a `ModelError` thrown before the send). Never called when every attempt was refused so.
   */
  onSent?: () => void;
}

export interface ModelToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** Set when the model's argument text was not a JSON object (`args` is then `{}`). */
  argumentsError?: string;
}

interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface ModelResponse {
  text: string;
  toolCalls: ModelToolCall[];
  stopReason: "stop" | "length" | "tool_calls";
  /** The prompt exceeded the context budget and was cut (oldest messages first, then the tail of the last one). Never silent. */
  truncated: boolean;
  usage?: ModelUsage;
}

export type ModelEvent =
  | { type: "delta"; text: string }
  | { type: "tool_call"; call: ModelToolCall }
  | ({ type: "done" } & ModelResponse);

export interface EmbedRequest {
  input: string[];
  signal?: AbortSignal;
  /**
   * Overrides the configured number of retries after an HTTP 429 for THIS request. `0`: the request is sent once and a 429 is reported as
   * `rate_limited` (with the server's `retryAfterMs`), so the caller decides whether and what to send again. A caller whose text is mail, and whose
   * authority can change while it waits (the consent, the scope, the permission), uses it: a retry inside the transport would re-send the ORIGINAL body.
   */
  maxRetries?: number;
}

export interface EmbedResponse {
  vectors: number[][];
  dimensions: number;
  /** Some input exceeded the context budget and was cut. */
  truncated: boolean;
}

export type ModelErrorKind =
  /** 401. */
  | "unauthorized"
  /** 403. For Ollama this is usually the Origin check (hint names `OLLAMA_ORIGINS`). */
  | "forbidden"
  /** 429 after `maxRetries` retries. */
  | "rate_limited"
  /** 5xx, an unparsable reply, a dimension mismatch, a stream that died. */
  | "provider_error"
  /** Another 4xx: the request itself was refused. */
  | "invalid_request"
  /** No HTTP response at all (connection refused, DNS, CORS/Origin refusal surfaced as a failed fetch). */
  | "network"
  /** The endpoint answered with an HTTP redirect. Redirects are never followed (the API key and the request body must not travel to another address), so nothing was resent. */
  | "redirect_blocked"
  /** The caller's `AbortSignal` fired (also mid-stream). */
  | "aborted"
  /** A native tool-calling / structured-output / embedding request on a model without that capability; no request was sent. */
  | "unsupported_capability"
  /** The fixed part of the prompt (system prompt) alone exceeds the context budget. */
  | "context_exceeded"
  /** The host permission of the endpoint's origin is not granted (never granted, or revoked): nothing was sent (AC-PERM-2, invariant E1). */
  | "permission_denied"
  /**
   * The configured model is no longer the destination the request was bound to (the one a page displayed, AC-HARD-1): another model was saved
   * after the request started. The host's transport refuses it before each send, a retry's included: nothing more is sent (an earlier attempt of
   * the same call, such as one answered with a 429, may have been).
   */
  | "destination_changed";

/** The one error type every `ModelClient` failure surfaces as (AC-MODEL-3). It names the provider and, when there was a reply, the HTTP status. */
export class ModelError extends Error {
  override readonly name = "ModelError";
  readonly kind: ModelErrorKind;
  readonly provider: ProviderKind;
  readonly status?: number;
  readonly hint?: string;
  /** What the provider or the runtime said, without the provider/status/kind prefix and hint that `message` adds (for a view that lays those out itself). */
  readonly detail: string;
  /** For `rate_limited`: the server's `Retry-After`, in milliseconds, when it sent one. */
  readonly retryAfterMs?: number;

  constructor(init: { kind: ModelErrorKind; provider: ProviderKind; message: string; status?: number; hint?: string; retryAfterMs?: number; cause?: unknown }) {
    const where = `${init.provider}${init.status === undefined ? "" : ` HTTP ${init.status}`}`;
    super(`${where}: ${init.kind}: ${init.message}${init.hint ? ` (${init.hint})` : ""}`, init.cause === undefined ? undefined : { cause: init.cause });
    this.kind = init.kind;
    this.provider = init.provider;
    this.detail = init.message;
    if (init.status !== undefined) this.status = init.status;
    if (init.hint !== undefined) this.hint = init.hint;
    if (init.retryAfterMs !== undefined) this.retryAfterMs = init.retryAfterMs;
  }
}

/**
 * Chat and embedding access to one configured provider. One instance serves one `ModelConfig`; it never talks to any
 * other configured provider, and never falls back (spec 5.2). Failures reject / throw `ModelError`.
 */
export interface ModelClient {
  capabilities(): ModelCapabilities;
  /** Streams deltas and assembled tool calls, then one `done` carrying the whole response. Throws `ModelError`. */
  stream(request: ModelRequest): AsyncIterable<ModelEvent>;
  complete(request: ModelRequest): Promise<ModelResponse>;
  /** `unsupported_capability` when `capabilities().embeddings` is false. */
  embed(request: EmbedRequest): Promise<EmbedResponse>;
}

/** Raised by a `ModelResolver` when the role has no (valid) configuration: the user has not set the model up, so nothing was sent anywhere. */
export class ModelNotConfiguredError extends Error {
  override readonly name = "ModelNotConfiguredError";
  readonly role: ModelRole;
  constructor(role: ModelRole) {
    super(`no ${role} model is configured`);
    this.role = role;
  }
}

/**
 * Hands out the client for a role (and, optionally, another model id of the same configured provider); rejects with
 * `ModelNotConfiguredError` when the role is not configured. The two roles resolve independently, and a client never
 * reaches the provider of the other role.
 */
export type ModelResolver = (role: ModelRole, options?: { model?: string }) => Promise<ModelClient>;
