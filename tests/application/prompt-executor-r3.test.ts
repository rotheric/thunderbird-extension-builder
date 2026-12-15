// Gate remediation, round 3: a native request the provider refuses with HTTP 400 is redone once as prompt+validate, and a
// cancelled in-flight item reports the attempts it really made.
import { describe, expect, it } from "vitest";
import { createJsonSchemaValidator } from "../../src/adapters/pi";
import { PromptExecutorImpl, outputSchemaFromJson } from "../../src/application";
import { ModelError, type BatchOptions, type ModelCapabilities, type ModelClient, type ModelRequest, type ModelResponse } from "../../src/domain";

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
