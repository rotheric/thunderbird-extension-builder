// Mapping provider failures onto `ModelError` (AC-MODEL-3), and the Ollama Origin hint.
import { ModelError, type ModelErrorKind, type ProviderKind } from "../../domain";
import type { RequestTrace } from "./retrying-fetch";

/** Ollama refuses requests whose Origin is not allowed (403), and a refused or unreachable server shows up as a failed fetch. */
export const OLLAMA_ORIGINS_HINT = "start Ollama with OLLAMA_ORIGINS=moz-extension://* so it accepts requests from this extension";

export function kindForStatus(status: number): ModelErrorKind {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "provider_error";
  return "invalid_request";
}

/** A secret never reaches an error message: the configured key is cut out of whatever the provider or the runtime wrote. */
export function scrub(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) if (secret && secret.length >= 4) out = out.split(secret).join("[redacted]");
  return out;
}

export interface FailureContext {
  provider: ProviderKind;
  secrets: readonly (string | undefined)[];
}

/** `status` is the last HTTP status the provider returned, if it replied at all. */
export function httpFailure(ctx: FailureContext, status: number, detail: string, extra: { retryAfterMs?: number } = {}): ModelError {
  const kind = kindForStatus(status);
  const hint = ctx.provider === "ollama" && status === 403 ? OLLAMA_ORIGINS_HINT : undefined;
  return new ModelError({ kind, provider: ctx.provider, status, message: scrub(detail, ctx.secrets) || `request failed with HTTP ${status}`, ...(hint ? { hint } : {}), ...(extra.retryAfterMs === undefined ? {} : { retryAfterMs: extra.retryAfterMs }) });
}

export function networkFailure(ctx: FailureContext, cause: unknown): ModelError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new ModelError({ kind: "network", provider: ctx.provider, message: scrub(detail, ctx.secrets) || "no response from the endpoint", ...(ctx.provider === "ollama" ? { hint: OLLAMA_ORIGINS_HINT } : {}), cause });
}

export const abortedFailure = (ctx: FailureContext): ModelError => new ModelError({ kind: "aborted", provider: ctx.provider, message: "the request was aborted" });

export const unsupported = (ctx: FailureContext, what: string, model: string): ModelError =>
  new ModelError({ kind: "unsupported_capability", provider: ctx.provider, message: `${what} is not supported by ${ctx.provider} model "${model}"; nothing was sent` });

/**
 * A failure of a streamed request, from what the transport saw (`trace`) and what the runtime reported (`detail`): the HTTP
 * status when the provider replied with an error, `network` when no reply came, `aborted` when the caller's signal fired,
 * else `provider_error` (a stream that died after a good status, an unreadable reply).
 */
export function failureFromTrace(ctx: FailureContext, trace: RequestTrace, detail: string, aborted: boolean): ModelError {
  if (aborted) return abortedFailure(ctx);
  if (trace.blocked) return trace.blocked;
  if (trace.status !== undefined && trace.status >= 400) return httpFailure(ctx, trace.status, detail, trace.retryAfterMs === undefined ? {} : { retryAfterMs: trace.retryAfterMs });
  if (trace.networkError !== undefined) return networkFailure(ctx, trace.networkError);
  // A stream that died after a good HTTP status keeps that status (it is what the provider last said).
  return new ModelError({ kind: "provider_error", provider: ctx.provider, ...(trace.status === undefined ? {} : { status: trace.status }), message: scrub(detail, ctx.secrets) || "the request failed" });
}
