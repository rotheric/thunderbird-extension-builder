// The semantic search service contract (AC-ARCH-4, AC-SRCH-1..3, AC-EMB-2/3). It is run, unmodified and with no change to the feature
// code, against the in-memory VectorStore double and the IndexedDB implementation (fake-indexeddb): the service under test is the real
// `SearchService` behind the real `SearchHost`, over the fixture mailbox, the real identity resolver and the real MailAccess. Only the
// vector store differs between the runs.
import { describe, expect, it } from "vitest";
import { createIdentityResolver, createMailAccess } from "../../src/adapters/thunderbird";
import { DefaultExecutionPolicy, SearchHost, SearchService, createGuardedActions, searchSpaceKey, type JobSpace } from "../../src/application";
import type { EmbeddingProvider, EmbeddingSpace, JobRecord, VectorStore } from "../../src/domain";
import { FakeMailbox, issueRefs } from "../doubles/mailbox";
import { RecordingMailActions, RecordingMcpClient, ScriptedConfirmation, rawExtras } from "../doubles/ports";
import { record } from "./vector-store.contract";

export interface SearchStoreFixture {
  open(): VectorStore;
}

const SPACE: EmbeddingSpace = { providerId: "openai-compatible:https://emb.example.test/v1", modelId: "emb-1", dimensions: 2 };
const OTHER: EmbeddingSpace = { ...SPACE, modelId: "emb-2" };

/** A provider of `space` that answers every query with `answer` and records what it was asked. */
const provider = (space: EmbeddingSpace, answer: number[]) => {
  const queries: string[] = [];
  const p: EmbeddingProvider = { space, maxInputChars: 50, embed: async (texts) => (queries.push(...texts), texts.map(() => Float32Array.from(answer))) };
  return { p, queries };
};

function world(fixture: SearchStoreFixture, options: { planned?: JobSpace; answer?: number[]; jobs?: JobRecord[] } = {}) {
  const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
  const uid = (n: number, extra: Partial<Parameters<FakeMailbox["add"]>[2]> = {}) =>
    mailbox.add("acct", "/Inbox", { headerMessageId: `m${n}@x.test`, date: Date.UTC(2026, 10, n), author: `Sender ${n} <s${n}@x.test>`, subject: `Subject ${n}`, size: 100 + n, text: `Body ${n}`, ...extra });
  const vectors = fixture.open();
  const resolver = createIdentityResolver(mailbox);
  const mail = createMailAccess(mailbox, { resolver });
  const guarded = createGuardedActions({ ...rawExtras(), resolver, policy: new DefaultExecutionPolicy(), confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() });
  const { p, queries } = provider(SPACE, options.answer ?? [1, 0.2]);
  let builds = 0;
  const service = new SearchService({ vectors, provider: async () => (builds++, p), space: async () => options.planned ?? SPACE });
  const host = new SearchHost({ search: service, vectors, jobs: async () => options.jobs ?? [], plannedSpace: async () => options.planned ?? SPACE, mail, resolver, permissions: { has: async () => true, request: async () => true }, authority: () => guarded.interactiveScope(), openSetup: async () => {} });
  return { mailbox, uid, vectors, host, queries, builds: () => builds, key: searchSpaceKey(options.planned ?? SPACE) };
}

export function searchServiceContract(name: string, newFixture: () => SearchStoreFixture): void {
  describe(`semantic search service contract: ${name}`, () => {
    it("AC-SRCH-1: the query is embedded in the active space and the results are ranked by exact cosine, with subject, sender, date and score", async () => {
      const w = world(newFixture());
      const [a, b, c] = [w.uid(1), w.uid(2), w.uid(3)];
      const refs = await issueRefs(w.mailbox);
      await w.vectors.upsert([
        record("north", SPACE, [0, 1], { metadata: { ref: refs.get(a)! as never } }),
        record("east", SPACE, [1, 0], { metadata: { ref: refs.get(b)! as never } }),
        record("diag", SPACE, [1, 1], { metadata: { ref: refs.get(c)! as never } }),
        record("elsewhere", OTHER, [1, 0], { metadata: { ref: refs.get(a)! as never } }),
      ]);
      const out = await w.host.search({ space: w.key, query: "q".repeat(80), limit: 3 });
      // by hand: cos((1,.2),(1,0)) = .981 ; cos((1,.2),(1,1)) = 1.2/(1.0198*1.4142) = .832 ; cos((1,.2),(0,1)) = .196
      expect(out.status).toBe("ok");
      if (out.status !== "ok") return;
      expect(out.results.map((r) => r.id)).toEqual(["east", "diag", "north"]);
      expect(out.results.map((r) => Number(r.score.toFixed(3)))).toEqual([0.981, 0.832, 0.196]);
      expect(out.results[0]).toMatchObject({ status: "resolved", subject: "Subject 2", from: "Sender 2 <s2@x.test>", ref: { messageId: "m2@x.test", copies: 1 } });
      expect(typeof (out.results[0] as { date: string }).date).toBe("string");
      expect(w.queries).toEqual(["q".repeat(50)]); // cut to the provider's input limit; one query, one request
    });

    it("AC-SRCH-1: a hit whose message moved is reconciled to where it is now, and carries the resolver's ref (copy count kept)", async () => {
      const w = world(newFixture());
      const a = w.uid(1);
      const refs = await issueRefs(w.mailbox);
      await w.vectors.upsert([record("v", SPACE, [1, 0], { metadata: { ref: refs.get(a)! as never } })]);
      w.mailbox.moveUid(a, "acct", "/Archive");
      const out = await w.host.search({ space: w.key, query: "x" });
      expect(out).toMatchObject({ status: "ok", results: [{ status: "resolved", subject: "Subject 1", ref: { folderPath: "/Archive", messageId: "m1@x.test", copies: 1 } }] });
    });

    it("AC-SRCH-3: a hit whose message is missing or ambiguous is listed with its reason and carries no ref", async () => {
      const w = world(newFixture());
      const gone = w.uid(1);
      const noId = w.uid(2, { headerMessageId: "" });
      const refs = await issueRefs(w.mailbox);
      await w.vectors.upsert([
        record("gone", SPACE, [1, 0], { metadata: { ref: refs.get(gone)! as never, date: "2026-11-01T00:00:00.000Z" } }),
        record("moved-no-id", SPACE, [1, 0.1], { metadata: { ref: refs.get(noId)! as never } }),
      ]);
      w.mailbox.delete(gone);
      w.mailbox.moveUid(noId, "acct", "/Archive"); // no Message-ID: a folder miss is ambiguous (spec Amendments, 2026-12-15)
      const out = await w.host.search({ space: w.key, query: "x" });
      expect(out.status).toBe("ok");
      if (out.status !== "ok") return;
      const byId = new Map(out.results.map((r) => [r.id, r] as const));
      expect(byId.get("gone")).toEqual({ id: "gone", score: expect.any(Number), status: "missing", date: "2026-11-01T00:00:00.000Z" });
      expect(byId.get("moved-no-id")).toEqual({ id: "moved-no-id", score: expect.any(Number), status: "ambiguous" });
      for (const r of out.results) expect("ref" in r).toBe(false);
    });

    it("AC-SRCH-2 / AC-EMB-3: an active space with no vectors answers no_index, embeds nothing and builds no provider (not even a probe)", async () => {
      const w = world(newFixture());
      const a = w.uid(1);
      const refs = await issueRefs(w.mailbox);
      await w.vectors.upsert([record("old-model", OTHER, [1, 0], { metadata: { ref: refs.get(a)! as never } })]);
      const out = await w.host.search({ space: w.key, query: "x" });
      expect(out).toMatchObject({ status: "no_index", coverage: { state: "reindex_required", indexed: 0 } });
      expect(w.queries).toEqual([]);
      expect(w.builds()).toBe(0);
    });

    it("AC-SRCH-2: dimensions not known yet (never indexed at this endpoint) answer no_index with no request", async () => {
      const w = world(newFixture(), { planned: { providerId: SPACE.providerId, modelId: SPACE.modelId, discovered: true } });
      expect(await w.host.search({ space: w.key, query: "x" })).toMatchObject({ status: "no_index", coverage: { state: "empty" } });
      expect(w.builds()).toBe(0);
    });

    it("AC-SRCH-2: the coverage of the active space comes from the store and the index job of existing mail", async () => {
      const job = (status: JobRecord["status"], counts: Partial<JobRecord["counts"]>): JobRecord => ({ id: "j", kind: "index", status, checkpoint: null, params: { scope: { accountIds: ["acct"] }, space: SPACE } as never, counts: { total: 10, processed: 0, embedded: 0, reused: 0, skipped: 0, ...counts }, createdAt: 1, updatedAt: 1 });
      const w = world(newFixture(), { jobs: [job("running", { embedded: 1 })] });
      const a = w.uid(1);
      const refs = await issueRefs(w.mailbox);
      await w.vectors.upsert([record("v", SPACE, [1, 0], { metadata: { ref: refs.get(a)! as never } })]);
      expect(await w.host.coverage()).toMatchObject({ status: "ok", coverage: { state: "running", indexed: 1, eligible: 10 } });
      expect(await w.host.search({ space: w.key, query: "x" })).toMatchObject({ status: "ok", coverage: { state: "running", indexed: 1, eligible: 10 }, results: [{ id: "v" }] });
    });

    it("a dimension mismatch inside the active space fails the search instead of returning a wrong ranking", async () => {
      const w = world(newFixture(), { answer: [1, 0, 0] });
      const a = w.uid(1);
      const refs = await issueRefs(w.mailbox);
      await w.vectors.upsert([record("v", SPACE, [1, 0], { metadata: { ref: refs.get(a)! as never } })]);
      expect(await w.host.search({ space: w.key, query: "x" })).toEqual({ status: "failed", message: "The search failed." });
    });

    it("a hit of a vector without a message ref is not openable", async () => {
      const w = world(newFixture());
      await w.vectors.upsert([record("bare", SPACE, [1, 0])]);
      expect(await w.host.search({ space: w.key, query: "x" })).toMatchObject({ status: "ok", results: [{ id: "bare", status: "missing" }] });
    });
  });
}
