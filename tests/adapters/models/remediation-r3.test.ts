// Gate remediation, round 3: model and embedding requests never follow a redirect, and a cut to the context budget keeps
// the item's closing delimiter.
import { describe, expect, it } from "vitest";
import { PiAgentRuntime, PiModelClient, createJsonSchemaValidator } from "../../../src/adapters/pi";
import { TRUNCATION_MARKER, estimateTokens, fitToBudget } from "../../../src/adapters/models";
import { PromptExecutorImpl, outputSchemaFromJson } from "../../../src/application";
import { ModelError, type ChatMessage, type ModelConfig } from "../../../src/domain";
import { scriptedFetch, sse, streamResponse } from "../pi/recorded";
import { countingFetch } from "./fetch-double";
import { PROVIDERS } from "./providers";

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
