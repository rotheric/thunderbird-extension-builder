// Vector retention (docs/architecture.md, S4 "Retention of other spaces"; class xxiv): the vectors of a space other than the active one are deleted ONLY by an
// explicit user action ("Remove old index", Clear index, Clear all). Nothing infers from aggregate counts that they are no longer needed: an active index that
// looks complete never makes the scan delete them. The settings page shows how many vectors of a previous model are stored and offers "Remove old index".
// @vitest-environment jsdom
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { ClearLatch, INDEX_WORKFLOW_ID, MODEL_SETTINGS_KEYS, handleJobRequest, type IndexingService } from "../../src/application";
import { compose } from "../../src/composition";
import { spaceKey, type EmbeddingSpace, type ModelConfig, type VectorStore } from "../../src/domain";
import { renderIndexingSection, type SettingsActions } from "../../src/ui/settings-view";
import { countingFetch } from "../adapters/models/fetch-double";
import { FakeMailbox } from "../doubles/mailbox";
import { allowAllOrigins } from "../doubles/origins";
import { FakeAlarms, FakeClock, ScriptedConfirmation } from "../doubles/ports";
import { MemorySettingsStorage } from "../doubles/settings-storage";
import { fakeVector, grantAll, rig } from "./index-rig";
import { buttonByText, click, flush } from "../ui/ui-rig";

const settle = async (r: ReturnType<typeof rig>) => {
  await r.jobs.idle();
  await r.flush();
};
const spaceCount = async (r: ReturnType<typeof rig>, space: EmbeddingSpace) => r.vectors.count(space);

/** A rig whose mailbox was indexed with model A, and then with model B (`limit` messages of it, all of them by default). */
async function switched(options: { limitB?: number; wrapVectors?: (inner: VectorStore) => VectorStore; latch?: ClearLatch } = {}) {
  const r = rig({ ...(options.wrapVectors ? { wrapVectors: options.wrapVectors } : {}), ...(options.latch ? { latch: options.latch } : {}) });
  r.addMessages(4);
  const a: EmbeddingSpace = { ...r.embedder.space };
  await r.indexing.start({ scope: r.scope() }, r.interactive());
  await settle(r);
  const b: EmbeddingSpace = { ...a, modelId: "fake-B" };
  r.embedder.space = b;
  await r.indexing.start({ scope: r.scope(), ...(options.limitB === undefined ? {} : { limit: options.limitB }) }, r.interactive());
  await settle(r);
  return { r, a, b };
}

describe("an aggregate that looks complete never deletes another space's vectors (xxiv)", () => {
  it("B's index is complete by every count (its job done, every message it covers has its vector): the scan, run to the end of the store, deletes none of A's", async () => {
    const deletes: string[] = [];
    const { r, a, b } = await switched({ wrapVectors: (inner) => ({ ...inner, replaceIf: (cs) => (cs.forEach((c) => deletes.push(...(c.remove ?? []))), inner.replaceIf(cs)) }) });
    expect([await spaceCount(r, a), await spaceCount(r, b)]).toEqual([4, 4]);
    const actions = r.guarded.forWorkflow(INDEX_WORKFLOW_ID);
    for (let parts = 0; parts < 10; parts++) if ((await r.indexing.scanChunk({ actions, maxRecords: 3, pageSize: 2 })).complete) break;
    expect(await r.indexing.scan({ actions })).toEqual({ checked: 8, deleted: 0, moved: 0, ambiguous: 0, unresolved: 0 });
    expect(deletes).toEqual([]);
    expect([await spaceCount(r, a), await spaceCount(r, b)]).toEqual([4, 4]);
    // The settings line still counts them, and claims nothing about removing them.
    const deps = { jobs: r.jobs, indexing: r.indexing as IndexingService, interactive: () => r.interactive() };
    expect(await handleJobRequest(deps, { type: "tbas.jobs.index-stats" }, false)).toEqual({ ok: true, stats: { otherSpaceVectors: 4, active: expect.any(String) } });
  });

  it("the old vectors go on the user's action: Remove old index deletes them, and only them", async () => {
    const { r, a, b } = await switched();
    const deps = { jobs: r.jobs, indexing: r.indexing as IndexingService, interactive: () => r.interactive() };
    const stats = (await handleJobRequest(deps, { type: "tbas.jobs.index-stats" }, false)) as { stats: { active: string } };
    expect(await handleJobRequest(deps, { type: "tbas.jobs.remove-old-index", expect: stats.stats.active }, true)).toEqual({ ok: true, removed: 4 });
    expect([await spaceCount(r, a), await spaceCount(r, b)]).toEqual([0, 4]);
  });
});

describe("the composition: an index that looks complete in the new model leaves the old model's vectors in place", () => {
  it("emb-A fully indexed, then emb-B fully indexed; the background's scan runs over the whole store: every vector of emb-A is still there", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
    for (let i = 1; i <= 3; i++) mailbox.add("acct", "/Inbox", { headerMessageId: `m${i}@x.test`, date: Date.UTC(2026, 10, i), author: "A <a@x.test>", subject: `Subject ${i}`, size: 100 + i, text: `Body ${i}` });
    const settingsStorage = new MemorySettingsStorage(["acct"]);
    const model = (name: string): ModelConfig => ({ provider: "openai-compatible", baseUrl: "https://emb.example.test/v1", model: name, apiKey: "sk-test-1", dimensions: 4 });
    const embedReply = (request: { body: any }) => new Response(JSON.stringify({ object: "list", data: (request.body.input as string[]).map((t, i) => ({ object: "embedding", index: i, embedding: fakeVector(t) })) }), { status: 200, headers: { "content-type": "application/json" } });
    const clock = new FakeClock();
    const c = compose({ alarms: new FakeAlarms(new Map(), clock), clock, indexedDB: new IDBFactory(), keyRange: IDBKeyRange, mailApi: mailbox, settingsStorage, fetch: countingFetch({ "https://emb.example.test": embedReply }).fetch, origins: allowAllOrigins, permissions: grantAll, confirmation: new ScriptedConfirmation(true), sleep: async () => {} });
    const indexAll = async () => {
      expect((await c.indexing.start({ scope: { accountIds: ["acct"], folderPaths: ["/Inbox"] } }, c.guarded.interactive())).status).toBe("started");
      await c.jobs.idle();
      for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
    };
    settingsStorage.data.set(MODEL_SETTINGS_KEYS.embedding, model("emb-A"));
    await indexAll();
    const all = async () => (await c.vectors.list({ limit: 100 })).map((v) => v.space.modelId).sort();
    expect(await all()).toEqual(["emb-A", "emb-A", "emb-A"]);
    settingsStorage.data.set(MODEL_SETTINGS_KEYS.embedding, model("emb-B"));
    await indexAll();
    expect(await all()).toEqual(["emb-A", "emb-A", "emb-A", "emb-B", "emb-B", "emb-B"]);
    // emb-B's job is done and covers every message, each with its vector: by every count the active index is complete.
    expect(await c.context.search.coverage()).toMatchObject({ status: "ok", coverage: { state: "complete", indexed: 3, eligible: 3 } });
    const actions = c.guarded.forWorkflow(INDEX_WORKFLOW_ID);
    for (let part = 0; part < 5; part++) if ((await c.indexing.scanChunk({ actions })).complete) break;
    expect(await all()).toEqual(["emb-A", "emb-A", "emb-A", "emb-B", "emb-B", "emb-B"]);
  });
});

describe("Remove old index", () => {
  it("the background counts the vectors of other spaces and deletes them on request; refused while a clear holds the latch", async () => {
    const latch = new ClearLatch();
    const { r, a, b } = await switched({ limitB: 1, latch });
    const deps = { jobs: r.jobs, indexing: r.indexing as IndexingService, interactive: () => r.interactive() };
    const stats = await handleJobRequest(deps, { type: "tbas.jobs.index-stats" }, false);
    expect(stats).toEqual({ ok: true, stats: { otherSpaceVectors: await spaceCount(r, a), active: expect.any(String) } });
    const active = (stats as { stats: { active: string } }).stats.active;
    expect(await handleJobRequest(deps, { type: "tbas.jobs.remove-old-index", expect: active }, false)).toEqual({ ok: false, error: "forbidden" });
    const release = latch.hold("index");
    expect(await handleJobRequest(deps, { type: "tbas.jobs.remove-old-index", expect: active }, true)).toEqual({ ok: false, error: "clearing" });
    release();
    const before = await spaceCount(r, a);
    expect(before).toBeGreaterThan(0);
    expect(await handleJobRequest(deps, { type: "tbas.jobs.remove-old-index", expect: active }, true)).toEqual({ ok: true, removed: before });
    expect(await spaceCount(r, a)).toBe(0);
    expect(await spaceCount(r, b)).toBe(1);
    expect(await handleJobRequest(deps, { type: "tbas.jobs.index-stats" }, false)).toEqual({ ok: true, stats: { otherSpaceVectors: 0, active: expect.any(String) } });
  });

  it("a request without `expect` (the active index the page showed) is refused as invalid_request, and nothing is deleted", async () => {
    const { r, a, b } = await switched();
    const deps = { jobs: r.jobs, indexing: r.indexing as IndexingService, interactive: () => r.interactive() };
    const [inA, inB] = [await spaceCount(r, a), await spaceCount(r, b)];
    expect(inA).toBeGreaterThan(0);
    for (const request of [{ type: "tbas.jobs.remove-old-index" }, { type: "tbas.jobs.remove-old-index", expect: 7 }, { type: "tbas.jobs.remove-old-index", expect: null }]) {
      expect(await handleJobRequest(deps, request as never, true)).toMatchObject({ ok: false, error: "invalid_request" });
    }
    expect([await spaceCount(r, a), await spaceCount(r, b)]).toEqual([inA, inB]);
  });

  it("a vector rewritten after the removal read its page is not deleted (conditional)", async () => {
    let armed = true;
    let rewrite: (() => Promise<void>) | undefined;
    const { r, a } = await switched({
      wrapVectors: (inner) => ({
        ...inner,
        replaceIf: async (cs) => {
          if (armed && rewrite) {
            armed = false;
            await rewrite();
          }
          return inner.replaceIf(cs);
        },
      }),
    });
    const [victim] = (await r.vectors.list({ limit: 100 })).filter((v) => spaceKey(v.space) === spaceKey(a));
    rewrite = async () => void (await r.vectors.upsert([{ ...victim!, metadata: { ...victim!.metadata, indexedAt: "2099-01-01T00:00:00.000Z" } }]));
    expect(await r.indexing.removeOtherSpaces((await r.indexing.indexStats()).active)).toBe(3);
    expect(await r.vectors.get(victim!.id)).not.toBeNull();
  });

  it("the indexing section shows '(N vectors of a previous model, kept until you remove them)' with the action, and none without such vectors", async () => {
    const calls: string[] = [];
    const refreshed: Array<readonly string[] | undefined> = [];
    const actions = { removeOldIndex: async () => (calls.push("remove"), 7), refresh: (affected?: readonly string[]) => void refreshed.push(affected) } as unknown as SettingsActions;
    const model = { jobs: [], future: { enabled: false, folders: [], epoch: 0 }, futureLabel: "Off", mailGranted: true };
    const shown = renderIndexingSection(document, { ...model, otherSpaceVectors: 7, oldIndexActive: "key-shown" }, actions);
    document.body.append(shown);
    expect(shown.textContent).toContain("(7 vectors of a previous model, kept until you remove them)");
    expect(shown.textContent).not.toContain("automatically");
    click(buttonByText(shown, "Remove old index"));
    await flush();
    expect(calls).toEqual(["remove"]);
    expect(refreshed).toEqual([["section-indexing"]]);
    expect(shown.textContent).toContain("7 vectors of a previous model removed.");
    shown.remove();
    const none = renderIndexingSection(document, model, actions);
    expect(none.textContent).not.toContain("previous model");
    expect([...none.querySelectorAll("button")].some((el) => el.textContent === "Remove old index")).toBe(false);
  });
});
