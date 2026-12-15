// A keyword-answering model double for the prompt filter: it reads the delimited message out of the request and answers
// `{matches, reason}` the way a model told "does the email mention <word>?" would.
import type { ModelCapabilities, ModelClient, ModelRequest, ModelResponse } from "../../src/domain";
import { ModelError } from "../../src/domain";

const caps: ModelCapabilities = { toolCalling: true, structuredOutput: false, embeddings: false, contextBudget: 100_000, maxOutputTokens: 2048, embeddingInputLimit: 0 };
const reply = (text: string): ModelResponse => ({ text, toolCalls: [], stopReason: "stop", truncated: false });

export const itemOf = (request: ModelRequest): string => /<item>\n([\s\S]*?)\n<\/item>/.exec(request.messages[0]!.text)![1]!;

export interface KeywordModel extends ModelClient {
  requests: ModelRequest[];
  maxInFlight: number;
}

/**
 * Answers true when the item contains `keyword`. `garbage(item)` makes the answer unusable (not JSON); `fail(item)` makes the
 * call raise a provider error: both end as per-item errors.
 */
export function keywordModel(keyword: string, options: { garbage?: (item: string) => boolean; fail?: (item: string) => boolean; delayMs?: number } = {}): KeywordModel {
  let inFlight = 0;
  const model: KeywordModel = {
    requests: [],
    maxInFlight: 0,
    capabilities: () => caps,
    async complete(request) {
      model.requests.push(request);
      inFlight++;
      model.maxInFlight = Math.max(model.maxInFlight, inFlight);
      try {
        if (options.delayMs) {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, options.delayMs);
            request.signal?.addEventListener("abort", () => {
              clearTimeout(t);
              reject(new ModelError({ kind: "aborted", provider: "ollama", message: "aborted" }));
            });
          });
        }
        const item = itemOf(request);
        if (options.fail?.(item)) throw new ModelError({ kind: "provider_error", provider: "ollama", message: "the provider failed", status: 500 });
        if (options.garbage?.(item)) return reply("I cannot decide.");
        const hit = item.includes(keyword);
        return reply(JSON.stringify({ matches: hit, reason: hit ? `mentions ${keyword}` : `does not mention ${keyword}` }));
      } finally {
        inFlight--;
      }
    },
    // eslint-disable-next-line require-yield
    async *stream() {
      throw new Error("the executor completes, it does not stream");
    },
    async embed() {
      throw new Error("unused");
    },
  };
  return model;
}
