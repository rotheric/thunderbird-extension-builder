// E3' for IndexedDB: the page composition returns no object that holds a store writer. Left out, not wrapped, so the TYPE SYSTEM
// (the `@ts-expect-error` lines below fail `npm run typecheck` when a writer comes back) and the runtime object agree.
import { describe, expect, it } from "vitest";
import { PAGE_COMPOSITION_KEYS } from "../../src/composition";
import { world } from "./onboarding-rig";

const WRITERS = ["records", "vectors", "jobStore", "executionLog", "jobs", "indexing", "projection", "cleaner", "search", "newMailIndexer", "scheduler", "context", "handleJobMessage", "handleInstalled"] as const;

describe("E3': the page composition exposes no IndexedDB writer", () => {
  it("none of the writing objects is on the returned surface, and the surface is exactly the declared key list", () => {
    const page = world().startPage();
    for (const key of WRITERS) expect(key in page, key).toBe(false);
    expect(Object.keys(page).sort()).toEqual([...PAGE_COMPOSITION_KEYS].sort());
  });

  it("the type of a page composition has none of them either (checked by tsc)", () => {
    const page = world().startPage();
    // @ts-expect-error the page composition has no record store
    void page.records;
    // @ts-expect-error nor a vector store
    void page.vectors;
    // @ts-expect-error nor a job store
    void page.jobStore;
    // @ts-expect-error nor the job runner
    void page.jobs;
    // @ts-expect-error nor indexing
    void page.indexing;
    // @ts-expect-error nor projection
    void page.projection;
    // @ts-expect-error nor the cleaner
    void page.cleaner;
    // @ts-expect-error nor the module context, which holds the record store and the projection
    void page.context;
    // @ts-expect-error nor the job message handler, which closes over the runner
    void page.handleJobMessage;
    expect(typeof page.link.listJobs).toBe("function"); // what a page does for jobs: a message to the background
  });

  it("the background composition still has all of them", () => {
    const background = world().startBackground();
    for (const key of WRITERS) expect(key in background, key).toBe(true);
  });
});

describe("E3' for modules: a module instantiated in a page gets no writable records or projection and no model path (seam module-registration, before S12 and S14)", () => {
  async function pageContext() {
    const w = world();
    let captured: import("../../src/application").ModuleContext | undefined;
    const factory: import("../../src/application").ModuleFactory = (context) => {
      captured = context;
      return { id: "probe" };
    };
    w.startPage({ modules: [factory] });
    return captured!;
  }

  it("records read but reject every write; projection reads and rejects the ledger and mailbox effects; the model and agent paths are refused", async () => {
    const context = await pageContext();
    expect(await context.records.get("c", "k")).toBeUndefined();
    expect(await context.records.list("c")).toEqual([]);
    for (const write of [() => context.records.put("c", "k", 1), () => context.records.putIfAbsent("c", "k", 1), () => context.records.update("c", "k", () => 1), () => context.records.delete("c", "k"), () => context.records.deleteIf("c", "k", () => false), () => context.records.clear()]) {
      await expect(write()).rejects.toMatchObject({ name: "PageForbiddenError" });
    }
    expect(await context.projection.ledger()).toEqual([]);
    await expect(context.projection.acknowledgeTagSync()).rejects.toMatchObject({ name: "PageForbiddenError" });
    await expect(context.projection.cleanup(undefined as never)).rejects.toMatchObject({ name: "PageForbiddenError" });
    await expect(context.projection.project(undefined as never, { refs: [] })).rejects.toMatchObject({ name: "PageForbiddenError" });
    await expect(context.agent.start(undefined as never)).rejects.toMatchObject({ name: "PageForbiddenError" });
    await expect(context.promptExecutor.runOne({ input: "x" } as never)).rejects.toMatchObject({ name: "PageForbiddenError" });
    expect(() => context.promptExecutor.run({} as never)).toThrowError(expect.objectContaining({ name: "PageForbiddenError" }));
  });

  it("the page composition itself returns neither records nor projection (they are absent, not wrapped), and the background's module context is the real one", async () => {
    const page = world().startPage();
    expect("records" in page).toBe(false);
    expect("projection" in page).toBe(false);
    const w = world();
    let captured: import("../../src/application").ModuleContext | undefined;
    w.startBackground({ modules: [(context) => ((captured = context), { id: "probe" })] });
    await captured!.records.put("probe", "k", 1); // the background's module can write its own records
    expect(await captured!.records.get("probe", "k")).toBe(1);
  });
});
