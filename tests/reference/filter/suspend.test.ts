// The filter's cross-request state survives an event-page suspension. Thunderbird suspends an idle MV3 event page (about 30 s) even while the
// Space is open; the next request starts a NEW background over the same stored records. Here that is a second `localBackground` (and a second
// projection service) over the same record backing and the same clock, with no time passing: whatever the first one handed the page (a result
// id, a context-menu handoff id) must still be served by the second. Validity is the Clear all epoch (and, for the handoff, its lifetime), not
// the memory of one background instance.
import { describe, expect, it } from "vitest";
import { PromptExecutorImpl } from "../../../src/application";
import type { JsonValue, MailRef } from "../../../src/domain";
import { keywordModel } from "../../doubles/filter-model";
import { FakeClock } from "../../doubles/ports";
import { messageBox, projectionHarness, refsFor } from "../../doubles/projection";
import { LOCAL_DESTINATION, localBackground } from "./local-background";

const NOW = Date.UTC(2026, 11, 14, 12);
const destination = LOCAL_DESTINATION.signature as unknown as JsonValue;

/** Six messages in /Inbox; 1, 3 and 5 mention keyword "keyword-odd". `instance()` is one event-page lifetime over the shared records and clock. */
function suspendWorld() {
  const { mailbox, uids } = messageBox(6);
  for (const i of [1, 3, 5]) mailbox.add("acct", "/Inbox", { headerMessageId: `odd${i}@example.test`, date: NOW - i * 60_000, author: "Ann <ann@example.test>", subject: `Odd ${i}`, size: 50 + i, text: "keyword-odd" });
  const h = projectionHarness({ mailbox });
  (h.clock as FakeClock).time = NOW;
  const model = keywordModel("keyword-odd");
  const executor = new PromptExecutorImpl({ models: async () => model });
  const instance = () => localBackground({ mail: h.mail, selection: h.selection, projection: h.service(), executor, records: h.records, clock: h.clock, actions: h.actions });
  return { ...h, uids, model, instance };
}

const run = (b: ReturnType<ReturnType<typeof suspendWorld>["instance"]>, scope: Record<string, JsonValue>) => b.request("run", { condition: "mentions keyword-odd", scope, destination }) as Promise<Record<string, unknown>>;
const oddTagged = (w: ReturnType<typeof suspendWorld>) => w.mailbox.tagFolderMembers("tbas_result").length;

describe("a filter result survives an event-page suspension", () => {
  it("run on one background, Tag matches on the next: the result is tagged, not result_expired", async () => {
    const w = suspendWorld();
    const first = await run(w.instance(), { kind: "lastDays", days: 365 });
    expect(first).toMatchObject({ ok: true });
    expect(first.resultId).toEqual(expect.any(String));
    const asked = w.model.requests.length;
    const answer = await w.instance().request("project", { resultId: first.resultId as string });
    expect(answer).toMatchObject({ ok: true, outcome: { status: "projected", tagged: 3 } });
    expect(oddTagged(w)).toBe(3);
    // Tagging asks no model: a result does not depend on the model still being the same.
    expect(w.model.requests.length).toBe(asked);
  });

  it("does not expire by age: hours later, on yet another background, it is still taggable", async () => {
    const w = suspendWorld();
    const { resultId } = await run(w.instance(), { kind: "lastDays", days: 365 });
    w.clock.advanceMinutes(6 * 60);
    expect(await w.instance().request("project", { resultId: resultId as string })).toMatchObject({ ok: true, outcome: { status: "projected", tagged: 3 } });
    expect(oddTagged(w)).toBe(3);
  });

  it("keeps only the newest results across backgrounds: the oldest of five is result_expired, the newest four are not", async () => {
    const w = suspendWorld();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push((await run(w.instance(), { kind: "lastDays", days: 365 })).resultId as string);
      w.clock.advanceMinutes(1);
    }
    const later = w.instance();
    expect(await later.request("project", { resultId: ids[0]! })).toEqual({ ok: false, error: "result_expired" });
    for (const id of ids.slice(1)) expect(await later.request("project", { resultId: id })).toMatchObject({ ok: true, outcome: { status: "projected" } });
  });

  it("a result from before Clear all is result_expired on the next background, and nothing is tagged", async () => {
    const w = suspendWorld();
    const { resultId } = await run(w.instance(), { kind: "lastDays", days: 365 });
    await w.records.clear(); // what Clear all does to the records
    expect(await w.instance().request("project", { resultId: resultId as string })).toEqual({ ok: false, error: "result_expired" });
    expect(oddTagged(w)).toBe(0);
  });

  it("stores message references, never mail text", async () => {
    const w = suspendWorld();
    await run(w.instance(), { kind: "lastDays", days: 365 });
    const stored = JSON.stringify([...w.backing].map(([c, m]) => [c, [...m]]));
    expect(stored).not.toMatch(/keyword-odd|BODY-SENTINEL|Odd \d/);
  });
});

describe("a context-menu handoff survives an event-page suspension", () => {
  async function clicked(w: ReturnType<typeof suspendWorld>, refs: MailRef[]) {
    await w.instance().menuClick({ refs, folder: "Inbox" });
    return (await w.instance().request("status")) as { handoff: { id: string; count: number } | null };
  }

  it("clicked on one background: the next offers it, the one after runs over exactly it, and a completed run uses it up", async () => {
    const w = suspendWorld();
    const refs = await refsFor(w, w.uids.slice(0, 2));
    const status = await clicked(w, refs);
    expect(status.handoff).toMatchObject({ count: 2 });
    const answer = await run(w.instance(), { kind: "handoff", id: status.handoff!.id });
    expect(answer).toMatchObject({ ok: true, result: { status: "completed" } });
    expect(w.model.requests.length).toBe(2);
    expect(((await w.instance().request("status")) as { handoff: unknown }).handoff).toBeNull();
    expect(await run(w.instance(), { kind: "handoff", id: status.handoff!.id })).toEqual({ ok: false, error: "handoff_expired" });
  });

  it("a newer click on another background replaces it: the older id is selection_changed, nothing sent", async () => {
    const w = suspendWorld();
    const older = await clicked(w, await refsFor(w, [w.uids[0]!]));
    const newer = await clicked(w, await refsFor(w, w.uids.slice(1, 4)));
    expect(newer.handoff).toMatchObject({ count: 3 });
    expect(await run(w.instance(), { kind: "handoff", id: older.handoff!.id })).toEqual({ ok: false, error: "selection_changed" });
    expect(w.model.requests.length).toBe(0);
  });

  it("keeps its lifetime: older than ten minutes it is handoff_expired on the next background", async () => {
    const w = suspendWorld();
    const status = await clicked(w, await refsFor(w, [w.uids[0]!]));
    w.clock.advanceMinutes(11);
    expect(((await w.instance().request("status")) as { handoff: unknown }).handoff).toBeNull();
    expect(await run(w.instance(), { kind: "handoff", id: status.handoff!.id })).toEqual({ ok: false, error: "handoff_expired" });
    expect(w.model.requests.length).toBe(0);
  });

  it("does not outlive Clear all on the next background", async () => {
    const w = suspendWorld();
    const status = await clicked(w, await refsFor(w, [w.uids[0]!]));
    await w.records.clear();
    expect(await run(w.instance(), { kind: "handoff", id: status.handoff!.id })).toEqual({ ok: false, error: "handoff_expired" });
    expect(w.model.requests.length).toBe(0);
  });

  it("an empty click on another background withdraws it", async () => {
    const w = suspendWorld();
    await clicked(w, await refsFor(w, [w.uids[0]!]));
    const status = await clicked(w, []);
    expect(status.handoff).toBeNull();
  });
});
