// AC-MODEL-2: capabilities come from a static per-provider table plus a per-model user override for Ollama and
// OpenAI-compatible endpoints; the defaults are recorded in docs/capabilities.md; Anthropic reports embeddings: false.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DEFAULT_CAPABILITIES, OVERRIDABLE_PROVIDERS, PROVIDER_KINDS, resolveCapabilities } from "../../../src/adapters/models";
import type { ModelCapabilities, ProviderKind } from "../../../src/domain";

const docs = readFileSync(join(import.meta.dirname, "../../../docs/capabilities.md"), "utf8");

/** The "## Defaults" table of docs/capabilities.md. */
function docsTable(): Record<string, ModelCapabilities> {
  const section = /^## Defaults\n([\s\S]*?)(?=^## )/m.exec(docs)![1]!;
  const rows = section.split("\n").filter((l) => /^\|/.test(l)).slice(2);
  const out: Record<string, ModelCapabilities> = {};
  for (const row of rows) {
    const [provider, tools, structured, embeddings, budget, output, embedLimit] = row.split("|").slice(1, -1).map((c) => c.trim());
    out[provider!] = { toolCalling: tools === "yes", structuredOutput: structured === "yes", embeddings: embeddings === "yes", contextBudget: Number(budget), maxOutputTokens: Number(output), embeddingInputLimit: Number(embedLimit) };
  }
  return out;
}

describe("the capability table (AC-MODEL-2)", () => {
  it("covers exactly the four providers, and docs/capabilities.md records the very same defaults", () => {
    expect(Object.keys(DEFAULT_CAPABILITIES).sort()).toEqual([...PROVIDER_KINDS].sort());
    expect(docsTable()).toEqual(DEFAULT_CAPABILITIES);
  });

  it("Anthropic reports embeddings: false, however it is configured", () => {
    expect(DEFAULT_CAPABILITIES.anthropic.embeddings).toBe(false);
    expect(resolveCapabilities({ provider: "anthropic" }).embeddings).toBe(false);
    expect(resolveCapabilities({ provider: "anthropic", capabilities: { embeddings: true } }).embeddings).toBe(false);
  });

  it("only Ollama and OpenAI-compatible endpoints take per-model overrides", () => {
    expect([...OVERRIDABLE_PROVIDERS].sort()).toEqual(["ollama", "openai-compatible"]);
    const override = { toolCalling: false, structuredOutput: false, embeddings: false, contextBudget: 1234, maxOutputTokens: 321, embeddingInputLimit: 512 };
    for (const provider of PROVIDER_KINDS) {
      const got = resolveCapabilities({ provider, capabilities: override });
      expect(got).toEqual(OVERRIDABLE_PROVIDERS.has(provider) ? override : DEFAULT_CAPABILITIES[provider]);
    }
  });

  it("the config's own contextBudget applies to every provider; bad values are ignored, not trusted", () => {
    for (const provider of PROVIDER_KINDS) {
      expect(resolveCapabilities({ provider, contextBudget: 5000 }).contextBudget).toBe(5000);
      for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, "9" as unknown as number]) expect(resolveCapabilities({ provider, contextBudget: bad }).contextBudget).toBe(DEFAULT_CAPABILITIES[provider].contextBudget);
    }
    expect(resolveCapabilities({ provider: "ollama", capabilities: { toolCalling: "yes" as unknown as boolean, contextBudget: -1, maxOutputTokens: Number.NaN } })).toEqual(DEFAULT_CAPABILITIES.ollama);
  });

  it("property: resolution never mutates the table, and an override changes only the fields it names", () => {
    const before = JSON.stringify(DEFAULT_CAPABILITIES);
    fc.assert(
      fc.property(
        fc.constantFrom<ProviderKind>("ollama", "openai-compatible"),
        fc.record({ toolCalling: fc.boolean(), contextBudget: fc.integer({ min: 1, max: 1_000_000 }) }, { requiredKeys: [] }),
        (provider, capabilities) => {
          const got = resolveCapabilities({ provider, capabilities });
          expect(got).toEqual({ ...DEFAULT_CAPABILITIES[provider], ...capabilities });
          expect(JSON.stringify(DEFAULT_CAPABILITIES)).toBe(before);
        },
      ),
    );
  });
});
