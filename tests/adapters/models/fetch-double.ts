// A `fetch` double that serves scripted responses, records every request, and counts calls per origin
// (AC-MODEL-3: a failure of the selected provider must not produce a fetch to any other).
import type { RecordedRequest } from "../pi/recorded";
import { jsonOf } from "../pi/recorded";

export type Responder = Response | ((request: RecordedRequest, signal: AbortSignal | undefined) => Response | Promise<Response>);

export interface CountingFetch {
  fetch: typeof globalThis.fetch;
  requests: RecordedRequest[];
  /** Number of fetches per origin (`scheme://host:port`). */
  byOrigin: Map<string, number>;
  count(origin: string): number;
}

/** `routes`: the responder (or a queue of them, consumed in order, the last one repeating) for each origin. Unknown origins are an error AND are counted. */
export function countingFetch(routes: Record<string, Responder | Responder[]>): CountingFetch {
  const requests: RecordedRequest[] = [];
  const byOrigin = new Map<string, number>();
  const cursor = new Map<string, number>();
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const origin = new URL(url).origin;
    byOrigin.set(origin, (byOrigin.get(origin) ?? 0) + 1);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const request: RecordedRequest = { url, headers, body: jsonOf(init) };
    requests.push(request);
    const route = routes[origin];
    if (!route) throw new Error(`unexpected fetch to ${origin}`);
    const queue = Array.isArray(route) ? route : [route];
    const i = cursor.get(origin) ?? 0;
    cursor.set(origin, i + 1);
    const next = queue[Math.min(i, queue.length - 1)]!;
    // A fresh Response per call when the script repeats one factory; a single Response object can be read once.
    const response = typeof next === "function" ? await next(request, init?.signal ?? undefined) : next;
    return abortable(response, init?.signal ?? undefined);
  }) as typeof globalThis.fetch;
  return { fetch: fetchFn, requests, byOrigin, count: (origin) => byOrigin.get(origin) ?? 0 };
}

/** What a real `fetch` does: once the request's signal aborts, a body that is still being read errors with an AbortError. */
function abortable(response: Response, signal: AbortSignal | undefined): Response {
  if (!signal || !response.body) return response;
  const reader = response.body.getReader();
  const aborted = new Promise<never>((_, reject) => {
    const abort = () => reject(new DOMException("The operation was aborted.", "AbortError"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  aborted.catch(() => undefined);
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await Promise.race([reader.read(), aborted]);
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        controller.error(error);
        reader.cancel().catch(() => undefined);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return new Response(body, { status: response.status, headers: response.headers });
}
