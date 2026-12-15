// @vitest-environment jsdom
// The old index (vectors of a space other than the active one) as the settings page counts, describes and removes it:
//  - a configured model whose dimensions are not known (discovered, and the dimension cache is missing) does not make its own index "old": every vector of its
//    provider, model and revision is the active index, whatever its length, in the count and in "Remove old index" alike;
//  - the line never says the vectors go away by themselves: nothing removes them without the user (xxiv);
//  - "Remove old index" is bound to the active space the section counted against, with its EFFECTIVE dimensions (xxiii): another tab's model switch, or a
//    dimension cache that learned or changed the length since the page counted, makes it remove nothing.
import { describe, expect, it } from "vitest";
import { handleJobRequest, type IndexingService } from "../../src/application";
import type { JobSpace } from "../../src/application/indexing-service";
import type { EmbeddingSpace } from "../../src/domain";
import { OLD_INDEX_STALE_TEXT, oldIndexText, renderIndexingSection, type SettingsActions } from "../../src/ui/settings-view";
import { rig } from "./index-rig";
import { buttonByText, click, flush } from "../ui/ui-rig";

/** A rig indexed with model A, then fully with model B; the configuration's planned space is `planned` (B with its stated dimensions by default). */
async function indexedTwice() {
  let planned: (() => JobSpace) | undefined;
  const r = rig({ planned: async () => (planned ? planned() : r.embedder.space) });
  r.addMessages(3);
  const a: EmbeddingSpace = { ...r.embedder.space };
  await r.indexing.start({ scope: r.scope() }, r.interactive());
  await r.jobs.idle();
  await r.flush();
  const b: EmbeddingSpace = { ...a, modelId: "fake-B" };
  r.embedder.space = b;
  await r.indexing.start({ scope: r.scope() }, r.interactive());
  await r.jobs.idle();
  await r.flush();
  const deps = { jobs: r.jobs, indexing: r.indexing as IndexingService, interactive: () => r.interactive() };
  return { r, a, b, deps, setPlanned: (p: () => JobSpace) => void (planned = p) };
}

describe("unknown dimensions: the configured model's own index is never old", () => {
  it("B configured, its dimension cache missing: the count is A's vectors only, and Remove old index deletes A's and none of B's", async () => {
    const { r, a, b, deps, setPlanned } = await indexedTwice();
    setPlanned(() => ({ providerId: b.providerId, modelId: b.modelId, ...(b.revision === undefined ? {} : { revision: b.revision }), discovered: true }));
    const [inA, inB] = [await r.vectors.count(a), await r.vectors.count(b)];
    expect([inA, inB]).toEqual([3, 3]);
    expect(await r.indexing.otherSpaceVectors()).toBe(inA);
    const stats = await handleJobRequest(deps, { type: "tbas.jobs.index-stats" }, false);
    expect(stats).toMatchObject({ ok: true, stats: { otherSpaceVectors: inA } });
    const active = (stats as { stats: { active: string } }).stats.active;
    expect(await handleJobRequest(deps, { type: "tbas.jobs.remove-old-index", expect: active }, true)).toEqual({ ok: true, removed: inA });
    expect(await r.vectors.count(a)).toBe(0);
    expect(await r.vectors.count(b)).toBe(inB);
  });

  it("a vector of the configured provider, model and revision but another length is kept too (the length is what is not known)", async () => {
    const { r, b, setPlanned } = await indexedTwice();
    const [one] = (await r.vectors.list({ limit: 100 })).filter((v) => v.space.modelId === b.modelId);
    await r.vectors.upsert([{ ...one!, id: `${one!.id}-other-length`, space: { ...b, dimensions: b.dimensions + 1 }, values: new Float32Array(b.dimensions + 1) }]);
    setPlanned(() => ({ providerId: b.providerId, modelId: b.modelId, ...(b.revision === undefined ? {} : { revision: b.revision }), discovered: true }));
    const otherBefore = await r.indexing.otherSpaceVectors();
    await r.indexing.removeOtherSpaces((await r.indexing.indexStats()).active);
    expect(await r.vectors.get(`${one!.id}-other-length`)).not.toBeNull();
    expect(await r.indexing.otherSpaceVectors()).toBe(0);
    expect(otherBefore).toBe(3);
  });
});

describe("Remove old index is bound to the active space the section showed", () => {
  it("another tab switches the model back to A after the page counted: the click removes nothing and says so", async () => {
    const { r, a, b, deps, setPlanned } = await indexedTwice();
    const stats = (await handleJobRequest(deps, { type: "tbas.jobs.index-stats" }, false)) as { stats: { active: string } };
    setPlanned(() => ({ ...a })); // another tab: the embedding model is A again
    expect(await handleJobRequest(deps, { type: "tbas.jobs.remove-old-index", expect: stats.stats.active }, true)).toEqual({ ok: true, stale: true });
    expect([await r.vectors.count(a), await r.vectors.count(b)]).toEqual([3, 3]);
  });

  it("the page counted with the dimensions unknown, then the dimension cache learned another length: the click is stale and the active index is untouched", async () => {
    const { r, a, b, deps, setPlanned } = await indexedTwice();
    const unknown = { providerId: b.providerId, modelId: b.modelId, ...(b.revision === undefined ? {} : { revision: b.revision }), discovered: true as const };
    setPlanned(() => unknown);
    const stats = (await handleJobRequest(deps, { type: "tbas.jobs.index-stats" }, false)) as { stats: { otherSpaceVectors: number; active: string } };
    expect(stats.stats.otherSpaceVectors).toBe(3); // A's only: every length of B is the active index while its length is unknown
    // The dimension cache is refreshed: B now answers with another length than its stored vectors have.
    setPlanned(() => ({ ...unknown, dimensions: b.dimensions + 1 }));
    expect(await handleJobRequest(deps, { type: "tbas.jobs.remove-old-index", expect: stats.stats.active }, true)).toEqual({ ok: true, stale: true });
    expect([await r.vectors.count(a), await r.vectors.count(b)]).toEqual([3, 3]);
  });

  it("the page counted with a discovered length, then the dimension cache changed it: stale, nothing removed", async () => {
    const { r, a, b, deps, setPlanned } = await indexedTwice();
    const discovered = { providerId: b.providerId, modelId: b.modelId, ...(b.revision === undefined ? {} : { revision: b.revision }), discovered: true as const, dimensions: b.dimensions };
    setPlanned(() => discovered);
    const stats = (await handleJobRequest(deps, { type: "tbas.jobs.index-stats" }, false)) as { stats: { active: string } };
    setPlanned(() => ({ ...discovered, dimensions: b.dimensions + 1 }));
    expect(await handleJobRequest(deps, { type: "tbas.jobs.remove-old-index", expect: stats.stats.active }, true)).toEqual({ ok: true, stale: true });
    expect([await r.vectors.count(a), await r.vectors.count(b)]).toEqual([3, 3]);
    // Counted again against the space as it is now, the click applies to that space (B's 4-length vectors are now the old index, and the page said so).
    const now = (await handleJobRequest(deps, { type: "tbas.jobs.index-stats" }, false)) as { stats: { otherSpaceVectors: number; active: string } };
    expect(now.stats.otherSpaceVectors).toBe(6);
    expect(await handleJobRequest(deps, { type: "tbas.jobs.remove-old-index", expect: now.stats.active }, true)).toEqual({ ok: true, removed: 6 });
  });

  it("the section sends the active key it counted against, and a stale answer is shown as such", async () => {
    const sent: Array<string | undefined> = [];
    const actions = { removeOldIndex: async (expect?: string) => (sent.push(expect), "stale" as const), refresh: () => {} } as unknown as SettingsActions;
    const section = renderIndexingSection(document, { jobs: [], future: { enabled: false, folders: [], epoch: 0 }, futureLabel: "Off", mailGranted: true, otherSpaceVectors: 2, oldIndexActive: "key-shown" }, actions);
    document.body.replaceChildren(section);
    click(buttonByText(section, "Remove old index"));
    await flush();
    expect(sent).toEqual(["key-shown"]);
    expect(section.textContent).toContain(OLD_INDEX_STALE_TEXT);
  });
});

describe("the old-index line never claims the vectors go away by themselves", () => {
  it("'(N vectors of a previous model, kept until you remove them)', whatever the state of the active index", () => {
    const actions = { removeOldIndex: async () => 0, refresh: () => {} } as unknown as SettingsActions;
    const text = renderIndexingSection(document, { jobs: [], future: { enabled: false, folders: [], epoch: 0 }, futureLabel: "Off", mailGranted: true, otherSpaceVectors: 4 }, actions).textContent;
    expect(text).toContain("(4 vectors of a previous model, kept until you remove them)");
    expect(text).not.toContain("automatically");
    expect(oldIndexText(1)).toBe("(1 vector of a previous model, kept until you remove it)");
  });
});

describe("Remove old index re-decides per page", () => {
  it("the model is switched to the old one while the removal pages through: it stops, and the newly active index is not touched", async () => {
    const { r, a, b, setPlanned } = await indexedTwice();
    // Pages of 100: add enough A vectors that the removal needs more than one page, then switch the model to A after the first page.
    const [template] = (await r.vectors.list({ limit: 100 })).filter((v) => v.space.modelId === a.modelId);
    await r.vectors.upsert(Array.from({ length: 250 }, (_, i) => ({ ...template!, id: `zz-a-${String(i).padStart(4, "0")}` })));
    const before = await r.vectors.count(a);
    const shown = (await r.indexing.indexStats()).active; // B, as the page counted it
    let reads = 0;
    setPlanned(() => (++reads >= 3 ? { ...a } : { ...b })); // read 1: the binding check; read 2: before page 1; read 3: before page 2 (switched)
    const removed = await r.indexing.removeOtherSpaces(shown);
    expect(removed).toBeGreaterThan(0);
    expect(removed).toBeLessThan(before);
    expect(await r.vectors.count(a)).toBe(before - removed);
    expect(await r.vectors.count(b)).toBe(3);
  });
});
