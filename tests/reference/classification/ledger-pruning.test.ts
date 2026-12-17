// AC-HARD-5: the classifier's tag ledger does not grow without bound until Clear all. An entry is the only record Clear all removes the classifier's
// tag from (AC-SEC-5), so the daily maintenance drops one only on direct evidence: it is older than `LEDGER_MIN_AGE_MS` (far beyond any batch cap
// plus grace, so no write-ahead entry whose tag write has not reached the mail API yet), a fresh read of the message shows exactly one message
// that does not carry the tag, and the entry is still exactly as read (compare-and-delete). Anything else keeps it: a young entry, the tag present,
// a message that is missing or ambiguous, two messages, a read that fails or is refused (a scope error), and an abort.
import { describe, expect, it } from "vitest";
import type { Clock, JsonValue, MailAccess, MailRef, MailSummary, MailUnresolvedReason, RecordStore } from "../../../src/domain";
import { CLASSIFIER_TAG_KEY, TAGGED_COLLECTION } from "../../../src/reference/classification";
import { LEDGER_CHECKS_PER_PASS, LEDGER_CURSOR_KEY, LEDGER_MIN_AGE_MS, MAINTENANCE_COLLECTION, PRUNE_INTERVAL_MS, pruneTagLedger, pruneVerdictCache } from "../../../src/reference/classification/maintenance";
import { createInMemoryRecordStore } from "../../doubles/record-store";
import { ARCHIVE, classifierWorld, deliver, enable, quiesce, start, tagsOf } from "./rig";

const DAY = 24 * 60 * 60 * 1000;
const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never;
const refOf = (id: string): MailRef => ({ accountId: "acct", folderPath: "/Archive", messageId: `${id}@example.test`, fingerprint: id, lastNumericId: 1, copies: 1 });

/** What a read of one message finds: its tags, `missing`/`ambiguous`, two messages, a thrown error, or a read that the test's signal aborts. */
type Found = { tags: string[] } | MailUnresolvedReason | "two" | "throws" | "aborts";

function rig(found: Record<string, Found>, now = 10 * DAY) {
  const records = createInMemoryRecordStore();
  const clock: Clock = { now: () => now };
  const controller = new AbortController();
  const reads: string[] = [];
  const summary = (ref: MailRef, tags: string[]): MailSummary => ({ ref, subject: "", from: "", date: "", unread: false, tags });
  const mail: Pick<MailAccess, "search"> = {
    search: async (scope, _q, _l, options) => {
      const ref = scope.refs![0]!;
      reads.push(ref.fingerprint);
      const f = found[ref.fingerprint] ?? { tags: [] };
      if (f === "throws") throw Object.assign(new Error("outside the grant's folders"), { name: "MailScopeError" });
      if (f === "aborts") {
        controller.abort(new Error("stop"));
        options?.signal?.throwIfAborted();
      }
      if (f === "missing" || f === "ambiguous") {
        options?.onUnresolved?.(ref, f);
        return [];
      }
      if (f === "two") return [summary(ref, []), summary({ ...ref, folderPath: "/Other" }, [])];
      return [summary(ref, (f as { tags: string[] }).tags)];
    },
  };
  const put = (key: string, entry: Record<string, JsonValue>) => records.put(TAGGED_COLLECTION, key, entry);
  const keys = () => records.listKeys(TAGGED_COLLECTION);
  return { records, clock, mail, reads, put, keys, controller, deps: { records, clock, logger: silent, mail } };
}
const entry = (id: string, at?: number) => ({ ref: refOf(id) as unknown as JsonValue, tagKey: CLASSIFIER_TAG_KEY, ...(at === undefined ? {} : { at }) });

describe("AC-HARD-5: the tag ledger is pruned on direct evidence only", () => {
  it("drops an old entry whose message no longer carries the tag, an entry without a time counting as old", async () => {
    const t = rig({ gone: { tags: ["$label1"] }, legacy: { tags: [] } });
    await t.put("k-gone", entry("gone", 10 * DAY - LEDGER_MIN_AGE_MS - 1));
    await t.put("k-legacy", entry("legacy"));
    expect(await pruneTagLedger(t.deps)).toBe(2);
    expect(await t.keys()).toEqual([]);
  });

  it.each<[string, Found]>([["the tag still on it", { tags: [CLASSIFIER_TAG_KEY] }], ["missing", "missing"], ["ambiguous", "ambiguous"], ["two messages", "two"], ["a failed or refused read", "throws"]])("keeps an old entry when the read finds %s", async (_name, found) => {
    const t = rig({ m: found });
    await t.put("k", entry("m", 0));
    expect(await pruneTagLedger(t.deps)).toBe(0);
    expect(await t.keys()).toEqual(["k"]);
  });

  it("keeps a young entry without reading its message: its tag write may not have reached the mail API yet", async () => {
    const t = rig({});
    await t.put("k", entry("young", 10 * DAY - LEDGER_MIN_AGE_MS + 1));
    expect(await pruneTagLedger(t.deps)).toBe(0);
    expect(t.reads).toEqual([]);
    expect(await t.keys()).toEqual(["k"]);
  });

  it("keeps an entry written again while its message was read (compare-and-delete on the entry as read)", async () => {
    const t = rig({});
    await t.put("k", entry("m", 0));
    const search = t.mail.search;
    t.mail.search = async (...args) => {
      // A new delivery of the same message writes its write-ahead entry again, before its tag write.
      await t.put("k", entry("m", 10 * DAY));
      return search(...args);
    };
    expect(await pruneTagLedger(t.deps)).toBe(0);
    expect(await t.records.get(TAGGED_COLLECTION, "k")).toMatchObject({ at: 10 * DAY });
  });

  it("an abort keeps the entry being read and stops the pass", async () => {
    const t = rig({ a: "aborts" });
    await t.put("k-a", entry("a", 0));
    await t.put("k-b", entry("b", 0));
    await expect(pruneTagLedger(t.deps, { signal: t.controller.signal })).rejects.toThrow("stop");
    expect(await t.keys()).toEqual(["k-a", "k-b"]);
    expect(t.reads).toEqual(["a"]);
  });

  it("each pass reads at most LEDGER_CHECKS_PER_PASS entries, and successive daily passes reach every entry", async () => {
    const n = LEDGER_CHECKS_PER_PASS * 2 + 10;
    const found: Record<string, Found> = Object.fromEntries(Array.from({ length: n }, (_, i) => [`m${i}`, { tags: [CLASSIFIER_TAG_KEY] }]));
    const t = rig(found);
    for (let i = 0; i < n; i++) await t.put(`k${String(i).padStart(4, "0")}`, entry(`m${i}`, 0));
    let day = 10 * DAY;
    const seen = new Set<string>();
    for (let pass = 0; pass < 3; pass++, day += DAY) {
      t.reads.length = 0;
      await pruneTagLedger({ ...t.deps, clock: { now: () => day } });
      expect(t.reads.length).toBeLessThanOrEqual(LEDGER_CHECKS_PER_PASS);
      for (const r of t.reads) seen.add(r);
    }
    expect(seen.size).toBe(n);
  });

  /** A ledger of `n` old entries `k0000…` whose messages still carry the tag, except the `gone` indices. */
  async function ledger(n: number, gone: (i: number) => boolean = () => false) {
    const found: Record<string, Found> = Object.fromEntries(Array.from({ length: n }, (_, i) => [`m${i}`, { tags: gone(i) ? [] : [CLASSIFIER_TAG_KEY] }]));
    const t = rig(found);
    for (let i = 0; i < n; i++) await t.put(`k${String(i).padStart(4, "0")}`, entry(`m${i}`, 0));
    const pass = async (now: number) => {
      t.reads.length = 0;
      await pruneTagLedger({ ...t.deps, clock: { now: () => now } });
      return [...t.reads];
    };
    return { ...t, pass };
  }

  it("passes on alternating days still reach every entry: where a pass starts does not follow the calendar", async () => {
    const n = LEDGER_CHECKS_PER_PASS * 2;
    const t = await ledger(n);
    const seen = new Set<string>();
    for (let day = 10; day < 18; day += 2) for (const r of await t.pass(day * DAY)) seen.add(r);
    expect(seen.size).toBe(n);
  });

  it("a pass continues after the last entry the previous one read and wraps around to the first", async () => {
    const n = LEDGER_CHECKS_PER_PASS + 50;
    const t = await ledger(n);
    const at = (i: number) => `m${i}`;
    expect(await t.pass(10 * DAY)).toEqual(Array.from({ length: LEDGER_CHECKS_PER_PASS }, (_, i) => at(i)));
    // The same day again (a second start): it goes on where the first pass stopped, past the end and on from the start.
    expect(await t.pass(10 * DAY)).toEqual(Array.from({ length: LEDGER_CHECKS_PER_PASS }, (_, i) => at((LEDGER_CHECKS_PER_PASS + i) % n)));
  });

  it("entries dropped during a pass do not make the next one skip any: it starts after the last key read, even a dropped one", async () => {
    const n = LEDGER_CHECKS_PER_PASS * 2;
    // Every odd entry's tag is gone, the last one the first pass reads among them.
    const t = await ledger(n, (i) => i % 2 === 1);
    await t.pass(10 * DAY);
    expect(await t.keys()).toHaveLength(n - LEDGER_CHECKS_PER_PASS / 2);
    const second = await t.pass(12 * DAY);
    expect(second[0]).toBe(`m${LEDGER_CHECKS_PER_PASS}`);
    expect(second.slice(0, LEDGER_CHECKS_PER_PASS)).toEqual(Array.from({ length: LEDGER_CHECKS_PER_PASS }, (_, i) => `m${LEDGER_CHECKS_PER_PASS + i}`));
    expect(await t.keys()).toHaveLength(n / 2);
  });

  it.each<[string, JsonValue]>([["not a record", 7], ["no key", {}], ["a key that is not text", { key: 3 }]])("a stored pass position that is %s counts as none: the pass starts at the first entry", async (_name, stored) => {
    const t = await ledger(3);
    await t.records.put(MAINTENANCE_COLLECTION, LEDGER_CURSOR_KEY, stored);
    expect(await t.pass(10 * DAY)).toEqual(["m0", "m1", "m2"]);
  });

  it("an aborted pass keeps the last entry it finished as its position: the next pass reads the entry cut short again", async () => {
    const t = await ledger(5);
    await t.records.put(MAINTENANCE_COLLECTION, LEDGER_CURSOR_KEY, { key: "k0001" });
    const search = t.mail.search;
    // m2 is read in full; the read of m3 is cut short by the abort.
    t.mail.search = async (scope, query, limit, options) => {
      if (scope.refs![0]!.fingerprint === "m3") t.controller.abort(new Error("stop"));
      options?.signal?.throwIfAborted();
      return search(scope, query, limit, options);
    };
    await expect(pruneTagLedger(t.deps, { signal: t.controller.signal })).rejects.toThrow("stop");
    expect(await t.records.get(MAINTENANCE_COLLECTION, LEDGER_CURSOR_KEY)).toEqual({ key: "k0002" });
    t.mail.search = search;
    expect(await t.pass(10 * DAY)).toEqual(["m3", "m4", "m0", "m1", "m2"]);
  });

  it("a lookup that stalls past a Clear all (its signal aborted, the clear completed) recreates no pass position when it settles", async () => {
    const t = await ledger(3);
    const search = t.mail.search;
    let release!: () => void;
    const stalled = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const atSecond = new Promise<void>((r) => (reached = r));
    // The second lookup ignores the signal and settles only when released.
    t.mail.search = async (...args) => {
      if (t.reads.length === 1) {
        reached();
        await stalled;
      }
      return search(...args);
    };
    const pass = pruneTagLedger(t.deps, { signal: t.controller.signal });
    await atSecond;
    // Clear all: the signal fires, and the clear removes every record and completes before the lookup settles.
    t.controller.abort(new Error("clearing"));
    await t.records.clear();
    release();
    await pass.catch(() => undefined);
    expect(await t.records.get(MAINTENANCE_COLLECTION, LEDGER_CURSOR_KEY)).toBeUndefined();
  });

  // A pass the deadline keeps cutting short (a slow prefix of lookups) must still move on: it saves its position after every entry it finishes
  // while its signal is live, so the next pass starts after the last one and later entries are reached. No write happens once the signal fired.
  it("a pass cut short by its deadline keeps the last entry it finished, and the next pass starts after it", async () => {
    const n = 30;
    const t = await ledger(n);
    const search = t.mail.search;
    const stopAt = 10;
    const writes: JsonValue[] = [];
    const put = t.records.put.bind(t.records);
    const records = { ...t.records, put: async (c: string, k: string, v: JsonValue) => (c === MAINTENANCE_COLLECTION && (writes.push(v), expect(t.controller.signal.aborted).toBe(false)), put(c, k, v)) };
    t.mail.search = async (...args) => {
      if (t.reads.length === stopAt) t.controller.abort(new Error("deadline"));
      return search(...args);
    };
    await expect(pruneTagLedger({ ...t.deps, records }, { signal: t.controller.signal })).rejects.toThrow("deadline");
    const key = (i: number) => `k${String(i).padStart(4, "0")}`;
    expect(await t.records.get(MAINTENANCE_COLLECTION, LEDGER_CURSOR_KEY)).toEqual({ key: key(stopAt - 1) });
    expect(writes).toEqual(Array.from({ length: stopAt }, (_, i) => ({ key: key(i) })));
    t.mail.search = search;
    expect((await t.pass(10 * DAY))[0]).toBe(`m${stopAt}`);
  });

  it("passes that the deadline always cuts short after a few entries still reach every entry, one pass after another", async () => {
    const n = 40;
    const perPass = 7;
    const t = await ledger(n);
    const search = t.mail.search;
    const seen = new Set<string>();
    for (let pass = 0; pass < Math.ceil(n / perPass) + 1 && seen.size < n; pass++) {
      const controller = new AbortController();
      t.reads.length = 0;
      // The deadline fires during the read after `perPass` entries: far fewer than any batch of checkpoints.
      t.mail.search = async (scope, query, limit, options) => {
        if (t.reads.length === perPass) controller.abort(new Error("deadline"));
        options?.signal?.throwIfAborted();
        return search(scope, query, limit, options);
      };
      await expect(pruneTagLedger(t.deps, { signal: controller.signal })).rejects.toThrow("deadline");
      for (const r of t.reads.slice(0, perPass)) seen.add(r);
    }
    expect(seen.size).toBe(n);
  });

  it("a position write refused by a Clear all that began does not replace the abort", async () => {
    const t = await ledger(3);
    // The Clear all begins while the first position write is in flight: the signal fires and the latch refuses the write.
    const refusing = { ...t.records, put: async () => { t.controller.abort(new Error("stop")); throw new Error("refused: a Clear all began"); } };
    await expect(pruneTagLedger({ ...t.deps, records: refusing }, { signal: t.controller.signal })).rejects.toThrow("stop");
  });

  it("runs with the daily maintenance, at most once a day", async () => {
    const t = rig({ m: { tags: [] } });
    await t.put("k", entry("m", 0));
    expect(await pruneVerdictCache({ ...t.deps, clock: { now: () => 10 * DAY } })).toBe(0);
    expect(await t.keys()).toEqual([]);
    await t.put("k2", entry("m", 0));
    await pruneVerdictCache({ ...t.deps, clock: { now: () => 10 * DAY + PRUNE_INTERVAL_MS - 1 } });
    expect(await t.keys()).toEqual(["k2"]);
  });
});

describe("AC-HARD-5: the classifier over the real stack", () => {
  it("a new ledger entry carries its time; a day later a start drops it once the user removed the tag, and keeps one whose tag is still there", async () => {
    const w = classifierWorld();
    const [a, b] = w.uids.archive as [number, number];
    w.mailbox.setText(a, "URGENT");
    w.mailbox.setText(b, "URGENT");
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    await deliver(w, [a, b]);
    await quiesce(c);
    expect(tagsOf(w, a)).toEqual([CLASSIFIER_TAG_KEY]);
    const entries = await c.records.list(TAGGED_COLLECTION);
    expect(entries).toHaveLength(2);
    for (const e of entries) expect(e.value).toMatchObject({ at: w.clock.now() });
    // The user takes the tag off one of them.
    w.mailbox.setTags(a, []);
    w.clock.time += Math.max(LEDGER_MIN_AGE_MS, PRUNE_INTERVAL_MS) + 1;
    const next = start(w);
    await quiesce(next);
    const left = await next.records.list(TAGGED_COLLECTION);
    expect(left).toHaveLength(1);
    expect(tagsOf(w, b)).toEqual([CLASSIFIER_TAG_KEY]);
  });
});

describe("AC-HARD-5: the verdict-cache pruning and a Clear all", () => {
  it("the classifier's cache pruning records no pass when it was told to stop during the pass", async () => {
    const controller = new AbortController();
    const base = createInMemoryRecordStore();
    // The listing is the pass's last await before it records itself: the stop lands there.
    const records: RecordStore = { ...base, listKeys: async (c, o) => (controller.abort(new Error("cleared")), base.listKeys(c, o)) };
    const clock: Clock = { now: () => 10 * 24 * 60 * 60 * 1000 };
    await expect(pruneVerdictCache({ records, clock, logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never }, { signal: controller.signal })).rejects.toThrow("cleared");
    expect(await base.listKeys(MAINTENANCE_COLLECTION)).toEqual([] as JsonValue[]);
  });
});
