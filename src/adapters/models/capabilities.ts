// The static per-provider capability table (AC-MODEL-2). docs/capabilities.md records the same values and
// tests/adapters/models/capabilities.test.ts pins the two together: change both.
import type { ModelCapabilities, ModelConfig, ProviderKind } from "../../domain";

export const PROVIDER_KINDS: readonly ProviderKind[] = ["ollama", "openai-compatible", "openai", "anthropic"];

export const DEFAULT_CAPABILITIES: Readonly<Record<ProviderKind, Readonly<ModelCapabilities>>> = Object.freeze({
  ollama: Object.freeze({ toolCalling: true, structuredOutput: true, embeddings: true, contextBudget: 8_192, maxOutputTokens: 2_048, embeddingInputLimit: 2_048 }),
  "openai-compatible": Object.freeze({ toolCalling: true, structuredOutput: false, embeddings: true, contextBudget: 8_192, maxOutputTokens: 2_048, embeddingInputLimit: 2_048 }),
  openai: Object.freeze({ toolCalling: true, structuredOutput: true, embeddings: true, contextBudget: 96_000, maxOutputTokens: 4_096, embeddingInputLimit: 8_191 }),
  anthropic: Object.freeze({ toolCalling: true, structuredOutput: true, embeddings: false, contextBudget: 160_000, maxOutputTokens: 4_096, embeddingInputLimit: 0 }),
});

/** The endpoints whose models vary, so a user may override a capability per model. The cloud providers' table rows are fixed. */
export const OVERRIDABLE_PROVIDERS: ReadonlySet<ProviderKind> = new Set<ProviderKind>(["ollama", "openai-compatible"]);

const BOOLEAN_FIELDS = ["toolCalling", "structuredOutput", "embeddings"] as const;
const NUMBER_FIELDS = ["contextBudget", "maxOutputTokens", "embeddingInputLimit"] as const;

/**
 * The capabilities of one configured model: the table row for its provider, then (Ollama / OpenAI-compatible only) the
 * user's per-model overrides, then the config's own `contextBudget`. Overrides of the wrong type or an impossible number are
 * ignored rather than trusted. Anthropic always reports `embeddings: false`.
 */
export function resolveCapabilities(config: Pick<ModelConfig, "provider" | "capabilities" | "contextBudget">): ModelCapabilities {
  const resolved: ModelCapabilities = { ...DEFAULT_CAPABILITIES[config.provider] };
  const overrides = OVERRIDABLE_PROVIDERS.has(config.provider) ? config.capabilities : undefined;
  if (overrides) {
    for (const field of BOOLEAN_FIELDS) if (typeof overrides[field] === "boolean") resolved[field] = overrides[field];
    for (const field of NUMBER_FIELDS) {
      const value = overrides[field];
      if (typeof value === "number" && Number.isFinite(value) && value >= 1) resolved[field] = Math.floor(value);
    }
  }
  if (typeof config.contextBudget === "number" && Number.isFinite(config.contextBudget) && config.contextBudget >= 1) resolved.contextBudget = Math.floor(config.contextBudget);
  return resolved;
}
