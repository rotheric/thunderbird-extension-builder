// Gate-remediation tests (round 2) for the indexing service: the stored selection holds with or without a checkpoint, a rebuild
// makes a new one, a done job drops it, the job id is a function of the logical scope, the embedding space follows the
// endpoint's query, and the abort signal reaches provider resolution.
import { describe, expect, it } from "vitest";
import { createEmbeddingProvider } from "../../src/adapters/embeddings";
import { INDEX_SELECTION_COLLECTION, SearchService, canonicalScope } from "../../src/application";
import { ModelError, type EmbeddingProvider, type JobStore, type MailRef, type ModelClient, type ModelConfig } from "../../src/domain";
import { DEFAULT_CAPABILITIES } from "../../src/adapters/models";
import { TEST_KEY } from "../doubles/install-key";
import { createInMemoryRecordStore } from "../doubles/record-store";
import { fakeVector, rig } from "./index-rig";

const waitDone = async (r: ReturnType<typeof rig>, jobs = r.jobs) => {
  await jobs.idle();
  await r.flush();
};
const subjectNumbers = (inputs: string[]) => inputs.map((t) => Number(/^Subject (\d+)/.exec(t)![1])).sort((a, b) => a - b);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const stored = (r: ReturnType<typeof rig>, id: string) => r.records.get(INDEX_SELECTION_COLLECTION, id) as Promise<{ epoch: number; items: unknown[] } | undefined>;

type Interruption = "crash" | "suspension" | "pause" | "cancel";

describe("the selection of a limited job holds when the first batch is interrupted between the vector write and the checkpoint", () => {
  /**
   * Limit 20 of 25 messages, batches of 16. The FIRST checkpoint write of the first runner is intercepted: the vectors of batch 1
   * are already stored, the checkpoint is not. `how` decides what happens at that point.
   */
  async function interrupted(how: Interruption) {
    let fired = false;
    let dead = false;
    const r: ReturnType<typeof rig> = rig({
      batchSize: 16,
      wrapJobStore: (inner: JobStore, build: number): JobStore => {
        if (build > 0) return inner;
        return {
          put: (job) => inner.put(job),
          get: (id) => inner.get(id),
          list: (status) => inner.list(status),
          delete: (id) => inner.delete(id),
          clear: () => inner.clear(),
          update: async (id, fn) => {
            if (dead) throw new Error("the page died");
            if (!fired && r.vectorBacking.size > 0) {
              fired = true;
              if (how === "pause") await r.jobs.pause(id);
              else if (how === "cancel") await r.jobs.cancel(id);
              else {
                // Nothing else is written by this runner. A real crash takes the whole page with it; the old runner is disposed so
                // that it does not restart the job it can no longer write (a suspension disposes it, then the write is lost).
                if (how === "suspension") void r.jobs.dispose();
                dead = true;
                if (how === "crash") void r.jobs.dispose();
                throw new Error("the page died");
              }
            }
            return inner.update(id, fn);
          },
        };
      },
    });
    const uids = r.addMessages(25);
    const request = { scope: r.scope(), limit: 20 };
    const started = await r.indexing.start(request, r.interactive());
    if (started.status !== "started") throw new Error("not started");
    for (let i = 0; i < 100 && !fired; i++) await r.flush();
    await waitDone(r);
    return { r, uids, request, id: started.job.id };
  }

  it.each<Interruption>(["crash", "suspension", "pause", "cancel"])("%s: at most the approved 20 messages are ever embedded, and the second run works only on the original selection", async (how) => {
    const { r, request, id } = await interrupted(how);
    // The state the interruption leaves: batch 1's vectors are written, no checkpoint, the selection is stored.
    expect(await r.vectors.count()).toBe(16);
    expect((await r.jobs.get(id))!.counts.processed).toBe(0);
    expect((await stored(r, id))!.items).toHaveLength(20);
    expect(r.embedder.inputs).toHaveLength(16);
    // Ten newer messages arrive. A re-selection would take them in place of the oldest of the original 20.
    for (let i = 0; i < 10; i++) r.mailbox.add("acct", "/Inbox", r.message(100 + i, { date: Date.UTC(2026, 11, 1) + i * 1000 }));
    const next = r.build();
    const again = await next.indexing.start(request, r.interactive());
    expect(again.status === "started" && again.job.id).toBe(id);
    await waitDone(r, next.jobs);
    const done = (await next.jobs.get(id))!;
    expect(done.status).toBe("done");
    expect(done.counts.processed).toBe(20);
    const numbers = subjectNumbers(r.embedder.inputs);
    expect(new Set(numbers).size).toBeLessThanOrEqual(20);
    expect(numbers).toEqual(range(6, 25)); // the newest 20 of the original 25 and nothing else
    expect(subjectNumbers(r.embedder.inputs.slice(16))).toEqual(range(6, 9)); // the second run sent only what remained of the selection
    expect(await r.vectors.count()).toBe(20);
  });
});

describe("the selection record's lifetime", () => {
  /** Index 4 of 6 in batches of 2; the second batch is held (or fails) so the test can look at the middle of the job. */
  async function midway(limit = 4) {
    const r = rig({ batchSize: 2 });
    r.addMessages(6);
    const control = { release: () => {} };
    r.embedder.hold = async (call, signal) => {
      if (call === 2) await new Promise<void>((resolve, reject) => { control.release = resolve; signal?.addEventListener("abort", () => reject(signal.reason), { once: true }); });
    };
    const started = await r.indexing.start({ scope: r.scope(), limit }, r.interactive());
    if (started.status !== "started") throw new Error("not started");
    for (let i = 0; i < 50 && r.embedder.calls.length < 2; i++) await r.flush();
    return { r, id: started.job.id, control, request: { scope: r.scope(), limit } };
  }

  it("a limited job that runs to done leaves no selection record behind; while it runs the record is there", async () => {
    const { r, id, control } = await midway();
    expect((await stored(r, id))!.items).toHaveLength(4);
    control.release();
    await waitDone(r);
    expect((await r.jobs.get(id))!.status).toBe("done");
    expect(await r.records.list(INDEX_SELECTION_COLLECTION)).toEqual([]);
  });

  it("a cancelled job and a failed job keep their selection, and a start resumes them from it; clear() still removes it", async () => {
    const cancelled = await midway();
    await cancelled.r.jobs.cancel(cancelled.id);
    await waitDone(cancelled.r);
    expect((await cancelled.r.jobs.get(cancelled.id))!.status).toBe("cancelled");
    expect((await stored(cancelled.r, cancelled.id))!.items).toHaveLength(4);
    cancelled.r.embedder.hold = undefined;
    await cancelled.r.indexing.start(cancelled.request, cancelled.r.interactive());
    await waitDone(cancelled.r);
    expect((await cancelled.r.jobs.get(cancelled.id))!.status).toBe("done");
    expect(await cancelled.r.records.list(INDEX_SELECTION_COLLECTION)).toEqual([]);

    const failing = await midway();
    failing.r.embedder.hold = async (call) => {
      if (call >= 2) throw new ModelError({ kind: "provider_error", provider: "openai", message: "boom" });
    };
    failing.control.release();
    await failing.r.jobs.cancel(failing.id); // end the held run; the failing hook applies to the next one
    await waitDone(failing.r);
    await failing.r.indexing.start(failing.request, failing.r.interactive());
    await waitDone(failing.r);
    expect((await failing.r.jobs.get(failing.id))!).toMatchObject({ status: "failed", failure: { kind: "model_provider_error" } });
    expect((await stored(failing.r, failing.id))!.items).toHaveLength(4);
    await failing.r.indexing.clear();
    expect(await failing.r.records.list(INDEX_SELECTION_COLLECTION)).toEqual([]);
  });

  it("a rebuild makes a new selection: the stale one of a cancelled job is not reused", async () => {
    const { r, id } = await midway();
    await r.jobs.cancel(id);
    await waitDone(r);
    expect((await stored(r, id))!.epoch).toBe(0);
    r.embedder.hold = undefined;
    // Two messages newer than everything: a rebuilt job over the same scope and limit must select them.
    for (let i = 0; i < 2; i++) r.mailbox.add("acct", "/Inbox", r.message(100 + i, { date: Date.UTC(2026, 11, 1) + i * 1000 }));
    const before = r.embedder.inputs.length;
    await r.jobs.rebuild(id);
    await waitDone(r);
    const done = (await r.jobs.get(id))!;
    expect(done).toMatchObject({ status: "done", counts: { processed: 4 } });
    expect(subjectNumbers(r.embedder.inputs.slice(before)).filter((n) => n >= 100)).toEqual([100, 101]);
  });
});

describe("the job id is a function of the logical scope (AC-JOB-2)", () => {
  it("canonicalScope ignores order, repetition and the volatile lastNumericId of a ref, and nothing else", () => {
    const ref = (messageId: string, lastNumericId: number): MailRef => ({ accountId: "a", folderPath: "/Inbox", messageId, fingerprint: `f-${messageId}`, lastNumericId });
    const a = canonicalScope({ accountIds: ["b", "a"], folderPaths: ["/y", "/x"], refs: [ref("1", 10), ref("2", 20)] });
    const b = canonicalScope({ accountIds: ["a", "b", "a"], folderPaths: ["/x", "/y"], refs: [ref("2", 999), ref("1", 1), ref("1", 5)] });
    expect(b).toEqual(a);
    expect(canonicalScope({ accountIds: ["a"], refs: [ref("1", 1)] })).not.toEqual(canonicalScope({ accountIds: ["a"], refs: [{ ...ref("1", 1), fingerprint: "other" }] }));
    expect(canonicalScope({ accountIds: ["a"] })).not.toEqual(canonicalScope({ folderPaths: ["a"] }));
  });

  it("the same scope with another ref order, another lastNumericId and another folder order is the same job; a start after cancel resumes its checkpoint", async () => {
    const r = rig({ batchSize: 2 });
    r.addMessages(4, "/Inbox", 1);
    r.addMessages(2, "/Archive", 11);
    const refs = await r.refsOf();
    const scopeA = { refs: refs.slice(0, 4) };
    const scopeB = { refs: refs.slice(0, 4).reverse().map((ref) => ({ ...ref, lastNumericId: ref.lastNumericId + 1000 })) };
    const folderA = { accountIds: ["acct"], folderPaths: ["/Inbox", "/Archive"] };
    const folderB = { accountIds: ["acct"], folderPaths: ["/Archive", "/Inbox"] };
    r.embedder.hold = async (call, signal) => {
      if (call === 2) await new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    const first = await r.indexing.start({ scope: scopeA }, r.interactive());
    if (first.status !== "started") throw new Error("not started");
    for (let i = 0; i < 50 && r.embedder.calls.length < 2; i++) await r.flush();
    await r.jobs.cancel(first.job.id);
    await waitDone(r);
    expect((await r.jobs.get(first.job.id))!.counts.processed).toBe(2);
    r.embedder.hold = undefined;
    const sent = r.embedder.inputs.length;
    const again = await r.indexing.start({ scope: scopeB }, r.interactive());
    expect(again.status === "started" && again.job.id).toBe(first.job.id); // the same job, resumed from its checkpoint
    await waitDone(r);
    expect(await r.jobs.list()).toHaveLength(1);
    expect((await r.jobs.get(first.job.id))!).toMatchObject({ status: "done", counts: { processed: 4 } });
    expect(r.embedder.inputs.length - sent).toBe(2); // only batch 2 again (it was in flight when cancelled); a restart would send all 4
    expect(new Set(r.embedder.inputs).size).toBe(4);
    // Folder order is no identity either; another folder set, another limit and another account are other jobs.
    const f1 = await r.indexing.start({ scope: folderA }, r.interactive());
    const f2 = await r.indexing.start({ scope: folderB }, r.interactive());
    const f3 = await r.indexing.start({ scope: { accountIds: ["acct"], folderPaths: ["/Inbox"] } }, r.interactive());
    const f4 = await r.indexing.start({ scope: folderA, limit: 3 }, r.interactive());
    const ids = [f1, f2, f3, f4].map((o) => (o.status === "started" ? o.job.id : "?"));
    expect(ids[0]).toBe(ids[1]);
    expect(new Set(ids).size).toBe(3);
  });
});

describe("the endpoint's query is part of the embedding space", () => {
  const base: ModelConfig = { provider: "openai-compatible", baseUrl: "https://emb.example.test/v1?deployment=alpha&key=QUERY-SECRET", model: "emb-1", dimensions: 4 };

  it("a running job fails space_changed when the configured endpoint changes only in its query, and sends nothing to the new deployment", async () => {
    let config = base;
    const sent: string[] = [];
    const client: ModelClient = {
      capabilities: () => DEFAULT_CAPABILITIES["openai-compatible"],
      stream: () => (async function* () {})(),
      complete: async () => { throw new Error("unused"); },
      embed: async (request) => (sent.push(...request.input), { vectors: request.input.map(fakeVector), dimensions: 4, truncated: false }),
    };
    const records = createInMemoryRecordStore();
    const r = rig({ batchSize: 2, provider: (options) => createEmbeddingProvider({ client, config, records, key: TEST_KEY, ...(options?.signal ? { signal: options.signal } : {}) }) });
    r.addMessages(6);
    const started = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (started.status !== "started") throw new Error("not started");
    // Hold the job after its first batch, then change the query only.
    await r.jobs.pause(started.job.id);
    await waitDone(r);
    const processed = (await r.jobs.get(started.job.id))!.counts.processed;
    config = { ...base, baseUrl: "https://emb.example.test/v1?deployment=beta&key=QUERY-SECRET" };
    const before = sent.length;
    await r.jobs.resume(started.job.id);
    await waitDone(r);
    const job = (await r.jobs.get(started.job.id))!;
    if (processed < 6) expect(job).toMatchObject({ status: "failed", failure: { kind: "space_changed" } });
    expect(sent).toHaveLength(before);
    expect(JSON.stringify([...r.jobBacking.values()])).not.toContain("QUERY-SECRET");
    expect(JSON.stringify([...r.vectorBacking.values()].map((v) => v.space))).not.toContain("QUERY-SECRET");
  });
});

describe("the abort signal reaches provider resolution", () => {
  it("a cancelled job aborts a provider that is still being resolved (the probe): the resolver saw the job's signal aborted and the job ends cancelled", async () => {
    const seen: (AbortSignal | undefined)[] = [];
    let holder: { embedder: EmbeddingProvider } | undefined;
    const r = rig({
      provider: (options) => {
        seen.push(options?.signal);
        if (seen.length === 1) return Promise.resolve(holder!.embedder); // start() resolves once, before the job exists
        return new Promise<EmbeddingProvider>((_, reject) => options?.signal?.addEventListener("abort", () => reject(new ModelError({ kind: "aborted", provider: "openai", message: "aborted" })), { once: true }));
      },
    });
    holder = r;
    r.addMessages(2);
    const started = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (started.status !== "started") throw new Error("not started");
    for (let i = 0; i < 50 && seen.length < 2; i++) await r.flush();
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBeInstanceOf(AbortSignal);
    expect(seen[1]!.aborted).toBe(false);
    await r.jobs.cancel(started.job.id);
    await waitDone(r);
    expect(seen[1]!.aborted).toBe(true);
    expect((await r.jobs.get(started.job.id))!.status).toBe("cancelled");
    expect(r.embedder.calls).toHaveLength(0);
  });

  it("the search's own signal is handed to the provider resolution, and aborting it rejects the search as aborted at once", async () => {
    let seen: AbortSignal | undefined;
    const search = new SearchService({
      vectors: (await import("../doubles/vector-store")).createInMemoryVectorStore(),
      provider: (options) => {
        seen = options?.signal;
        return new Promise<EmbeddingProvider>((_, reject) => options?.signal?.addEventListener("abort", () => reject(new ModelError({ kind: "aborted", provider: "openai", message: "aborted" })), { once: true }));
      },
    });
    const controller = new AbortController();
    const pending = search.search({ query: "q", signal: controller.signal }).then(() => "ok", (error: unknown) => error);
    await new Promise((r) => setTimeout(r, 0));
    expect(seen).toBe(controller.signal);
    expect(seen!.aborted).toBe(false);
    controller.abort();
    // The search ends with its signal (S11 r7: every await of a search observes it), so the rejection is the signal's own AbortError.
    expect(await pending).toMatchObject({ name: "AbortError" });
    expect(seen!.aborted).toBe(true);
  });
});
