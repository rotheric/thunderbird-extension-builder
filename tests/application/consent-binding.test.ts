import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { consentKey, describeConfirmation, describeDestination, describeFutureIndexing, summarizeDestination, type FutureIndexing, FUTURE_INDEXING_KEY, INDEX_WORKFLOW_ID, MODEL_SETTINGS_KEYS } from "../../src/application";
import { embeddingProviderId } from "../../src/adapters/embeddings";
import { describeAddress, type ModelConfig, type SettingsStorage } from "../../src/domain";
import { TEST_KEY } from "../doubles/install-key";
import { EMB_URL, folder, world, EMB_KEY, refsOf, settle, type World } from "./onboarding-rig";
import { fakeVector } from "./index-rig";

describe("Displayed consent", () => {
  // (xvii) A consent, confirmation or review surface shows at least what the authorisation binds, and never a credential. The wizard's review shows the embedding
  // destination the consent key covers (provider, model, origin with port, path, query), the settings label of future indexing names it, and an MCP confirmation shows the
  // whole address and the authentication its approval is bound to.


  const SECRET = "Zx9Qp7Lm3VbN5tRk2WsD8aYc"; // looks like a credential: long, opaque

  const keyOf = async (config: ModelConfig) => consentKey(await embeddingProviderId(config, TEST_KEY), config.model);
  const urlOf = (config: ModelConfig) => config.baseUrl!;

  const hosts = fc.constantFrom("emb.example.test", "api.example.test", "localhost");
  const ports = fc.constantFrom("", ":8443", ":9000", ":11434");
  const paths = fc.constantFrom("", "/v1", "/v2", "/openai/deployments/a", "/openai/deployments/b");
  const queryNames = fc.constantFrom("api-version", "deployment", "key", "api_key", "token", "region");
  const queryValue = fc.constantFrom("1", "2", "2024-02-01", SECRET, `${SECRET}x`);
  const queries = fc.array(fc.tuple(queryNames, queryValue), { maxLength: 3 });
  const providers = fc.constantFrom("openai-compatible", "ollama", "openai" as const) as fc.Arbitrary<ModelConfig["provider"]>;
  const models = fc.constantFrom("emb-1", "emb-2", "text-embedding-3-small", 'quote"d');
  const configs: fc.Arbitrary<ModelConfig> = fc.record({ provider: providers, host: hosts, port: ports, path: paths, query: queries, model: models }).map((r) => {
    const scheme = r.host === "localhost" ? "http" : "https";
    const search = r.query.length === 0 ? "" : `?${new URLSearchParams(r.query).toString()}`;
    return { provider: r.provider, model: r.model, baseUrl: `${scheme}://${r.host}${r.port}${r.path}${search}`, apiKey: "k" };
  });

  describe("the review shows what the consent key binds (invariant xvii)", () => {
    it("property: two embedding configurations with different consent keys are shown differently, and no line carries a credential", async () => {
      await fc.assert(
        fc.asyncProperty(configs, configs, async (a, b) => {
          const [ka, kb] = [await keyOf(a), await keyOf(b)];
          const [la, lb] = [describeDestination(ka, urlOf(a)), describeDestination(kb, urlOf(b))];
          if (ka !== kb) expect(la).not.toEqual(lb);
          // The summary line used by the settings label tells them apart too.
          if (ka !== kb) expect(summarizeDestination(ka)).not.toBe(summarizeDestination(kb));
          for (const line of [...la, ...lb]) expect(line).not.toContain(SECRET);
        }),
        { numRuns: 400 },
      );
    });

    it("a port, a path, a model and a redacted query value each change the text; the query shows its fingerprint and hides credential-like values", async () => {
      const base: ModelConfig = { provider: "openai-compatible", model: "emb-1", baseUrl: "https://emb.example.test/v1?api-version=1&key=AAAA" };
      const text = async (c: ModelConfig) => describeDestination(await keyOf(c), urlOf(c)).join("\n");
      const shown = await text(base);
      expect(shown).toContain("OpenAI-compatible endpoint (openai-compatible)");
      expect(shown).toContain('Model: "emb-1"');
      expect(shown).toContain("Server: https://emb.example.test");
      expect(shown).toContain("Path: /v1");
      expect(shown).toContain("api-version=1&key=[redacted]");
      for (const other of [{ ...base, baseUrl: "https://emb.example.test:8443/v1?api-version=1&key=AAAA" }, { ...base, baseUrl: "https://emb.example.test/v2?api-version=1&key=AAAA" }, { ...base, model: "emb-2" }, { ...base, baseUrl: "https://emb.example.test/v1?api-version=1&key=BBBB" }, { ...base, baseUrl: "https://emb.example.test/v1?api-version=2&key=AAAA" }]) {
        expect(await text(other)).not.toBe(shown);
      }
    });

    it("the wizard's review lists the destination (full origin with port, path, model, redacted query) and says where mail goes by origin", async () => {
      const w = world();
      const embedding: ModelConfig = { provider: "openai-compatible", baseUrl: `https://emb.example.test:8443/v1?api-version=3&api_key=${SECRET}`, model: "emb-1", apiKey: "sk-x", dimensions: 4 };
      w.configure(w.defaultGenerative, embedding);
      w.mailPermissions.grantRead();
      w.origins.granted.add("https://emb.example.test/*");
      const page = w.startPage();
      const flow = page.createOnboarding();
      await flow.loadMail();
      flow.selectFolders([folder("acct", "/Inbox")]);
      flow.setInitial({ kind: "all" });
      const review = await flow.review();
      const lines = review.embedding.destinationLines.join("\n");
      expect(lines).toContain("Server: https://emb.example.test:8443");
      expect(lines).toContain("Path: /v1");
      expect(lines).toContain('Model: "emb-1"');
      expect(lines).toContain("api-version=3&api_key=[redacted]");
      expect(review.egress).toContain("https://emb.example.test:8443");
      expect(JSON.stringify(review)).not.toContain(SECRET);
      // A different port, same host: a different review.
      w.configure(undefined, { ...embedding, baseUrl: `https://emb.example.test:9443/v1?api-version=3&api_key=${SECRET}` });
      const other = await page.createOnboarding().review();
      expect(other.embedding.destinationLines).not.toEqual(review.embedding.destinationLines);
    });
  });

  describe("the settings label of future indexing names the destination the opt-in is bound to (invariant xvii)", () => {
    it("two opt-ins for different destinations are labelled differently", async () => {
      const [k1, k2] = [await keyOf({ provider: "openai-compatible", model: "emb-1", baseUrl: EMB_URL }), await keyOf({ provider: "openai-compatible", model: "emb-1", baseUrl: "https://emb.example.test:8443/v1" })];
      const on = (destination: string): FutureIndexing => ({ enabled: true, epoch: 1, folders: [folder("acct", "/Inbox")], destination } as FutureIndexing);
      const [l1, l2] = [describeFutureIndexing(on(k1), true, true), describeFutureIndexing(on(k2), true, true)];
      expect(l1).toContain("https://emb.example.test/v1");
      expect(l2).toContain("https://emb.example.test:8443/v1");
      expect(l1).not.toBe(l2);
    });
  });

  describe("an MCP confirmation shows the address and authentication its approval is bound to (invariant xvii)", () => {
    const request = (address: string, auth: string, fingerprint: string) => ({ kind: "mcp" as const, server: "crm", tool: "send", args: {}, origin: "https://crm.example.test", address, auth, fingerprint });
    it("shows the path and query (credential-like values redacted), the authentication and a fingerprint; two bound configurations are shown differently", () => {
      const a = describeConfirmation(request(describeAddress(`https://crm.example.test/mcp/a?token=${SECRET}`), "none", "aaaa")).lines.join("\n");
      const b = describeConfirmation(request(describeAddress(`https://crm.example.test/mcp/b?token=${SECRET}`), "none", "bbbb")).lines.join("\n");
      const c = describeConfirmation(request(describeAddress(`https://crm.example.test/mcp/a?token=${SECRET}`), 'header ("X-Api-Key")', "cccc")).lines.join("\n");
      expect(a).toContain("Address: https://crm.example.test/mcp/a?token=[redacted]");
      expect(a).toContain("Authentication: none");
      expect(a).not.toContain(SECRET);
      expect(new Set([a, b, c]).size).toBe(3);
    });
  });
});

describe("Activation and destination binding", () => {
  // Consent and destination binding (E2) for work that outlives the click: the review shows ONE configuration snapshot, a job compares
  // its persisted destination with the configuration before any provider is built (so before any probe), and new-mail jobs are the
  // opt-in's own: durable before any network step, tagged `future`, cancelled when the opt-in is withdrawn and refused when it is off.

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

  describe("the review shows one snapshot of the embedding configuration", () => {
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

  describe("a job compares its persisted destination before it builds or probes a provider", () => {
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

  describe("new-mail jobs belong to the opt-in", () => {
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

  describe("new-mail work is made durable before any probe", () => {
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
});
