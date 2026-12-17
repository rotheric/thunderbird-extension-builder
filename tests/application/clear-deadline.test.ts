// AC-HARD-4, E4: every wait of "Clear all local data" (the job wait, the new-mail drain, the endpoint and onboarding idles, the mutation settle,
// the tag cleanups, the write drain) runs under ONE deadline. A wait that has not ended by then makes the clear report `work_running` (nothing was
// deleted) or, once a deletion had begun, `failed` at that step; it is never awaited further, and the latch is given back either way.
import { describe, expect, it } from "vitest";
import { ClearLatch, LocalDataCleaner, MODEL_SETTINGS_KEYS, READ_PERMISSIONS, TAG_PERMISSIONS } from "../../src/application";
import type { RecordStore, SettingsStorage } from "../../src/domain";
import { confirmFlow, folder, refsOf, settle, world } from "./onboarding-rig";

const never = () => new Promise<never>(() => {});
/** What `run` resolved, or "hung" when it had not resolved well after the clear's deadline. */
const within = <T>(work: Promise<T>, ms = 1_000): Promise<T | "hung"> => Promise.race([work, new Promise<"hung">((r) => setTimeout(() => r("hung"), ms))]);

describe("E4: Clear all waits under one deadline", () => {
  it("composition: a new-mail delivery stalled inside its job submission (the permission lookup): work_running at the deadline, nothing deleted, the latch released", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.mailPermissions.grantRead();
    for (const p of TAG_PERMISSIONS) w.mailPermissions.granted.add(p);
    w.origins.granted.add("https://emb.example.test/*");
    const c = w.startBackground({ clearJobWaitMs: 50 });
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "all" });
    flow.setFuture(true);
    expect((await confirmFlow(flow, c.guarded.interactive())).status).toBe("completed");
    await settle(c);
    await c.records.put("keep", "k", { v: 1 });

    // The next mail-permission lookup (the one `submitRefs` makes for the delivery) never answers.
    let entered!: () => void;
    const stalled = new Promise<void>((r) => (entered = r));
    const has = w.mailPermissions.has.bind(w.mailPermissions);
    let armed = true;
    w.mailPermissions.has = (p: string[]) => (armed && p.every((x) => (READ_PERMISSIONS as readonly string[]).includes(x)) ? ((armed = false), entered(), never()) : has(p));
    const [ref] = await refsOf(w, [w.uids.inbox[2]!]);
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: [ref!] });
    await stalled;

    const outcome = await within(c.cleaner.run({ force: true }));
    expect(outcome).toMatchObject({ status: "work_running", steps: [] });
    expect(await c.records.get("keep", "k")).toEqual({ v: 1 });
    expect(w.storage.data.has(MODEL_SETTINGS_KEYS.embedding)).toBe(true);
    // The latch is free again: a start is not refused as "cleared".
    expect(await c.indexing.start({ scope: { folders: [folder("acct", "/Inbox")] } }, c.guarded.interactive())).not.toEqual({ status: "denied", reason: "cleared" });
  });

  function cleaner(stall: string) {
    const log: string[] = [];
    const latch = new ClearLatch();
    const at = <T>(name: string, value: T) => async (): Promise<T> => (log.push(name), name === stall ? never() : value);
    const run = new LocalDataCleaner({
      indexing: { cancelAll: at("cancelAll", undefined), deleteStores: at("deleteStores", undefined) },
      latch: Object.assign(latch, { drainWrites: at("drainWrites", undefined) }),
      newMail: { drain: at("newMail.drain", undefined) },
      endpoint: { idle: at("endpoint.idle", undefined) },
      onboarding: { barrier: () => {}, idle: at("onboarding.idle", undefined) },
      mutations: { settled: at("mutations.settled", 0) },
      projection: { cleanup: at("projection.cleanup", { removed: 0, missing: 0, ambiguous: 0, failed: 0, remaining: 0 }) },
      modules: { clearMailEffects: at("modules.clearMailEffects", { removed: 0, remaining: 0 }) },
      actions: () => ({}) as never,
      records: { delete: at("records.delete", true), clear: at("records.clear", undefined) } as unknown as RecordStore,
      mcp: { clearAll: at("mcp.clearAll", undefined) },
      storage: { keys: at("storage.keys", ["tbas.x"]), remove: at("storage.remove", undefined) } as unknown as SettingsStorage,
      origins: { used: at("origins.used", []), remove: at("origins.remove", true) },
      jobWaitMs: 40,
    });
    return { log, latch, run: () => within(run.run({ force: true })) };
  }

  const DELETIONS = ["records.delete", "deleteStores", "records.clear", "mcp.clearAll", "storage.remove"];

  // A tag cleanup that never ends was `work_running` too; it is `cleanup_cut_off` now (it offers to clear anyway and leave the remaining tags).
  it.each([...["newMail.drain", "endpoint.idle", "onboarding.idle", "mutations.settled"].map((s) => [s, "work_running"]), ...["projection.cleanup", "modules.clearMailEffects"].map((s) => [s, "cleanup_cut_off"])])(
    "a %s that never ends, before anything is deleted: %s at the deadline, nothing deleted (forced too), the latch released",
    async (stall, status) => {
      const { log, latch, run } = cleaner(stall!);
      const outcome = await run();
      expect(outcome).toMatchObject({ status });
      expect((outcome as { message: string }).message).toMatch(/nothing was (removed or )?deleted/i);
      expect(log.filter((step) => DELETIONS.includes(step))).toEqual([]);
      expect(log.at(-1)).toBe(stall);
      expect(latch.held()).toBe(false);
    },
  );

  it("a write drain that never ends, after the deletion began: failed at delete_stores at the deadline, the latch released", async () => {
    const { latch, run } = cleaner("drainWrites");
    expect(await run()).toMatchObject({ status: "failed", failedStep: "delete_stores" });
    expect(latch.held()).toBe(false);
  });

  it("nothing stalls: every wait ends before the stores are deleted, and the clear clears", async () => {
    const { log, latch, run } = cleaner("");
    expect(await run()).toMatchObject({ status: "cleared" });
    for (const wait of ["newMail.drain", "endpoint.idle", "onboarding.idle"]) expect(log.indexOf(wait)).toBeLessThan(log.indexOf("records.delete"));
    expect(log.lastIndexOf("deleteStores")).toBeGreaterThan(log.lastIndexOf("onboarding.idle"));
    expect(latch.held()).toBe(false);
  });
});
