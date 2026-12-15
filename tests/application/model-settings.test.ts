// AC-MODEL-2: generative and embedding configurations are stored and resolved independently.
// AC-MODEL-3: with two providers configured, a failure of the selected one produces no fetch to the other.
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { createBrowserSettingsStorage, resolveCapabilities } from "../../src/adapters/models";
import { MODEL_SETTINGS_KEYS, ModelSettingsError, ModelSettingsStore, createLogger, createModelResolver } from "../../src/application";
import { compose } from "../../src/composition";
import { ModelError, ModelNotConfiguredError, type ModelConfig } from "../../src/domain";
import { PROVIDERS, SECRET } from "../adapters/models/providers";
import { countingFetch } from "../adapters/models/fetch-double";
import { FakeAlarms } from "../doubles/ports";
import { allowAllOrigins } from "../doubles/origins";
import { MemorySettingsStorage } from "../doubles/settings-storage";

const store = (storage = new MemorySettingsStorage()) => ({ storage, settings: new ModelSettingsStore({ storage, capabilitiesOf: resolveCapabilities }) });
const ollama: ModelConfig = { provider: "ollama", model: "llama3.2" };
const embedder: ModelConfig = { provider: "openai", model: "text-embedding-3-small", apiKey: SECRET.openai, dimensions: 4 };
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

describe("ModelSettingsStore (AC-MODEL-2)", () => {
  it("stores the two roles under separate keys: setting or clearing one never touches the other", async () => {
    const { storage, settings } = store();
    await settings.set("generative", ollama);
    await settings.set("embedding", embedder);
    expect(await settings.get("generative")).toEqual(ollama);
    expect(await settings.get("embedding")).toEqual(embedder);
    expect([...storage.data.keys()].sort()).toEqual([MODEL_SETTINGS_KEYS.embedding, MODEL_SETTINGS_KEYS.generative].sort());

    storage.writes.length = 0;
    await settings.set("generative", { provider: "anthropic", model: "m", apiKey: SECRET.anthropic });
    expect(storage.writes).toEqual([MODEL_SETTINGS_KEYS.generative]);
    expect(await settings.get("embedding")).toEqual(embedder);
    await settings.clear("embedding");
    expect(await settings.get("embedding")).toBeUndefined();
    expect(await settings.get("generative")).toMatchObject({ provider: "anthropic" });
  });

  it("a role that was never set is undefined, not a copy of the other", async () => {
    const { settings } = store();
    await settings.set("generative", ollama);
    expect(await settings.get("embedding")).toBeUndefined();
  });

  it("refuses a provider without an embedding API for the embedding role, and accepts it for chat", async () => {
    const { settings, storage } = store();
    await expect(settings.set("embedding", { provider: "anthropic", model: "m", apiKey: "k" })).rejects.toThrow(/no embedding API/);
    expect(storage.data.size).toBe(0);
    await expect(settings.set("generative", { provider: "anthropic", model: "m", apiKey: "k" })).resolves.toBeUndefined();
    // A user's override can enable embeddings on a local model, and disable them.
    await expect(settings.set("embedding", { provider: "ollama", model: "e", capabilities: { embeddings: false } })).rejects.toBeInstanceOf(ModelSettingsError);
    await expect(settings.set("embedding", { provider: "ollama", model: "nomic-embed-text" })).resolves.toBeUndefined();
  });

  it.each<[string, unknown]>([
    ["an unknown provider", { provider: "gemini", model: "m" }],
    ["no model", { provider: "ollama", model: " " }],
    ["a non-http baseUrl", { provider: "ollama", model: "m", baseUrl: "file:///etc/passwd" }],
    ["a baseUrl that is no URL", { provider: "ollama", model: "m", baseUrl: "localhost:11434" }],
    ["an OpenAI-compatible endpoint without a baseUrl", { provider: "openai-compatible", model: "m" }],
    ["a negative maxRetries", { provider: "ollama", model: "m", maxRetries: -1 }],
    ["a fractional contextBudget", { provider: "ollama", model: "m", contextBudget: 10.5 }],
    ["a non-string apiKey", { provider: "openai", model: "m", apiKey: 5 }],
    ["not an object", "ollama"],
  ])("rejects %s", async (_why, config) => {
    const { settings, storage } = store();
    await expect(settings.set("generative", config as ModelConfig)).rejects.toBeInstanceOf(ModelSettingsError);
    expect(storage.data.size).toBe(0);
  });

  it("keeps only the known fields, and treats a damaged stored record as unconfigured, logging a reason that holds no credential", async () => {
    const storage = new MemorySettingsStorage();
    const lines: string[] = [];
    const logger = createLogger({ sink: (e) => lines.push(JSON.stringify(e)) });
    const settings = new ModelSettingsStore({ storage, capabilitiesOf: resolveCapabilities, logger });
    await settings.set("generative", { ...ollama, apiKey: SECRET.compat, extra: "ignored" } as ModelConfig);
    expect(Object.keys((await storage.get(MODEL_SETTINGS_KEYS.generative)) as object).sort()).toEqual(["apiKey", "model", "provider"]);
    await storage.set(MODEL_SETTINGS_KEYS.generative, { provider: "nope", model: "m", apiKey: SECRET.compat });
    expect(await settings.get("generative")).toBeUndefined();
    expect(lines.join("\n")).toContain("ignored");
    expect(lines.join("\n")).not.toContain(SECRET.compat);
  });
});

describe("createBrowserSettingsStorage", () => {
  it("reads and writes one key of the storage area, looking the area up when it is used", async () => {
    const area = new Map<string, unknown>();
    const storage = createBrowserSettingsStorage({
      get: (async (key: string | null) => (key === null ? Object.fromEntries(area) : area.has(key) ? { [key]: area.get(key) } : {})) as never,
      set: async (items) => void Object.entries(items).forEach(([k, v]) => area.set(k, v)),
      remove: async (key) => void area.delete(key),
    });
    expect(await storage.get("k")).toBeUndefined();
    await storage.set("k", { a: 1 });
    expect(await storage.get("k")).toEqual({ a: 1 });
    await storage.remove("k");
    expect(await storage.get("k")).toBeUndefined();
    await storage.set("a", 1);
    await storage.set("b", 2);
    expect((await storage.keys()).sort()).toEqual(["a", "b"]);
    // The default area is `browser.storage.local`, which is not touched until used: building it needs no `browser` global.
    expect(() => createBrowserSettingsStorage()).not.toThrow();
  });
});

describe("AC-MODEL-3 through the composition: the selected provider's failure reaches nobody else", () => {
  const ollamaOrigin = PROVIDERS[0]!.origin;
  const openaiOrigin = PROVIDERS[2]!.origin;
  const app = async (routes: Parameters<typeof countingFetch>[0], roles: { generative?: ModelConfig; embedding?: ModelConfig }) => {
    const fetch = countingFetch(routes);
    const storage = new MemorySettingsStorage();
    const c = compose({ alarms: new FakeAlarms(), indexedDB: new IDBFactory(), logger: quiet, settingsStorage: storage, fetch: fetch.fetch, origins: allowAllOrigins, sleep: async () => {} });
    if (roles.generative) await c.models.settings.set("generative", roles.generative);
    if (roles.embedding) await c.models.settings.set("embedding", roles.embedding);
    return { c, fetch };
  };
  const schema = { jsonSchema: { type: "object" }, parse: (v: unknown) => ({ ok: true as const, value: v }) };

  it("Ollama (generative) fails with a network error, OpenAI is configured for embeddings: no fetch ever goes to OpenAI", async () => {
    const down = () => {
      throw new TypeError("NetworkError when attempting to fetch resource.");
    };
    const { c, fetch } = await app({ [ollamaOrigin]: down, [openaiOrigin]: () => new Response("{}") }, { generative: ollama, embedding: embedder });
    const result = await c.context.promptExecutor.runOne({ instructions: "x", schema, input: "hi" });
    expect(result).toMatchObject({ status: "error", error: { kind: "network" } });
    expect((result as { error: { hint?: string } }).error.hint).toContain("OLLAMA_ORIGINS=moz-extension://*");
    await expect((await c.models.resolve("generative")).complete({ messages: [{ role: "user", text: "x" }] })).rejects.toBeInstanceOf(ModelError);
    expect(fetch.count(openaiOrigin)).toBe(0);
    expect(fetch.count(ollamaOrigin)).toBeGreaterThan(0);
    expect([...fetch.byOrigin.keys()]).toEqual([ollamaOrigin]);
  });

  it("the other way round: the OpenAI embedding endpoint fails (401), the Ollama chat endpoint is never contacted", async () => {
    const { c, fetch } = await app({ [ollamaOrigin]: () => new Response("{}"), [openaiOrigin]: () => new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401 }) }, { generative: ollama, embedding: embedder });
    await expect((await c.models.resolve("embedding")).embed({ input: ["a"] })).rejects.toMatchObject({ kind: "unauthorized", provider: "openai", status: 401 });
    expect(fetch.count(ollamaOrigin)).toBe(0);
    expect(fetch.count(openaiOrigin)).toBe(1);
  });

  it("an unconfigured role fails as not configured and sends nothing, rather than borrowing the other role's provider", async () => {
    const { c, fetch } = await app({ [openaiOrigin]: () => new Response("{}") }, { embedding: embedder });
    await expect(c.models.resolve("generative")).rejects.toBeInstanceOf(ModelNotConfiguredError);
    const result = await c.context.promptExecutor.runOne({ instructions: "x", schema, input: "hi" });
    expect(result).toMatchObject({ status: "error", error: { kind: "not_configured" } });
    await expect(c.models.agentRuntime()).rejects.toBeInstanceOf(ModelNotConfiguredError);
    expect(fetch.requests).toEqual([]);
  });

  it("the selected provider is the one configured: the request goes to its endpoint, with its key, and the credential stays out of the log", async () => {
    const lines: string[] = [];
    const fetch = countingFetch({ "http://127.0.0.1:9000": () => PROVIDERS[1]!.chat() });
    const c = compose({ alarms: new FakeAlarms(), indexedDB: new IDBFactory(), settingsStorage: new MemorySettingsStorage(), fetch: fetch.fetch, origins: allowAllOrigins, sleep: async () => {}, logger: createLogger({ sink: (e) => lines.push(JSON.stringify(e)) }) });
    await c.models.settings.set("generative", PROVIDERS[1]!.config);
    const response = await (await c.models.resolve("generative")).complete({ messages: [{ role: "user", text: "hi" }] });
    expect(response.text).toBe("Hello there.");
    expect(fetch.requests[0]!.url).toBe("http://127.0.0.1:9000/v1/chat/completions");
    expect(fetch.requests[0]!.headers.authorization).toBe(`Bearer ${SECRET.compat}`);
    expect(lines.join("\n")).not.toContain(SECRET.compat);
  });

  it("a client is rebuilt when the stored configuration changes, and a model override of the same provider is honoured", async () => {
    const { c, fetch } = await app({ [ollamaOrigin]: () => PROVIDERS[0]!.chat() }, { generative: ollama });
    await (await c.models.resolve("generative")).complete({ messages: [{ role: "user", text: "hi" }] });
    await c.models.settings.set("generative", { ...ollama, model: "qwen3" });
    await (await c.models.resolve("generative")).complete({ messages: [{ role: "user", text: "hi" }] });
    await (await c.models.resolve("generative", { model: "mistral" })).complete({ messages: [{ role: "user", text: "hi" }] });
    expect(fetch.requests.map((r) => r.body.model)).toEqual(["llama3.2", "qwen3", "mistral"]);
  });
});

describe("gate remediation: capability overrides belong to their own model id", () => {
  const create = (config: ModelConfig) => ({ config }) as never;
  it("a different requested model gets the provider defaults, not the stored model's overrides", async () => {
    const { settings } = store();
    await settings.set("generative", { provider: "ollama", model: "llama3.2", contextBudget: 2000, capabilities: { toolCalling: false, structuredOutput: false } });
    const seen: ModelConfig[] = [];
    const resolve = createModelResolver({ settings, create: (c) => (seen.push(c), create(c)) });
    await resolve("generative");
    await resolve("generative", { model: "llama3.2" });
    await resolve("generative", { model: "qwen3" });
    expect(seen[0]).toMatchObject({ model: "llama3.2", contextBudget: 2000, capabilities: { toolCalling: false } });
    expect(seen[1]).toMatchObject({ model: "llama3.2", capabilities: { toolCalling: false } }); // naming the stored model keeps its overrides
    const other = seen[2]!;
    expect(other.model).toBe("qwen3");
    expect(other.capabilities).toBeUndefined();
    expect(other.contextBudget).toBeUndefined();
    expect(resolveCapabilities(other)).toEqual(resolveCapabilities({ provider: "ollama" }));
  });
});
