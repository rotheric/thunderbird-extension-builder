// AC-SEC-5: a tag cleanup that can never finish within the clear's deadline (one message lookup that never settles) must not make local data
// impossible to clear. The first clear reports the cut-off cleanup as its own outcome and offers a confirmed "clear anyway and leave the remaining
// tags"; that clear skips the tag cleanups entirely (it does not wait on the same stalled lookup again), deletes everything under every other guard,
// and says honestly that it does not know how many tags stay. The stalled lookup of the earlier attempt, when it finally returns, removes no tag
// and brings back no ledger.
import { describe, expect, it } from "vitest";
import { LEDGER_KEY, MODEL_SETTINGS_KEYS, PROJECTION_COLLECTION, TAG_PERMISSIONS } from "../../src/application";
import { DEFAULT_RESULT_TAG_KEY, type JsonValue } from "../../src/domain";
import { refsOf, world } from "./onboarding-rig";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const DEADLINE_MS = 300;

async function stalledWorld(stall: "lookup" | "write" | "none" = "lookup", options: { ledger?: boolean } = {}) {
  const w = world({ archive: 3 });
  for (const p of TAG_PERMISSIONS) w.mailPermissions.granted.add(p);
  w.configure(w.defaultGenerative);
  const c = w.startBackground({ clearJobWaitMs: DEADLINE_MS });
  const refs = await refsOf(w, w.uids.archive);
  for (const uid of w.uids.archive) w.mailbox.setTags(uid, [DEFAULT_RESULT_TAG_KEY]);
  if (options.ledger !== false) await c.records.put(PROJECTION_COLLECTION, LEDGER_KEY, JSON.parse(JSON.stringify({ runId: "run-0", tagKey: DEFAULT_RESULT_TAG_KEY, phase: "applied", startedAt: 0, refs })) as JsonValue);
  // Every lookup by Message-ID (or, `write`: every tag write already issued) stalls until `release()`: the cleanup's first removal can never
  // finish within any deadline.
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  const query = w.mailbox.messages.query.bind(w.mailbox.messages);
  w.mailbox.messages.query = async (q) => {
    if (stall === "lookup" && q.headerMessageId !== undefined) await released;
    return query(q);
  };
  const writes: number[] = [];
  const update = w.mailbox.messages.update.bind(w.mailbox.messages);
  w.mailbox.messages.update = async (id, props) => {
    writes.push(id);
    if (stall === "write") await released;
    return update(id, props);
  };
  return { w, c, page: w.startPage(), release, writes };
}

describe("AC-SEC-5: a tag cleanup whose lookup never settles", () => {
  it("is reported as a cut-off cleanup (forced or not), and a forced clear alone repeats it", async () => {
    const { c, page, release } = await stalledWorld();
    for (const force of [false, true]) {
      const outcome = await page.link.clearAll({ confirmed: true, force });
      expect(outcome).toMatchObject({ status: "cleanup_cut_off", steps: ["cancel_jobs"] });
      expect((outcome as { message: string }).message).toMatch(/nothing was deleted/);
      expect((outcome as { message: string }).message).toMatch(/clear anyway/i);
    }
    expect(await c.records.get(PROJECTION_COLLECTION, LEDGER_KEY)).toBeDefined();
    release();
  });

  it("\"leave the remaining tags\" skips the stalled cleanup, deletes everything and reports the tags left as unknown; the late lookup removes nothing and restores no ledger", async () => {
    const { w, c, page, release, writes } = await stalledWorld();
    expect(await page.link.clearAll({ confirmed: true })).toMatchObject({ status: "cleanup_cut_off" });

    const outcome = await page.link.clearAll({ confirmed: true, force: true, leaveTags: true });
    expect(outcome).toMatchObject({ status: "cleared", tagsLeft: "unknown" });
    expect((outcome as { steps: string[] }).steps).not.toContain("projection_cleanup");
    expect((outcome as { steps: string[] }).steps).toEqual(expect.arrayContaining(["cancel_jobs", "delete_ledger", "delete_stores", "delete_storage"]));
    expect(await c.records.get(PROJECTION_COLLECTION, LEDGER_KEY)).toBeUndefined();
    expect(w.storage.data.has(MODEL_SETTINGS_KEYS.generative)).toBe(false);

    // The first attempt's lookup returns now, after the clear ended.
    release();
    await sleep(100);
    expect(writes).toEqual([]);
    expect(w.uids.archive.every((uid) => w.mailbox.tagsOf(uid).includes(DEFAULT_RESULT_TAG_KEY))).toBe(true);
    expect(await c.records.get(PROJECTION_COLLECTION, LEDGER_KEY)).toBeUndefined();
  });

  it("a tag write the earlier cleanup had already issued, returning after the clear that left the tags, writes no ledger back", async () => {
    const { c, page, release, writes } = await stalledWorld("write");
    expect(await page.link.clearAll({ confirmed: true })).toMatchObject({ status: "cleanup_cut_off" });
    const issued = writes.length;
    expect(issued).toBeGreaterThan(0);
    expect(await page.link.clearAll({ confirmed: true, force: true, leaveTags: true })).toMatchObject({ status: "cleared", tagsLeft: "unknown" });
    release();
    await sleep(100);
    // Only the write that was already issued completed; no further one started, and the ledger stays deleted.
    expect(writes).toHaveLength(issued);
    expect(await c.records.get(PROJECTION_COLLECTION, LEDGER_KEY)).toBeUndefined();
  });

  it("a user projection whose tag write stalls past a clear that left the tags writes no ledger back when the write returns", async () => {
    const { w, c, page, release, writes } = await stalledWorld("write", { ledger: false });
    for (const uid of w.uids.archive) w.mailbox.setTags(uid, []);
    await c.projection.acknowledgeTagSync();
    const refs = await refsOf(w, w.uids.archive);
    const projecting = c.projection.project(c.guarded.interactive(), { refs });
    while (writes.length === 0) await sleep(5);
    expect(await c.records.get(PROJECTION_COLLECTION, LEDGER_KEY)).toBeDefined();
    expect(await page.link.clearAll({ confirmed: true })).toMatchObject({ status: "cleanup_cut_off" });
    await sleep(0);
    expect(await page.link.clearAll({ confirmed: true, force: true, leaveTags: true })).toMatchObject({ status: "cleared", tagsLeft: "unknown" });
    expect(await c.records.get(PROJECTION_COLLECTION, LEDGER_KEY)).toBeUndefined();
    release();
    await projecting;
    await sleep(100);
    expect(await c.records.get(PROJECTION_COLLECTION, LEDGER_KEY)).toBeUndefined();
  });

  it("a cleanup that stalls in its permission check past a clear that left the tags checkpoints no ledger when the check returns", async () => {
    const { w, c, page } = await stalledWorld("none");
    let releaseHas!: () => void;
    const hasReleased = new Promise<void>((r) => (releaseHas = r));
    let entered = false;
    const has = w.mailPermissions.has.bind(w.mailPermissions);
    w.mailPermissions.has = async (p: string[]) => {
      if (p.includes("messagesTags")) {
        entered = true;
        await hasReleased;
      }
      return has(p);
    };
    expect(await page.link.clearAll({ confirmed: true })).toMatchObject({ status: "cleanup_cut_off" });
    expect(entered).toBe(true);
    await sleep(0);
    expect(await page.link.clearAll({ confirmed: true, force: true, leaveTags: true })).toMatchObject({ status: "cleared", tagsLeft: "unknown" });
    expect(await c.records.get(PROJECTION_COLLECTION, LEDGER_KEY)).toBeUndefined();
    releaseHas();
    await sleep(100);
    expect(await c.records.get(PROJECTION_COLLECTION, LEDGER_KEY)).toBeUndefined();
  });

  it.each(["permission check", "ledger read"] as const)("a clear's cleanup stalled in its %s settles when the deadline cuts it off: after a clear that left the tags, a projection runs without waiting on the stalled call", async (where) => {
    const { w, c, page } = await stalledWorld("none");
    // Only the first such call (the first clear's cleanup) stalls, and it is never released in this test.
    let stalled = 0;
    const never = new Promise<void>(() => undefined);
    if (where === "permission check") {
      const has = w.mailPermissions.has.bind(w.mailPermissions);
      w.mailPermissions.has = async (p: string[]) => {
        if (p.includes("messagesTags") && stalled++ === 0) await never;
        return has(p);
      };
    } else {
      const get = c.records.get.bind(c.records);
      c.records.get = async (collection: string, key: string) => {
        if (collection === PROJECTION_COLLECTION && key === LEDGER_KEY && stalled++ === 0) await never;
        return get(collection, key);
      };
    }
    expect(await page.link.clearAll({ confirmed: true })).toMatchObject({ status: "cleanup_cut_off" });
    expect(stalled).toBe(1);
    expect(await page.link.clearAll({ confirmed: true, force: true, leaveTags: true })).toMatchObject({ status: "cleared", tagsLeft: "unknown" });
    expect(await c.records.get(PROJECTION_COLLECTION, LEDGER_KEY)).toBeUndefined();

    await page.setAccountActive("acct", true);
    for (const uid of w.uids.archive) w.mailbox.setTags(uid, []);
    await c.projection.acknowledgeTagSync();
    const refs = await refsOf(w, w.uids.archive);
    const projecting = c.projection.project(c.guarded.interactive(), { refs });
    expect(await Promise.race([projecting, sleep(1_000).then(() => "queued behind the stalled cleanup")])).toMatchObject({ status: "projected", tagged: refs.length });
    expect(w.uids.archive.every((uid) => w.mailbox.tagsOf(uid).includes(DEFAULT_RESULT_TAG_KEY))).toBe(true);
  });

  it("a cleanup requested before a clear that left the tags, which waited in the queue behind a stalled projection and starts during the clear, checkpoints no ledger", async () => {
    const { w, c, page, release, writes } = await stalledWorld("write", { ledger: false });
    for (const uid of w.uids.archive) w.mailbox.setTags(uid, []);
    await c.projection.acknowledgeTagSync();
    const refs = await refsOf(w, w.uids.archive);
    const projecting = c.projection.project(c.guarded.interactive(), { refs });
    while (writes.length === 0) await sleep(5);
    expect(await c.records.get(PROJECTION_COLLECTION, LEDGER_KEY)).toBeDefined();
    // The projection holds the queue: this cleanup, requested now (before any clear), waits behind it.
    const cleaning = c.projection.cleanup(c.guarded.interactive());
    // From here the cleanup's permission check stalls until `releaseHas()`.
    let releaseHas!: () => void;
    const hasReleased = new Promise<void>((r) => (releaseHas = r));
    let entered = false;
    const has = w.mailPermissions.has.bind(w.mailPermissions);
    w.mailPermissions.has = async (p: string[]) => {
      if (p.includes("messagesTags")) {
        entered = true;
        await hasReleased;
      }
      return has(p);
    };
    // The clear, when it is about to delete the ledger, first lets the projection's write return: the queued cleanup starts while the clear holds
    // the latch, reads the ledger that is still there and stalls in its permission check; only then is the ledger deleted.
    const del = c.records.delete.bind(c.records);
    c.records.delete = async (collection: string, key: string) => {
      if (collection === PROJECTION_COLLECTION && key === LEDGER_KEY && !entered) {
        release();
        while (!entered) await sleep(5);
      }
      return del(collection, key);
    };
    expect(await page.link.clearAll({ confirmed: true, force: true, leaveTags: true })).toMatchObject({ status: "cleared", tagsLeft: "unknown" });
    expect(entered).toBe(true);
    expect(await c.records.get(PROJECTION_COLLECTION, LEDGER_KEY)).toBeUndefined();
    // Its removals fail, so the cleanup has entries left to checkpoint when its permission check returns.
    w.mailbox.messages.update = () => Promise.reject(new Error("tag write failed"));
    releaseHas();
    await projecting;
    await cleaning;
    await sleep(100);
    expect(await c.records.get(PROJECTION_COLLECTION, LEDGER_KEY)).toBeUndefined();
  });
});
