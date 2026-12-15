// Builds the Pi `Models` collection for one configured provider. Pi types stay inside
// src/adapters/pi: nothing exported from index.ts mentions them.
//
// Import discipline (AC-FEAS-2): only these Pi subpaths may be imported here:
//   @earendil-works/pi-ai/models
//   @earendil-works/pi-ai/providers/openai
//   @earendil-works/pi-ai/providers/anthropic
//   @earendil-works/pi-ai/api/openai-completions.lazy
// `check:bundle` fails the build when a module outside @earendil-works/* imports any other pi-ai
// module, or the pi-ai root as a value (an import-edge allowlist). The pi-ai root itself stays in the
// bundle because pi-agent-core, a Pi package, imports it; Pi packages are not restricted by edge.
// A deny-list of known-bad pi-ai modules (oauth, bedrock, compat, ...) runs as a second layer.
import type { Api, Model } from "@earendil-works/pi-ai";
import { createModels, createProvider, type MutableModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { endpointUrlProblem, type ModelCapabilities, type ModelConfig } from "../../domain";
import { LOCAL_DUMMY_API_KEY, OLLAMA_DEFAULT_BASE_URL } from "../models";

export { LOCAL_DUMMY_API_KEY, OLLAMA_DEFAULT_BASE_URL };

export interface PiBinding {
  models: MutableModels;
  model: Model<Api>;
  apiKey: string | undefined;
}

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/**
 * `fetch` is injectable so tests feed canned provider bodies through it (decision 19), and so a
 * provider request always goes through the extension's own `fetch`.
 */
export function bindModel(config: ModelConfig, capabilities?: ModelCapabilities): PiBinding {
  // The settings store refuses these at entry; this is the second line for a config that reaches the adapter another way.
  const problem = config.baseUrl === undefined ? undefined : endpointUrlProblem(config.baseUrl);
  if (problem !== undefined) throw new Error(problem);
  // The default auth context reads process.env and node:fs; neither exists in an extension.
  const models = createModels({ authContext: { env: async () => undefined, fileExists: async () => false } });

  if (config.provider === "openai" || config.provider === "anthropic") {
    models.setProvider(config.provider === "openai" ? openaiProvider() : anthropicProvider());
    const known = models.getModel(config.provider, config.model);
    if (!known) throw new Error(`unknown ${config.provider} model "${config.model}" in Pi's catalog`);
    // A configured baseUrl is honoured by cloning the catalog model with it replaced: Pi builds the
    // request URL from `model.baseUrl`, so the clone sends everything to the configured endpoint. (Pi puts the request path
    // before a base URL's query: `https://gw/v1?api-version=1` is called as `https://gw/v1/chat/completions?api-version=1`,
    // the same shape `embeddingsUrl` builds for embeddings.)
    const model: Model<Api> = config.baseUrl ? { ...known, baseUrl: config.baseUrl } : known;
    return { models, model, apiKey: config.apiKey };
  }

  const baseUrl = config.baseUrl ?? (config.provider === "ollama" ? OLLAMA_DEFAULT_BASE_URL : undefined);
  if (!baseUrl) throw new Error("openai-compatible provider needs a baseUrl");
  const providerId = config.provider === "ollama" ? "ollama" : "openai-compatible";
  const model: Model<"openai-completions"> = {
    id: config.model,
    name: config.model,
    api: "openai-completions",
    provider: providerId,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: 128_000,
    maxTokens: capabilities?.maxOutputTokens ?? 8_192,
    // Ollama, vLLM and friends reject `developer` role and reasoning_effort.
    compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
  };
  models.setProvider(
    createProvider({
      id: providerId,
      name: providerId,
      baseUrl,
      auth: { apiKey: { name: providerId, resolve: async () => ({ auth: {} }) } },
      models: [model],
      api: openAICompletionsApi(),
    }),
  );
  const key = config.apiKey ?? (config.provider === "ollama" ? LOCAL_DUMMY_API_KEY : undefined);
  return { models, model, apiKey: key ?? LOCAL_DUMMY_API_KEY };
}
