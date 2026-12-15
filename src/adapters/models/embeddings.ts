// An embedding request over HTTP: OpenAI's `/embeddings` shape, which OpenAI, OpenAI-compatible servers and Ollama's
// `/v1` compatibility layer all speak (Pi has no embeddings). The configured baseUrl is honoured; only the configured
// provider is contacted. S9's `EmbeddingProvider` builds on `ModelClient.embed`.
import { ModelError, endpointUrlProblem, type EmbedRequest, type EmbedResponse, type Logger, type ModelCapabilities, type ModelConfig } from "../../domain";
import { fitText } from "./budget";
import { abortedFailure, httpFailure, networkFailure, scrub, unsupported, type FailureContext } from "./errors";
import { createRetryingFetch, type FetchFn, type RequestTrace } from "./retrying-fetch";

export const OLLAMA_DEFAULT_BASE_URL = "http://localhost:11434/v1";
const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";
/** Ollama and most local servers ignore the key but the SDKs insist on a non-empty one. */
export const LOCAL_DUMMY_API_KEY = "ollama";

interface EmbedDeps {
  config: ModelConfig;
  capabilities: ModelCapabilities;
  fetch: FetchFn;
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
  logger?: Logger;
}

export function embeddingsUrl(config: ModelConfig): string {
  const base = config.baseUrl ?? (config.provider === "ollama" ? OLLAMA_DEFAULT_BASE_URL : config.provider === "openai" ? OPENAI_DEFAULT_BASE_URL : undefined);
  if (!base) throw new ModelError({ kind: "invalid_request", provider: config.provider, message: "an embedding endpoint needs a baseUrl" });
  const problem = endpointUrlProblem(base);
  if (problem !== undefined) throw new ModelError({ kind: "invalid_request", provider: config.provider, message: problem });
  // `/embeddings` goes on the PATH, not on the end of the string: a base URL with a query (`/v1?api-version=1`, as some gateways
  // want) keeps it, after the new path. A fragment is never sent, so it is dropped. (Pi builds the chat URL itself from the
  // same base URL and does the same: `.../v1/chat/completions?api-version=1`, pinned in model-client.test.ts.)
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/embeddings`;
  url.hash = "";
  return url.href;
}

export async function embedOverHttp(deps: EmbedDeps, request: EmbedRequest): Promise<EmbedResponse> {
  const { config, capabilities } = deps;
  const ctx: FailureContext = { provider: config.provider, secrets: [config.apiKey] };
  if (!capabilities.embeddings) throw unsupported(ctx, "an embedding request", config.model);
  if (request.signal?.aborted) throw abortedFailure(ctx);
  if (request.input.length === 0) return { vectors: [], dimensions: config.dimensions ?? 0, truncated: false };

  let truncated = false;
  const input = request.input.map((text) => {
    const fitted = fitText(text, capabilities.embeddingInputLimit);
    truncated ||= fitted.truncated;
    return fitted.text;
  });
  const trace: RequestTrace = {};
  const fetchFn = createRetryingFetch({ fetch: deps.fetch, provider: config.provider, maxRetries: request.maxRetries ?? config.maxRetries, trace, ...(deps.sleep ? { sleep: deps.sleep } : {}), ...(deps.logger ? { logger: deps.logger } : {}) });
  const key = config.apiKey ?? LOCAL_DUMMY_API_KEY;
  const body = { model: config.model, input, ...(config.provider === "openai" && config.dimensions ? { dimensions: config.dimensions } : {}) };

  let response: Response;
  try {
    response = await fetchFn(embeddingsUrl(config), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify(body), ...(request.signal ? { signal: request.signal } : {}) });
  } catch (error) {
    if (request.signal?.aborted) throw abortedFailure(ctx);
    if (trace.blocked) throw trace.blocked;
    throw networkFailure(ctx, error);
  }
  if (!response.ok) {
    // Scrub before truncating: a key echoed across the cut would otherwise survive as a partial credential.
    const detail = scrub(await response.text().catch(() => ""), ctx.secrets).slice(0, 500);
    throw httpFailure(ctx, response.status, detail, trace.retryAfterMs === undefined ? {} : { retryAfterMs: trace.retryAfterMs });
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    if (request.signal?.aborted) throw abortedFailure(ctx);
    throw new ModelError({ kind: "provider_error", provider: config.provider, status: response.status, message: "the embedding reply was not JSON", cause: error });
  }
  const vectors = extractVectors(payload);
  const bad = (message: string) => new ModelError({ kind: "provider_error", provider: config.provider, status: response.status, message: scrub(message, ctx.secrets) });
  if (!vectors || vectors.length !== input.length) throw bad(`expected ${input.length} embedding(s), got ${vectors ? vectors.length : "an unreadable reply, or indices that are not one each of 0..n-1"}`);
  const dimensions = vectors[0]?.length ?? 0;
  if (dimensions === 0 || vectors.some((value) => value.length !== dimensions)) throw bad("the endpoint returned vectors of differing or zero length");
  if (config.dimensions !== undefined && dimensions !== config.dimensions) throw bad(`the configured dimension is ${config.dimensions} but the endpoint returned ${dimensions}`);
  return { vectors, dimensions, truncated };
}

/** The vectors in input order, or undefined when the reply is unreadable. `index`, when present, must make the rows a permutation of 0..n-1. */
function extractVectors(payload: unknown): number[][] | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const p = payload as { data?: unknown; embeddings?: unknown };
  const isVector = (value: unknown): value is number[] => Array.isArray(value) && value.every((n) => typeof n === "number" && Number.isFinite(n));
  if (Array.isArray(p.data)) {
    // Absent indices mean positional order; an index that is present must be an integer (a numeric string is not one).
    const rows = p.data.map((d, i) => {
      const index = (d as { index?: unknown } | null)?.index;
      return { index: index === undefined ? i : index, v: (d as { embedding?: unknown } | null)?.embedding };
    });
    if (!rows.every((r) => isVector(r.v))) return undefined;
    // Placed by index: duplicates, negatives, fractions, strings or gaps would put a vector against the wrong input (or none).
    const placed = new Array<number[] | undefined>(rows.length).fill(undefined);
    for (const r of rows) {
      const at = r.index;
      if (typeof at !== "number" || !Number.isInteger(at) || at < 0 || at >= rows.length || placed[at] !== undefined) return undefined;
      placed[at] = r.v as number[];
    }
    return placed as number[][];
  }
  if (Array.isArray(p.embeddings) && p.embeddings.every(isVector)) return p.embeddings as number[][];
  return undefined;
}
