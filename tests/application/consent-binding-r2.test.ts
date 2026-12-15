// Consent and destination binding (E2) for work that outlives the click: the review shows ONE configuration snapshot, a job compares
// its persisted destination with the configuration before any provider is built (so before any probe), and new-mail jobs are the
// opt-in's own: durable before any network step, tagged `future`, cancelled when the opt-in is withdrawn and refused when it is off.
import { describe, expect, it } from "vitest";
import { FUTURE_INDEXING_KEY, INDEX_WORKFLOW_ID, MODEL_SETTINGS_KEYS } from "../../src/application";
import type { ModelConfig, SettingsStorage } from "../../src/domain";
import { fakeVector } from "./index-rig";
import { EMB_KEY, EMB_URL, folder, refsOf, settle, world, type World } from "./onboarding-rig";

const EMB = "https://emb.example.test/*";
const EMB2 = "https://emb2.example.test/*";
const embedCalls = (w: World, origin = "https://emb.example.test"): number => w.fetchDouble.requests.filter((r) => new URL(r.url).origin === origin && new URL(r.url).pathname.endsWith("/embeddings")).length;
const embedReply = (request: { body: any }) =>
  new Response(JSON.stringify({ object: "list", data: (request.body.input as string[]).map((t, i) => ({ object: "embedding", index: i, embedding: fakeVector(t) })) }), { status: 200, headers: { "content-type": "application/json" } });
const hangUntilAborted = (_r: unknown, signal: AbortSignal | undefined) => new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
const waitFor = async (check: () => boolean | Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 300 && !(await check()); i++) await new Promise((r) => setTimeout(r, 10));
  expect(await check()).toBe(true);
};
/** The default embedding configuration without stated dimensions: the provider has to ask the endpoint (or the cache) for them. */
const undimensioned: ModelConfig = { provider: "openai-compatible", baseUrl: EMB_URL, model: "emb-1", apiKey: EMB_KEY };

describe("Fix 2: the review shows one snapshot of the embedding configuration", () => {
  it("settings that change between the reads of the former implementation: the shown host and the consent key still describe the same endpoint", async () => {
    const w = world();
    const first: ModelConfig = w.defaultEmbedding;
    const second: ModelConfig = { ...first, baseUrl: "https://emb2.example.test/v1", model: "emb-2" };
    const reviewOf = async (config: ModelConfig) => {
      w.storage.data.set(MODEL_SETTINGS_KEYS.embedding, config);
      return (await w.startBackground().createOnboarding().review()).embedding;
    };
    const expected = { first: await reviewOf(first), second: await reviewOf(second) };
    expect(expected.first.destination).not.toBe(expected.second.destination);

    // The configuration flips to the second one as soon as the first read has happened.
    w.storage.data.set(MODEL_SETTINGS_KEYS.embedding, first);
    let reads = 0;
    const flipping: SettingsStorage = {
      get: async (key) => {
        const value = await w.storage.get(key);
        if (key === MODEL_SETTINGS_KEYS.embedding && reads++ === 0) w.storage.data.set(key, second);
        return value;
      },
      set: (key, value) => w.storage.set(key, value),
      setMany: (items) => w.storage.setMany(items),
      remove: (key) => w.storage.remove(key),
      keys: () => w.storage.keys(),
    };
    const review = (await w.startBackground({ settingsStorage: flipping }).createOnboarding().review()).embedding;

    expect(reads).toBeGreaterThan(0);
    expect(review.host).toBe(expected.first.host);
    expect(review.destination).toBe(expected.first.destination); // never the first endpoint's host with the second endpoint's key
  });
});

describe("Fix 3: a job compares its persisted destination before it builds or probes a provider", () => {
  it("pause, change the endpoint (nothing cached for it), resume: not one request reaches the new endpoint, and the job ends space_changed", async () => {
    const w = world({ fetchRoutes: { "https://emb.example.test": [embedReply, embedReply, hangUntilAborted], "https://emb2.example.test": embedReply } });
    w.configure(w.defaultGenerative, undimensioned); // no stated dimensions: the provider has to probe
    w.mailPermissions.grantRead();
    w.origins.granted.add(EMB);
    const c = w.startBackground({ indexBatchSize: 2 });
    const start = await c.indexing.start({ scope: { folders: [folder("acct", "/Inbox")] } }, c.guarded.interactive());
    if (start.status !== "started") throw new Error(`expected a started job, got ${start.status}`);
    const id = start.job.id;
    await waitFor(() => embedCalls(w) >= 3); // the probe, the first batch, and the second batch in flight
    await c.jobs.pause(id);
    await c.jobs.idle();
    expect((await c.jobs.get(id))?.status).toBe("paused");

    // The endpoint moves to another deployment that was never probed; the user has granted it.
    w.storage.data.set(MODEL_SETTINGS_KEYS.embedding, { ...undimensioned, baseUrl: "https://emb2.example.test/v1", model: "emb-2" });
    w.origins.granted.add(EMB2);
    await c.jobs.resume(id);
    await settle(c);

    expect(await c.jobs.get(id)).toMatchObject({ status: "failed", failure: { kind: "space_changed" } });
    expect(w.fetchDouble.count("https://emb2.example.test")).toBe(0); // not even a dimension probe went there
  });
});

/** The wizard's end state, written directly: the opt-in for `/Inbox` of `acct`, bound to the reviewed destination. */
async function optedIn(w: World, embedding: ModelConfig, options: { batchSize?: number } = {}) {
  w.configure(w.defaultGenerative, embedding);
  w.mailPermissions.grantRead();
  w.origins.granted.add(EMB);
  const c = w.startBackground(options.batchSize ? { indexBatchSize: options.batchSize } : {});
  const reviewed = (await c.createOnboarding().review()).embedding.destination;
  await c.onboarding.complete({ at: 1, future: { enabled: true, folders: [folder("acct", "/Inbox")], enabledAt: 1, ...(reviewed === undefined ? {} : { destination: reviewed }) } });
  return c;
}
/** What the new-mail path hands `submitRefs`: the epoch (and destination) of the consent record now. */
const futureOf = async (c: Awaited<ReturnType<typeof optedIn>>) => {
  const f = await c.onboarding.future();
  return { epoch: f.epoch, ...(f.destination === undefined ? {} : { destination: f.destination }) };
};
const paramsOf = (job: { params: unknown }) => job.params as { source?: string; space: { dimensions?: number } };

describe("Fix 5: new-mail jobs belong to the opt-in", () => {
  it("a job submitted for new mail carries `source: future`, a job the user started does not", async () => {
    const w = world({ fetchRoutes: { "https://emb.example.test": embedReply } });
    const c = await optedIn(w, w.defaultEmbedding);
    const refs = await refsOf(w, w.uids.inbox.slice(0, 2));
    await c.indexing.submitRefs(refs, { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID), future: await futureOf(c) });
    await c.indexing.start({ scope: { folders: [folder("acct", "/Archive")] } }, c.guarded.interactive());
    await settle(c);
    const jobs = await c.jobStore.list();
    expect(jobs).toHaveLength(2);
    expect(jobs.filter((j) => paramsOf(j).source === "future")).toHaveLength(1);
    expect(jobs.filter((j) => paramsOf(j).source === undefined)).toHaveLength(1);
  });

  it("withdrawing the opt-in cancels the new-mail job that is in flight, and leaves the user's own job alone", async () => {
    const w = world({ fetchRoutes: { "https://emb.example.test": [hangUntilAborted] } });
    const c = await optedIn(w, w.defaultEmbedding);
    const own = await c.indexing.start({ scope: { folders: [folder("acct", "/Archive")] } }, c.guarded.interactive());
    if (own.status !== "started") throw new Error(`expected a started job, got ${own.status}`);
    await waitFor(() => embedCalls(w) >= 1); // its first batch is in flight (the endpoint never answers)
    await c.jobs.pause(own.job.id);
    await waitFor(async () => (await c.jobs.get(own.job.id))?.status === "paused");
    const future = await c.indexing.submitRefs(await refsOf(w, w.uids.inbox.slice(0, 2)), { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID), future: await futureOf(c) });
    await waitFor(() => embedCalls(w) >= 2);

    expect(await c.onboarding.disableFuture("embedding_changed", 2, (await c.onboarding.future()).epoch)).toBe(true);

    await waitFor(async () => (await c.jobs.get(future.id))?.status === "cancelled");
    expect((await c.jobs.get(own.job.id))?.status).toBe("paused");
  });

  it("a new-mail job that runs while the opt-in is off (no cancellation reached it) fails future_indexing_off before it reads or sends anything", async () => {
    const w = world({ fetchRoutes: { "https://emb.example.test": [() => new Response("{}", { status: 503 }), embedReply] } });
    const c = await optedIn(w, w.defaultEmbedding);
    const job = await c.indexing.submitRefs(await refsOf(w, w.uids.inbox.slice(0, 2)), { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID), future: await futureOf(c) });
    await settle(c);
    expect((await c.jobs.get(job.id))?.status).toBe("failed"); // the endpoint answered 503
    const sent = w.fetchDouble.requests.length;

    // The opt-in goes off in the store only: the withdrawal hook is not involved, so only the batch's own check can stop the job.
    w.storage.data.set(FUTURE_INDEXING_KEY, { enabled: false, folders: [] });
    await c.jobs.resume(job.id);
    await settle(c);
    expect(await c.jobs.get(job.id)).toMatchObject({ status: "failed", failure: { kind: "future_indexing_off" } });
    expect(w.fetchDouble.requests.length).toBe(sent);
  });
});

describe("Fix 6: new-mail work is made durable before any probe", () => {
  it("endpoint unreachable and dimensions unspecified: the event persists a job, and the job is indexed once the endpoint recovers", async () => {
    let up = false;
    const route = (r: { body: any }) => {
      if (!up) throw new TypeError("fetch failed");
      return embedReply(r);
    };
    const w = world({ fetchRoutes: { "https://emb.example.test": route } });
    const c = await optedIn(w, undimensioned);

    const refs = await refsOf(w, w.uids.inbox.slice(0, 3));
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs });
    await c.newMailDispatcher.drain();
    await settle(c);

    const [job, ...rest] = await c.jobStore.list();
    expect(rest).toEqual([]);
    expect(job).toBeDefined(); // the messages did not disappear with the failed probe
    expect(paramsOf(job!)).toMatchObject({ source: "future" });
    expect(paramsOf(job!).space.dimensions).toBeUndefined(); // persisted without asking the endpoint
    expect(job!.status).not.toBe("done");

    up = true; // the endpoint recovers; the first batch resolves the dimensions, still bound to the job's destination
    await c.jobs.resume(job!.id);
    await settle(c);
    expect(await c.jobs.get(job!.id)).toMatchObject({ status: "done", counts: { processed: 3 } });
    expect(embedCalls(w)).toBeGreaterThan(0);
  });
});
