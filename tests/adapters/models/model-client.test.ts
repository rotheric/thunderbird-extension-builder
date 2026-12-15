// AC-MODEL-1: recorded-response tests for Ollama, OpenAI-compatible, OpenAI and Anthropic (decision 19: canned provider
// SSE through a stubbed fetch, no network). AC-MODEL-3, -4 and -6 and the embedding request.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PiModelClient } from "../../../src/adapters/pi";
import { createLogger } from "../../../src/application";
import { ModelError, type ModelConfig, type ModelEvent, type ModelRequest } from "../../../src/domain";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { sse, streamResponse } from "../pi/recorded";
import { countingFetch } from "./fetch-double";
import { PROVIDERS, SECRET, lookupTool, type ProviderCase } from "./providers";

const anthropicText = (text: string): Response => {
  const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  return streamResponse([
    ev("message_start", { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } }),
    ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
    ev("content_block_stop", { type: "content_block_stop", index: 0 }),
    ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }),
    ev("message_stop", { type: "message_stop" }),
  ]);
};
const ask = (text = "hi there"): ModelRequest => ({ systemPrompt: "Be brief.", messages: [{ role: "user", text }] });
const noSleep = async () => {};
const sleeps = () => {
  const waits: number[] = [];
  return { waits, sleep: async (ms: number) => void waits.push(ms) };
};
async function collect(events: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const out: ModelEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}
const failure = async (work: Promise<unknown>): Promise<ModelError> => {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(ModelError);
    return error as ModelError;
  }
  throw new Error("expected a ModelError");
};
const client = (p: ProviderCase, fetch: typeof globalThis.fetch, extra: Partial<ModelConfig> = {}, options: { sleep?: (ms: number) => Promise<void> } = {}) =>
  new PiModelClient({ ...p.config, ...extra }, { fetch, sleep: options.sleep ?? noSleep });

describe.each(PROVIDERS)("AC-MODEL-1: $name", (p) => {
  it("chat: the request URL, auth header and body; the final message equals the recorded one", async () => {
    const f = countingFetch({ [p.origin]: () => p.chat() });
    const response = await client(p, f.fetch).complete(ask("find the invoice"));
    const req = f.requests[0]!;
    expect(req.url).toBe(p.url);
    expect(req.headers[p.auth[0]]).toBe(p.auth[1]);
    expect(req.body.model).toBe(p.config.model);
    expect(p.hasUserText(req.body, "find the invoice")).toBe(true);
    expect(JSON.stringify(req.body)).toContain("Be brief.");
    expect(req.body.fallbacks).toBeUndefined(); // no server-side substitution of another model
    expect(response).toMatchObject({ text: "Hello there.", toolCalls: [], stopReason: "stop", truncated: false });
    expect(response.usage?.outputTokens).toBeGreaterThan(0);
    expect(f.requests).toHaveLength(1);
  });

  it("streaming: the parsed text deltas, then one done with the whole text", async () => {
    const f = countingFetch({ [p.origin]: () => p.chat() });
    const events = await collect(client(p, f.fetch).stream(ask()));
    expect(events.map((e) => e.type)).toEqual(["delta", "delta", "done"]);
    expect(events.filter((e) => e.type === "delta").map((e) => (e as { text: string }).text)).toEqual(["Hello ", "there."]);
    expect(events.at(-1)).toMatchObject({ type: "done", text: "Hello there.", stopReason: "stop" });
    expect(f.requests[0]!.body.stream).toBe(true);
  });

  it("tools: the declared tool is in the body; the assembled call equals the recorded arguments", async () => {
    const f = countingFetch({ [p.origin]: () => p.toolCall() });
    const events = await collect(client(p, f.fetch).stream({ ...ask("look it up"), tools: [lookupTool] }));
    expect(p.toolNames(f.requests[0]!.body)).toEqual(["lookup"]);
    const call = events.find((e) => e.type === "tool_call") as Extract<ModelEvent, { type: "tool_call" }>;
    expect(call.call).toMatchObject({ name: "lookup", args: { query: "inbox", limit: 3 } });
    expect(call.call.id).toMatch(/\S/);
    const done = events.at(-1) as Extract<ModelEvent, { type: "done" }>;
    expect(done.stopReason).toBe("tool_calls");
    expect(done.toolCalls).toEqual([call.call]);
    expect(done.text).toBe("");
  });

  it("the credential is in exactly the auth header: never in the body or the URL", async () => {
    const f = countingFetch({ [p.origin]: () => p.chat() });
    await client(p, f.fetch).complete(ask());
    const req = f.requests[0]!;
    if (p.key && p.key !== "ollama") {
      expect(JSON.stringify(req.body)).not.toContain(p.key);
      expect(req.url).not.toContain(p.key);
      expect(Object.entries(req.headers).filter(([, v]) => v.includes(p.key!)).map(([k]) => k)).toEqual([p.auth[0]]);
    }
  });

  it("401 maps to unauthorized, naming the provider and the status; the key is not echoed back in the message", async () => {
    const echoing = p.key && p.key !== "ollama" ? new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${p.key}` } }), { status: 401, headers: { "content-type": "application/json" } }) : p.error(401);
    const f = countingFetch({ [p.origin]: () => echoing });
    const error = await failure(client(p, f.fetch).complete(ask()));
    expect(error).toMatchObject({ kind: "unauthorized", provider: p.name, status: 401 });
    expect(error.message).toContain(p.name);
    expect(error.message).toContain("401");
    if (p.key && p.key !== "ollama") expect(error.message).not.toContain(p.key);
    expect(f.requests).toHaveLength(1);
  });

  it("429 maps to rate_limited after the retries are used up (maxRetries 0: one request)", async () => {
    const f = countingFetch({ [p.origin]: () => p.error(429, { "retry-after": "2" }) });
    const error = await failure(client(p, f.fetch, { maxRetries: 0 }).complete(ask()));
    expect(error).toMatchObject({ kind: "rate_limited", provider: p.name, status: 429, retryAfterMs: 2000 });
    expect(f.requests).toHaveLength(1);
  });

  it("500 maps to provider_error and is not retried", async () => {
    const f = countingFetch({ [p.origin]: () => p.error(500) });
    const error = await failure(client(p, f.fetch).complete(ask()));
    expect(error).toMatchObject({ kind: "provider_error", provider: p.name, status: 500 });
    expect(f.requests).toHaveLength(1);
  });

  it("a mid-stream abort maps to aborted (the caller's signal), after the first delta was delivered", async () => {
    const f = countingFetch({ [p.origin]: () => p.hanging() });
    const controller = new AbortController();
    const seen: string[] = [];
    const run = (async () => {
      for await (const e of client(p, f.fetch).stream({ ...ask(), signal: controller.signal })) {
        seen.push(e.type);
        if (e.type === "delta") controller.abort();
      }
    })();
    const error = await failure(run);
    expect(error).toMatchObject({ kind: "aborted", provider: p.name });
    expect(seen).toEqual(["delta"]);
  });

  it("an already-aborted signal sends nothing", async () => {
    const f = countingFetch({ [p.origin]: () => p.chat() });
    const error = await failure(client(p, f.fetch).complete({ ...ask(), signal: AbortSignal.abort() }));
    expect(error.kind).toBe("aborted");
    expect(f.requests).toEqual([]);
  });
});

describe("AC-MODEL-1: the configured baseUrl is honoured", () => {
  it("openai-compatible: every request goes to the configured endpoint (and only there)", async () => {
    const p = PROVIDERS[1]!;
    const f = countingFetch({ "https://llm.example.test": () => p.chat() });
    await client(p, f.fetch, { baseUrl: "https://llm.example.test/openai/v1" }).complete(ask());
    expect(f.requests.map((r) => r.url)).toEqual(["https://llm.example.test/openai/v1/chat/completions"]);
  });

  it("a base URL with a query: the path is extended before the query, for chat (Pi builds it) and for embeddings", async () => {
    const p = PROVIDERS[1]!;
    const f = countingFetch({ "https://llm.example.test": () => p.chat() });
    await client(p, f.fetch, { baseUrl: "https://llm.example.test/openai/v1?api-version=1" }).complete(ask());
    expect(f.requests.map((r) => r.url)).toEqual(["https://llm.example.test/openai/v1/chat/completions?api-version=1"]);
    const e = countingFetch({ "https://llm.example.test": () => new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 2] }] }), { status: 200, headers: { "content-type": "application/json" } }) });
    await new PiModelClient({ ...p.config, baseUrl: "https://llm.example.test/openai/v1?api-version=1", model: "m" }, { fetch: e.fetch }).embed({ input: ["a"] });
    expect(e.requests.map((r) => r.url)).toEqual(["https://llm.example.test/openai/v1/embeddings?api-version=1"]);
  });

  it("Ollama: a custom host replaces the default localhost endpoint", async () => {
    const p = PROVIDERS[0]!;
    const f = countingFetch({ "https://192.168.1.20:11434": () => p.chat() });
    await client(p, f.fetch, { baseUrl: "https://192.168.1.20:11434/v1" }).complete(ask());
    expect(f.requests[0]!.url).toBe("https://192.168.1.20:11434/v1/chat/completions");
  });
});

describe("AC-MODEL-1: native structured output travels in each provider's own shape", () => {
  const schema = { type: "object", properties: { label: { type: "string" } }, required: ["label"] };
  const request: ModelRequest = { ...ask("classify"), responseSchema: { name: "verdict", schema } };

  it("Ollama: response_format json_schema; the reply text is the JSON", async () => {
    const p = PROVIDERS[0]!;
    const f = countingFetch({ [p.origin]: () => streamResponse([sse.role(), sse.text('{"label":'), sse.text('"yes"}'), sse.finish("stop"), sse.usage(), sse.done()]) });
    const response = await client(p, f.fetch).complete(request);
    expect(f.requests[0]!.body.response_format).toEqual({ type: "json_schema", json_schema: { name: "verdict", schema, strict: false } });
    expect(JSON.parse(response.text)).toEqual({ label: "yes" });
  });

  it("OpenAI (Responses API): text.format json_schema", async () => {
    const p = PROVIDERS[2]!;
    const reply = (p.chat as () => Response)();
    void reply;
    const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    const f = countingFetch({
      [p.origin]: () =>
        streamResponse([
          ev("response.created", { type: "response.created", response: { id: "r", status: "in_progress" } }),
          ev("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "m", role: "assistant", status: "in_progress", content: [] } }),
          ev("response.output_text.delta", { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "m", delta: '{"label":"yes"}' }),
          ev("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: '{"label":"yes"}', annotations: [] }] } }),
          ev("response.completed", { type: "response.completed", response: { id: "r", status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }, output: [] } }),
        ]),
    });
    const response = await client(p, f.fetch).complete(request);
    expect(f.requests[0]!.body.text.format).toEqual({ type: "json_schema", name: "verdict", schema, strict: false });
    expect(JSON.parse(response.text)).toEqual({ label: "yes" });
  });

  it("Anthropic: output_config.format carries the (closed) result schema; no tool is forced; the text is the reply", async () => {
    const p = PROVIDERS[3]!;
    const f = countingFetch({ [p.origin]: () => anthropicText('{"label":"yes"}') });
    const response = await client(p, f.fetch).complete(request);
    const body = f.requests[0]!.body;
    expect(body.output_config.format).toEqual({ type: "json_schema", schema: { ...schema, additionalProperties: false } });
    expect(body.tool_choice).toBeUndefined();
    expect((body.tools ?? []).filter((t: { name: string }) => !t.name.startsWith("__pi_"))).toEqual([]);
    expect(body.fallbacks).toBeUndefined(); // the user chose this model
    expect(JSON.parse(response.text)).toEqual({ label: "yes" });
    expect(response.toolCalls).toEqual([]);
  });

  // Current Anthropic models reject a forced tool_choice with HTTP 400, so no catalog model may be sent one.
  it.each(["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-1", "claude-fable-5-2", "claude-mythos-5-1", "claude-mythos-5-2"].filter((id) => anthropicProvider().getModels().some((m) => m.id === id)))(
    "Anthropic %s: no tool_choice of type tool or any is sent, and the reply parses",
    async (model) => {
      const p = PROVIDERS[3]!;
      const f = countingFetch({ [p.origin]: () => anthropicText('{"label":"no"}') });
      const response = await client(p, f.fetch, { model }).complete(request);
      const body = f.requests[0]!.body;
      expect(body.tool_choice === undefined || !["tool", "any"].includes(body.tool_choice.type)).toBe(true);
      expect(body.output_config.format.type).toBe("json_schema");
      expect(body.fallbacks).toBeUndefined();
      expect(JSON.parse(response.text)).toEqual({ label: "no" });
    },
  );

  it("Anthropic: a schema whose root is not an object has no native form: unsupported_capability, nothing sent", async () => {
    const p = PROVIDERS[3]!;
    const f = countingFetch({ [p.origin]: () => anthropicText("[1]") });
    const error = await failure(client(p, f.fetch).complete({ ...request, responseSchema: { schema: { type: "array", items: { type: "integer" } } } }));
    expect(error.kind).toBe("unsupported_capability");
    expect(f.requests).toEqual([]);
  });

  it("tools and a response schema in one request are refused before anything is sent", async () => {
    const p = PROVIDERS[0]!;
    const f = countingFetch({ [p.origin]: () => p.chat() });
    const error = await failure(client(p, f.fetch).complete({ ...request, tools: [lookupTool] }));
    expect(error.kind).toBe("invalid_request");
    expect(f.requests).toEqual([]);
  });
});

describe("AC-MODEL-4: unsupported capabilities are reported, never simulated", () => {
  const structured: ModelRequest = { ...ask(), responseSchema: { schema: { type: "object" } } };
  const tools: ModelRequest = { ...ask(), tools: [lookupTool] };

  it("a model overridden to lack tool calling, or structured output, returns unsupported_capability and sends nothing", async () => {
    for (const [override, request] of [
      [{ toolCalling: false }, tools],
      [{ structuredOutput: false }, structured],
    ] as const) {
      const f = countingFetch({ "http://localhost:11434": () => PROVIDERS[0]!.chat() });
      const c = client(PROVIDERS[0]!, f.fetch, { capabilities: override });
      const error = await failure(c.complete(request));
      expect(error).toMatchObject({ kind: "unsupported_capability", provider: "ollama" });
      await expect(collect(c.stream(request))).rejects.toMatchObject({ kind: "unsupported_capability" });
      expect(f.requests).toEqual([]);
    }
  });

  it("OpenAI-compatible endpoints default to no native structured output (the executor validates and re-asks instead)", async () => {
    const f = countingFetch({ "http://127.0.0.1:9000": () => PROVIDERS[1]!.chat() });
    const c = client(PROVIDERS[1]!, f.fetch);
    expect(c.capabilities().structuredOutput).toBe(false);
    expect((await failure(c.complete(structured))).kind).toBe("unsupported_capability");
    expect(f.requests).toEqual([]);
    // The user's per-model override turns it on.
    expect(client(PROVIDERS[1]!, f.fetch, { capabilities: { structuredOutput: true } }).capabilities().structuredOutput).toBe(true);
  });

  it("the cloud providers' table rows are not overridable per model", async () => {
    for (const p of [PROVIDERS[2]!, PROVIDERS[3]!]) {
      const c = client(p, countingFetch({}).fetch, { capabilities: { toolCalling: false, structuredOutput: false, embeddings: p.name === "anthropic" } });
      expect(c.capabilities()).toMatchObject({ toolCalling: true, structuredOutput: true, embeddings: p.name === "openai" });
    }
  });
});

describe("AC-MODEL-3: failures are typed, name the provider and status, and carry the Ollama hint", () => {
  const OLLAMA_HINT = "OLLAMA_ORIGINS=moz-extension://*";

  it("Ollama 403 (the Origin check) and a failed connection both name OLLAMA_ORIGINS=moz-extension://*", async () => {
    const p = PROVIDERS[0]!;
    const forbidden = countingFetch({ [p.origin]: () => p.error(403) });
    const e403 = await failure(client(p, forbidden.fetch).complete(ask()));
    expect(e403).toMatchObject({ kind: "forbidden", provider: "ollama", status: 403 });
    expect(e403.hint).toContain(OLLAMA_HINT);
    expect(e403.message).toContain(OLLAMA_HINT);

    const refused = countingFetch({ [p.origin]: () => { throw new TypeError("NetworkError when attempting to fetch resource."); } });
    const network = await failure(client(p, refused.fetch).complete(ask()));
    expect(network).toMatchObject({ kind: "network", provider: "ollama" });
    expect(network.status).toBeUndefined();
    expect(network.hint).toContain(OLLAMA_HINT);
    expect(refused.requests).toHaveLength(1); // not retried: only 429 is
  });

  it("other providers get no Ollama hint for a 403 or a failed connection", async () => {
    for (const p of PROVIDERS.slice(1)) {
      const forbidden = countingFetch({ [p.origin]: () => p.error(403) });
      const e403 = await failure(client(p, forbidden.fetch).complete(ask()));
      expect(e403).toMatchObject({ kind: "forbidden", provider: p.name, status: 403 });
      expect(e403.message).not.toContain("OLLAMA");
      const down = countingFetch({ [p.origin]: () => { throw new TypeError("fetch failed"); } });
      const network = await failure(client(p, down.fetch).complete(ask()));
      expect(network.kind).toBe("network");
      expect(network.hint).toBeUndefined();
    }
  });

  it("a stream that dies after a good status is a provider_error that keeps the status the provider sent", async () => {
    const p = PROVIDERS[0]!;
    const f = countingFetch({ [p.origin]: () => new Response(new ReadableStream({ start: (c) => { c.enqueue(new TextEncoder().encode(sse.role() + sse.text("par"))); c.error(new Error("socket hang up")); } }), { status: 200, headers: { "content-type": "text/event-stream" } }) });
    const error = await failure(client(p, f.fetch).complete(ask()));
    expect(error.kind).toBe("provider_error");
    expect(error.status).toBe(200);
  });

  it("with two providers configured, a failure of the selected one produces no fetch to the other (property over provider pairs and failure shapes)", async () => {
    const failures: [string, (p: ProviderCase) => () => Response][] = [
      ["401", (p) => () => p.error(401)],
      ["403", (p) => () => p.error(403)],
      ["429", (p) => () => p.error(429)],
      ["500", (p) => () => p.error(500)],
      ["network", () => () => { throw new TypeError("NetworkError"); }],
    ];
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...PROVIDERS), fc.constantFrom(...PROVIDERS), fc.constantFrom(...failures), async (selected, other, [, failing]) => {
        fc.pre(selected.name !== other.name);
        const f = countingFetch({ [selected.origin]: failing(selected), [other.origin]: () => other.chat() });
        // Both providers are configured; the user selected `selected`.
        const clients = { selected: client(selected, f.fetch, { maxRetries: 1 }), other: client(other, f.fetch) };
        void clients.other;
        await expect(clients.selected.complete(ask())).rejects.toBeInstanceOf(ModelError);
        await expect(collect(clients.selected.stream(ask()))).rejects.toBeInstanceOf(ModelError);
        return f.count(other.origin) === 0 && f.count(selected.origin) >= 2;
      }),
      { numRuns: 60 },
    );
  });
});

describe("AC-MODEL-6: 429 retries with bounded backoff that honours Retry-After", () => {
  const p = PROVIDERS[0]!;
  const limited = (headers: Record<string, string> = {}) => () => p.error(429, headers);
  const ok = () => p.chat();

  it("waits the server's Retry-After (seconds) and then succeeds", async () => {
    const f = countingFetch({ [p.origin]: [limited({ "retry-after": "3" }), ok] });
    const s = sleeps();
    const response = await client(p, f.fetch, {}, { sleep: s.sleep }).complete(ask());
    expect(response.text).toBe("Hello there.");
    expect(s.waits).toEqual([3000]);
    expect(f.requests).toHaveLength(2);
  });

  it("honours an HTTP-date Retry-After and retry-after-ms", async () => {
    const date = new Date(Date.now() + 4000).toUTCString();
    const a = countingFetch({ [p.origin]: [limited({ "retry-after": date }), ok] });
    const sa = sleeps();
    await client(p, a.fetch, {}, { sleep: sa.sleep }).complete(ask());
    expect(sa.waits[0]!).toBeGreaterThan(1500);
    expect(sa.waits[0]!).toBeLessThanOrEqual(4000);
    const b = countingFetch({ [p.origin]: [limited({ "retry-after-ms": "250" }), ok] });
    const sb = sleeps();
    await client(p, b.fetch, {}, { sleep: sb.sleep }).complete(ask());
    expect(sb.waits).toEqual([250]);
  });

  it("retries at most maxRetries (default 2), then surfaces rate_limited", async () => {
    const f = countingFetch({ [p.origin]: limited({ "retry-after": "1" }) });
    const s = sleeps();
    const error = await failure(client(p, f.fetch, {}, { sleep: s.sleep }).complete(ask()));
    expect(error).toMatchObject({ kind: "rate_limited", status: 429 });
    expect(f.requests).toHaveLength(3); // the first try and two retries
    expect(s.waits).toEqual([1000, 1000]);
    for (const [maxRetries, fetches] of [[0, 1], [1, 2], [4, 5]] as const) {
      const g = countingFetch({ [p.origin]: limited() });
      await failure(client(p, g.fetch, { maxRetries }, { sleep: sleeps().sleep }).complete(ask()));
      expect(g.requests).toHaveLength(fetches);
    }
  });

  it("caps the wait at 30 s however long Retry-After asks, and backs off (bounded) without one", async () => {
    const f = countingFetch({ [p.origin]: [limited({ "retry-after": "3600" }), ok] });
    const s = sleeps();
    await client(p, f.fetch, {}, { sleep: s.sleep }).complete(ask());
    expect(s.waits).toEqual([30_000]);
    const g = countingFetch({ [p.origin]: [limited(), limited(), ok] });
    const sg = sleeps();
    await client(p, g.fetch, { maxRetries: 2 }, { sleep: sg.sleep }).complete(ask());
    expect(sg.waits).toHaveLength(2);
    expect(sg.waits[1]!).toBeGreaterThan(sg.waits[0]!);
    for (const wait of sg.waits) expect(wait).toBeLessThanOrEqual(30_000);
  });

  it("property: every wait is within [0, 30 s] and there are never more than maxRetries of them", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 6 }), fc.array(fc.oneof(fc.constant(undefined), fc.integer({ min: 0, max: 100_000 }).map(String), fc.constant("garbage")), { minLength: 1, maxLength: 8 }), async (maxRetries, retryAfters) => {
        const f = countingFetch({ [p.origin]: retryAfters.map((ra) => limited(ra === undefined ? {} : { "retry-after": ra })) });
        const s = sleeps();
        await failure(client(p, f.fetch, { maxRetries }, { sleep: s.sleep }).complete(ask()));
        return s.waits.length === maxRetries && s.waits.every((w) => w >= 0 && w <= 30_000) && f.requests.length === maxRetries + 1;
      }),
      { numRuns: 80 },
    );
  });

  it("an abort during the wait ends the call as aborted and sends nothing more", async () => {
    const f = countingFetch({ [p.origin]: [limited({ "retry-after": "10" }), ok] });
    const controller = new AbortController();
    const waiting = (ms: number, signal?: AbortSignal | null) =>
      new Promise<void>((resolve, reject) => {
        void ms;
        signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        queueMicrotask(() => controller.abort());
        void resolve;
      });
    const error = await failure(new PiModelClient(p.config, { fetch: f.fetch, sleep: waiting }).complete({ ...ask(), signal: controller.signal }));
    expect(error.kind).toBe("aborted");
    expect(f.requests).toHaveLength(1);
  });

  it("the retry is logged with structured fields only: no credential reaches the log", async () => {
    const lines: string[] = [];
    const logger = createLogger({ sink: (entry) => lines.push(JSON.stringify(entry)) });
    const cp = PROVIDERS[1]!;
    const f = countingFetch({ [cp.origin]: [() => cp.error(429, { "retry-after": "1" }), () => cp.chat()] });
    await new PiModelClient(cp.config, { fetch: f.fetch, sleep: noSleep, logger }).complete(ask());
    expect(lines.join("\n")).toContain("retrying");
    expect(lines.join("\n")).not.toContain(SECRET.compat);
  });
});

describe("AC-MODEL-6: input over the context budget is truncated and flagged, never silently", () => {
  const p = PROVIDERS[0]!;
  const small: Partial<ModelConfig> = { contextBudget: 1_000, capabilities: { maxOutputTokens: 500 } }; // 500 tokens of prompt: about 1 750 characters

  it("a message over the budget is cut to fit (head kept, marker appended) and the response says truncated: true", async () => {
    const f = countingFetch({ [p.origin]: () => p.chat() });
    const lines: string[] = [];
    const logger = createLogger({ sink: (entry) => lines.push(entry.message) });
    const c = new PiModelClient({ ...p.config, ...small }, { fetch: f.fetch, sleep: noSleep, logger });
    const body = "A".repeat(10_000);
    const response = await c.complete({ systemPrompt: "Keep me whole.", messages: [{ role: "user", text: body }] });
    expect(response.truncated).toBe(true);
    const sent = f.requests[0]!.body.messages;
    expect(sent[0]).toEqual({ role: "system", content: "Keep me whole." });
    const userText = String(sent.at(-1).content);
    expect(userText.length).toBeLessThan(2_000);
    expect(userText.startsWith("AAAA")).toBe(true);
    expect(userText).toContain("truncated");
    expect(lines).toContain("model input truncated to the context budget");
    const done = (await collect(new PiModelClient({ ...p.config, ...small }, { fetch: countingFetch({ [p.origin]: () => p.chat() }).fetch }).stream({ messages: [{ role: "user", text: body }] }))).at(-1);
    expect(done).toMatchObject({ type: "done", truncated: true });
  });

  it("older messages are dropped before the newest is touched; a request that fits is sent whole with truncated: false", async () => {
    const f = countingFetch({ [p.origin]: () => p.chat() });
    const c = new PiModelClient({ ...p.config, ...small }, { fetch: f.fetch, sleep: noSleep });
    const history = [
      { role: "user" as const, text: "OLDEST " + "x".repeat(1_200) },
      { role: "assistant" as const, text: "MIDDLE " + "y".repeat(1_200) },
      { role: "user" as const, text: "NEWEST question" },
    ];
    const response = await c.complete({ messages: history });
    expect(response.truncated).toBe(true);
    const sent = JSON.stringify(f.requests[0]!.body.messages);
    expect(sent).toContain("NEWEST question");
    expect(sent).not.toContain("OLDEST");
    const fits = await c.complete({ messages: [{ role: "user", text: "short" }] });
    expect(fits.truncated).toBe(false);
  });

  it("instructions that alone exceed the budget fail loudly (context_exceeded) instead of being cut", async () => {
    const f = countingFetch({ [p.origin]: () => p.chat() });
    const c = new PiModelClient({ ...p.config, ...small }, { fetch: f.fetch, sleep: noSleep });
    const error = await failure(c.complete({ systemPrompt: "z".repeat(20_000), messages: [{ role: "user", text: "q" }] }));
    expect(error.kind).toBe("context_exceeded");
    expect(f.requests).toEqual([]);
  });
});

describe("AC-MODEL-2 / AC-MODEL-5: the embedding request", () => {
  const embedReply = (vectors: number[][]) => () => new Response(JSON.stringify({ object: "list", data: vectors.map((embedding, index) => ({ object: "embedding", index, embedding })) }), { status: 200, headers: { "content-type": "application/json" } });

  it("Ollama (its /v1 compatibility endpoint) and OpenAI-compatible: URL, bearer key, body, vectors in order, configured dimension", async () => {
    for (const [p, key] of [[PROVIDERS[0]!, "ollama"], [PROVIDERS[1]!, SECRET.compat]] as const) {
      const f = countingFetch({ [p.origin]: embedReply([[1, 2, 3], [4, 5, 6]]) });
      const c = new PiModelClient({ ...p.config, model: "embed-model", dimensions: 3 }, { fetch: f.fetch });
      const result = await c.embed({ input: ["a", "b"] });
      expect(f.requests[0]!.url).toBe(`${new URL(p.url).origin}/v1/embeddings`);
      expect(f.requests[0]!.headers.authorization).toBe(`Bearer ${key}`);
      expect(f.requests[0]!.body).toEqual({ model: "embed-model", input: ["a", "b"] });
      expect(result).toEqual({ vectors: [[1, 2, 3], [4, 5, 6]], dimensions: 3, truncated: false });
    }
  });

  it("OpenAI: honours the dimension request and the default endpoint; baseUrl replaces it", async () => {
    const p = PROVIDERS[2]!;
    const f = countingFetch({ [p.origin]: embedReply([[0.1, 0.2]]) });
    await new PiModelClient({ ...p.config, model: "text-embedding-3-small", dimensions: 2 }, { fetch: f.fetch }).embed({ input: ["a"] });
    expect(f.requests[0]!.url).toBe("https://api.openai.com/v1/embeddings");
    expect(f.requests[0]!.body).toEqual({ model: "text-embedding-3-small", input: ["a"], dimensions: 2 });
    const g = countingFetch({ "https://gw.example.test": embedReply([[0.1, 0.2]]) });
    await new PiModelClient({ ...p.config, baseUrl: "https://gw.example.test/v1", model: "m" }, { fetch: g.fetch }).embed({ input: ["a"] });
    expect(g.requests[0]!.url).toBe("https://gw.example.test/v1/embeddings");
  });

  it("Anthropic reports embeddings: false and refuses an embedding request without sending anything", async () => {
    const f = countingFetch({});
    const c = new PiModelClient(PROVIDERS[3]!.config, { fetch: f.fetch });
    expect(c.capabilities().embeddings).toBe(false);
    expect((await failure(c.embed({ input: ["a"] }))).kind).toBe("unsupported_capability");
    expect(f.requests).toEqual([]);
  });

  it("a vector of the wrong dimension, a wrong count, or ragged vectors is a provider_error, not stored data", async () => {
    const p = PROVIDERS[0]!;
    const cases: [number[][], number | undefined][] = [[[[1, 2], [3, 4]], 3], [[[1, 2, 3]], undefined], [[[1, 2], [1]], undefined]];
    for (const [vectors, dimensions] of cases) {
      const f = countingFetch({ [p.origin]: embedReply(vectors) });
      const error = await failure(new PiModelClient({ ...p.config, model: "e", ...(dimensions ? { dimensions } : {}) }, { fetch: f.fetch }).embed({ input: ["a", "b"] }));
      expect(error.kind).toBe("provider_error");
    }
  });

  it("retries a 429 and maps errors like chat; an over-budget input is cut and flagged", async () => {
    const p = PROVIDERS[0]!;
    const f = countingFetch({ [p.origin]: [() => p.error(429, { "retry-after": "1" }), embedReply([[1, 2]])] });
    const s = sleeps();
    const c = new PiModelClient({ ...p.config, model: "e", capabilities: { embeddingInputLimit: 100 } }, { fetch: f.fetch, sleep: s.sleep });
    const result = await c.embed({ input: ["z".repeat(5_000)] });
    expect(s.waits).toEqual([1000]);
    expect(result.truncated).toBe(true);
    expect(String(f.requests[1]!.body.input[0]).length).toBeLessThan(400);
    const bad = countingFetch({ [p.origin]: () => p.error(401) });
    expect((await failure(new PiModelClient({ ...p.config, model: "e" }, { fetch: bad.fetch }).embed({ input: ["a"] }))).kind).toBe("unauthorized");
    const down = countingFetch({ [p.origin]: () => { throw new TypeError("down"); } });
    const network = await failure(new PiModelClient({ ...p.config, model: "e" }, { fetch: down.fetch }).embed({ input: ["a"] }));
    expect(network.hint).toContain("OLLAMA_ORIGINS=moz-extension://*");
  });
});
