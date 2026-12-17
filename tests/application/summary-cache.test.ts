// The shared summary cache (spec Decision 17, seam result-cache): keys carry no mail text and separate content, prompt version and model; an old or
// damaged entry is never served; pruning drops old entries by compare-and-delete, at most once a day, and records only a complete pass.
import { describe, expect, it } from "vitest";
import { SUMMARY_MAX_AGE_MS, SummaryCache, type ModelSignature } from "../../src/application";
import { FakeClock } from "../doubles/ports";
import { createInMemoryRecordStore } from "../doubles/record-store";

const COLLECTION = "test-summaries";
const MODEL: ModelSignature = { provider: "openai-compatible", model: "gen-1", endpoint: "https://gen.example.test/v1" };
const DAY = 24 * 60 * 60 * 1000;

function cache(options: { promptVersion?: string; maxAgeMs?: number } = {}) {
  const records = createInMemoryRecordStore();
  const clock = new FakeClock(Date.UTC(2026, 11, 1));
  return { records, clock, cache: new SummaryCache({ records, clock, collection: COLLECTION, promptVersion: options.promptVersion ?? "v1", ...(options.maxAgeMs === undefined ? {} : { maxAgeMs: options.maxAgeMs }) }) };
}

describe("SummaryCache keys", () => {
  it("are hashes of content, prompt version and model, with no mail text in them", async () => {
    const { cache: c } = cache();
    const key = await c.key("Subject: secret plans\n\nBody", MODEL);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toContain("secret");
    expect(await c.key("Subject: secret plans\n\nBody", MODEL)).toBe(key);
    expect(await c.key("Subject: other", MODEL)).not.toBe(key);
    expect(await c.key("Subject: secret plans\n\nBody", { ...MODEL, model: "gen-2" })).not.toBe(key);
    expect(await c.key("Subject: secret plans\n\nBody", { ...MODEL, endpoint: "https://other.example.test/v1" })).not.toBe(key);
    expect(await cache({ promptVersion: "v2" }).cache.key("Subject: secret plans\n\nBody", MODEL)).not.toBe(key);
  });
});

describe("SummaryCache entries", () => {
  it("serve what was stored, until the maximum age has passed", async () => {
    const { cache: c, clock } = cache({ maxAgeMs: DAY });
    const key = await c.key("mail", MODEL);
    expect(await c.get(key)).toBeUndefined();
    await c.put(key, "A short summary.", { truncated: false });
    expect(await c.get(key)).toEqual({ summary: "A short summary.", truncated: false });
    clock.time += DAY + 1;
    expect(await c.get(key)).toBeUndefined();
  });

  it("keep whether the summary was made from a message cut to fit the model", async () => {
    const { cache: c } = cache();
    const key = await c.key("a long mail", MODEL);
    await c.put(key, "Summary of the first part.", { truncated: true });
    expect(await c.get(key)).toEqual({ summary: "Summary of the first part.", truncated: true });
  });

  it("are not served when damaged", async () => {
    const { cache: c, records } = cache();
    await records.put(COLLECTION, "a", { summary: 3, at: 1 });
    await records.put(COLLECTION, "b", { summary: "x" });
    await records.put(COLLECTION, "c", "x");
    // Without the truncation flag nobody can tell whether it covers the whole message: not served (it is made again).
    await records.put(COLLECTION, "d", { summary: "x", at: Date.UTC(2026, 11, 1) });
    for (const key of ["a", "b", "c", "d"]) expect(await c.get(key)).toBeUndefined();
  });
});

describe("SummaryCache.prune", () => {
  it("drops old and damaged entries, keeps fresh ones, and runs at most once a day", async () => {
    const { cache: c, records, clock } = cache();
    await c.put("old", "o", { truncated: false });
    clock.time += SUMMARY_MAX_AGE_MS + 1;
    await c.put("fresh", "f", { truncated: false });
    await records.put(COLLECTION, "damaged", { summary: "d" });
    expect(await c.prune()).toBe(2);
    expect((await records.listKeys(COLLECTION)).sort()).toEqual(["fresh"]);
    await records.put(COLLECTION, "damaged-again", { summary: "d" });
    expect(await c.prune()).toBe(0);
    clock.time += DAY;
    expect(await c.prune()).toBe(1);
  });

  it("drops a damaged entry that is recent (a time but no summary or truncated flag), exactly the entries get() would not serve", async () => {
    const { cache: c, records, clock } = cache();
    await c.put("fresh", "f", { truncated: true });
    await records.put(COLLECTION, "no-flag", { summary: "d", at: clock.now() });
    await records.put(COLLECTION, "no-summary", { truncated: false, at: clock.now() });
    await records.put(COLLECTION, "not-a-record", "text");
    expect(await c.get("no-flag")).toBeUndefined();
    expect(await c.prune()).toBe(3);
    expect(await records.listKeys(COLLECTION)).toEqual(["fresh"]);
  });

  it("keeps an entry stored again while it was judged (compare-and-delete), and records nothing for an interrupted pass", async () => {
    const { cache: c, records, clock } = cache();
    await c.put("a", "old", { truncated: false });
    await c.put("b", "old", { truncated: false });
    clock.time += SUMMARY_MAX_AGE_MS + 1;
    const stop = new AbortController();
    const base = records.deleteIf.bind(records);
    let first = true;
    records.deleteIf = async (collection, key, keep) => {
      // The entry is stored again (fresh) right before it is judged, and the pass is then cancelled.
      if (first) {
        first = false;
        await c.put(key, "new", { truncated: false });
        stop.abort();
      }
      return base(collection, key, keep);
    };
    await expect(c.prune({ signal: stop.signal })).rejects.toThrow();
    expect(await c.get("a") ?? await c.get("b")).toEqual({ summary: "new", truncated: false });
    // Interrupted: the next start prunes again (no record of a completed pass).
    records.deleteIf = base;
    expect(await c.prune()).toBe(1);
  });

  it("a Clear all during the pass recreates no record of it: the signal fired after the last entry was judged", async () => {
    const { cache: c, records } = cache();
    await c.put("a", "fresh", { truncated: false });
    const clear = new AbortController();
    const base = records.deleteIf.bind(records);
    // The last entry's judgement is the pass's last await before it records itself: the Clear all begins and wipes every record there.
    records.deleteIf = async (collection, key, keep) => {
      const kept = await base(collection, key, keep);
      clear.abort(new Error("clearing"));
      await records.clear();
      return kept;
    };
    await expect(c.prune({ signal: clear.signal })).rejects.toThrow("clearing");
    expect(await records.listKeys(`${COLLECTION}-maintenance`)).toEqual([]);
  });
});
