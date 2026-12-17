// AC-SEC-5, E4: the clear's deadline stops the WORK, not only the wait. A deletion or a sweep that the deadline cut off may still be running when the latch is
// given back; once its stalled call returns it starts no further destructive call, so what the user stores after the clear ended is never deleted by it.
// Also: how a clear cut off in its tag cleanup, in its permission releases or in its final check is reported.
import { describe, expect, it } from "vitest";
import { ClearLatch, LocalDataCleaner, MODEL_SETTINGS_KEYS } from "../../src/application";
import type { RecordStore, SettingsStorage } from "../../src/domain";
import { world } from "./onboarding-rig";

const never = () => new Promise<never>(() => {});
const within = <T>(work: Promise<T>, ms = 3_000): Promise<T | "hung"> => Promise.race([work, new Promise<"hung">((r) => setTimeout(() => r("hung"), ms))]);
const flush = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
/** A gate a stalled call waits at: `open()` lets it return. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  let entered!: () => void;
  const reached = new Promise<void>((r) => (entered = r));
  return { opened, open, reached, enter: () => entered() };
}

describe("E4: a deletion cut off by the deadline deletes nothing stored after the clear ended (composition)", () => {
  type Stall = (c: ReturnType<ReturnType<typeof world>["startBackground"]>, w: ReturnType<typeof world>, g: ReturnType<typeof gate>) => void;
  /** Stored before any server, so the server list's key comes after it in the namespace pass. */
  const ORPHAN = "tbas.mcp.tools.orphan";
  // Each stall models a call that was already issued: its own effect is done, only its answer is late (as an issued IndexedDB or storage call).
  const stalls: Array<[string, Stall]> = [
    ["the write drain (a module write still on its way)", (c, _w, g) => {
      const put = c.records.put.bind(c.records);
      let armed = true;
      c.records.put = async (...args) => { if (armed) { armed = false; g.enter(); await g.opened; } return put(...args); };
      void c.context.records.put("module", "pending", { v: 1 }).catch(() => undefined);
    }],
    ["the job-store deletion (the first part of the index deletion)", (c, _w, g) => {
      const clearAll = c.jobs.clearAll.bind(c.jobs);
      let armed = true;
      c.jobs.clearAll = async (...args: Parameters<typeof clearAll>) => { await clearAll(...args); if (armed) { armed = false; g.enter(); await g.opened; } };
    }],
    ["the job cancellation inside the job-store deletion", (c, _w, g) => {
      const cancelAll = c.jobs.cancelAll.bind(c.jobs);
      let calls = 0;
      // The first call is step 1's; the second is the one the job-store deletion makes right before it empties the store.
      c.jobs.cancelAll = async (...args: Parameters<typeof cancelAll>) => { await cancelAll(...args); if (++calls === 2) { g.enter(); await g.opened; } };
    }],
    ["the record-database deletion", (c, _w, g) => {
      const clear = c.records.clear.bind(c.records);
      c.records.clear = async (collection?: string) => { await clear(collection); if (collection === undefined) { g.enter(); await g.opened; } };
    }],
    ["an MCP server's removal", (_c, w, g) => {
      const remove = w.storage.remove.bind(w.storage);
      let armed = true;
      w.storage.remove = async (key: string) => { await remove(key); if (armed && key.startsWith("tbas.credentials.mcp.")) { armed = false; g.enter(); await g.opened; } };
    }],
    ["the removal of an MCP key no server owns (the namespace pass after the servers)", (_c, w, g) => {
      const remove = w.storage.remove.bind(w.storage);
      let armed = true;
      w.storage.remove = async (key: string) => { await remove(key); if (armed && key === ORPHAN) { armed = false; g.enter(); await g.opened; } };
    }],
  ];

  it.each(stalls)("stalled in %s past the deadline: the clear fails and gives the latch back; a setting, an MCP server, a record, a vector and a job saved then survive the stall's return", async (_name, stall) => {
    const w = world();
    w.configure(w.defaultGenerative);
    w.storage.data.set(ORPHAN, []);
    const c = w.startBackground({ clearJobWaitMs: 300 });
    await c.mcp.save({ id: "old", name: "Old", url: "https://old.example.test/mcp", auth: { kind: "bearer" }, enabledTools: [] }, { bearer: "tbas-bearer-OLD" });
    const g = gate();
    stall(c, w, g);

    const outcome = await within(c.cleaner.run({ force: true }));
    expect(outcome).toMatchObject({ status: "failed", failedStep: "delete_stores" });
    await g.reached;

    // The latch is free: the user saves a setting, adds an MCP server and something writes a record, through the real paths.
    await c.models.settings.set("embedding", w.defaultEmbedding);
    await c.mcp.save({ id: "new", name: "New", url: "https://new.example.test/mcp", auth: { kind: "bearer" }, enabledTools: [] }, { bearer: "tbas-bearer-NEW" });
    await c.records.put("after", "k", { v: 2 });
    const vector = { id: "after", space: { providerId: "p", modelId: "m", dimensions: 2 }, values: new Float32Array([1, 0]), contentHash: "h", metadata: {} };
    await c.vectors.upsert([vector]);
    await c.jobStore.put({ id: "after", kind: "other", status: "paused", checkpoint: null, params: null, counts: { total: 0, processed: 0, embedded: 0, reused: 0, skipped: 0 }, createdAt: 1, updatedAt: 1 });
    g.open();
    await flush();

    expect(await c.models.settings.get("embedding")).toMatchObject({ model: w.defaultEmbedding.model });
    expect(w.storage.data.has(MODEL_SETTINGS_KEYS.embedding)).toBe(true);
    expect((await c.mcp.list()).map((s) => s.id)).toContain("new");
    expect(w.storage.data.has("tbas.credentials.mcp.new")).toBe(true);
    expect(await c.records.get("after", "k")).toEqual({ v: 2 });
    expect(await c.vectors.get("after")).toMatchObject({ id: "after" });
    expect(await c.jobStore.get("after")).toMatchObject({ id: "after" });
  });
});

/** A cleaner over doubles; `slow` names the calls that stall until their gate opens (each one's effect is done when it is called). */
function rig(options: { slow?: Record<string, ReturnType<typeof gate>>; keys?: string[]; origins?: string[]; ms?: number } = {}) {
  const log: Array<{ call: string; at: number }> = [];
  const t0 = Date.now();
  const data = new Map<string, number>((options.keys ?? ["tbas.a", "tbas.b", "tbas.c"]).map((k) => [k, 1]));
  // Each double takes what the cleaner passes; a string argument (a key) is part of the call's name.
  const at = <T>(name: string, value: (arg?: string) => T) => async (arg?: unknown): Promise<T> => {
    const key = typeof arg === "string" ? arg : undefined;
    const call = key === undefined ? name : `${name}(${key})`;
    log.push({ call, at: Date.now() - t0 });
    const result = value(key);
    const g = options.slow?.[call] ?? options.slow?.[name];
    if (g) { g.enter(); await g.opened; }
    return result;
  };
  const latch = new ClearLatch();
  const cleaner = new LocalDataCleaner({
    indexing: { cancelAll: at("cancelAll", () => undefined), deleteStores: at("deleteStores", () => undefined) },
    latch: Object.assign(latch, { drainWrites: at("drainWrites", () => undefined) }),
    newMail: { drain: at("newMail.drain", () => undefined) },
    mutations: { settled: at("mutations.settled", () => 0) },
    projection: { cleanup: at("projection.cleanup", () => ({ removed: 1, missing: 0, ambiguous: 0, failed: 0, remaining: 0 })) },
    modules: { clearMailEffects: at("modules.clearMailEffects", () => ({ removed: 0, remaining: 0 })) },
    actions: () => ({}) as never,
    records: { delete: at("records.delete", () => true), clear: at("records.clear", () => undefined) } as unknown as RecordStore,
    mcp: { clearAll: at("mcp.clearAll", () => undefined) },
    storage: { keys: at("storage.keys", () => [...data.keys()]), remove: at("storage.remove", (k) => void data.delete(k!)) } as unknown as SettingsStorage,
    origins: { used: at("origins.used", () => options.origins ?? []), remove: at("origins.remove", () => true) },
    jobWaitMs: options.ms ?? 60,
  });
  return { log, data, latch, run: (force = true, leaveTags = false) => within(cleaner.run({ force, ...(leaveTags ? { leaveTags } : {}) })), ms: options.ms ?? 60 };
}

describe("E4: the namespace sweep cut off between two removals", () => {
  it("removes nothing once the deadline passed: a key saved after the clear ended survives, and no removal starts after the deadline", async () => {
    const g = gate();
    const r = rig({ slow: { "storage.remove(tbas.a)": g } });
    const outcome = await r.run();
    expect(outcome).toMatchObject({ status: "failed", failedStep: "delete_storage" });
    expect(r.latch.held()).toBe(false);
    r.data.set("tbas.b", 2); // the user saves a setting (one that existed before the clear)
    r.data.set("tbas.d", 1); // and a new one
    g.open();
    await flush();
    expect(r.data.get("tbas.b")).toBe(2);
    expect(r.data.has("tbas.d")).toBe(true);
    expect(r.log.filter((e) => e.call.startsWith("storage.remove")).map((e) => e.call)).toEqual(["storage.remove(tbas.a)"]);
    expect(r.log.filter((e) => e.at >= r.ms).map((e) => e.call)).toEqual([]);
  });
});

describe("cleanup_cut_off: the tag cleanup itself cut off by the deadline", () => {
  // Was `work_running` with "Run Clear all again": a cleanup that can never finish in time then blocked every clear. It is its own outcome now,
  // which offers to clear anyway and leave the remaining tags.
  const PLAIN = "Removing the result tags took longer than allowed; the tags removed so far stay removed, the others are still recorded, and nothing was deleted. Run Clear all again to continue where it stopped, or clear anyway and leave the remaining tags on the messages.";
  it.each(["projection.cleanup", "modules.clearMailEffects"])("a slow %s: the message says so plainly and advises no restart", async (slow) => {
    const r = rig({ slow: { [slow]: gate() } });
    const outcome = await r.run();
    expect(outcome).toMatchObject({ status: "cleanup_cut_off", message: PLAIN });
    expect(r.log.map((e) => e.call)).not.toContain("records.delete");
  });

  it("other work that has not stopped (a mail write that never settles) is work_running and keeps the restart hint", async () => {
    const r = rig({ slow: { "mutations.settled": gate() } });
    const outcome = await r.run();
    expect(outcome).toMatchObject({ status: "work_running" });
    expect((outcome as { message: string }).message).toMatch(/restart Thunderbird/);
  });

  it("leaving the remaining tags: no tag cleanup hook is called, everything else is deleted, and the tags left are unknown", async () => {
    const r = rig();
    const outcome = await r.run(true, true);
    expect(outcome).toMatchObject({ status: "cleared", tagsLeft: "unknown", steps: ["cancel_jobs", "delete_ledger", "delete_stores", "delete_storage", "release_permissions"] });
    const calls = r.log.map((e) => e.call);
    expect(calls).not.toContain("projection.cleanup");
    expect(calls).not.toContain("modules.clearMailEffects");
    for (const step of ["mutations.settled", "records.delete", "records.clear", "mcp.clearAll"]) expect(calls.some((c) => c.startsWith(step))).toBe(true);
    expect(r.data.size).toBe(0);
  });

  it.each(["newMail.drain", "mutations.settled", "drainWrites"])("leaving the remaining tags does not get past a writer that has not settled (%s): nothing more is deleted", async (stall) => {
    const r = rig({ slow: { [stall]: gate() } });
    const outcome = await r.run(true, true);
    if (stall === "drainWrites") expect(outcome).toMatchObject({ status: "failed", failedStep: "delete_stores" });
    else expect(outcome).toMatchObject({ status: "work_running" });
    const calls = r.log.map((e) => e.call);
    for (const deletion of ["records.clear", "mcp.clearAll", "storage.remove"]) expect(calls.some((c) => c.startsWith(deletion))).toBe(false);
    if (stall !== "drainWrites") expect(calls.some((c) => c.startsWith("records.delete"))).toBe(false);
    expect(r.latch.held()).toBe(false);
  });
});

describe("the permission releases cut off by the deadline", () => {
  // A release skipped at the deadline means the deadline passed, so the final check behind the steps is cut off too: the clear is unconfirmed.
  it("are reported as kept, and the release step is not reported done", async () => {
    const g = gate();
    const r = rig({ origins: ["https://a.example.test/*", "https://b.example.test/*"], slow: { "origins.remove": g } });
    const outcome = await r.run();
    g.open();
    expect(outcome).toMatchObject({ status: "cleared_unconfirmed", permissionsKept: ["https://a.example.test/*", "https://b.example.test/*"] });
    expect((outcome as { steps: string[] }).steps).not.toContain("release_permissions");
    expect(r.log.filter((e) => e.call.startsWith("origins.remove")).map((e) => e.call)).toEqual(["origins.remove(https://a.example.test/*)"]);
  });

  it("all given up: none kept, and the step is done", async () => {
    const r = rig({ origins: ["https://a.example.test/*"] });
    const outcome = await r.run();
    expect(outcome).toMatchObject({ status: "cleared", permissionsKept: [] });
    expect((outcome as { steps: string[] }).steps).toContain("release_permissions");
  });
});

describe("the final check after every step was done, cut off by the deadline", () => {
  it("is not reported as a failed store deletion: everything was deleted, only the final check was cut off", async () => {
    let drains = 0;
    const g = gate();
    const r = rig();
    // The second drain is the final check's (the first runs in step 1).
    const cleaner = new LocalDataCleaner({
      indexing: { cancelAll: async () => {}, deleteStores: async () => {} },
      latch: new ClearLatch(),
      newMail: { drain: async () => { if (++drains === 2) { g.enter(); return never(); } } },
      projection: { cleanup: async () => ({ removed: 0, missing: 0, ambiguous: 0, failed: 0, remaining: 0 }) },
      actions: () => ({}) as never,
      records: { delete: async () => true, clear: async () => {} } as unknown as RecordStore,
      mcp: { clearAll: async () => {} },
      storage: { keys: async () => [...r.data.keys()], remove: async (k: string) => void r.data.delete(k) } as unknown as SettingsStorage,
      jobWaitMs: 60,
    });
    const outcome = await within(cleaner.run({ force: true }));
    expect(outcome).toMatchObject({ status: "cleared_unconfirmed", steps: ["cancel_jobs", "projection_cleanup", "delete_ledger", "delete_stores", "delete_storage"] });
    expect((outcome as { message: string }).message).toMatch(/everything was deleted/i);
    expect(r.data.size).toBe(0);
  });
});
