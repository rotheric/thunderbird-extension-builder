// The S9 services as the composition root wires them: two configured providers (AC-SEC-4), the wake alarm across a new
// composition (AC-JOB-5), and what start-up touches.
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { allowAllOrigins } from "../doubles/origins";
import { describe, expect, it } from "vitest";
import { ALARM_PREFIX, JOB_WAKE_ID } from "../../src/application";
import { INDEX_WORKFLOW_ID, MODEL_SETTINGS_KEYS } from "../../src/application";
import { compose, type Composition } from "../../src/composition";
import { emptyCounts, type JobRecord, type ModelConfig } from "../../src/domain";
import { PROVIDERS } from "../adapters/models/providers";
import { countingFetch, type CountingFetch } from "../adapters/models/fetch-double";
import { FakeAlarms, FakeClock, ScriptedConfirmation } from "../doubles/ports";
import { FakeMailbox } from "../doubles/mailbox";
import { MemorySettingsStorage } from "../doubles/settings-storage";
import { BODY_SENTINEL, fakeVector, grantAll } from "./index-rig";

const GEN_KEY = "sk-test-SENTINEL-generative-0001";
const EMB_KEY = "sk-test-SENTINEL-embedding-0002";
const WAKE_ALARM = ALARM_PREFIX + JOB_WAKE_ID;

const embedReply = (request: { body: any }) =>
  new Response(JSON.stringify({ object: "list", data: (request.body.input as string[]).map((t, i) => ({ object: "embedding", index: i, embedding: fakeVector(t) })) }), { status: 200, headers: { "content-type": "application/json" } });
const chat = () => PROVIDERS.find((p) => p.name === "openai-compatible")!.chat();

function world(opts: { generative?: ModelConfig; embedding?: ModelConfig; fetchFor?: (gen: string, emb: string) => CountingFetch; messages?: number; batchSize?: number } = {}) {
  const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
  for (let i = 1; i <= (opts.messages ?? 5); i++) mailbox.add("acct", "/Inbox", { headerMessageId: `m${i}@x.test`, date: Date.UTC(2026, 10, i), author: "A <a@x.test>", subject: `Subject ${i}`, size: 100 + i, text: `Body ${i} ${BODY_SENTINEL}` });
  const generative: ModelConfig = opts.generative ?? { provider: "openai-compatible", baseUrl: "https://gen.example.test/v1", model: "gen-1", apiKey: GEN_KEY };
  const embedding: ModelConfig = opts.embedding ?? { provider: "openai-compatible", baseUrl: "https://emb.example.test/v1", model: "emb-1", apiKey: EMB_KEY, dimensions: 4 };
  const settingsStorage = new MemorySettingsStorage(["acct"]);
  settingsStorage.data.set(MODEL_SETTINGS_KEYS.generative, generative);
  settingsStorage.data.set(MODEL_SETTINGS_KEYS.embedding, embedding);
  const genOrigin = new URL(generative.baseUrl!).origin;
  const embOrigin = new URL(embedding.baseUrl ?? "http://localhost:11434/v1").origin;
  const fetchDouble = opts.fetchFor?.(genOrigin, embOrigin) ?? countingFetch({ [genOrigin]: chat, [embOrigin]: embedReply });
  const clock = new FakeClock();
  const alarmStore = new Map<string, import("../../src/domain").AlarmInfo>();
  const indexedDB = new IDBFactory();
  const logs: Array<{ message: string; fields?: unknown }> = [];
  const logger = { debug: (m: string, f?: unknown) => logs.push({ message: m, fields: f }), info: (m: string, f?: unknown) => logs.push({ message: m, fields: f }), warn: (m: string, f?: unknown) => logs.push({ message: m, fields: f }), error: (m: string, f?: unknown) => logs.push({ message: m, fields: f }) };
  const start = (): { c: Composition; alarms: FakeAlarms } => {
    const alarms = new FakeAlarms(alarmStore, clock);
    const c = compose({ alarms, clock, indexedDB, keyRange: IDBKeyRange, mailApi: mailbox, settingsStorage, fetch: fetchDouble.fetch, origins: allowAllOrigins, permissions: grantAll, confirmation: new ScriptedConfirmation(true), logger, sleep: async () => {}, ...(opts.batchSize ? { indexBatchSize: opts.batchSize } : {}) });
    return { c, alarms };
  };
  return { mailbox, settingsStorage, fetchDouble, clock, alarmStore, indexedDB, logs, start, genOrigin, embOrigin, generative, embedding };
}

const settle = async (c: Composition) => {
  await c.jobs.idle();
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};

describe("AC-SEC-4: two configured providers, each capability reaches only its own endpoint", () => {
  const cases: Array<[string, ModelConfig | undefined]> = [
    ["an HTTPS OpenAI-compatible embedding endpoint", undefined],
    ["a local Ollama embedding endpoint", { provider: "ollama", model: "nomic-embed-text", dimensions: 4 }],
  ];
  it.each(cases)("%s: chat only to the generative origin with its key, indexing and search only to the embedding origin with its key", async (_name, embedding) => {
    const w = world({ ...(embedding ? { embedding } : {}) });
    const { c } = w.start();
    // generative: a completion
    const generative = await c.models.resolve("generative");
    await generative.complete({ messages: [{ role: "user", text: "hello" }] });
    // embedding: an index job over the mailbox, then a search query
    const started = await c.indexing.start({ scope: { accountIds: ["acct"], folderPaths: ["/Inbox"] } }, c.guarded.interactive());
    expect(started.status).toBe("started");
    await settle(c);
    const found = await c.search.search({ query: "Subject 3" });
    expect(found.status).toBe("ok");

    const chatCalls = w.fetchDouble.requests.filter((r) => new URL(r.url).pathname.endsWith("/chat/completions"));
    const embedCalls = w.fetchDouble.requests.filter((r) => new URL(r.url).pathname.endsWith("/embeddings"));
    expect(chatCalls.length).toBeGreaterThan(0);
    expect(embedCalls.length).toBeGreaterThan(0);
    expect(chatCalls.length + embedCalls.length).toBe(w.fetchDouble.requests.length); // nothing else was fetched
    expect(new Set(chatCalls.map((r) => new URL(r.url).origin))).toEqual(new Set([w.genOrigin]));
    expect(new Set(embedCalls.map((r) => new URL(r.url).origin))).toEqual(new Set([w.embOrigin]));
    // The destinations of everything fetched are exactly the two configured endpoints.
    expect(new Set(w.fetchDouble.requests.map((r) => new URL(r.url).origin))).toEqual(new Set([w.genOrigin, w.embOrigin]));
    // Credentials: each key only to its own endpoint, and never anywhere else.
    for (const r of chatCalls) {
      expect(r.headers.authorization).toBe(`Bearer ${GEN_KEY}`);
      expect(JSON.stringify(r)).not.toContain(EMB_KEY);
    }
    for (const r of embedCalls) {
      expect(r.headers.authorization).toBe(`Bearer ${embedding ? "ollama" : EMB_KEY}`); // Ollama takes a dummy key
      expect(JSON.stringify(r)).not.toContain(GEN_KEY);
    }
  });

  it("an unconfigured embedding role sends nothing anywhere: indexing is not_configured, search is not_configured, no fetch", async () => {
    const w = world();
    w.settingsStorage.data.delete(MODEL_SETTINGS_KEYS.embedding);
    const { c } = w.start();
    expect((await c.indexing.start({ scope: { accountIds: ["acct"] } }, c.guarded.interactive())).status).toBe("not_configured");
    expect(await c.search.search({ query: "x" })).toEqual({ status: "not_configured" });
    expect(w.fetchDouble.requests).toHaveLength(0);
  });

  it("a failing embedding endpoint is never answered by the generative one (no fallback)", async () => {
    const w = world({ fetchFor: (gen, emb) => countingFetch({ [gen]: chat, [emb]: () => new Response("nope", { status: 500 }) }) });
    const { c } = w.start();
    await c.indexing.start({ scope: { accountIds: ["acct"] } }, c.guarded.interactive());
    await settle(c);
    expect((await c.jobs.list())[0]).toMatchObject({ status: "failed", failure: { kind: "model_provider_error", status: 500 } });
    expect(w.fetchDouble.count(w.genOrigin)).toBe(0);
  });
});

describe("AC-JOB-5 through the composition root", () => {
  it("a new composition over the same stores resumes a running job with no user action, leaves a paused one paused, and clears the alarm when none is running", async () => {
    let embedCalls = 0;
    const w = world({
      messages: 6,
      batchSize: 2,
      fetchFor: (gen, emb) =>
        countingFetch({
          [gen]: chat,
          [emb]: (request, signal) => {
            embedCalls++;
            if (embedCalls === 2) return new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
            return embedReply(request);
          },
        }),
    });
    const a = w.start();
    const scope = { accountIds: ["acct"], folderPaths: ["/Inbox"] };
    const started = await a.c.indexing.start({ scope }, a.c.guarded.interactive());
    if (started.status !== "started") throw new Error("not started");
    const other = await a.c.indexing.start({ scope, limit: 1 }, a.c.guarded.interactive());
    if (other.status !== "started") throw new Error("not started");
    for (let i = 0; i < 50 && embedCalls < 2; i++) await new Promise((r) => setTimeout(r, 5));
    expect(w.alarmStore.has(WAKE_ALARM)).toBe(true);
    await a.c.jobs.pause(other.job.id); // the user pauses the second job
    await a.c.jobs.dispose(); // the event page goes away

    const b = w.start(); // a fresh background start over the same stores
    expect(b.alarms.listeners).toHaveLength(1);
    await b.c.jobs.resumeAll();
    await settle(b.c);
    const jobs = Object.fromEntries((await b.c.jobs.list()).map((j) => [j.id, j]));
    expect(jobs[started.job.id]).toMatchObject({ status: "done", counts: { processed: 6 } });
    expect(jobs[other.job.id]!.status).toBe("paused");
    expect(w.alarmStore.has(WAKE_ALARM)).toBe(false);
    // The execution log has the whole story.
    const log = await b.c.executionLog.list();
    expect(log.filter((e) => e.id === started.job.id).map((e) => e.event)).toEqual(["start", "start", "finish"]);
  });

  it("start-up touches no mail API without a running job (a paused one included), and a resumed job reads mail only after the policy and permission checks", async () => {
    const w = world({ messages: 3 });
    const calls: string[] = [];
    const watched = new Proxy(w.mailbox, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "object" && value !== null && ["messages", "folders", "accounts", "mailTabs", "messageDisplay"].includes(String(prop))
          ? new Proxy(value, { get: (t, p, r) => (typeof Reflect.get(t, p, r) === "function" ? (...args: unknown[]) => (calls.push(`${String(prop)}.${String(p)}`), (Reflect.get(t, p, r) as (...a: unknown[]) => unknown).apply(t, args)) : Reflect.get(t, p, r)) })
          : value;
      },
    });
    const fresh = () => {
      const alarms = new FakeAlarms(w.alarmStore, w.clock);
      return compose({ alarms, clock: w.clock, indexedDB: w.indexedDB, keyRange: IDBKeyRange, mailApi: watched as FakeMailbox, settingsStorage: w.settingsStorage, fetch: w.fetchDouble.fetch, origins: allowAllOrigins, permissions: grantAll, logger: { debug() {}, info() {}, warn() {}, error() {} } });
    };
    const first = fresh();
    await first.jobs.resumeAll();
    expect(calls).toEqual([]);
    const started = await first.indexing.start({ scope: { accountIds: ["acct"] } }, first.guarded.interactive());
    if (started.status !== "started") throw new Error("not started");
    await first.jobs.pause(started.job.id);
    await settle(first);
    calls.length = 0;
    const second = fresh();
    await second.jobs.resumeAll();
    await settle(second);
    expect(calls).toEqual([]); // a paused job is not resumed, so no mail API is touched
    expect(w.fetchDouble.requests).toHaveLength(0);
    await second.jobs.resume(started.job.id);
    await settle(second);
    expect(calls.length).toBeGreaterThan(0);
    expect((await second.jobs.get(started.job.id))!.status).toBe("done");
  });
});

describe("what is stored and logged (AC-SEC-2 for indexing)", () => {
  it("IndexedDB, the execution log and the logger output hold no body sentinel, subject or credential after an index job and a search", async () => {
    const w = world();
    const { c } = w.start();
    await c.indexing.start({ scope: { accountIds: ["acct"] } }, c.guarded.interactive());
    await settle(c);
    await c.search.search({ query: "Subject 2" });
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const r = w.indexedDB.open("tbas");
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const dump: Record<string, unknown[]> = {};
    for (const name of [...db.objectStoreNames]) {
      dump[name] = await new Promise<unknown[]>((res, rej) => {
        const req = db.transaction(name).objectStore(name).getAll();
        req.onsuccess = () => res((req.result as unknown[]).map((v) => JSON.parse(JSON.stringify(v, (_k, x) => (x instanceof Float32Array ? Array.from(x) : x)))));
        req.onerror = () => rej(req.error);
      });
    }
    db.close();
    const everything = JSON.stringify({ dump, logs: w.logs, log: await c.executionLog.list() });
    expect(dump.vectors).toHaveLength(5);
    for (const secret of [BODY_SENTINEL, "Subject 2", "Body 2", GEN_KEY, EMB_KEY]) expect(everything, secret).not.toContain(secret);
  });
});

describe("the embedding provider is built from one configuration snapshot", () => {
  it("settings that change between two reads never pair one endpoint's space with another endpoint's client: the job fails or stays on the old endpoint", async () => {
    const other = "https://emb2.example.test";
    const w = world({ fetchFor: (gen, emb) => countingFetch({ [gen]: chat, [emb]: embedReply, [other]: embedReply }) });
    const oldConfig = w.embedding;
    const newConfig: ModelConfig = { ...oldConfig, baseUrl: `${other}/v1`, model: "emb-2" };
    // The configuration alternates on every read of the embedding role: old, new, old, new... (same dimensions throughout).
    let reads = 0;
    const read = w.settingsStorage.get.bind(w.settingsStorage);
    w.settingsStorage.get = async (key: string) => (key === MODEL_SETTINGS_KEYS.embedding ? structuredClone(reads++ % 2 === 0 ? oldConfig : newConfig) : read(key));
    const { c } = w.start();
    const started = await c.indexing.start({ scope: { accountIds: ["acct"], folderPaths: ["/Inbox"] } }, c.guarded.interactive());
    expect(started.status).toBe("started");
    await settle(c);
    const oldSpace = { providerId: "openai-compatible:https://emb.example.test/v1", modelId: "emb-1", dimensions: 4 };
    // Vectors of the old space were never produced by the new endpoint.
    expect((await c.vectors.count(oldSpace)) === 0 || w.fetchDouble.count(other) === 0).toBe(true);
    expect((await c.jobs.list())[0]).toMatchObject({ status: "failed", failure: { kind: "space_changed" } });
  });
});

describe("the composed indexing surface", () => {
  it("has no batch method, and actions that are live but policy-denied can neither read mail nor embed through it", async () => {
    const w = world({ messages: 3 });
    const { c } = w.start();
    expect("indexBatch" in c.indexing).toBe(false);
    // @ts-expect-error indexBatch is module-private: the composed IndexingService does not have it
    expect(c.indexing.indexBatch).toBeUndefined();
    const refs = (await c.context.mail.search({ accountIds: ["acct"] })).map((s) => s.ref);
    let fullReads = 0;
    const getFull = w.mailbox.messages.getFull;
    w.mailbox.messages.getFull = async (id: number) => (fullReads++, getFull(id));
    const denied = c.guarded.forWorkflow("not-declared"); // live, but the policy has no entry for it
    expect(denied.isLive()).toBe(true);
    await expect(c.indexing.indexMessages(refs, { actions: denied })).rejects.toMatchObject({ failure: { kind: "policy_denied" } });
    const job: JobRecord = { id: "index:x", kind: "index", status: "running", checkpoint: null, params: { scope: { accountIds: ["acct"] }, space: { providerId: "p", modelId: "m", dimensions: 4 } }, counts: emptyCounts(), createdAt: 0, updatedAt: 0 };
    await expect(c.indexing.runBatch({ job, signal: new AbortController().signal, actions: denied, bindParams: async () => undefined })).rejects.toMatchObject({ failure: { kind: "policy_denied" } });
    expect(fullReads).toBe(0);
    expect(w.fetchDouble.requests).toHaveLength(0);
    expect(INDEX_WORKFLOW_ID).toBe("index-job");
  });
});
