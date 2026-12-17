// Invariants S1 and S2 (docs/architecture.md, "Semantic search and the index scan (S11)"): the background search host re-establishes
// authority per request, bounds and cancels the query embedding, sends nothing when nothing can be found, and a page reaches it only over
// trusted messages; the coverage text is decided from what is stored (viii).
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { ClearLatch, DefaultExecutionPolicy, MODEL_SETTINGS_KEYS, pageModuleServices, SearchHost, SearchRequests, SearchService, createGuardedActions, createRemoteSearch, indexCoverage, searchSpaceKey, type ActionsScope, type JobSpace, type SearchViewOutcome } from "../../src/application";
import { compose } from "../../src/composition";
import { ModelError, type EmbeddingProvider, type EmbeddingSpace, type JobRecord, type JobStatus, type MailAccess, type ModelConfig, type PermissionGate } from "../../src/domain";
import { countingFetch } from "../adapters/models/fetch-double";
import { createInMemoryVectorStore } from "../doubles/vector-store";
import { FakeMailbox } from "../doubles/mailbox";
import { allowAllOrigins } from "../doubles/origins";
import { FakeAlarms, FakeClock, RecordingMailActions, RecordingMcpClient, ScriptedConfirmation, rawExtras } from "../doubles/ports";
import { MemorySettingsStorage } from "../doubles/settings-storage";
import { record } from "../contracts/vector-store.contract";
import { createIdentityResolver, createMailAccess } from "../../src/adapters/thunderbird";
import { fakeVector, grantAll } from "./index-rig";

const SPACE: EmbeddingSpace = { providerId: "p", modelId: "m", dimensions: 2 };
/** The key of SPACE, as a page that displayed it sends it. */
const KEY = searchSpaceKey(SPACE);

/** A provider whose `embed` runs `behave` (default: answers at once), recording every query and the signal it was given. */
function controllable(behave?: (signal: AbortSignal | undefined) => Promise<void>, space: EmbeddingSpace = SPACE) {
  const calls: Array<{ text: string; signal: AbortSignal | undefined }> = [];
  const p: EmbeddingProvider = {
    space,
    maxInputChars: 100,
    embed: async (texts, o = {}) => {
      calls.push({ text: texts[0]!, signal: o.signal });
      await behave?.(o.signal);
      return texts.map(() => Float32Array.of(1, 0));
    },
  };
  return { p, calls };
}

async function hostWorld(options: { provider?: EmbeddingProvider; planned?: JobSpace | (() => JobSpace); permissions?: PermissionGate; latch?: ClearLatch; timeoutMs?: number; authority?: () => ActionsScope; jobs?: JobRecord[]; wrapMail?: (mail: MailAccess) => MailAccess; onResolve?: () => void } = {}) {
  const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
  const uid = mailbox.add("acct", "/Inbox", { headerMessageId: "m1@x.test", date: Date.UTC(2026, 10, 1), author: "A <a@x.test>", subject: "Hello", size: 10, text: "body" });
  const real = createIdentityResolver(mailbox);
  let resolves = 0;
  const resolver = { resolve: (r: Parameters<typeof real.resolve>[0], o?: Parameters<typeof real.resolve>[1]) => (resolves++, options.onResolve?.(), real.resolve(r, o)) };
  const realMail = createMailAccess(mailbox, { resolver: real });
  const mail = options.wrapMail ? options.wrapMail(realMail) : realMail;
  const planned = (): JobSpace => (typeof options.planned === "function" ? options.planned() : (options.planned ?? SPACE));
  const [ref] = (await realMail.search({})).map((s) => s.ref);
  const vectors = createInMemoryVectorStore();
  await vectors.upsert([record("v1", SPACE, [1, 0], { metadata: { ref: ref! as never } })]);
  const guarded = createGuardedActions({ ...rawExtras(), resolver, policy: new DefaultExecutionPolicy(), confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() });
  const fallback = controllable();
  const provider = options.provider ?? fallback.p;
  let builds = 0;
  const search = new SearchService({ vectors, provider: async () => (builds++, provider), space: async () => planned() });
  const scopes: ActionsScope[] = [];
  const openSetup = vi.fn(async () => {});
  const host = new SearchHost({
    search,
    vectors,
    jobs: async () => options.jobs ?? [],
    plannedSpace: async () => planned(),
    mail,
    resolver,
    permissions: options.permissions ?? grantAll,
    authority:
      options.authority ??
      (() => {
        const s = guarded.interactiveScope();
        scopes.push(s);
        return s;
      }),
    ...(options.latch ? { latch: options.latch } : {}),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    openSetup,
  });
  return { host, mailbox, vectors, scopes, openSetup, calls: fallback.calls, builds: () => builds, guarded, uid, resolves: () => resolves };
}

describe("SearchHost: authority is re-established for every request (S2; vii, x)", () => {
  it("coverage cannot use matching stored vectors until dimensions are known", async () => {
    const w = await hostWorld({ planned: { providerId: SPACE.providerId, modelId: SPACE.modelId } });
    expect(await w.host.coverage()).toMatchObject({ status: "ok", coverage: { state: "reindex_required", indexed: 0, inIndex: 0 } });
  });

  it("each request mints its own interactive scope, revoked when the request ends", async () => {
    const w = await hostWorld();
    expect((await w.host.search({ space: KEY, query: "a" })).status).toBe("ok");
    expect((await w.host.search({ space: KEY, query: "b" })).status).toBe("ok");
    expect(w.scopes).toHaveLength(2);
    expect(w.scopes.map((s) => s.actions.isLive())).toEqual([false, false]);
  });

  it("an authority whose policy does not allow search_semantic is denied: nothing embedded", async () => {
    const w = await hostWorld({
      authority: () => {
        const s = createGuardedActions({ ...rawExtras(), resolver: { resolve: async () => ({ status: "missing" }) }, policy: new DefaultExecutionPolicy({ interactive: {} }), confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() }).interactiveScope();
        return s;
      },
    });
    expect(await w.host.search({ space: KEY, query: "a" })).toEqual({ status: "denied" });
    expect(w.calls).toEqual([]);
  });

  it("the mail permission is asked per request: granted for one, withdrawn before the next, and the next sends nothing", async () => {
    let granted = true;
    const w = await hostWorld({ permissions: { has: async () => granted, request: async () => true } });
    expect((await w.host.search({ space: KEY, query: "a" })).status).toBe("ok");
    granted = false;
    expect(await w.host.search({ space: KEY, query: "b" })).toEqual({ status: "permission_denied", what: "mail" });
    expect(w.calls.map((c) => c.text)).toEqual(["a"]);
  });

  it("E1: a refused endpoint permission (the permitted transport's ModelError) is permission_denied for the embedding", async () => {
    const p: EmbeddingProvider = { space: SPACE, maxInputChars: 10, embed: async () => Promise.reject(new ModelError({ kind: "permission_denied", provider: "openai-compatible", message: "no" })) };
    const w = await hostWorld({ provider: p });
    expect(await w.host.search({ space: KEY, query: "a" })).toEqual({ status: "permission_denied", what: "embedding" });
  });

  it("E4: while a clear holds the latch nothing is embedded; a clear that begins while the query is embedded answers clearing", async () => {
    const latch = new ClearLatch();
    let release: (() => void) | undefined;
    const slow = controllable(async () => void (release ??= latch.hold("all")));
    const w = await hostWorld({ latch, provider: slow.p });
    const first = await w.host.search({ space: KEY, query: "a" });
    expect(first).toEqual({ status: "clearing" });
    expect(slow.calls).toHaveLength(1);
    expect(w.resolves()).toBe(0); // no hit was reconciled (no mail read) for a store that is being emptied
    expect(await w.host.search({ space: KEY, query: "b" })).toEqual({ status: "clearing" });
    expect(slow.calls).toHaveLength(1); // refused before anything was sent
    release!();
    expect((await w.host.search({ space: KEY, query: "c" })).status).toBe("ok");
  });

  it("the query is validated at the boundary (text, length, limit)", async () => {
    const w = await hostWorld();
    expect((await w.host.search({ space: KEY, query: "  " })).status).toBe("invalid");
    expect((await w.host.search({ space: KEY, query: "x".repeat(2_001) })).status).toBe("invalid");
    expect((await w.host.search({ space: KEY, query: "x", limit: 0 })).status).toBe("invalid");
    expect((await w.host.search({ space: KEY, query: "x", limit: 51 })).status).toBe("invalid");
    expect((await w.host.search({ space: KEY, query: "x", limit: 2.5 })).status).toBe("invalid");
    expect(w.calls).toEqual([]);
  });

  it("the configuration changed between the planned space and the provider: changed, and the query is not sent", async () => {
    const other = controllable(undefined, { ...SPACE, providerId: "q" });
    const w = await hostWorld({ provider: other.p });
    expect(await w.host.search({ space: KEY, query: "a" })).toEqual({ status: "changed" });
    expect(other.calls).toEqual([]);
  });
});

describe("SearchHost: the query embedding is bounded and cancellable (S2; vi)", () => {
  it("a provider that never answers and ignores its signal ends with timeout", async () => {
    const hung = controllable(() => new Promise<void>(() => {}));
    const w = await hostWorld({ provider: hung.p, timeoutMs: 20 });
    expect(await w.host.search({ space: KEY, query: "a" })).toEqual({ status: "timeout" });
    expect(hung.calls[0]!.signal?.aborted).toBe(true); // the provider was told, too
    expect(w.scopes[0]!.actions.isLive()).toBe(false);
  });

  it("the caller's signal cancels: the answer is cancelled at once and the provider's signal fires", async () => {
    const hung = controllable(() => new Promise<void>(() => {}));
    const w = await hostWorld({ provider: hung.p });
    const controller = new AbortController();
    const out = w.host.search({ space: KEY, query: "a" }, { signal: controller.signal });
    await vi.waitFor(() => expect(hung.calls).toHaveLength(1));
    controller.abort();
    expect(await out).toEqual({ status: "cancelled" });
    expect(hung.calls[0]!.signal?.aborted).toBe(true);
  });
});

describe("SearchRequests and createRemoteSearch: a page reaches the host only over trusted messages (S1)", () => {
  it("an untrusted sender is forbidden and nothing is embedded or read", async () => {
    const w = await hostWorld();
    const requests = new SearchRequests(w.host);
    expect(await requests.handle({ type: "tbas.search.query", queryId: "1", query: "a" }, false)).toEqual({ ok: false, error: "forbidden" });
    expect(await requests.handle({ type: "tbas.search.coverage" }, false)).toEqual({ ok: false, error: "forbidden" });
    expect(await requests.handle({ type: "tbas.search.open-setup" }, false)).toEqual({ ok: false, error: "forbidden" });
    expect(w.calls).toEqual([]);
    expect(w.openSetup).not.toHaveBeenCalled();
    expect(await requests.handle({ type: "tbas.jobs.list" }, true)).toBeUndefined(); // not ours
  });

  it("a remote search round-trips; aborting it answers cancelled at once and the cancel message stops the background's embedding", async () => {
    const hung = controllable(() => new Promise<void>(() => {}));
    const w = await hostWorld({ provider: hung.p });
    const requests = new SearchRequests(w.host);
    const sent: unknown[] = [];
    const remote = createRemoteSearch((m) => (sent.push(m), requests.handle(m, true)));
    const controller = new AbortController();
    const pending = remote.search({ space: KEY, query: "a" }, { signal: controller.signal });
    await vi.waitFor(() => expect(hung.calls).toHaveLength(1));
    controller.abort();
    expect(await pending).toEqual({ status: "cancelled" });
    await vi.waitFor(() => expect(hung.calls[0]!.signal?.aborted).toBe(true));
    expect(sent.map((m) => (m as { type: string }).type)).toEqual(["tbas.search.query", "tbas.search.cancel"]);
    expect((sent[0] as { queryId: string }).queryId).toBe((sent[1] as { queryId: string }).queryId);
  });

  it("the remote answers what the host answered, coverage and setup included", async () => {
    const w = await hostWorld();
    const requests = new SearchRequests(w.host);
    const remote = createRemoteSearch((m) => requests.handle(m, true));
    expect(await remote.search({ space: KEY, query: "hello" })).toMatchObject({ status: "ok", results: [{ status: "resolved", subject: "Hello" }] });
    expect(await remote.coverage()).toMatchObject({ status: "ok", coverage: { state: "new_mail_only", indexed: 1, inIndex: 1 }, space: KEY });
    await remote.openSetup();
    expect(w.openSetup).toHaveBeenCalledTimes(1);
    const silent = createRemoteSearch(async () => undefined);
    expect(await silent.search({ space: KEY, query: "x" })).toEqual({ status: "failed", message: "The background did not answer." });
  });

  it("a query id in use is refused, and a query with an invalid shape is answered invalid without a send", async () => {
    const hung = controllable(() => new Promise<void>(() => {}));
    const w = await hostWorld({ provider: hung.p });
    const requests = new SearchRequests(w.host);
    void requests.handle({ type: "tbas.search.query", queryId: "q", query: "a", space: KEY }, true);
    await vi.waitFor(() => expect(hung.calls).toHaveLength(1));
    expect(await requests.handle({ type: "tbas.search.query", queryId: "q", query: "b", space: KEY }, true)).toMatchObject({ ok: false, error: "invalid_request" });
    expect(await requests.handle({ type: "tbas.search.query", queryId: "r", query: 5, space: KEY }, true)).toMatchObject({ ok: true, outcome: { status: "invalid" } });
    requests.abortAll();
    expect(hung.calls).toHaveLength(1);
  });
});

describe("pageModuleServices: a page module's search is the remote, whatever the services carry (S1)", () => {
  it("replaces a host-backed search with the required remote", () => {
    const host = { search: async () => ({ status: "denied" as const }), coverage: async () => ({ status: "clearing" as const }), openSetup: async () => {} };
    const remote = createRemoteSearch(async () => undefined);
    const base = { records: { get: async () => undefined, list: async () => [], listKeys: async () => [] }, projection: {}, search: host } as never;
    expect(pageModuleServices(base, { search: remote }).search).toBe(remote);
  });
});

describe("AC-SRCH-1 / AC-SRCH-3: opening a result through the real guard reconciles again and opens the current message", () => {
  it("a moved message opens at its current numeric id; one deleted since the search is denied missing and nothing is opened", async () => {
    const w = await hostWorld();
    const out = await w.host.search({ space: KEY, query: "hello" });
    expect(out.status).toBe("ok");
    const result = out.status === "ok" ? out.results[0] : undefined;
    if (result?.status !== "resolved") throw new Error("expected a resolved result");
    const mailbox = w.mailbox;
    // A guard over the same mailbox, with the real resolver and the real opener (messageDisplay.open of the double).
    const { createMailOpener } = await import("../../src/adapters/thunderbird");
    const resolver = createIdentityResolver(mailbox);
    const guarded = createGuardedActions({ resolver, opener: createMailOpener(mailbox), policy: new DefaultExecutionPolicy(), confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() });
    mailbox.addFolder("acct", "/Archive");
    mailbox.moveUid(w.uid, "acct", "/Archive");
    expect(await guarded.interactive().mail.open(result.ref)).toEqual({ status: "ok", value: undefined });
    expect(mailbox.calls.open.at(-1)).toEqual({ messageId: mailbox.numericId(w.uid) });
    const opened = mailbox.calls.open.length;
    mailbox.delete(w.uid);
    expect(await guarded.interactive().mail.open(result.ref)).toMatchObject({ status: "denied", reason: "missing" });
    expect(mailbox.calls.open).toHaveLength(opened);
  });
});

describe("indexCoverage: the coverage text is decided from what is stored (viii)", () => {
  const job = (status: JobStatus, counts: Partial<JobRecord["counts"]>, extra: { space?: JobSpace; source?: "future"; updatedAt?: number; id?: string } = {}): JobRecord => ({
    id: extra.id ?? `${status}-${extra.updatedAt ?? 1}`,
    kind: "index",
    status,
    checkpoint: null,
    params: { scope: { accountIds: ["a"] }, space: extra.space ?? SPACE, ...(extra.source ? { source: extra.source } : {}) } as never,
    counts: { total: 10, processed: 0, embedded: 0, reused: 0, skipped: 0, ...counts },
    createdAt: 1,
    updatedAt: extra.updatedAt ?? 1,
  });
  const cov = (activeVectors: number, allVectors: number, jobs: JobRecord[]) => indexCoverage({ space: SPACE, activeVectors, allVectors, jobs });

  it.each([
    ["empty: nothing stored", cov(0, 0, []), { state: "empty", indexed: 0, inIndex: 0 }],
    ["reindex_required: vectors of another space only", cov(0, 3, []), { state: "reindex_required", indexed: 0, inIndex: 0 }],
    ["reindex_required: a job of another model only", cov(0, 0, [job("done", {}, { space: { ...SPACE, modelId: "old" } })]), { state: "reindex_required", indexed: 0, inIndex: 0 }],
    ["running with no vector yet: its progress", cov(0, 0, [job("running", { total: 8 })]), { state: "running", indexed: 0, eligible: 8, inIndex: 0 }],
    ["running", cov(4, 4, [job("running", { embedded: 3, reused: 1 })]), { state: "running", indexed: 4, eligible: 10, inIndex: 4 }],
    ["queued counts as running", cov(1, 1, [job("queued", { embedded: 1 })]), { state: "running", indexed: 1, eligible: 10, inIndex: 1 }],
    ["cancelled", cov(2, 2, [job("cancelled", { embedded: 2 })]), { state: "cancelled", indexed: 2, eligible: 10, inIndex: 2 }],
    ["paused is partial", cov(2, 2, [job("paused", { embedded: 2 })]), { state: "partial", indexed: 2, eligible: 10, inIndex: 2 }],
    ["failed is partial", cov(2, 2, [job("failed", { embedded: 2 })]), { state: "partial", indexed: 2, eligible: 10, inIndex: 2 }],
    ["done with fewer indexed than covered is partial", cov(9, 9, [job("done", { embedded: 8, reused: 1 })]), { state: "partial", indexed: 9, eligible: 10, inIndex: 9 }],
    ["done with all indexed is complete", cov(10, 10, [job("done", { embedded: 6, reused: 4 })]), { state: "complete", indexed: 10, eligible: 10, inIndex: 10 }],
    ["new_mail_only: vectors with only new-mail jobs: indexed, no eligible count", cov(3, 3, [job("done", { embedded: 3 }, { source: "future" })]), { state: "new_mail_only", indexed: 3, inIndex: 3 }],
    ["the newest running job decides over a newer done one", cov(5, 5, [job("done", { embedded: 10 }, { updatedAt: 9, id: "d" }), job("running", { embedded: 2, total: 20 }, { updatedAt: 2, id: "r" })]), { state: "running", indexed: 2, eligible: 20, inIndex: 5 }],
    ["otherwise the newest job decides", cov(10, 10, [job("cancelled", { embedded: 1 }, { updatedAt: 2, id: "c" }), job("done", { embedded: 10 }, { updatedAt: 9, id: "d" })]), { state: "complete", indexed: 10, eligible: 10, inIndex: 10 }],
    ["a done job whose vectors are no longer all there is partial: x is what remains, never what was once written", cov(5, 5, [job("done", { embedded: 10 }, { updatedAt: 9, id: "d" })]), { state: "partial", indexed: 5, eligible: 10, inIndex: 5 }],
    ["a job of another space never decides", cov(5, 9, [job("running", { embedded: 1 }, { space: { ...SPACE, providerId: "elsewhere" } })]), { state: "new_mail_only", indexed: 5, inIndex: 5 }],
    ["a job without known dimensions is the active space's when the rest matches", cov(2, 2, [job("cancelled", { embedded: 2 }, { space: { providerId: "p", modelId: "m", discovered: true } })]), { state: "cancelled", indexed: 2, eligible: 10, inIndex: 2 }],
  ])("%s", (_name, actual, expected) => {
    expect(actual).toEqual(expected);
  });
});

describe("the composition wires S1 and S2 (background host, page remote, E1)", () => {
  const embedReply = (request: { body: any }) => new Response(JSON.stringify({ object: "list", data: (request.body.input as string[]).map((t, i) => ({ object: "embedding", index: i, embedding: fakeVector(t) })) }), { status: 200, headers: { "content-type": "application/json" } });
  function world(embedding: ModelConfig) {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
    for (let i = 1; i <= 3; i++) mailbox.add("acct", "/Inbox", { headerMessageId: `m${i}@x.test`, date: Date.UTC(2026, 10, i), author: "A <a@x.test>", subject: `Subject ${i}`, size: 100 + i, text: `Body ${i}` });
    const settingsStorage = new MemorySettingsStorage(["acct"]);
    settingsStorage.data.set(MODEL_SETTINGS_KEYS.embedding, embedding);
    const origin = new URL(embedding.baseUrl!).origin;
    const fetchDouble = countingFetch({ [origin]: embedReply });
    const indexedDB = new IDBFactory();
    const clock = new FakeClock();
    const background = compose({ alarms: new FakeAlarms(new Map(), clock), clock, indexedDB, keyRange: IDBKeyRange, mailApi: mailbox, settingsStorage, fetch: fetchDouble.fetch, origins: allowAllOrigins, permissions: grantAll, confirmation: new ScriptedConfirmation(true), sleep: async () => {} });
    return { mailbox, settingsStorage, fetchDouble, indexedDB, background, clock, origin };
  }
  // A page's search, as the background host answers it: a search from background code (`context.search`) is refused.
  const pageSearch = async (c: ReturnType<typeof world>["background"], request: { space: string; query: string }) =>
    ((await c.handleSearchMessage({ type: "tbas.search.query", queryId: "q", ...request }, true)) as { outcome: SearchViewOutcome }).outcome;

  it("with nothing indexed a search sends no request at all, not even the dimension probe, and offers setup", async () => {
    const w = world({ provider: "openai-compatible", baseUrl: "https://emb.example.test/v1", model: "emb-1", apiKey: "sk-test-SENTINEL-1" }); // dimensions not configured
    const shown = await w.background.context.search.coverage();
    if (shown.status !== "ok") throw new Error("expected coverage");
    expect(await pageSearch(w.background, { space: shown.space, query: "anything" })).toMatchObject({ status: "no_index", coverage: { state: "empty" } });
    expect(w.fetchDouble.requests).toEqual([]);
  });

  it("after indexing, the query goes only to the embedding origin, and the answer names that destination", async () => {
    const w = world({ provider: "openai-compatible", baseUrl: "https://emb.example.test/v1", model: "emb-1", apiKey: "sk-test-SENTINEL-1", dimensions: 4 });
    const c = w.background;
    expect((await c.indexing.start({ scope: { accountIds: ["acct"], folderPaths: ["/Inbox"] } }, c.guarded.interactive())).status).toBe("started");
    await c.jobs.idle();
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
    const before = w.fetchDouble.requests.length;
    const shown = await c.context.search.coverage();
    if (shown.status !== "ok") throw new Error("expected coverage");
    const out = await pageSearch(c, { space: shown.space, query: "Subject 2" });
    expect(out).toMatchObject({ status: "ok", coverage: { state: "complete", indexed: 3, eligible: 3 } });
    if (out.status === "ok") expect(out.destination).toContain("https://emb.example.test");
    const sent = w.fetchDouble.requests.slice(before);
    expect(sent).toHaveLength(1);
    expect(new URL(sent[0]!.url).origin).toBe(w.origin);
    expect(JSON.stringify(sent[0]!.body)).not.toContain("Body "); // the query only, no mail text
  });

  it("hides retained vectors and coverage while their account is disabled", async () => {
    const w = world({ provider: "openai-compatible", baseUrl: "https://emb.example.test/v1", model: "emb-1", apiKey: "test-key", dimensions: 4 });
    const c = w.background;
    w.mailbox.addAccount("other").addFolder("other", "/Inbox");
    await c.handleSetupMessage({ type: "tbas.setup.account-active", id: "other", active: true }, true);
    expect((await c.indexing.start({ scope: { accountIds: ["acct"] } }, c.guarded.interactive())).status).toBe("started");
    await c.jobs.idle();
    const shown = await c.context.search.coverage();
    if (shown.status !== "ok") throw new Error("expected coverage");
    const count = await c.vectors.count();
    expect(count).toBe(3);
    await c.handleSetupMessage({ type: "tbas.setup.account-active", id: "acct", active: false }, true);
    const sends = w.fetchDouble.requests.length;
    expect(await pageSearch(c, { space: shown.space, query: "Subject" })).toMatchObject({ status: "no_index", coverage: { state: "empty", inIndex: 0 } });
    expect(w.fetchDouble.requests).toHaveLength(sends);
    expect(await c.vectors.count()).toBe(count);
    await c.handleSetupMessage({ type: "tbas.setup.account-active", id: "acct", active: true }, true);
    expect(await pageSearch(c, { space: shown.space, query: "Subject" })).toMatchObject({ status: "ok", coverage: { indexed: count } });
  });

  it("a page composition's modules search through the background: the page builds no host and sends tbas.search messages", async () => {
    const w = world({ provider: "openai-compatible", baseUrl: "https://emb.example.test/v1", model: "emb-1", apiKey: "sk-test-SENTINEL-1", dimensions: 4 });
    const sent: unknown[] = [];
    let seen: import("../../src/application").ModuleContext | undefined;
    compose({
      role: "page",
      indexedDB: w.indexedDB,
      keyRange: IDBKeyRange,
      mailApi: w.mailbox,
      settingsStorage: w.settingsStorage,
      origins: allowAllOrigins,
      permissions: grantAll,
      modules: [(ctx) => ((seen = ctx), { id: "probe" })],
      send: (m) => (sent.push(m), w.background.handleSearchMessage(m, true)),
    });
    const shown = await seen!.search.coverage();
    if (shown.status !== "ok") throw new Error("expected coverage");
    expect(await seen!.search.search({ space: shown.space, query: "x" })).toMatchObject({ status: "no_index" });
    expect(sent.map((m) => (m as { type: string }).type)).toEqual(["tbas.search.coverage", "tbas.search.query"]);
    // And the background refuses the same message from a sender that is not an extension page.
    expect(await w.background.handleSearchMessage({ type: "tbas.search.query", queryId: "x", query: "x" }, false)).toEqual({ ok: false, error: "forbidden" });
  });

  it("the background's scan schedule is wired: wake attaches the index-scan alarm", async () => {
    const w = world({ provider: "openai-compatible", baseUrl: "https://emb.example.test/v1", model: "emb-1", apiKey: "sk-test-SENTINEL-1", dimensions: 4 });
    expect(await w.background.indexScan.wake()).toEqual({ status: "skipped", reason: "empty" });
    expect(await w.background.scheduler.isScheduled("index-scan")).toBe(true);
  });
});

describe("a search is bound to ONE space from request to answer (S2, structural rule)", () => {
  it("the page's space key is not the planned space's: changed, and nothing is built, probed or sent", async () => {
    const w = await hostWorld();
    expect(await w.host.search({ space: searchSpaceKey({ ...SPACE, providerId: "another endpoint" }), query: "a" })).toEqual({ status: "changed" });
    expect(await w.host.search({ space: "", query: "a" })).toEqual({ status: "changed" });
    expect(w.builds()).toBe(0);
    expect(w.calls).toEqual([]);
    expect(w.resolves()).toBe(0);
  });

  it("the answer carries the key of the space searched; coverage() names the same key", async () => {
    const w = await hostWorld();
    expect(await w.host.coverage()).toMatchObject({ status: "ok", space: KEY });
    expect(await w.host.search({ space: KEY, query: "a" })).toMatchObject({ status: "ok", space: KEY });
  });

  it("an endpoint save between the embedding and the answer: the answer is changed, never results labelled with the new destination", async () => {
    let current: JobSpace = SPACE;
    // The save lands while the hits are reconciled, after the query was embedded in SPACE.
    const w = await hostWorld({ planned: () => current, onResolve: () => void (current = { ...SPACE, providerId: "q" }) });
    expect(await w.host.search({ space: KEY, query: "a" })).toEqual({ status: "changed" });
    expect(w.calls).toHaveLength(1);
  });

  it("with no save in between the answer is kept: the configuration is read before the send and again when the answer is assembled", async () => {
    let reads = 0;
    const w = await hostWorld({ planned: () => (reads++, SPACE) });
    expect((await w.host.search({ space: KEY, query: "a" })).status).toBe("ok");
    expect(reads).toBeGreaterThanOrEqual(2); // planned before the send, current when the answer is assembled
  });

  it("the remote and the message boundary carry the key; a query without one is refused before the host", async () => {
    const w = await hostWorld();
    const requests = new SearchRequests(w.host);
    expect(await requests.handle({ type: "tbas.search.query", queryId: "1", query: "a" }, true)).toMatchObject({ ok: false, error: "invalid_request" });
    expect(await requests.handle({ type: "tbas.search.query", queryId: "2", query: "a", space: 7 }, true)).toMatchObject({ ok: false, error: "invalid_request" });
    expect(w.calls).toEqual([]);
    const sent: unknown[] = [];
    const remote = createRemoteSearch((m) => (sent.push(m), requests.handle(m, true)));
    expect((await remote.search({ space: KEY, query: "a" })).status).toBe("ok");
    expect(sent[0]).toMatchObject({ type: "tbas.search.query", space: KEY });
  });
});

describe("SearchService: the provider is asked for with the planned space's destination (the indexing path's binding, xiii)", () => {
  it("passes expectedDestination, and a DestinationChangedError is space_changed with nothing embedded", async () => {
    const { consentKey, DestinationChangedError } = await import("../../src/application");
    const vectors = createInMemoryVectorStore();
    await vectors.upsert([record("v1", SPACE, [1, 0])]);
    const asked: Array<string | undefined> = [];
    const embedded: string[] = [];
    const p: EmbeddingProvider = { space: SPACE, maxInputChars: 10, embed: async (t) => (embedded.push(...t), t.map(() => Float32Array.of(1, 0))) };
    let destination = consentKey(SPACE.providerId, SPACE.modelId);
    const service = new SearchService({
      vectors,
      provider: async (o = {}) => {
        asked.push(o.expectedDestination);
        if (o.expectedDestination !== destination) throw new DestinationChangedError();
        return p;
      },
    });
    expect(await service.search({ query: "a", space: SPACE })).toMatchObject({ status: "ok", space: SPACE });
    destination = "somewhere else";
    expect(await service.search({ query: "b", space: SPACE })).toEqual({ status: "space_changed" });
    expect(asked).toEqual([consentKey(SPACE.providerId, SPACE.modelId), consentKey(SPACE.providerId, SPACE.modelId)]);
    expect(embedded).toEqual(["a"]);
  });
});

describe("the reconcile is under the search bound too (vi)", () => {
  /** A MailAccess whose header lookup never answers and ignores its signal. */
  const stalledHeaders = (mail: MailAccess): MailAccess => ({ ...mail, search: () => new Promise(() => {}) });

  it("a header lookup that never answers ends the search with timeout, and the in-flight entry is released", async () => {
    const w = await hostWorld({ wrapMail: stalledHeaders, timeoutMs: 30 });
    const requests = new SearchRequests(w.host);
    expect(await requests.handle({ type: "tbas.search.query", queryId: "t", query: "a", space: KEY }, true)).toEqual({ ok: true, outcome: { status: "timeout" } });
    expect(requests.inFlight).toBe(0);
    expect(w.scopes[0]!.actions.isLive()).toBe(false);
  });

  it("a cancel while the header lookup stalls answers cancelled and releases the entry; the query id can be used again", async () => {
    const w = await hostWorld({ wrapMail: stalledHeaders });
    const requests = new SearchRequests(w.host);
    const pending = requests.handle({ type: "tbas.search.query", queryId: "c", query: "a", space: KEY }, true);
    await vi.waitFor(() => expect(w.resolves()).toBe(1));
    expect(requests.inFlight).toBe(1);
    await requests.handle({ type: "tbas.search.cancel", queryId: "c" }, true);
    expect(await pending).toEqual({ ok: true, outcome: { status: "cancelled" } });
    expect(requests.inFlight).toBe(0);
  });
});

describe("sweep (vii, viii): what can change during the embedding is asked again before it is used", () => {
  it("the mail permission withdrawn while the query is embedded: permission_denied, and no hit is reconciled (no header read)", async () => {
    let granted = true;
    const slow = controllable(async () => void (granted = false));
    const w = await hostWorld({ provider: slow.p, permissions: { has: async () => granted, request: async () => true } });
    expect(await w.host.search({ space: KEY, query: "a" })).toEqual({ status: "permission_denied", what: "mail" });
    expect(slow.calls).toHaveLength(1);
    expect(w.resolves()).toBe(0);
  });

  it("coverage() read while a clear takes the latch answers clearing, not counts of a store being emptied", async () => {
    const latch = new ClearLatch();
    let release: (() => void) | undefined;
    const w = await hostWorld();
    // The latch is taken while the coverage reads the store (the job list is read last).
    const host = new SearchHost({ search: new SearchService({ vectors: createInMemoryVectorStore(), provider: async () => controllable().p }), vectors: createInMemoryVectorStore(), jobs: async () => ((release ??= latch.hold("all")), []), plannedSpace: async () => SPACE, mail: {} as never, resolver: { resolve: async () => ({ status: "missing" }) }, permissions: grantAll, authority: () => w.guarded.interactiveScope(), latch, openSetup: async () => {} });
    expect(await host.coverage()).toEqual({ status: "clearing" });
    release!();
    expect(await host.coverage()).toMatchObject({ status: "ok", space: KEY });
  });
});

describe("a clear that starts AND finishes during a request still answers clearing (xxii: generations, not booleans)", () => {
  it("search(): a clear-index that takes and releases the latch while the hits are reconciled, with the vectors deleted, answers clearing and shows no hit", async () => {
    const latch = new ClearLatch();
    let entered!: () => void;
    const inReconcile = new Promise<void>((resolve) => (entered = resolve));
    let proceed!: () => void;
    const reconcileHeld = new Promise<void>((resolve) => (proceed = resolve));
    const w = await hostWorld({
      latch,
      wrapMail: (mail) => ({
        ...mail,
        search: async (...args: Parameters<MailAccess["search"]>) => {
          entered();
          await reconcileHeld;
          return mail.search(...args);
        },
      }),
    });
    const pending = w.host.search({ space: KEY, query: "a" });
    await inReconcile;
    // The whole clear happens while the header lookup is open: the latch is free again when the answer is assembled.
    const release = latch.hold("index");
    await w.vectors.clear();
    release();
    expect(latch.held()).toBe(false);
    proceed();
    const answer = await pending;
    expect(answer).toEqual({ status: "clearing" });
    expect(JSON.stringify(answer)).not.toContain("Hello");
  });

  it("coverage(): a clear that starts and finishes while the counts are read answers clearing", async () => {
    const latch = new ClearLatch();
    const w = await hostWorld();
    let cleared = false;
    const host = new SearchHost({ search: new SearchService({ vectors: createInMemoryVectorStore(), provider: async () => controllable().p }), vectors: createInMemoryVectorStore(), jobs: async () => (cleared ? [] : ((cleared = true), latch.hold("index")(), [])), plannedSpace: async () => SPACE, mail: {} as never, resolver: { resolve: async () => ({ status: "missing" }) }, permissions: grantAll, authority: () => w.guarded.interactiveScope(), latch, openSetup: async () => {} });
    expect(await host.coverage()).toEqual({ status: "clearing" });
    // A request that begins after the clear is unaffected by it.
    expect(await host.coverage()).toMatchObject({ status: "ok", space: KEY });
  });
});

it("settles a stalled coverage request on timeout and clear", async () => {
  const latch = new ClearLatch();
  const w = await hostWorld({ latch, timeoutMs: 25 });
  w.vectors.countSpaces = () => new Promise(() => {});
  expect(await w.host.coverage()).toMatchObject({ status: "failed", message: expect.stringMatching(/timed out/) });
  const result = w.host.coverage();
  latch.hold("index")();
  expect(await result).toEqual({ status: "clearing" });
  expect(w.scopes.map((scope) => scope.actions.isLive())).toEqual([false, false]);
});
