import { ModelNotConfiguredError, endpointUrlProblem, type Logger, type ModelCapabilities, type ModelClient, type ModelConfig, type ModelResolver, type ModelRole, type ProviderKind, type SettingsStorage } from "../domain";

const PROVIDERS: readonly ProviderKind[] = ["ollama", "openai-compatible", "openai", "anthropic"];
const ROLES: readonly ModelRole[] = ["generative", "embedding"];

/** One storage key per role: the two configurations are stored, changed and cleared independently (AC-MODEL-2). */
export const MODEL_SETTINGS_KEYS: Readonly<Record<ModelRole, string>> = Object.freeze({ generative: "tbas.model.generative", embedding: "tbas.model.embedding" });

export class ModelSettingsError extends Error {
  override readonly name = "ModelSettingsError";
}

/**
 * The user's generative and embedding model configurations in `storage.local` (Decision 9: the API key sits next to the
 * rest, and the privacy doc says plainly that this is not an OS vault). `capabilitiesOf` supplies the capability table, so
 * a provider without an embedding API (Anthropic) is refused for the embedding role instead of being offered because it
 * can chat.
 */
export class ModelSettingsStore {
  readonly #storage: SettingsStorage;
  readonly #capabilitiesOf: (config: ModelConfig) => ModelCapabilities;
  readonly #logger: Logger | undefined;

  constructor(options: { storage: SettingsStorage; capabilitiesOf: (config: ModelConfig) => ModelCapabilities; logger?: Logger }) {
    this.#storage = options.storage;
    this.#capabilitiesOf = options.capabilitiesOf;
    this.#logger = options.logger;
  }

  async get(role: ModelRole): Promise<ModelConfig | undefined> {
    const stored = await this.#storage.get(MODEL_SETTINGS_KEYS[role]);
    if (stored === undefined || stored === null) return undefined;
    try {
      return this.#validate(role, stored);
    } catch (error) {
      // A damaged record is treated as "not configured" and reported; the credential is never part of the message.
      this.#logger?.warn("stored model configuration is invalid and was ignored", { role, reason: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  async set(role: ModelRole, config: ModelConfig): Promise<void> {
    await this.#storage.set(MODEL_SETTINGS_KEYS[role], this.#validate(role, config));
  }

  async clear(role: ModelRole): Promise<void> {
    await this.#storage.remove(MODEL_SETTINGS_KEYS[role]);
  }

  #validate(role: ModelRole, input: unknown): ModelConfig {
    if (!ROLES.includes(role)) throw new ModelSettingsError(`unknown model role: ${String(role)}`);
    if (typeof input !== "object" || input === null || Array.isArray(input)) throw new ModelSettingsError("a model configuration must be an object");
    const c = input as Record<string, unknown>;
    const provider = c.provider;
    if (typeof provider !== "string" || !PROVIDERS.includes(provider as ProviderKind)) throw new ModelSettingsError(`unknown provider: ${JSON.stringify(provider)}`);
    if (typeof c.model !== "string" || c.model.trim() === "") throw new ModelSettingsError("a model name is required");
    const out: ModelConfig = { provider: provider as ProviderKind, model: c.model };
    if (c.baseUrl !== undefined) {
      if (typeof c.baseUrl !== "string") throw new ModelSettingsError("baseUrl must be an http(s) URL");
      const problem = endpointUrlProblem(c.baseUrl);
      if (problem !== undefined) throw new ModelSettingsError(problem);
      out.baseUrl = c.baseUrl;
    }
    if (provider === "openai-compatible" && out.baseUrl === undefined) throw new ModelSettingsError("an OpenAI-compatible endpoint needs a baseUrl");
    if (c.apiKey !== undefined) {
      if (typeof c.apiKey !== "string") throw new ModelSettingsError("apiKey must be a string");
      out.apiKey = c.apiKey;
    }
    for (const field of ["maxRetries", "contextBudget", "dimensions"] as const) {
      const value = c[field];
      if (value === undefined) continue;
      if (typeof value !== "number" || !Number.isInteger(value) || value < (field === "maxRetries" ? 0 : 1)) throw new ModelSettingsError(`${field} must be a ${field === "maxRetries" ? "non-negative" : "positive"} integer`);
      out[field] = value;
    }
    if (c.capabilities !== undefined) {
      if (typeof c.capabilities !== "object" || c.capabilities === null || Array.isArray(c.capabilities)) throw new ModelSettingsError("capabilities must be an object");
      out.capabilities = { ...(c.capabilities as Partial<ModelCapabilities>) };
    }
    if (role === "embedding" && !this.#capabilitiesOf(out).embeddings) throw new ModelSettingsError(`${provider} has no embedding API: it cannot be the embedding provider`);
    return out;
  }
}

/**
 * The `ModelResolver` the services use: the configuration of the asked role from the store, turned into a client by
 * `create` (the composition root passes the Pi adapter). Each role resolves on its own; nothing is ever resolved from the
 * other role as a fallback. A role without configuration rejects with `ModelNotConfiguredError`.
 */
export function createModelResolver(options: { settings: ModelSettingsStore; create: (config: ModelConfig) => ModelClient }): ModelResolver {
  const cache = new Map<string, { key: string; client: ModelClient }>();
  return async (role, request) => {
    const stored = await options.settings.get(role);
    if (!stored) throw new ModelNotConfiguredError(role);
    const config = configForModel(stored, request?.model);
    const key = JSON.stringify(config);
    const slot = `${role}:${request?.model ?? ""}`;
    const hit = cache.get(slot);
    if (hit && hit.key === key) return hit.client;
    const client = options.create(config);
    cache.set(slot, { key, client });
    return client;
  };
}

/** The configuration a request for `model` (another model id of the stored provider, or none) runs on. */
export function configForModel(stored: ModelConfig, model: string | undefined): ModelConfig {
  // The stored capability overrides and context budget describe the stored model only: another model id gets the provider's defaults.
  return model && model !== stored.model ? withoutModelSpecifics({ ...stored, model }) : stored;
}

function withoutModelSpecifics(config: ModelConfig): ModelConfig {
  const { capabilities: _capabilities, contextBudget: _contextBudget, ...rest } = config;
  return rest;
}
