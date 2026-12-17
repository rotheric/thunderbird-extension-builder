// AC-SEC-5: Clear all removes the classifier's tags from its tag ledger incrementally and durably. The ledger is worked off one chunk at a time, each
// chunk's tags removed and its entries deleted before the next chunk is read, so a ledger too large for one clear's deadline still clears: every
// attempt that the deadline cuts off keeps what it did, and the next one goes on from there. Once the clear's signal has fired, the cleanup starts
// no tag write and deletes no ledger entry.
import { describe, expect, it } from "vitest";
import type { GuardedActions } from "../../../src/application";
import type { JsonValue, MailRef } from "../../../src/domain";
import { CLASSIFIER_TAG_KEY, TAGGED_COLLECTION } from "../../../src/reference/classification";
import { clearClassifierTags } from "../../../src/reference/classification/classifier";
import { refsOf } from "../../application/onboarding-rig";
import { createInMemoryRecordStore } from "../../doubles/record-store";
import { classifierWorld, start, tagsOf } from "./rig";

const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const refOf = (i: number): MailRef => ({ accountId: "acct", folderPath: "/Archive", messageId: `${i}@example.test`, fingerprint: `f${i}`, lastNumericId: i, copies: 1 });

describe("AC-SEC-5: a tag ledger too large for one clear's deadline is cleared over successive attempts", () => {
  it("each Clear all cut off by the deadline removes some tags and keeps that progress; a later one completes and leaves no tag", async () => {
    const N = 300;
    const w = classifierWorld({ archive: N });
    const c = start(w, { clearJobWaitMs: 400 });
    const refs = await refsOf(w, w.uids.archive);
    for (const [i, uid] of w.uids.archive.entries()) {
      w.mailbox.setTags(uid, [CLASSIFIER_TAG_KEY]);
      await c.records.put(TAGGED_COLLECTION, `k${String(i).padStart(4, "0")}`, JSON.parse(JSON.stringify({ ref: refs[i], tagKey: CLASSIFIER_TAG_KEY, at: 0 })) as JsonValue);
    }
    // A slow profile: every read of a ledger entry takes a while, so reading the whole ledger takes longer (N x 2 ms) than one clear's deadline, while one chunk
    // of 50 (about 100 ms) leaves the deadline a wide margin, so each attempt makes progress even on a loaded machine.
    const get = c.records.get.bind(c.records);
    c.records.get = (async (collection: string, key: string) => {
      if (collection === TAGGED_COLLECTION) await sleep(2);
      return get(collection, key);
    }) as typeof c.records.get;
    const tagged = () => w.uids.archive.filter((uid) => tagsOf(w, uid).includes(CLASSIFIER_TAG_KEY)).length;

    const page = w.startPage();
    let ledger = (await c.records.listKeys(TAGGED_COLLECTION)).length;
    let outcome: { status: string; message?: string } | undefined;
    const cutOff: string[] = [];
    for (let attempt = 0; attempt < 20; attempt++) {
      outcome = (await page.link.clearAll({ confirmed: true, force: true })) as { status: string; message?: string };
      // What the cut-off cleanup had already issued settles before the user clicks again.
      await sleep(150);
      if (outcome.status !== "cleanup_cut_off") break;
      cutOff.push(outcome.message ?? "");
      const now = (await c.records.listKeys(TAGGED_COLLECTION)).length;
      // Progress is kept: the ledger shrinks with every attempt, and only by entries whose tag is gone.
      expect(now).toBeLessThan(ledger);
      expect(tagged()).toBeLessThanOrEqual(now);
      ledger = now;
    }
    expect(cutOff.length).toBeGreaterThan(0);
    for (const message of cutOff) expect(message).toMatch(/Run Clear all again/);
    expect(outcome).toMatchObject({ status: "cleared", tagsLeft: 0 });
    expect(tagged()).toBe(0);
  }, 20_000);

  it("on a mailbox where one removal of many messages outlasts the deadline (every removal looks each message up first), each attempt still keeps progress and the clears converge", async () => {
    const N = 60;
    const LOOKUP_MS = 15; // one message's lookup: 50 of them (750 ms) exceed the 400 ms deadline, one of them is far inside it
    const w = classifierWorld({ archive: N });
    const c = start(w, { clearJobWaitMs: 400 });
    const refs = await refsOf(w, w.uids.archive);
    for (const [i, uid] of w.uids.archive.entries()) {
      w.mailbox.setTags(uid, [CLASSIFIER_TAG_KEY]);
      await c.records.put(TAGGED_COLLECTION, `k${String(i).padStart(4, "0")}`, JSON.parse(JSON.stringify({ ref: refs[i], tagKey: CLASSIFIER_TAG_KEY, at: 0 })) as JsonValue);
    }
    const query = w.mailbox.messages.query.bind(w.mailbox.messages);
    w.mailbox.messages.query = async (q) => {
      if (q.headerMessageId !== undefined) await sleep(LOOKUP_MS);
      return query(q);
    };
    // After the clear returned (its deadline had fired) no tag write and no ledger deletion starts.
    let returned = false;
    const late: string[] = [];
    const update = w.mailbox.messages.update.bind(w.mailbox.messages);
    w.mailbox.messages.update = async (id, props) => {
      if (returned) late.push(`update ${id}`);
      return update(id, props);
    };
    const del = c.records.delete.bind(c.records);
    c.records.delete = (async (collection: string, key: string) => {
      if (returned && collection === TAGGED_COLLECTION) late.push(`delete ${key}`);
      return del(collection, key);
    }) as typeof c.records.delete;
    const tagged = () => w.uids.archive.filter((uid) => tagsOf(w, uid).includes(CLASSIFIER_TAG_KEY)).length;

    const page = w.startPage();
    let ledger = (await c.records.listKeys(TAGGED_COLLECTION)).length;
    let outcome: { status: string } | undefined;
    let cutOff = 0;
    for (let attempt = 0; attempt < 20; attempt++) {
      returned = false;
      outcome = (await page.link.clearAll({ confirmed: true, force: true })) as { status: string };
      returned = true;
      await sleep(150);
      if (outcome.status !== "cleanup_cut_off") break;
      cutOff++;
      const now = (await c.records.listKeys(TAGGED_COLLECTION)).length;
      expect(now).toBeLessThan(ledger);
      expect(tagged()).toBeLessThanOrEqual(now);
      ledger = now;
    }
    expect(cutOff).toBeGreaterThan(0);
    expect(outcome).toMatchObject({ status: "cleared", tagsLeft: 0 });
    expect(tagged()).toBe(0);
    expect(late).toEqual([]);
  }, 20_000);
});

describe("AC-SEC-5: once the clear's signal fired, the classifier's tag cleanup writes no tag and deletes no ledger entry", () => {
  /** A ledger of `n` entries and the click's actions; `abortAt` fires the signal while that removal call (1-based) is in flight. */
  async function rig(n: number, abortAt: number) {
    const records = createInMemoryRecordStore();
    for (let i = 0; i < n; i++) await records.put(TAGGED_COLLECTION, `k${String(i).padStart(4, "0")}`, { ref: refOf(i) as unknown as JsonValue, tagKey: CLASSIFIER_TAG_KEY, at: 0 });
    await records.put(TAGGED_COLLECTION, "k-damaged", { nonsense: true });
    const controller = new AbortController();
    const log: Array<{ call: string; afterAbort: boolean }> = [];
    let removals = 0;
    const del = records.delete.bind(records);
    records.delete = async (collection, key) => {
      if (collection === TAGGED_COLLECTION) log.push({ call: `delete ${key}`, afterAbort: controller.signal.aborted });
      return del(collection, key);
    };
    const actions = {
      mail: {
        removeTag: async (targets: MailRef[]) => {
          log.push({ call: `removeTag ${targets.length}`, afterAbort: controller.signal.aborted });
          if (++removals === abortAt) controller.abort(new Error("the clear's deadline"));
          return { status: "ok" as const };
        },
      },
    } as unknown as GuardedActions;
    const deps = { records, projection: { isEnabled: async () => true }, logger: silent };
    return { records, controller, log, run: (signal?: AbortSignal) => clearClassifierTags(deps, actions, signal ? { signal } : {}) };
  }

  it("a cut-off run keeps the entries it did not finish; the next run removes the rest and empties the ledger", async () => {
    const t = await rig(120, 2);
    const first = await t.run(t.controller.signal);
    expect(t.log.filter((e) => e.afterAbort)).toEqual([]);
    // The first chunk is done and gone from the ledger; the second chunk's call was already issued when the signal fired, its entries stay.
    const left = await t.records.listKeys(TAGGED_COLLECTION);
    expect(left.length).toBeGreaterThan(0);
    expect(left.length).toBeLessThan(121);
    expect(first.remaining).toBe(left.length);
    expect(first.removed).toBeGreaterThan(0);
    const second = await t.run();
    expect(second).toMatchObject({ remaining: 0 });
    expect(await t.records.listKeys(TAGGED_COLLECTION)).toEqual([]);
  });

  it("a signal that already fired: no tag write and no deletion at all, every entry kept", async () => {
    const t = await rig(10, 0);
    t.controller.abort(new Error("the clear's deadline"));
    expect(await t.run(t.controller.signal)).toEqual({ removed: 0, remaining: 11 });
    expect(t.log).toEqual([]);
    expect(await t.records.listKeys(TAGGED_COLLECTION)).toHaveLength(11);
  });
});
