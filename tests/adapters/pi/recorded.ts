// Recorded OpenAI chat-completions SSE bodies and a mocked `fetch` (decision 19: recorded-response
// tests feed canned provider bodies through a stubbed fetch; no network).

export interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  body: any;
}

const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "chatcmpl-rec", object: "chat.completion.chunk", created: 1, model: "recorded", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

export const sse = {
  role: () => chunk({ role: "assistant", content: "" }),
  text: (content: string) => chunk({ content }),
  toolCallStart: (id: string, name: string, args: string) => chunk({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: args } }] }),
  /** A complete tool call at stream position `index` (several calls in one assistant turn use distinct indexes). */
  toolCallAt: (index: number, id: string, name: string, args: string) => chunk({ tool_calls: [{ index, id, type: "function", function: { name, arguments: args } }] }),
  toolCallArgs: (args: string) => chunk({ tool_calls: [{ index: 0, function: { arguments: args } }] }),
  finish: (reason: "stop" | "tool_calls" | "length") => chunk({}, reason),
  usage: () => `data: ${JSON.stringify({ id: "chatcmpl-rec", object: "chat.completion.chunk", created: 1, model: "recorded", choices: [], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } })}\n\n`,
  done: () => "data: [DONE]\n\n",
};

/** Turn one scripted response (a list of SSE frames) into a streaming Response. */
export function streamResponse(frames: string[], opts: { gate?: Promise<void>; afterGate?: string[] } = {}): Response {
  const enc = new TextEncoder();
  let i = 0;
  let gated = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (i < frames.length) {
        controller.enqueue(enc.encode(frames[i++]));
        return;
      }
      if (opts.gate && !gated) {
        gated = true;
        await opts.gate;
        for (const f of opts.afterGate ?? []) controller.enqueue(enc.encode(f));
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

export function jsonOf(init?: RequestInit): any {
  const raw = init?.body;
  return typeof raw === "string" ? JSON.parse(raw) : undefined;
}

/** A fetch that serves the scripted responses in order and records every request. */
export function scriptedFetch(responses: (Response | ((req: RecordedRequest) => Response))[]) {
  const requests: RecordedRequest[] = [];
  let n = 0;
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).forEach((v, k) => (headers[k] = v));
    const req: RecordedRequest = { url, headers, body: jsonOf(init) };
    requests.push(req);
    const next = responses[n++];
    if (!next) throw new Error(`unexpected request #${n}`);
    return typeof next === "function" ? next(req) : next;
  }) as typeof globalThis.fetch;
  return { fetch: fetchFn, requests };
}
