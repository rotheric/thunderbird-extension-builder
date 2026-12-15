// Retry on HTTP 429 with bounded backoff that honours Retry-After (AC-MODEL-6). Lives in a `fetch` wrapper so it applies
// identically to Pi's SDK calls and to the embedding request, and so Pi's own retry (which also retries 5xx) stays off:
// the client retries 429 and nothing else. It also refuses to follow any redirect (`redirect_blocked`): a model or embedding
// request carries the API key and the mail text, so it must not be re-sent to an address the user never configured.
//
// A retry is a NEW send, so it needs the authority a send needs. What can change during the wait, and who re-checks it:
//   - the host permission of the origin: every attempt goes through the `fetch` this wrapper is given, which the composition wraps in `permittedModelFetch` (E1), so each
//     attempt asks again (`tests/adapters/models/retry-authority.test.ts`). This covers chat, the agent, the dimension probe and a search query, whose bodies the
//     user's own action made and whose only moving authority is that permission.
//   - the consent, the folder scope and the mail permission of MAIL TEXT being embedded for an index job or new mail: the transport cannot know them and would re-send the
//     ORIGINAL body, so indexing sends with `maxRetries: 0` (`EmbedRequest.maxRetries`) and retries itself, above its gate: after the wait it resolves the
//     surviving messages again and goes through `IndexingService#egress` (permission, consent epoch, destination, folders) before each send.
import { ModelError, type Logger, type ProviderKind } from "../../domain";

export type FetchFn = typeof globalThis.fetch;

/** The longest wait the client honours from `Retry-After` (or backs off to). */
export const MAX_RETRY_DELAY_MS = 30_000;
export const DEFAULT_MAX_RETRIES = 2;
const BASE_BACKOFF_MS = 500;

/** `Retry-After` is delay-seconds or an HTTP date; `retry-after-ms` (OpenAI) is milliseconds. Returns undefined when absent or unparsable. */
export function parseRetryAfter(headers: Headers, now: () => number = Date.now): number | undefined {
  const ms = headers.get("retry-after-ms");
  if (ms !== null && ms.trim() !== "") {
    const v = Number(ms);
    if (Number.isFinite(v) && v >= 0) return v;
  }
  const raw = headers.get("retry-after");
  if (raw === null || raw.trim() === "") return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : undefined;
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now());
}

/** What happened to the requests of one call, for mapping a failure afterwards (Pi reduces it to a message). */
export interface RequestTrace {
  /** Status of the last response received, if any. */
  status?: number;
  /** `Retry-After` of that response, in ms. */
  retryAfterMs?: number;
  /** The last error `fetch` itself threw (no response). */
  networkError?: unknown;
  /** Set when the last response was a redirect that was refused: the typed failure to report instead of whatever the SDK made of it. */
  blocked?: ModelError;
}

export interface RetryingFetchOptions {
  fetch: FetchFn;
  provider: ProviderKind;
  maxRetries?: number;
  trace?: RequestTrace;
  /** Waits `ms`; rejects with an AbortError when `signal` aborts. Injectable so tests never sleep. */
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
  now?: () => number;
  /** 0..1, jitter for the backoff when the server sent no Retry-After. */
  random?: () => number;
  logger?: Logger;
}

export const abortableSleep = (ms: number, signal?: AbortSignal | null): Promise<void> =>
  new Promise((resolve, reject) => {
    const abort = () => reject(new DOMException("The operation was aborted.", "AbortError"));
    if (signal?.aborted) return abort();
    const onAbort = () => {
      clearTimeout(timer);
      abort();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** Shown after the message, like the Ollama Origin hint: what the user can change. */
export const REDIRECT_HINT = "the endpoint redirected; set the base URL to the final address (check http vs https, a trailing slash, or a proxy path)";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** A redirect answer: a 3xx that names another location, or what a browser's `fetch` returns under `redirect: "manual"` (an opaque, status 0 response). */
const isRedirect = (response: Response): boolean => response.type === "opaqueredirect" || REDIRECT_STATUSES.has(response.status);

/** Only the origin of where the redirect points (never a path or query), resolved against the request URL. */
function redirectTarget(response: Response, input: RequestInfo | URL): string | undefined {
  const location = response.headers.get("location");
  if (!location) return undefined;
  try {
    const base = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return new URL(location, base).origin;
  } catch {
    return undefined;
  }
}

export function createRetryingFetch(options: RetryingFetchOptions): FetchFn {
  const { provider, trace, logger } = options;
  const base = options.fetch;
  const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? DEFAULT_MAX_RETRIES));
  const sleep = options.sleep ?? abortableSleep;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        // `manual`: the transport never follows a redirect itself (it would re-send the key and the body to the new address).
        response = await base(input, { ...init, redirect: "manual" });
      } catch (error) {
        if (trace) {
          delete trace.blocked;
          // This attempt got no response: an earlier attempt's status (say a 429) must not be reported as its outcome.
          delete trace.status;
          delete trace.retryAfterMs;
          // A typed refusal of the transport itself (`permission_denied`: the origin is not allowed, nothing was sent) is the
          // failure to report, not a network error the SDK would describe by its message.
          if (error instanceof ModelError) {
            trace.blocked = error;
            delete trace.networkError;
          } else trace.networkError = error;
        }
        throw error;
      }
      if (isRedirect(response)) {
        await response.body?.cancel().catch(() => undefined);
        const target = redirectTarget(response, input);
        const blocked = new ModelError({
          kind: "redirect_blocked",
          provider,
          ...(response.type === "opaqueredirect" || response.status === 0 ? {} : { status: response.status }),
          message: `the endpoint answered with a redirect${target ? ` to ${target}` : ""}; redirects are not followed, so nothing was re-sent`,
          hint: REDIRECT_HINT,
        });
        logger?.warn("model request redirected; not followed", { provider, status: response.status, ...(target ? { target } : {}) });
        if (trace) {
          trace.blocked = blocked;
          delete trace.status;
          delete trace.retryAfterMs;
          delete trace.networkError;
        }
        throw blocked;
      }
      const retryAfterMs = parseRetryAfter(response.headers, now);
      if (trace) {
        trace.status = response.status;
        trace.retryAfterMs = retryAfterMs;
        delete trace.networkError;
        delete trace.blocked;
      }
      if (response.status !== 429 || attempt >= maxRetries) return response;
      // Bounded: the server's wish up to MAX_RETRY_DELAY_MS, else exponential backoff with jitter, capped the same.
      const wanted = retryAfterMs ?? BASE_BACKOFF_MS * 2 ** attempt * (0.75 + 0.25 * random());
      const delayMs = Math.min(MAX_RETRY_DELAY_MS, Math.max(0, Math.round(wanted)));
      logger?.warn("model request rate limited; retrying", { provider, status: 429, attempt: attempt + 1, maxRetries, delayMs, retryAfterMs });
      await response.body?.cancel().catch(() => undefined);
      await sleep(delayMs, init?.signal);
    }
  }) as FetchFn;
}
