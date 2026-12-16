// "Reset kept settings" (S14, deferred finding S10.1): a model form save keeps the stored per-model settings the form does not show (`keepStoredOverrides`),
// so the page names them and offers a reset. The reset is the background's (E3': one trusted `tbas.setup.endpoint` message to `EndpointOps`), bound to what
// the page displayed (the signature and the kept names): another stored state is `stale` and nothing is changed.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MODEL_SETTINGS_KEYS, handleSetupRequest, keepStoredOverrides, modelSignature, storedOverrides, withoutStoredOverrides, type EndpointBackend } from "../../src/application";
import type { ModelConfig } from "../../src/domain";
import { GEN_URL, world } from "./onboarding-rig";

const stored: ModelConfig = { provider: "openai-compatible", baseUrl: GEN_URL, model: "gen-1", apiKey: "k-stored", maxRetries: 0, contextBudget: 4096, capabilities: { toolCalling: false } };
const shown = (c: ModelConfig) => ({ provider: c.provider, model: c.model, baseUrl: c.baseUrl, apiKey: c.apiKey, dimensions: c.dimensions });

describe("the kept settings are named, never their values", () => {
  it("storedOverrides lists the unshown fields that are set, in a fixed order, and the settings model carries exactly those names", async () => {
    expect(storedOverrides(stored)).toEqual(["maxRetries", "contextBudget", "capabilities"]);
    expect(storedOverrides({ provider: "ollama", model: "m" })).toEqual([]);
    const w = world();
    w.configure(stored, w.defaultEmbedding);
    const loaded = await w.startPage().loadSettings();
    expect(loaded.generative.config?.kept).toEqual(["maxRetries", "contextBudget", "capabilities"]);
    expect(loaded.embedding.config).not.toHaveProperty("kept"); // nothing kept: no note, no reset
    expect(JSON.stringify(loaded)).not.toContain("4096");
  });
});

describe("EndpointOps.resetModelOverrides over the page's one trusted message", () => {
  it("drops exactly the kept settings, keeps the key and every shown field, requests no permission, and a later form save keeps nothing", async () => {
    const w = world();
    w.configure(stored);
    w.origins.granted.add("https://gen.example.test/*");
    const page = w.startPage();
    const outcome = await page.setup.resetModelOverrides("generative", modelSignature(stored), ["maxRetries", "contextBudget", "capabilities"]);
    expect(outcome).toMatchObject({ status: "removed" });
    const after = (await w.storage.get(MODEL_SETTINGS_KEYS.generative)) as ModelConfig;
    expect(after).toEqual({ provider: "openai-compatible", baseUrl: GEN_URL, model: "gen-1", apiKey: "k-stored" });
    expect(w.origins.requests).toEqual([]);
    expect(w.origins.removed).toEqual([]); // the endpoint is still in use: its origin is not given up
    expect(await page.setup.saveModel("generative", { provider: "openai-compatible", baseUrl: GEN_URL, model: "gen-1" })).toMatchObject({ status: "saved" });
    expect(storedOverrides((await w.storage.get(MODEL_SETTINGS_KEYS.generative)) as ModelConfig)).toEqual([]);
  });

  // The page displayed `stored` with its three kept names; `now` is what is stored when the click arrives, `kept` what the page named.
  const ALL = ["maxRetries", "contextBudget", "capabilities"];
  it.each([
    ["another model was saved since (another tab)", { ...stored, model: "gen-2" }, ALL],
    ["the endpoint moved since", { ...stored, baseUrl: "https://gen.example.test/v2" }, ALL],
    ["a kept setting was added after the page drew its note", stored, ["maxRetries", "contextBudget"]],
  ] as Array<[string, ModelConfig, string[]]>)("stale when %s: nothing is changed", async (_label, now, kept) => {
    const w = world();
    w.configure(now);
    const page = w.startPage();
    const before = structuredClone(await w.storage.get(MODEL_SETTINGS_KEYS.generative));
    expect(await page.setup.resetModelOverrides("generative", modelSignature(stored), kept)).toMatchObject({ status: "stale" });
    expect(await w.storage.get(MODEL_SETTINGS_KEYS.generative)).toEqual(before);
  });

  it("stale when nothing is configured or nothing is kept", async () => {
    const w = world();
    const page = w.startPage();
    expect(await page.setup.resetModelOverrides("generative", modelSignature(stored), ["maxRetries"])).toMatchObject({ status: "stale" });
    w.configure(shown(stored) as ModelConfig);
    expect(await page.setup.resetModelOverrides("generative", modelSignature(stored), [])).toMatchObject({ status: "stale" });
  });

  it("the message boundary refuses a reset without a signature or without the kept names; EndpointOps is not reached", async () => {
    const calls: string[] = [];
    const backend = new Proxy({} as EndpointBackend, { get: (_t, name: string) => async () => (calls.push(name), { status: "removed", message: "m" }) });
    const deps = { indexing: { clear: async () => {} }, cleaner: { run: async () => ({}) as never }, endpoint: backend, completeOnboarding: async () => ({ status: "completed" }) as never, interactive: () => ({}) as never };
    const sig = modelSignature(stored);
    for (const bad of [{ role: "generative", kept: [] }, { role: "generative", expected: sig }, { role: "generative", expected: sig, kept: [1] }, { role: "other", expected: sig, kept: [] }]) {
      expect(await handleSetupRequest(deps, { type: "tbas.setup.endpoint", op: "model-reset-overrides", ...bad }, true)).toMatchObject({ ok: false, error: "invalid_request" });
    }
    expect(calls).toEqual([]);
    expect(await handleSetupRequest(deps, { type: "tbas.setup.endpoint", op: "model-reset-overrides", role: "generative", expected: sig, kept: ["maxRetries"] }, true)).toMatchObject({ ok: true });
    expect(calls).toEqual(["resetModelOverrides"]);
  });
});

describe("withoutStoredOverrides (property)", () => {
  const config = fc.record(
    {
      provider: fc.constantFrom("ollama" as const, "openai-compatible" as const, "openai" as const),
      model: fc.string({ minLength: 1, maxLength: 8 }),
      baseUrl: fc.constantFrom("https://a.test/v1", "http://localhost:11434/v1"),
      apiKey: fc.string({ minLength: 1, maxLength: 8 }),
      dimensions: fc.integer({ min: 1, max: 4096 }),
      maxRetries: fc.integer({ min: 0, max: 5 }),
      contextBudget: fc.integer({ min: 1, max: 100_000 }),
      capabilities: fc.record({ toolCalling: fc.boolean() }),
    },
    { requiredKeys: ["provider", "model", "baseUrl"] },
  ) as fc.Arbitrary<ModelConfig>;

  it("on the displayed state it leaves every shown field and nothing a later save of the same model would keep; on any other kept list it changes nothing", () => {
    fc.assert(
      fc.property(config, fc.subarray(["maxRetries", "contextBudget", "capabilities"]), (before, otherKept) => {
        const kept = storedOverrides(before);
        const reset = withoutStoredOverrides(before, modelSignature(before), kept);
        if (kept.length === 0) {
          expect(reset).toBeUndefined(); // nothing kept: nothing to reset
          return;
        }
        expect(reset).toBeDefined();
        expect(shown(reset!)).toEqual(shown(before));
        expect(storedOverrides(keepStoredOverrides(reset, { provider: before.provider, model: before.model, ...(before.baseUrl ? { baseUrl: before.baseUrl } : {}) }))).toEqual([]);
        if (otherKept.join() !== kept.join()) expect(withoutStoredOverrides(before, modelSignature(before), otherKept)).toBeUndefined();
      }),
    );
  });
});
