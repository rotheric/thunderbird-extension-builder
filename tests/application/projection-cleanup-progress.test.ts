// AC-SEC-5, AC-TAG-4: Clear all's projection cleanup makes progress on a slow mailbox. Every removal reconciles its messages before it touches any of
// them, so a removal of many messages costs many lookups; when one such removal takes longer than the clear's whole deadline, an attempt that started
// with it would be cancelled before it removed anything, and every later attempt the same. Each attempt that can look up at least one message must
// therefore keep that message's progress (tag removed, ledger entry gone), so that repeated forced Clear alls converge. No tag write starts once the
// clear has returned (its deadline fired before it did).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CLEANUP_CHUNK, LEDGER_KEY, PROJECTION_COLLECTION, TAG_PERMISSIONS, cleanupChunks } from "../../src/application";
import { DEFAULT_RESULT_TAG_KEY, type JsonValue } from "../../src/domain";
import { refsOf, world } from "./onboarding-rig";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("AC-SEC-5: a projection ledger on a mailbox too slow for one large removal per deadline clears over successive Clear alls", () => {
  it("each forced Clear all cut off by the deadline removes some tags and keeps that progress; a later one completes and leaves no tag", async () => {
    const N = 60;
    const DEADLINE_MS = 400;
    const LOOKUP_MS = 15; // one message's lookup: 50 of them (750 ms) exceed the deadline, one of them is far inside it
    const w = world({ archive: N });
    for (const p of TAG_PERMISSIONS) w.mailPermissions.granted.add(p);
    const c = w.startBackground({ clearJobWaitMs: DEADLINE_MS });
    const refs = await refsOf(w, w.uids.archive);
    for (const uid of w.uids.archive) w.mailbox.setTags(uid, [DEFAULT_RESULT_TAG_KEY]);
    await c.records.put(PROJECTION_COLLECTION, LEDGER_KEY, JSON.parse(JSON.stringify({ runId: "run-0", tagKey: DEFAULT_RESULT_TAG_KEY, phase: "applied", startedAt: 0, refs })) as JsonValue);

    // A slow profile: every message lookup by Message-ID takes a while.
    const query = w.mailbox.messages.query.bind(w.mailbox.messages);
    w.mailbox.messages.query = async (q) => {
      if (q.headerMessageId !== undefined) await sleep(LOOKUP_MS);
      return query(q);
    };
    // A tag write that starts after the clear returned (its deadline had fired) is a write past the deadline.
    let returned = false;
    const lateWrites: number[] = [];
    const update = w.mailbox.messages.update.bind(w.mailbox.messages);
    w.mailbox.messages.update = async (id, props) => {
      if (returned) lateWrites.push(id);
      return update(id, props);
    };
    const tagged = () => w.uids.archive.filter((uid) => w.mailbox.tagsOf(uid).includes(DEFAULT_RESULT_TAG_KEY)).length;
    const ledger = async () => ((await c.records.get(PROJECTION_COLLECTION, LEDGER_KEY)) as { refs?: unknown[] } | undefined)?.refs?.length ?? 0;

    const page = w.startPage();
    let left = await ledger();
    let outcome: { status: string; tagsLeft?: number } | undefined;
    let cutOff = 0;
    for (let attempt = 0; attempt < 20; attempt++) {
      returned = false;
      outcome = (await page.link.clearAll({ confirmed: true, force: true })) as { status: string; tagsLeft?: number };
      returned = true;
      // What the cut-off cleanup had already issued settles before the user clicks again.
      await sleep(150);
      if (outcome.status !== "cleanup_cut_off") break;
      cutOff++;
      const now = await ledger();
      // Progress is kept: the ledger shrinks with every attempt, and only by entries whose tag is gone.
      expect(now).toBeLessThan(left);
      expect(tagged()).toBeLessThanOrEqual(now);
      left = now;
    }
    expect(cutOff).toBeGreaterThan(0);
    expect(outcome).toMatchObject({ status: "cleared", tagsLeft: 0 });
    expect(tagged()).toBe(0);
    expect(lateWrites).toEqual([]);
  }, 20_000);
});

describe("the cleanup chunk schedule: progress does not depend on the chunk size", () => {
  it("covers every entry once and in order, starts with one entry, never exceeds the maximum, and no chunk is larger than everything before it plus one", () => {
    fc.assert(fc.property(fc.array(fc.nat(), { maxLength: 400 }), fc.integer({ min: 1, max: 80 }), (items, max) => {
      const out = cleanupChunks(items, max);
      expect(out.flat()).toEqual(items);
      if (items.length > 0) expect(out[0]).toHaveLength(1);
      let done = 0;
      for (const chunk of out) {
        expect(chunk.length).toBeGreaterThan(0);
        expect(chunk.length).toBeLessThanOrEqual(Math.min(max, done + 1));
        done += chunk.length;
      }
    }));
  });

  it("a fast mailbox reaches full chunks after a few calls: 300 entries take 11 removal calls, not 300", () => {
    expect(cleanupChunks(Array.from({ length: 300 }, (_, i) => i), CLEANUP_CHUNK).map((c) => c.length)).toEqual([1, 2, 4, 8, 16, 32, 50, 50, 50, 50, 37]);
  });
});
