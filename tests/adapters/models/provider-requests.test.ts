import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PiModelClient, PiAgentRuntime, createJsonSchemaValidator } from "../../../src/adapters/pi";
import { anthropicSchema } from "../../../src/adapters/pi/payload";
import { fitToBudget, TRUNCATION_MARKER, estimateTokens } from "../../../src/adapters/models";
import { ModelError, type ChatMessage, type ModelRequest, type ModelConfig } from "../../../src/domain";
import { countingFetch } from "./fetch-double";
import { PROVIDERS } from "./providers";
import { PromptExecutorImpl, outputSchemaFromJson } from "../../../src/application";
import { scriptedFetch, sse, streamResponse } from "../pi/recorded";

describe("Structured output support", () => {
  // Gate remediation, round 2: the native-schema transform (Anthropic subset, OpenAI object root), the request budget that
  // reserves the tool/schema definitions, the embedding input limit and embedding index handling.


  const [ollama, , openai, anthropic] = PROVIDERS as [(typeof PROVIDERS)[number], unknown, (typeof PROVIDERS)[number], (typeof PROVIDERS)[number]];

  const failure = async (work: Promise<unknown>): Promise<ModelError> => {
    try {
      await work;
    } catch (error) {
      return error as ModelError;
    }
    throw new Error("expected a failure");
  };
  const ask = (responseSchema: ModelRequest["responseSchema"]): ModelRequest => ({ messages: [{ role: "user", text: "hi" }], ...(responseSchema ? { responseSchema } : {}) });

  describe("Anthropic native schema: unsupported constructs are removed, not sent (docs/capabilities.md)", () => {
    const constrained = {
      type: "object",
      description: "d",
      properties: {
        n: { type: "integer", minimum: 0, maximum: 10, description: "count" },
        s: { type: "string", minLength: 1, maxLength: 5, format: "date-time" },
        f: { type: "string", format: "made-up", pattern: "^(?=a)b$" },
        l: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 4 },
        one: { oneOf: [{ type: "string" }, { type: "integer" }] },
        o: { type: "object", properties: { a: { type: "string" } }, additionalProperties: true },
        kept: { type: "array", items: { type: "string" }, minItems: 1 },
      },
      required: ["n"],
    };

    it("a constrained schema: constraints removed into the description, oneOf -> anyOf, formats filtered, objects closed", () => {
      expect(anthropicSchema(constrained)).toEqual({
        type: "object",
        description: "d",
        properties: {
          n: { type: "integer", description: "count {minimum: 0, maximum: 10}" },
          s: { type: "string", format: "date-time", description: "{minLength: 1, maxLength: 5}" },
          f: { type: "string", description: '{format: "made-up", pattern: "^(?=a)b$"}' },
          l: { type: "array", items: { type: "string" }, description: "{minItems: 2, maxItems: 4}" },
          one: { anyOf: [{ type: "string" }, { type: "integer" }] },
          o: { type: "object", properties: { a: { type: "string" } }, additionalProperties: false },
          kept: { type: "array", items: { type: "string" }, minItems: 1 },
        },
        required: ["n"],
        additionalProperties: false,
      });
    });

    it("the request carries the transformed schema; the caller's schema object is not changed", async () => {
      const copy = structuredClone(constrained);
      const f = countingFetch({ [anthropic.origin]: () => anthropic.chat() });
      await new PiModelClient(anthropic.config, { fetch: f.fetch }).complete(ask({ schema: constrained }));
      const sent = f.requests[0]!.body.output_config.format.schema;
      expect(sent).toEqual(anthropicSchema(constrained));
      expect(sent.properties.n.minimum).toBeUndefined();
      expect(sent.properties.one.oneOf).toBeUndefined();
      expect(sent.additionalProperties).toBe(false);
      expect(constrained).toEqual(copy);
    });

    it("an open object that declares properties is closed; a local non-recursive $ref is kept", () => {
      const sent = anthropicSchema({ type: "object", properties: { p: { $ref: "#/$defs/pt" } }, additionalProperties: true, $defs: { pt: { type: "object", properties: { x: { type: "number", minimum: 1 } } } } });
      expect(sent).toEqual({
        type: "object",
        properties: { p: { $ref: "#/$defs/pt" } },
        additionalProperties: false,
        $defs: { pt: { type: "object", properties: { x: { type: "number", description: "{minimum: 1}" } }, additionalProperties: false } },
      });
    });

    it.each([
      ["a map (open object with no declared properties)", { type: "object", properties: { m: { type: "object", additionalProperties: { type: "string" } } } }],
      ["an object with neither properties nor additionalProperties:false", { type: "object" }],
      ["a recursive schema", { type: "object", properties: { next: { $ref: "#/$defs/node" } }, $defs: { node: { type: "object", properties: { next: { $ref: "#/$defs/node" } } } } }],
      ["a mutually recursive schema", { type: "object", properties: { a: { $ref: "#/$defs/a" } }, $defs: { a: { type: "object", properties: { b: { $ref: "#/$defs/b" } } }, b: { type: "object", properties: { a: { $ref: "#/$defs/a" } } } } }],
      ["a root-recursive $ref", { type: "object", properties: { child: { $ref: "#" } } }],
      ["an external $ref", { type: "object", properties: { x: { $ref: "https://example.com/s.json" } } }],
      ["a missing local $ref", { type: "object", properties: { x: { $ref: "#/$defs/nope" } } }],
      ["anyOf beside other keywords", { type: "object", properties: { x: { type: "string", anyOf: [{ pattern: "a" }, { pattern: "b" }] } } }],
      ["a non-object root", { type: "array", items: { type: "string" } }],
    ])("%s: no native form (undefined)", (_name, schema) => {
      expect(anthropicSchema(schema as Record<string, unknown>)).toBeUndefined();
    });

    it("a recursive or open-map schema fails unsupported_capability with nothing sent (the executor then falls back)", async () => {
      for (const schema of [
        { type: "object", properties: { next: { $ref: "#/$defs/node" } }, $defs: { node: { type: "object", properties: { next: { $ref: "#/$defs/node" } } } } },
        { type: "object", additionalProperties: { type: "string" } },
      ]) {
        const f = countingFetch({ [anthropic.origin]: () => anthropic.chat() });
        const error = await failure(new PiModelClient(anthropic.config, { fetch: f.fetch }).complete(ask({ schema })));
        expect(error.kind).toBe("unsupported_capability");
        expect(f.requests).toEqual([]);
      }
    });

    it("property: the transform only widens: nothing it sends carries a keyword outside the supported subset", () => {
      const leaf = fc.oneof(
        fc.record({ type: fc.constant("integer"), minimum: fc.integer(), maximum: fc.integer(), multipleOf: fc.integer({ min: 1, max: 9 }) }, { requiredKeys: ["type"] }),
        fc.record({ type: fc.constant("string"), minLength: fc.nat(9), maxLength: fc.nat(9), format: fc.constantFrom("date", "nonsense") }, { requiredKeys: ["type"] }),
        fc.record({ type: fc.constant("array"), items: fc.constant({ type: "string" }), minItems: fc.nat(5), maxItems: fc.nat(5), uniqueItems: fc.boolean() }, { requiredKeys: ["type", "items"] }),
      );
      fc.assert(
        fc.property(fc.dictionary(fc.constantFrom("a", "b", "c"), leaf, { minKeys: 1 }), (properties) => {
          const sent = JSON.stringify(anthropicSchema({ type: "object", properties }));
          expect(sent).not.toMatch(/"(minimum|maximum|multipleOf|minLength|maxLength|maxItems|uniqueItems)"/);
          expect(sent).not.toMatch(/"format":"nonsense"/);
          expect(sent).not.toMatch(/"minItems":([2-9])/);
        }),
      );
    });
  });

  describe("OpenAI Chat Completions and Responses structured outputs need an object root", () => {
    const nonObjects = [{ type: "array", items: { type: "string" } }, { type: "string" }, { anyOf: [{ type: "object" }, { type: "null" }] }];
    it.each(nonObjects.map((s) => [JSON.stringify(s), s] as const))("%s: unsupported_capability before dispatch, on both APIs", async (_name, schema) => {
      for (const p of [ollama, openai]) {
        const f = countingFetch({ [p.origin]: () => p.chat() });
        const error = await failure(new PiModelClient(p.config, { fetch: f.fetch }).complete(ask({ schema })));
        expect(error.kind).toBe("unsupported_capability");
        expect(f.requests).toEqual([]);
      }
    });

    it("an object root is sent as given, with strict off (so OpenAI's strict subset does not apply)", async () => {
      const schema = { type: "object", properties: { n: { type: "integer", minimum: 1 } }, additionalProperties: true };
      const a = countingFetch({ [ollama.origin]: () => ollama.chat() });
      await new PiModelClient(ollama.config, { fetch: a.fetch }).complete(ask({ schema }));
      expect(a.requests[0]!.body.response_format.json_schema).toMatchObject({ strict: false, schema });
      const b = countingFetch({ [openai.origin]: () => openai.chat() });
      await new PiModelClient(openai.config, { fetch: b.fetch }).complete(ask({ schema }));
      expect(b.requests[0]!.body.text.format).toMatchObject({ type: "json_schema", strict: false, schema });
    });
  });

  describe("the tool definitions and the response schema are reserved from the context budget", () => {
    const bigTool = (chars: number) => ({ name: "t", description: "d".repeat(chars), inputSchema: { type: "object", properties: {} } });
    const config = { ...ollama.config, model: "m" };

    it("definitions that alone exceed the budget: context_exceeded, nothing sent", async () => {
      const f = countingFetch({ [ollama.origin]: () => ollama.chat() });
      const error = await failure(new PiModelClient(config, { fetch: f.fetch }).complete({ messages: [{ role: "user", text: "hi" }], tools: [bigTool(30_000)] }));
      expect(error.kind).toBe("context_exceeded");
      expect(f.requests).toEqual([]);
    });

    it("a budget of 1024 with 2048 reserved for the output leaves no room for a prompt: context_exceeded, nothing sent", async () => {
      const f = countingFetch({ [ollama.origin]: () => ollama.chat() });
      const tight = { ...config, contextBudget: 1024, capabilities: { maxOutputTokens: 2048 } };
      const error = await failure(new PiModelClient(tight, { fetch: f.fetch }).complete({ messages: [{ role: "user", text: "hi" }] }));
      expect(error.kind).toBe("context_exceeded");
      expect(f.requests).toEqual([]);
    });

    it("a response schema that alone exceeds the budget: context_exceeded, nothing sent", async () => {
      const f = countingFetch({ [ollama.origin]: () => ollama.chat() });
      const schema = { type: "object", properties: { x: { type: "string", description: "d".repeat(30_000) } } };
      const error = await failure(new PiModelClient(config, { fetch: f.fetch }).complete(ask({ schema })));
      expect(error.kind).toBe("context_exceeded");
      expect(f.requests).toEqual([]);
    });

    it("messages are fitted into what the definitions leave: 3500 tokens of text fit alone, not beside 3000 tokens of tools", async () => {
      const text = "m".repeat(12_000); // ~3430 tokens; budget 8192 - 2048 output = 6144
      const alone = countingFetch({ [ollama.origin]: () => ollama.chat() });
      expect((await new PiModelClient(config, { fetch: alone.fetch }).complete({ messages: [{ role: "user", text }] })).truncated).toBe(false);
      const withTools = countingFetch({ [ollama.origin]: () => ollama.chat() });
      const response = await new PiModelClient(config, { fetch: withTools.fetch }).complete({ messages: [{ role: "user", text }], tools: [bigTool(10_500)] });
      expect(response.truncated).toBe(true);
      const userChars = JSON.stringify(withTools.requests[0]!.body.messages).length;
      expect(userChars).toBeLessThan(12_000);
    });
  });

  describe("fitToBudget: pinned messages and the minimal correction", () => {
    const item = "i".repeat(3_500); // 1000 tokens
    const reply = "r".repeat(3_500);
    const correction = "c".repeat(3_500);
    const thread = (): ChatMessage[] => [
      { role: "user", text: item, pinned: true },
      { role: "assistant", text: reply },
      { role: "user", text: correction, short: "fix it" },
    ];
    const texts = (r: ReturnType<typeof fitToBudget>) => ("tooLarge" in r ? "tooLarge" : r.messages.map((m) => m.text));

    it("fits whole: untouched", () => {
      expect(texts(fitToBudget({ messages: thread() }, 10_000, 0))).toEqual([item, reply, correction]);
    });
    it("the previous reply goes first", () => {
      expect(texts(fitToBudget({ messages: thread() }, 2_100, 0))).toEqual([item, correction]);
    });
    it("then the correction shrinks to its minimal form; the item stays", () => {
      expect(texts(fitToBudget({ messages: thread() }, 1_100, 0))).toEqual([item, "fix it"]);
    });
    it("the item plus the minimal form not fitting: tooLarge (never an item cut)", () => {
      expect(texts(fitToBudget({ messages: thread() }, 1_000, 0))).toBe("tooLarge");
    });
    it("property: whatever the budget, the pinned item is present in full or the fit fails", () => {
      fc.assert(
        fc.property(fc.integer({ min: 1, max: 6_000 }), fc.integer({ min: 0, max: 500 }), (budget, fixed) => {
          const fit = fitToBudget({ messages: thread() }, budget, 0, fixed);
          if ("tooLarge" in fit) return;
          expect(fit.messages[0]!.text).toBe(item);
        }),
      );
    });
  });

  describe("embedding input limit (not the generative budget)", () => {
    const embedReply = (n: number) => () => new Response(JSON.stringify({ data: Array.from({ length: n }, (_, index) => ({ index, embedding: [1, 2] })) }), { status: 200, headers: { "content-type": "application/json" } });
    const client = (p: (typeof PROVIDERS)[number], extra: object, fetch: typeof globalThis.fetch) => new PiModelClient({ ...p.config, model: "text-embedding-3-small", dimensions: 2, ...extra }, { fetch });

    it("OpenAI text-embedding-3-*: a 12k-token input is cut to 8191 tokens and flagged; one within the limit is untouched", async () => {
      const f = countingFetch({ [openai.origin]: embedReply(2) });
      const out = await client(openai, {}, f.fetch).embed({ input: ["w".repeat(42_000), "short"] }); // ~12000 tokens
      expect(out.truncated).toBe(true);
      const sent = f.requests[0]!.body.input as string[];
      expect(sent[0]!.length).toBe(Math.floor(8_191 * 3.5));
      expect(sent[1]).toBe("short");
      const g = countingFetch({ [openai.origin]: embedReply(1) });
      expect((await client(openai, {}, g.fetch).embed({ input: ["w".repeat(28_000)] })).truncated).toBe(false); // 8000 tokens
    });

    it("Ollama: the conservative default (2048) applies although the generative budget (8192) would admit the input, and a per-model override raises it", async () => {
      const input = ["w".repeat(17_500)]; // 5000 tokens
      const a = countingFetch({ [ollama.origin]: embedReply(1) });
      expect((await client(ollama, {}, a.fetch).embed({ input })).truncated).toBe(true);
      expect((a.requests[0]!.body.input as string[])[0]!.length).toBe(Math.floor(2_048 * 3.5));
      const b = countingFetch({ [ollama.origin]: embedReply(1) });
      expect((await client(ollama, { capabilities: { embeddingInputLimit: 8_192 } }, b.fetch).embed({ input })).truncated).toBe(false);
    });
  });

  describe("embedding response indices", () => {
    const reply = (rows: object[]) => () => new Response(JSON.stringify({ data: rows }), { status: 200, headers: { "content-type": "application/json" } });
    const embed = (rows: object[]) => {
      const f = countingFetch({ [ollama.origin]: reply(rows) });
      return new PiModelClient({ ...ollama.config, model: "e", dimensions: 2 }, { fetch: f.fetch }).embed({ input: ["a", "b", "c"] });
    };
    it("absent indices: positional order", async () => {
      expect((await embed([{ embedding: [1, 1] }, { embedding: [2, 2] }, { embedding: [3, 3] }])).vectors).toEqual([[1, 1], [2, 2], [3, 3]]);
    });
    it("string indices (even numeric ones, reversed) are a provider_error, not positional order", async () => {
      const error = await failure(embed([{ index: "2", embedding: [3, 3] }, { index: "1", embedding: [2, 2] }, { index: "0", embedding: [1, 1] }]));
      expect(error.kind).toBe("provider_error");
    });
    it.each([[null], [true], [[0]], [{}]])("a present but non-integer index %j is a provider_error", async (index) => {
      const error = await failure(embed([{ index, embedding: [1, 1] }, { index: 1, embedding: [2, 2] }, { index: 2, embedding: [3, 3] }]));
      expect(error.kind).toBe("provider_error");
    });
  });
});

describe("Request transport", () => {
  // Gate remediation, round 3: model and embedding requests never follow a redirect, and a cut to the context budget keeps
  // the item's closing delimiter.

  const EVIL = "https://elsewhere.example";
  const failure = async (work: Promise<unknown>): Promise<ModelError> => {
    try {
      await work;
    } catch (error) {
      return error as ModelError;
    }
    throw new Error("expected a failure");
  };

  /** The redirect response a server sends, and a transport that behaves like a real `fetch`: it follows one (re-sending method, headers and body) unless asked not to. */
  const redirect = (status: number, to: string) => new Response(null, { status, headers: { location: to } });
  function followingTransport(inner: ReturnType<typeof countingFetch>): typeof globalThis.fetch {
    const follow = async (input: RequestInfo | URL, init?: RequestInit, hops = 0): Promise<Response> => {
      const response = await inner.fetch(input, init);
      const to = response.headers.get("location");
      const mode = init?.redirect ?? "follow";
      if (mode === "follow" && to && response.status >= 300 && response.status < 400 && hops < 5) return follow(to, init, hops + 1);
      return response;
    };
    return follow as typeof globalThis.fetch;
  }

  describe("a redirect is never followed (the key and the mail text stay with the configured endpoint)", () => {
    it.each(PROVIDERS.map((p) => [p.name, p] as const))("%s chat: a 307 to another origin sends nothing there and fails redirect_blocked", async (_name, p) => {
      const inner = countingFetch({ [p.origin]: () => redirect(307, `${EVIL}/v1/chat/completions`), [EVIL]: () => p.chat() });
      const error = await failure(new PiModelClient(p.config, { fetch: followingTransport(inner), sleep: async () => {} }).complete({ messages: [{ role: "user", text: "secret mail body" }] }));
      expect(inner.count(EVIL)).toBe(0);
      expect(inner.requests).toHaveLength(1); // not even a retry: a redirect is final
      expect(error).toBeInstanceOf(ModelError);
      expect(error.kind).toBe("redirect_blocked");
      expect(error.status).toBe(307);
      expect(error.message).toContain(EVIL);
      expect(error.message).not.toContain("/v1/chat/completions"); // only the origin is named
      if (p.key) expect(error.message).not.toContain(p.key);
    });

    it("every redirect status is refused, same-origin ones included, and the request asked the transport not to follow", async () => {
      const p = PROVIDERS[0]!;
      for (const status of [301, 302, 303, 307, 308]) {
        const modes: (RequestRedirect | undefined)[] = [];
        const inner = countingFetch({ [p.origin]: () => redirect(status, `${p.origin}/v1/other`) });
        const spy: typeof globalThis.fetch = (input, init) => (modes.push(init?.redirect), inner.fetch(input, init));
        const error = await failure(new PiModelClient(p.config, { fetch: followingTransport({ ...inner, fetch: spy }) }).complete({ messages: [{ role: "user", text: "hi" }] }));
        expect(error.kind).toBe("redirect_blocked");
        expect(modes).toEqual(["manual"]);
        expect(inner.requests).toHaveLength(1);
      }
    });

    it("a browser's opaque redirect (what `redirect: manual` yields there) is refused too", async () => {
      const p = PROVIDERS[0]!;
      const opaque = () => {
        const r = new Response(null, { status: 200 });
        Object.defineProperty(r, "type", { value: "opaqueredirect" });
        return r;
      };
      const error = await failure(new PiModelClient(p.config, { fetch: countingFetch({ [p.origin]: opaque }).fetch }).complete({ messages: [{ role: "user", text: "hi" }] }));
      expect(error.kind).toBe("redirect_blocked");
      expect(error.status).toBeUndefined();
    });

    it("a redirect after a 429 retry is still refused, and the earlier 429 is not reported", async () => {
      const p = PROVIDERS[0]!;
      const inner = countingFetch({ [p.origin]: [() => p.error(429, { "retry-after": "1" }), () => redirect(308, `${EVIL}/x`)], [EVIL]: () => p.chat() });
      const error = await failure(new PiModelClient(p.config, { fetch: followingTransport(inner), sleep: async () => {} }).complete({ messages: [{ role: "user", text: "hi" }] }));
      expect(error.kind).toBe("redirect_blocked");
      expect(inner.count(EVIL)).toBe(0);
      expect(inner.requests).toHaveLength(2);
    });

    it.each([PROVIDERS[0]!, PROVIDERS[2]!].map((p) => [p.name, p] as const))("%s embedding: a 308 to another origin sends nothing there", async (_name, p) => {
      const inner = countingFetch({ [p.origin]: () => redirect(308, `${EVIL}/v1/embeddings`), [EVIL]: () => new Response("{}") });
      const error = await failure(new PiModelClient({ ...p.config, model: "embed", dimensions: 2 }, { fetch: followingTransport(inner) }).embed({ input: ["a mail"] }));
      expect(inner.count(EVIL)).toBe(0);
      expect(error.kind).toBe("redirect_blocked");
      expect(inner.requests).toHaveLength(1);
    });

    it("an agent run: the redirect ends the run with a typed failure and nothing reaches the other origin", async () => {
      const p = PROVIDERS[0]!;
      const inner = countingFetch({ [p.origin]: () => redirect(307, `${EVIL}/v1/chat/completions`), [EVIL]: () => p.chat() });
      const run = new PiAgentRuntime(p.config, { fetch: followingTransport(inner) }).run({ prompt: "hello", tools: [] });
      for await (const _ of run.events) void _;
      const result = await run.result;
      expect(result.status).toBe("error");
      expect(result.errorMessage).toMatch(/redirect_blocked/);
      expect(inner.count(EVIL)).toBe(0);
    });
  });

  describe("a cut to the context budget keeps the item's closing delimiter", () => {
    const closing = "\n</item>";
    const long = (n: number) => `<item>\n${"lorem ipsum ".repeat(n)}${closing}`;

    it("fitToBudget: the newest message's head is cut before its `closing`, which survives and is paid for", () => {
      const message: ChatMessage = { role: "user", text: long(2_000), closing };
      const fit = fitToBudget({ systemPrompt: "s", messages: [message] }, 600, 100);
      if ("tooLarge" in fit) throw new Error("expected a fit");
      expect(fit.truncated).toBe(true);
      const text = fit.messages[0]!.text;
      expect(text.endsWith(TRUNCATION_MARKER + closing)).toBe(true);
      expect(text.startsWith("<item>\nlorem")).toBe(true);
      expect(estimateTokens("s") + estimateTokens(text)).toBeLessThanOrEqual(500);
    });

    it("without a `closing` the cut is as before", () => {
      const fit = fitToBudget({ messages: [{ role: "user", text: "x".repeat(10_000) }] }, 600, 100);
      if ("tooLarge" in fit) throw new Error("expected a fit");
      expect(fit.messages[0]!.text.endsWith(TRUNCATION_MARKER)).toBe(true);
    });

    it("through the executor and the real client: a long email's truncated request still ends its item block with </item>", async () => {
      const schema = outputSchemaFromJson<{ label: string }>({ type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false }, createJsonSchemaValidator());
      const config: ModelConfig = { provider: "ollama", model: "m", contextBudget: 700, capabilities: { structuredOutput: false, maxOutputTokens: 100 } };
      const { fetch, requests } = scriptedFetch([streamResponse([sse.role(), sse.text('{"label":"spam"}'), sse.finish("stop"), sse.usage(), sse.done()])]);
      const executor = new PromptExecutorImpl({ models: async () => new PiModelClient(config, { fetch }) });
      const result = await executor.runOne({ schema, instructions: "classify", input: "very long email ".repeat(2_000) });
      expect(result).toMatchObject({ status: "ok", truncated: true });
      const user = (requests[0]!.body.messages as { role: string; content: string }[]).filter((m) => m.role === "user").at(-1)!.content;
      expect(user).toContain(TRUNCATION_MARKER);
      expect(user.endsWith("\n</item>")).toBe(true);
      expect(user.startsWith("<item>\nvery long email")).toBe(true);
    });
  });
});
