// S11 structural rule (docs/architecture.md, "Semantic search and the index scan (S11)", round 7): every in-flight search is registered with
// the clear lifecycle, so a clear (index or all) aborts it synchronously when the hold is taken; every egress inside a search (the provider
// build, `embed()`, the transport's per-request check) checks the search signal and the clear observation immediately before sending; every
// asynchronous unit a search starts (the ranking cursor, the reconcile workers) observes the same signal and has settled before the search
// releases its scope.
import { describe, expect, it } from "vitest";
import { ClearLatch, DefaultExecutionPolicy, SearchHost, SearchService, createGuardedActions, mapBounded, searchSpaceKey, type ActionsScope, type ClearGate, type ClearReason, type SearchHostDeps } from "../../src/application";
import { ModelError, hostPermitted, type EmbeddingProvider, type EmbeddingSpace, type MailAccess, type MailRef, type OriginPermissions, type VectorStore } from "../../src/domain";
import { countingFetch } from "../adapters/models/fetch-double";
import { record } from "../contracts/vector-store.contract";
import { createInMemoryVectorStore } from "../doubles/vector-store";
import { RecordingMailActions, RecordingMcpClient, ScriptedConfirmation, rawExtras } from "../doubles/ports";
import { grantAll } from "./index-rig";

const SPACE: EmbeddingSpace = { providerId: "p", modelId: "m", dimensions: 2 };
const KEY = searchSpaceKey(SPACE);
const ORIGIN = "https://emb.example.test";

function gate() {
  let open!: () => void;
  let entered!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  const reached = new Promise<void>((r) => (entered = r));
  return { opened, reached, open: () => open(), enter: () => entered() };
}

const ref = (n: number): MailRef => ({ accountId: "acct", folderPath: "/Inbox", messageId: `m${n}@x.test`, fingerprint: `fp${n}`, lastNumericId: n, copies: 1 }) as MailRef;

/**
 * A search world whose embedding goes through the E1 transport (`hostPermitted`) to a counting fetch, so "nothing was sent" is observed at the
 * wire. Optional gates pause the service at the active space's vector count, the provider build, or the transport's permission read.
 */
async function world(options: { latch?: ClearGate; at?: "count" | "build" | "permission"; hits?: number; resolver?: SearchHostDeps["resolver"]; mail?: MailAccess } = {}) {
  const fetch = countingFetch({ [ORIGIN]: (req) => new Response(JSON.stringify({ object: "list", data: (req.body as { input: string[] }).input.map((_, i) => ({ object: "embedding", index: i, embedding: [1, 0] })) }), { status: 200, headers: { "content-type": "application/json" } }) });
  const paused = gate();
  const origins: Pick<OriginPermissions, "has"> = {
    has: async () => {
      if (options.at === "permission") {
        paused.enter();
        await paused.opened;
      }
      return true;
    },
  };
  const transport = hostPermitted(fetch.fetch, { origins, denied: () => new ModelError({ kind: "permission_denied", provider: "openai-compatible", message: "no" }) });
  const embeds: string[] = [];
  const provider: EmbeddingProvider = {
    space: SPACE,
    maxInputChars: 100,
    embed: async (texts, o = {}) => {
      embeds.push(texts[0]!);
      const response = await transport(`${ORIGIN}/v1/embeddings`, { method: "POST", body: JSON.stringify({ input: texts }), ...(o.signal ? { signal: o.signal } : {}) });
      const json = (await response.json()) as { data: Array<{ embedding: number[] }> };
      return json.data.map((d) => Float32Array.from(d.embedding));
    },
  };
  const inner = createInMemoryVectorStore();
  const hits = options.hits ?? 1;
  await inner.upsert(Array.from({ length: hits }, (_, i) => record(`v${i}`, SPACE, [1, i / 100], { metadata: { ref: ref(i + 1) as never } })));
  const vectors: VectorStore = {
    ...inner,
    count: async (space) => {
      if (space !== undefined && options.at === "count") {
        paused.enter();
        await paused.opened;
      }
      return inner.count(space);
    },
  };
  let builds = 0;
  const search = new SearchService({
    vectors,
    provider: async () => {
      if (options.at === "build") {
        paused.enter();
        await paused.opened;
      }
      builds++;
      return provider;
    },
  });
  const guarded = createGuardedActions({ ...rawExtras(), resolver: { resolve: async (r) => ({ status: "resolved", ref: r }) }, policy: new DefaultExecutionPolicy(), confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() });
  const scopes: ActionsScope[] = [];
  const mail = options.mail ?? ({ search: async () => [] } as unknown as MailAccess);
  const host = new SearchHost({
    search,
    vectors,
    jobs: async () => [],
    plannedSpace: async () => SPACE,
    mail,
    resolver: options.resolver ?? { resolve: async (r) => ({ status: "resolved", ref: r }) },
    permissions: grantAll,
    authority: () => {
      const s = guarded.interactiveScope();
      scopes.push(s);
      return s;
    },
    ...(options.latch ? { latch: options.latch } : {}),
    openSetup: async () => {},
  });
  return { host, fetch, embeds, builds: () => builds, paused, scopes, inner };
}

describe("a clear that begins while a search is in flight prevents the outbound query, not only its answer (Codex P1)", () => {
  for (const reason of ["index", "all"] as ClearReason[]) {
    const name = reason === "index" ? "Clear index" : "Clear all";
    it(`${name} starts while the service awaits the vector count: clearing, no provider is built, embed() is never called, no fetch goes out`, async () => {
      const latch = new ClearLatch();
      const w = await world({ latch, at: "count" });
      const pending = w.host.search({ space: KEY, query: "secret query" });
      await w.paused.reached;
      // The clear takes the latch (IndexingService.clear holds it "index", LocalDataCleaner "all"); its step 1 stops work and deletes nothing yet,
      // so the count the service awaited still finds the vectors.
      const release = latch.hold(reason);
      w.paused.open();
      expect(await pending).toEqual({ status: "clearing" });
      expect(w.builds()).toBe(0);
      expect(w.embeds).toEqual([]);
      expect(w.fetch.requests).toEqual([]);
      release();
      expect(w.scopes.every((s) => !s.actions.isLive())).toBe(true);
    });

    it(`${name} starts while the provider is built: clearing, embed() is never called, no fetch goes out`, async () => {
      const latch = new ClearLatch();
      const w = await world({ latch, at: "build" });
      const pending = w.host.search({ space: KEY, query: "secret query" });
      await w.paused.reached;
      const release = latch.hold(reason);
      w.paused.open();
      expect(await pending).toEqual({ status: "clearing" });
      expect(w.embeds).toEqual([]);
      expect(w.fetch.requests).toEqual([]);
      release();
    });

    it(`${name} starts while the E1 transport reads the host permission: clearing, and the request is not sent`, async () => {
      const latch = new ClearLatch();
      const w = await world({ latch, at: "permission" });
      const pending = w.host.search({ space: KEY, query: "secret query" });
      await w.paused.reached;
      const release = latch.hold(reason);
      w.paused.open();
      expect(await pending).toEqual({ status: "clearing" });
      expect(w.embeds).toHaveLength(1); // embed() was entered before the clear...
      expect(w.fetch.requests).toEqual([]); // ...but its request never reached the wire
      release();
    });
  }

  it("a clear that started AND finished during the count, on a gate that cannot abort the search (no onHold), still sends nothing: the egress check asks the observation", async () => {
    const latch = new ClearLatch();
    const observedOnly: ClearGate = { held: () => latch.held(), reason: () => latch.reason(), generation: () => latch.generation() };
    const w = await world({ latch: observedOnly, at: "count" });
    const pending = w.host.search({ space: KEY, query: "secret query" });
    await w.paused.reached;
    latch.hold("index")();
    w.paused.open();
    expect(await pending).toEqual({ status: "clearing" });
    expect(w.builds()).toBe(0);
    expect(w.embeds).toEqual([]);
    expect(w.fetch.requests).toEqual([]);
  });

  it("a search that ended is no longer registered: a later clear aborts nothing of it, and a later search is answered", async () => {
    const latch = new ClearLatch();
    const w = await world({ latch });
    expect((await w.host.search({ space: KEY, query: "a" })).status).toBe("ok");
    latch.hold("all")();
    expect((await w.host.search({ space: KEY, query: "b" })).status).toBe("ok");
    expect(w.fetch.requests).toHaveLength(2);
  });
});

describe("the E1 transport checks the request's signal after its permission read (per-request egress check)", () => {
  it("a signal that fired while the permission was read: the base fetch is never called", async () => {
    const fetch = countingFetch({ [ORIGIN]: new Response("{}") });
    let resume!: () => void;
    const origins = { has: () => new Promise<boolean>((r) => (resume = () => r(true))) };
    const transport = hostPermitted(fetch.fetch, { origins, denied: () => new Error("denied") });
    const controller = new AbortController();
    const sent = transport(`${ORIGIN}/v1/x`, { signal: controller.signal });
    await Promise.resolve();
    controller.abort();
    resume();
    await expect(sent).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch.requests).toEqual([]);
  });
});

describe("the reconcile stops at its first failure and has settled before the search returns (Codex P2)", () => {
  it("one hit's resolve rejects: no further resolve or header read starts after it, none is pending when search() returns, and the scope outlives every worker", async () => {
    const log: string[] = [];
    let pending = 0;
    let scopeLiveAtSettle: boolean[] = [];
    let current: ActionsScope | undefined;
    const resolver: SearchHostDeps["resolver"] = {
      resolve: (r, o = {}) => {
        const n = r.lastNumericId;
        log.push(`start ${n}`);
        pending++;
        const done = <T>(v: T): T => (pending--, scopeLiveAtSettle.push(current!.actions.isLive()), v);
        if (log.filter((e) => e.startsWith("start")).length === 1)
          return Promise.resolve().then(() => {
            log.push(`reject ${n}`);
            done(undefined);
            throw new Error("resolver failed");
          });
        // The others wait, as a slow lookup does, and end with their signal (the mail adapters do).
        return new Promise((_, reject) =>
          o.signal?.addEventListener("abort", () => {
            log.push(`aborted ${n}`);
            done(undefined);
            reject(o.signal!.reason);
          }, { once: true }),
        );
      },
    };
    let headerReads = 0;
    const mail = { search: async () => (headerReads++, []) } as unknown as MailAccess;
    const w = await world({ hits: 10, resolver, mail });
    const search = w.host.search({ space: KEY, query: "q" });
    current = await (async () => {
      while (w.scopes.length === 0) await Promise.resolve();
      return w.scopes[0]!;
    })();
    expect(await search).toEqual({ status: "failed", message: "The search failed." });
    expect(pending).toBe(0);
    const rejectedAt = log.findIndex((e) => e.startsWith("reject"));
    expect(rejectedAt).toBeGreaterThan(-1);
    expect(log.slice(rejectedAt + 1).filter((e) => e.startsWith("start"))).toEqual([]);
    expect(log.filter((e) => e.startsWith("start"))).toHaveLength(4); // the first four in flight, none dequeued after the failure
    expect(headerReads).toBe(0);
    expect(scopeLiveAtSettle).toHaveLength(4);
    expect(scopeLiveAtSettle.every(Boolean)).toBe(true);
    expect(current.actions.isLive()).toBe(false);
    scopeLiveAtSettle = [];
  });

  it("mapBounded: settles only after every worker settled, then rejects with the first failure; workers get a signal that fired", async () => {
    const settled: number[] = [];
    const signals: AbortSignal[] = [];
    const out = mapBounded([0, 1, 2, 3, 4, 5], 3, async (i, signal) => {
      signals.push(signal);
      if (i === 1) throw new Error(`fail ${i}`);
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      settled.push(i);
      return i;
    });
    await expect(out).rejects.toThrow("fail 1");
    expect(settled.sort()).toEqual([0, 2]);
    expect(signals).toHaveLength(3);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });
});
