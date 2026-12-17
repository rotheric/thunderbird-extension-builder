// S10: AC-SEC-5, "Clear all local data": the order of the steps (recording double), what is left afterwards (the real stores), and
// that nothing runs, is sent or comes back afterwards.
import { describe, expect, it } from "vitest";
import { ClearLatch, LEDGER_KEY, LocalDataCleaner, PROJECTION_COLLECTION, TAG_PERMISSIONS, type CleanupReport } from "../../src/application";
import type { RecordStore, SettingsStorage } from "../../src/domain";
import { folder, refsOf, settle, storeCounts, world, confirmFlow } from "./onboarding-rig";

const report = (remaining: number, permissionDenied = false): CleanupReport => ({ removed: 0, missing: 0, ambiguous: 0, failed: remaining, remaining, ...(permissionDenied ? { permissionDenied: true } : {}) }) as CleanupReport;

/** `removes`: what the permissions API answers for a removal (`true`: given up). */
/** `origins`: overrides of the host-permission lookups (`used`, `grantedOrigins`). */
function recording(cleanup: CleanupReport = report(0), failAt?: string, removes: () => Promise<boolean> = async () => true, origins: { used?: () => Promise<string[]>; grantedOrigins?: () => Promise<string[]> } = {}) {
  const log: string[] = [];
  const step = (name: string) => {
    log.push(name);
    if (failAt === name) throw new Error(`boom ${name}`);
  };
  const keys = ["tbas.onboarding", "tbas.model.generative", "tbas.credentials.mcp.x", "other.extension.key"];
  const records = { delete: async (c: string, k: string) => (step(`records.delete ${c}/${k}`), true), clear: async () => step("records.clear") } as unknown as RecordStore;
  const storage = { keys: async () => keys, remove: async (k: string) => step(`storage.remove ${k}`) } as unknown as SettingsStorage;
  const cleaner = new LocalDataCleaner({
    indexing: { cancelAll: async () => step("indexing.cancelAll"), deleteStores: async () => step("indexing.deleteStores") },
    latch: new ClearLatch(),
    newMail: { drain: async () => step("newMail.drain") },
    projection: { cleanup: async () => (step("projection.cleanup"), cleanup) },
    actions: () => (step("actions"), {} as never),
    records,
    mcp: { clearAll: async () => step("mcp.clearAll") },
    storage,
    origins: { used: origins.used ?? (async () => (step("origins.used"), ["https://a.test/*"])), remove: async (o) => (step(`origins.remove ${o}`), removes()), ...(origins.grantedOrigins ? { grantedOrigins: origins.grantedOrigins } : {}) },
  });
  return { log, cleaner };
}

describe("AC-SEC-5: the steps run in order", () => {
  it("cancel jobs, projection cleanup, delete the ledger, then every store, setting and credential", async () => {
    const { log, cleaner } = recording();
    const outcome = await cleaner.run();
    expect(outcome.status).toBe("cleared");
    // AC-SEC-5 literally: step 1 cancels (and deletes nothing), the stores (the index's included) go in step 4; the accepted new-mail
    // events are drained right after step 1 (it aborts what is in flight, so waiting before it could wait for an endpoint that never answers) and
    // before anything is deleted, drained again after the steps, and the index stores are deleted once more at the end.
    expect(log.filter((l) => !l.startsWith("actions") && !l.startsWith("origins.used"))).toEqual([
      "indexing.cancelAll",
      "newMail.drain",
      "projection.cleanup",
      `records.delete ${PROJECTION_COLLECTION}/${LEDGER_KEY}`,
      "indexing.deleteStores",
      "records.clear",
      "mcp.clearAll",
      "storage.remove tbas.onboarding",
      "storage.remove tbas.model.generative",
      "storage.remove tbas.credentials.mcp.x",
      "origins.remove https://a.test/*",
      "newMail.drain",
      "indexing.deleteStores",
    ]);
    // the extension's own namespace only: another key is not ours
    expect(log).not.toContain("storage.remove other.extension.key");
    if (outcome.status === "cleared") expect(outcome.steps).toEqual(["cancel_jobs", "projection_cleanup", "delete_ledger", "delete_stores", "delete_storage", "release_permissions"]);
  });

  it("a delete step that fails says it may have done part of its work (it is several deletions); a single-effect step does not", async () => {
    const stores = await recording(report(0), "mcp.clearAll").cleaner.run();
    expect(stores).toMatchObject({ status: "failed", failedStep: "delete_stores", message: expect.stringContaining("Part of that step may already be done.") });
    const storage = await recording(report(0), "storage.remove tbas.model.generative").cleaner.run();
    expect(storage).toMatchObject({ status: "failed", failedStep: "delete_storage", message: expect.stringContaining("Part of that step may already be done.") });
    const jobs = await recording(report(0), "indexing.cancelAll").cleaner.run();
    expect(jobs).toMatchObject({ status: "failed", failedStep: "cancel_jobs" });
    expect((jobs as { message: string }).message).not.toContain("Part of that step");
  });

  it("a cleanup that leaves tags behind stops before the ledger and everything after it is kept", async () => {
    const { log, cleaner } = recording(report(2, true));
    const outcome = await cleaner.run();
    expect(outcome).toMatchObject({ status: "cleanup_incomplete" });
    // nothing is deleted: not the ledger, not the stores (the index included), not the settings
    expect(log).toEqual(["indexing.cancelAll", "newMail.drain", "actions", "projection.cleanup", "newMail.drain"]);
    if (outcome.status === "cleanup_incomplete") expect(outcome.message).toMatch(/nothing was deleted/i);
  });

  it("force goes on past leftover tags and reports how many stay", async () => {
    const { log, cleaner } = recording(report(2));
    const outcome = await cleaner.run({ force: true });
    expect(outcome).toMatchObject({ status: "cleared", tagsLeft: 2 });
    expect(log).toContain("records.clear");
  });

  it.each(["indexing.cancelAll", "projection.cleanup", "indexing.deleteStores", "records.clear", "mcp.clearAll"])("a failure of %s stops the sequence there and says which step", async (failAt) => {
    const { log, cleaner } = recording(report(0), failAt);
    const outcome = await cleaner.run();
    expect(outcome.status).toBe("failed");
    expect(log.filter((l) => l !== "newMail.drain").at(-1)).toBe(failAt);
    expect(log.some((l) => l.startsWith("storage.remove"))).toBe(false);
  });

  it.each<[string, () => Promise<boolean>, string[]]>([
    ["resolves true: given up", async () => true, []],
    ["resolves false: the permissions API did not remove it, so it is kept", async () => false, ["https://a.test/*"]],
    ["rejects: kept", async () => Promise.reject(new Error("no")), ["https://a.test/*"]],
  ])("a host permission removal that %s", async (_name, removes, kept) => {
    const outcome = await recording(report(0), undefined, removes).cleaner.run();
    expect(outcome).toMatchObject({ status: "cleared", permissionsKept: kept });
    expect(outcome.steps.includes("release_permissions")).toBe(kept.length === 0);
  });

  it.each<[string, { used?: () => Promise<string[]>; grantedOrigins?: () => Promise<string[]> }, string]>([
    ["the granted origins cannot be listed", { grantedOrigins: () => Promise.reject(new Error("permissions.getAll failed")) }, "https://a.test/*"],
    ["the origins in use cannot be read", { used: () => Promise.reject(new Error("unreadable")), grantedOrigins: async () => ["https://orphan.test/*"] }, "https://orphan.test/*"],
  ])("when %s, the permission release is not reported done: the outcome says the permissions are unknown, and everything else is still deleted", async (_name, origins, released) => {
    const { log, cleaner } = recording(report(0), undefined, async () => true, origins);
    const outcome = await cleaner.run();
    expect(outcome).toMatchObject({ status: "cleared", permissionsUnknown: true, permissionsKept: [] });
    expect(outcome.steps).toEqual(["cancel_jobs", "projection_cleanup", "delete_ledger", "delete_stores", "delete_storage"]);
    expect(log).toEqual(expect.arrayContaining(["records.clear", "mcp.clearAll", "storage.remove tbas.onboarding", `origins.remove ${released}`]));
  });

  it("when both lookups answer, the release is done and the permissions are not reported unknown", async () => {
    const outcome = await recording(report(0), undefined, async () => true, { grantedOrigins: async () => ["https://orphan.test/*"] }).cleaner.run();
    expect(outcome.steps).toContain("release_permissions");
    expect((outcome as { permissionsUnknown?: boolean }).permissionsUnknown).toBeUndefined();
  });

  it("concurrent requests share one run", async () => {
    const { log, cleaner } = recording();
    const [a, b] = await Promise.all([cleaner.run(), cleaner.run()]);
    expect(a).toBe(b);
    expect(log.filter((l) => l === "indexing.cancelAll")).toHaveLength(1);
  });
});

describe("AC-SEC-5: the real stores are empty afterwards, nothing runs and nothing is sent", () => {
  it("removes tags, the ledger, jobs, vectors, settings and credentials, and nothing comes back", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.mailPermissions.grantRead();
    for (const p of TAG_PERMISSIONS) w.mailPermissions.granted.add(p);
    w.origins.granted.add("https://emb.example.test/*");
    const c = w.startBackground();
    const page = w.startPage();

    // An MCP server with a credential, a completed onboarding with indexed mail and future indexing, and a projected result tag.
    expect(await page.setup.saveMcp({ id: "crm", name: "CRM", url: "https://crm.example.test/mcp", auth: { kind: "bearer" }, enabledTools: [] }, { bearer: "tbas-bearer-SENTINEL" })).toMatchObject({ status: "saved" });
    expect([...w.storage.data.keys()].some((k) => k.startsWith("tbas.credentials.mcp."))).toBe(true);
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "all" });
    flow.setFuture(true);
    expect((await confirmFlow(flow, c.guarded.interactive())).status).toBe("completed");
    await settle(c);
    const refs = await refsOf(w, [w.uids.inbox[0]!, w.uids.inbox[1]!]);
    await c.projection.acknowledgeTagSync();
    expect(await c.projection.project(c.guarded.interactive(), { refs })).toMatchObject({ status: "projected" });
    expect(w.mailbox.tagsOf(w.uids.inbox[0]!)).toContain("tbas_result");
    expect(await c.records.get(PROJECTION_COLLECTION, LEDGER_KEY)).toBeDefined();
    expect((await c.jobStore.list()).length).toBeGreaterThan(0);
    const requestsBefore = w.fetchDouble.requests.length;
    expect((await storeCounts(w.indexedDB)).reduce((n, s) => n + s.count, 0)).toBeGreaterThan(3); // there was something to clear

    const outcome = await page.link.clearAll({ confirmed: true });
    expect(outcome).toMatchObject({ status: "cleared" });

    // tags and ledger
    expect(w.mailbox.tagsOf(w.uids.inbox[0]!)).not.toContain("tbas_result");
    expect(w.mailbox.tagsOf(w.uids.inbox[1]!)).not.toContain("tbas_result");
    expect(await c.records.get(PROJECTION_COLLECTION, LEDGER_KEY)).toBeUndefined();
    // the storage namespaces
    expect([...w.storage.data.keys()].filter((k) => k.startsWith("tbas."))).toEqual([]);
    expect([...w.storage.data.keys()]).toEqual([]);
    // every IndexedDB store: more than one database was inspected, and each store is empty now
    const after = await storeCounts(w.indexedDB);
    expect(after.length).toBeGreaterThan(2);
    expect(after.filter((s) => s.count > 0)).toEqual([]);
    expect(await c.jobStore.list()).toEqual([]);
    // the endpoints' host permissions were given up, since nothing uses them any more
    expect(w.origins.removed).toEqual(expect.arrayContaining(["https://emb.example.test/*", "https://crm.example.test/*"]));

    // afterwards: no egress, no job resurrected, new mail ignored
    await c.jobs.resumeAll();
    await settle(c);
    const [ref] = await refsOf(w, [w.uids.inbox[2]!]);
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: [ref!] });
    await new Promise((r) => setTimeout(r, 50));
    expect(w.fetchDouble.requests.length).toBe(requestsBefore);
    expect(await c.jobStore.list()).toEqual([]);
    expect(await w.startBackground().jobStore.list()).toEqual([]);
  });

  it("clearing while an index job is running cancels it first and nothing is written after", async () => {
    const w = world({ fetchRoutes: { "https://emb.example.test": (_r, signal) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true })) } });
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.mailPermissions.grantRead();
    w.origins.granted.add("https://emb.example.test/*");
    const c = w.startBackground();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "all" });
    await confirmFlow(flow, c.guarded.interactive());
    for (let i = 0; i < 50 && w.fetchDouble.requests.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(w.fetchDouble.requests.length).toBe(1);
    expect(await w.startPage().link.clearAll({ confirmed: true })).toMatchObject({ status: "cleared" });
    await settle(c);
    expect(await c.jobStore.list()).toEqual([]);
    expect(w.fetchDouble.requests.length).toBe(1);
  });
});
