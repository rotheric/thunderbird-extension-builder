import { describe, expect, it } from "vitest";
import { createJsonSchemaValidator, PiModelClient } from "../../src/adapters/pi";
import { PromptExecutorImpl, outputSchemaFromJson } from "../../src/application";
import { ModelError, type BatchOptions, type ModelCapabilities, type ModelClient, type ModelRequest, type ModelResponse, type Logger } from "../../src/domain";
import { countingFetch } from "../adapters/models/fetch-double";
import { PROVIDERS } from "../adapters/models/providers";

describe("Structured output retry", () => {
  // Gate remediation, round 3: a native request the provider refuses with HTTP 400 is redone once as prompt+validate, and a
  // cancelled in-flight item reports the attempts it really made.

  const verdict = { type: "object", properties: { label: { type: "string", enum: ["spam", "ham"] } }, required: ["label"], additionalProperties: false };
  const schema = outputSchemaFromJson<{ label: string }>(verdict, createJsonSchemaValidator());
  const reply = (text: string): ModelResponse => ({ text, toolCalls: [], stopReason: "stop", truncated: false });
  const caps = (structuredOutput: boolean): ModelCapabilities => ({ toolCalling: true, structuredOutput, embeddings: false, contextBudget: 8192, maxOutputTokens: 2048, embeddingInputLimit: 0 });
  const refused = (status: number, kind: ModelError["kind"] = "invalid_request") => new ModelError({ kind, provider: "anthropic", status, message: "schema rejected" });
  const itemOf = (request: ModelRequest) => /<item>\n([\s\S]*?)\n<\/item>/.exec(request.messages[0]!.text)![1]!;

  function double(handler: (request: ModelRequest, call: number) => Promise<ModelResponse> | ModelResponse, structuredOutput = true) {
    const requests: ModelRequest[] = [];
    const client: ModelClient = {
      capabilities: () => caps(structuredOutput),
      async complete(request) {
        requests.push(request);
        return handler(request, requests.length);
      },
      // eslint-disable-next-line require-yield
      async *stream() {
        throw new Error("unused");
      },
      async embed() {
        throw new Error("unused");
      },
    };
    return { client, requests };
  }
  const run = (client: ModelClient, items: string[], options: BatchOptions = {}) => new PromptExecutorImpl({ models: async () => client }).run({ instructions: "Classify the mail.", schema, items, render: (s) => s, options });

  describe("HTTP 400 on a native request: redone once as prompt+validate", () => {
    it("the item succeeds in prompt+validate, the schema is printed into the instructions, and the mode is recorded", async () => {
      const { client, requests } = double((request) => (request.responseSchema ? Promise.reject(refused(400)) : reply('{"label":"spam"}')));
      const batch = await run(client, ["buy now"]).result;
      expect(requests).toHaveLength(2);
      expect(requests[0]!.responseSchema).toBeDefined();
      expect(requests[1]!.responseSchema).toBeUndefined();
      expect(requests[1]!.systemPrompt).toContain('"enum"');
      expect(batch.results[0]).toMatchObject({ status: "ok", mode: "prompt+validate", value: { label: "spam" }, attempts: 2 });
      expect(batch.mode).toBe("prompt+validate");
    });

    it("once only: when prompt+validate is refused with 400 as well, that is the item's failure and nothing more is sent", async () => {
      const { client, requests } = double(() => Promise.reject(refused(400)));
      const batch = await run(client, ["buy now"]).result;
      expect(requests).toHaveLength(2);
      expect(batch.results[0]).toMatchObject({ status: "error", mode: "prompt+validate", error: { kind: "invalid_request", status: 400 } });
    });

    it.each([
      ["another 4xx", refused(422)],
      ["a 401", refused(401, "unauthorized")],
      ["a 429", refused(429, "rate_limited")],
      ["a 5xx", refused(500, "provider_error")],
      ["a 400 with no kind of invalid_request", refused(400, "forbidden")],
    ])("%s is not redone: one request, the failure is reported with the native mode", async (_name, error) => {
      const { client, requests } = double(() => Promise.reject(error));
      const batch = await run(client, ["x"]).result;
      expect(requests).toHaveLength(1);
      expect(batch.results[0]).toMatchObject({ status: "error", mode: "native", attempts: 1 });
    });

    it("the redo does not use up the re-asks: with maxRetries 1 an invalid reply is still re-asked once", async () => {
      const { client, requests } = double((request, call) => (request.responseSchema ? Promise.reject(refused(400)) : reply(call === 2 ? "not json" : '{"label":"ham"}')));
      const batch = await run(client, ["x"], { maxRetries: 1 }).result;
      expect(requests).toHaveLength(3);
      expect(batch.results[0]).toMatchObject({ status: "ok", mode: "prompt+validate", attempts: 3 });
    });

    it("what one request was refused for holds for the batch: later items go straight to prompt+validate", async () => {
      const { client, requests } = double((request) => (request.responseSchema ? Promise.reject(refused(400)) : reply('{"label":"spam"}')));
      const batch = await run(client, ["a", "b", "c"], { concurrency: 1 }).result;
      expect(requests.map((r) => r.responseSchema !== undefined)).toEqual([true, false, false, false]);
      expect(batch.results.map((r) => r.mode)).toEqual(["prompt+validate", "prompt+validate", "prompt+validate"]);
      expect(batch).toMatchObject({ done: 3, failed: 0 });
    });
  });

  describe("a cancelled item reports the attempts it made", () => {
    it("in-flight items carry their real count; an item never dispatched reports 0", async () => {
      const calls = new Map<string, number>();
      const { client, requests } = double((request) => {
        const item = itemOf(request);
        const n = (calls.get(item) ?? 0) + 1;
        calls.set(item, n);
        if (item === "first" && n === 1) return reply("not json"); // invalid: re-asked
        return new Promise<ModelResponse>(() => {}); // the second request of "first" and the only one of "second" hang
      });
      const batch = run(client, ["first", "second", "third"], { concurrency: 2, itemTimeoutMs: 0 });
      while (requests.length < 3) await new Promise((r) => setTimeout(r, 1));
      batch.cancel();
      const result = await batch.result;
      expect(result.status).toBe("cancelled");
      expect(result.results.map((r) => [r.status, r.attempts])).toEqual([
        ["cancelled", 2],
        ["cancelled", 1],
        ["cancelled", 0],
      ]);
    });

    it("an item that timed out reports its attempts too", async () => {
      let call = 0;
      const { client } = double(() => (++call === 1 ? reply("not json") : new Promise<ModelResponse>(() => {})));
      const result = await run(client, ["slow"], { itemTimeoutMs: 20, abandonGraceMs: 0 }).result;
      expect(result.results[0]).toMatchObject({ status: "timeout", attempts: 2 });
    });
  });
});

describe("Failure logging", () => {
  // Gate remediation, round 4: nothing a provider wrote reaches the log, an item reports the mode it last ran in, a native 400
  // switches only the refused item unless it points at the structured-output parameter, and batch options are validated.

  const SENTINEL = "SENTINEL-mail-text-4f9a: invoice for Ms. Example, IBAN DE00 0000";
  const verdict = { type: "object", properties: { label: { type: "string", enum: ["spam", "ham"] } }, required: ["label"], additionalProperties: false };
  const schema = outputSchemaFromJson<{ label: string }>(verdict, createJsonSchemaValidator());
  const reply = (text: string): ModelResponse => ({ text, toolCalls: [], stopReason: "stop", truncated: false });
  const caps = (structuredOutput: boolean): ModelCapabilities => ({ toolCalling: true, structuredOutput, embeddings: false, contextBudget: 8192, maxOutputTokens: 2048, embeddingInputLimit: 0 });
  const refused = (message: string, status = 400) => new ModelError({ kind: "invalid_request", provider: "anthropic", status, message: `anthropic HTTP ${status}: invalid_request: ${message}` });
  const GENERIC = "this model does not accept that parameter combination";

  function logSink() {
    const entries: { level: string; message: string; fields?: Record<string, unknown> }[] = [];
    const at = (level: string) => (message: string, fields?: Record<string, unknown>) => void entries.push({ level, message, ...(fields ? { fields } : {}) });
    const logger: Logger = { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
    return { logger, entries, text: () => JSON.stringify(entries) };
  }

  function double(handler: (request: ModelRequest, call: number) => Promise<ModelResponse> | ModelResponse, structuredOutput = true) {
    const requests: ModelRequest[] = [];
    const client: ModelClient = {
      capabilities: () => caps(structuredOutput),
      async complete(request) {
        requests.push(request);
        return handler(request, requests.length);
      },
      // eslint-disable-next-line require-yield
      async *stream() {
        throw new Error("unused");
      },
      async embed() {
        throw new Error("unused");
      },
    };
    return { client, requests };
  }
  const run = (client: ModelClient, items: string[], options: BatchOptions = {}, logger?: Logger) =>
    new PromptExecutorImpl({ models: async () => client, ...(logger ? { logger } : {}) }).run({ instructions: "Classify the mail.", schema, items, render: (s) => s, options });
  const itemOf = (request: ModelRequest) => /<item>\n([\s\S]*?)\n<\/item>/.exec(request.messages[0]!.text)![1]!;
  const native = (requests: ModelRequest[]) => requests.map((r) => r.responseSchema !== undefined);

  describe("the log never carries what a provider or a callback wrote (AC-SEC-2)", () => {
    it("a provider 400 whose message echoes mail text: structured metadata is logged, the message is not", async () => {
      const sink = logSink();
      const { client } = double((request) => (request.responseSchema ? Promise.reject(refused(`could not process ${SENTINEL}`)) : reply('{"label":"ham"}')));
      const batch = await run(client, [SENTINEL], {}, sink.logger).result;
      expect(batch.results[0]).toMatchObject({ status: "ok", mode: "prompt+validate" });
      expect(sink.text()).not.toContain("SENTINEL");
      expect(sink.text()).not.toContain("IBAN");
      expect(sink.entries.find((e) => e.message.includes("refused with HTTP 400"))?.fields).toMatchObject({ index: 0, provider: "anthropic", status: 400, errorKind: "invalid_request" });
    });

    it("a throwing onProgress callback that quotes an item: only the kind of error is logged", async () => {
      const sink = logSink();
      const { client } = double(() => reply('{"label":"ham"}'));
      const batch = await run(client, ["x"], { onProgress: () => { throw new Error(`while handling ${SENTINEL}`); } }, sink.logger).result;
      expect(batch.done).toBe(1);
      expect(sink.entries.some((e) => e.message.includes("onProgress threw"))).toBe(true);
      expect(sink.text()).not.toContain("SENTINEL");
    });

    it.each(PROVIDERS.map((p) => [p.name, p] as const))("%s: a 400 (and a failed redo) with the sentinel in the provider's message reaches no log, from the client down", async (_name, p) => {
      const sink = logSink();
      const body = () => new Response(JSON.stringify({ error: { message: `bad request: ${SENTINEL}`, type: "invalid_request_error" } }), { status: 400, headers: { "content-type": "application/json" } });
      const fetchDouble = countingFetch({ [p.origin]: body });
      const client = new PiModelClient(p.config, { fetch: fetchDouble.fetch, sleep: async () => {}, logger: sink.logger });
      const batch = await new PromptExecutorImpl({ models: async () => client, logger: sink.logger }).run({ instructions: "Classify.", schema, items: [SENTINEL], render: (s) => s, options: { maxRetries: 0 } }).result;
      expect(batch.results[0]).toMatchObject({ status: "error", error: { kind: "invalid_request", status: 400 } });
      expect(sink.text()).not.toContain("SENTINEL");
    });
  });

  describe("an item reports the mode of its own last dispatch (timeout, cancellation, unexpected error)", () => {
    /** Item 0 is refused natively with a message that names the parameter (the batch switches), item 1 is in flight natively meanwhile. */
    function scenario(second: (request: ModelRequest, signal: AbortSignal | undefined, gate: Promise<void>) => Promise<ModelResponse>) {
      let open!: () => void;
      const gate = new Promise<void>((resolve) => (open = resolve));
      const harness = double((request) => {
        const item = itemOf(request);
        if (item === "first") return request.responseSchema ? Promise.reject(refused("response_format is not supported by this model")) : reply('{"label":"ham"}');
        return second(request, request.signal, gate);
      });
      return { ...harness, open };
    }
    const never = () => new Promise<ModelResponse>(() => {});

    it("timeout: the item whose native call hung reports native although the batch has switched", async () => {
      const { client, requests } = scenario(never);
      const batch = await run(client, ["first", "second"], { concurrency: 2, itemTimeoutMs: 40, abandonGraceMs: 0 }).result;
      expect(batch.mode).toBe("prompt+validate");
      expect(batch.results[0]).toMatchObject({ status: "ok", mode: "prompt+validate" });
      expect(batch.results[1]).toMatchObject({ status: "timeout", mode: "native", attempts: 1 });
      expect(native(requests)).toEqual([true, true, false]);
    });

    it("cancellation: an in-flight native item reports native", async () => {
      const { client, requests } = scenario(never);
      const handle = run(client, ["first", "second"], { concurrency: 2, itemTimeoutMs: 0 });
      while (requests.length < 3) await new Promise((r) => setTimeout(r, 1));
      await new Promise((r) => setTimeout(r, 5));
      handle.cancel();
      const batch = await handle.result;
      expect(batch.results[1]).toMatchObject({ status: "cancelled", mode: "native", attempts: 1 });
    });

    it("unexpected error: an item that fails with a plain Error after the switch reports native", async () => {
      const { client, requests, open } = scenario((_request, _signal, gate) => gate.then(() => Promise.reject(new Error("boom"))));
      const handle = run(client, ["first", "second"], { concurrency: 2, itemTimeoutMs: 0 });
      while (requests.length < 3) await new Promise((r) => setTimeout(r, 1));
      open();
      const batch = await handle.result;
      expect(batch.results[1]).toMatchObject({ status: "error", mode: "native", error: { kind: "unexpected" }, attempts: 1 });
    });
  });

  describe("a native 400 switches only the refused item, unless it concerns the structured-output parameter", () => {
    const handler = (message: string) => (request: ModelRequest) => (request.responseSchema && itemOf(request).startsWith("bad") ? Promise.reject(refused(message)) : reply('{"label":"spam"}'));

    it("one item's non-schema 400 leaves the other items native", async () => {
      const { client, requests } = double(handler(GENERIC));
      const batch = await run(client, ["bad one", "b", "c"], { concurrency: 1 }).result;
      expect(native(requests)).toEqual([true, false, true, true]);
      expect(batch.results.map((r) => r.mode)).toEqual(["prompt+validate", "native", "native"]);
      expect(batch).toMatchObject({ mode: "native", done: 3, failed: 0 });
    });

    it.each(["output_config.format is invalid", "response_format rejected", "invalid json_schema", "the schema is too complex", "Schema not supported"])("%s: the whole batch switches", async (message) => {
      const { client, requests } = double(handler(message));
      const batch = await run(client, ["bad one", "b", "c"], { concurrency: 1 }).result;
      expect(native(requests)).toEqual([true, false, false, false]);
      expect(batch).toMatchObject({ mode: "prompt+validate", done: 3 });
    });

    it("two different items refused natively switch the batch", async () => {
      const { client, requests } = double(handler(GENERIC));
      const batch = await run(client, ["bad 1", "bad 2", "c", "d"], { concurrency: 1 }).result;
      expect(native(requests)).toEqual([true, false, true, false, false, false]);
      expect(batch).toMatchObject({ mode: "prompt+validate", done: 4 });
      expect(batch.results.map((r) => r.mode)).toEqual(["prompt+validate", "prompt+validate", "prompt+validate", "prompt+validate"]);
    });
  });

  describe("batch options are validated up front", () => {
    const { client } = double(() => reply('{"label":"ham"}'));
    const names = ["concurrency", "maxRetries", "itemTimeoutMs", "abandonGraceMs"] as const;

    it.each(names.flatMap((name) => [NaN, Infinity, -Infinity, -1].map((value) => [name, value] as const)))("%s: %s throws a RangeError synchronously", (name, value) => {
      expect(() => run(client, ["x"], { [name]: value })).toThrow(RangeError);
    });

    it.each(names)("%s: a non-number throws a TypeError synchronously", (name) => {
      expect(() => run(client, ["x"], { [name]: "3" } as never)).toThrow(TypeError);
    });

    it("concurrency 0 is out of range; 0 is a valid timeout, grace and retry count", async () => {
      expect(() => run(client, ["x"], { concurrency: 0 })).toThrow(RangeError);
      const batch = await run(client, ["x"], { itemTimeoutMs: 0, abandonGraceMs: 0, maxRetries: 0 }).result;
      expect(batch.done).toBe(1);
    });
  });
});
