// What a plan is bound to (AC-BRF-1, AC-BRF-2): the watermark moves only for a briefing the page accepted, copies the background cannot tell apart
// are failed rather than breaking the map step, the window is measured against the plan's own `asOf`, and a plan does not outlive Clear all.
import { describe, expect, it } from "vitest";
import { SUMMARIZE_CHUNK } from "../../../src/reference/briefing/briefing";
import { PLAN_LIFETIME_MS } from "../../../src/reference/briefing/requests";
import { GEN_ORIGIN, DAY, NOW, ask, brief, briefingWorld, destination } from "./rig";

describe("the watermark moves only for an accepted briefing", () => {
  it("synthesize alone leaves it; accept of the synthesized plan moves it to the plan's asOf, once; accept before the synthesis is refused", async () => {
    const w = briefingWorld();
    w.add({ subject: "m", date: NOW - DAY / 2 });
    const c = w.startBackground();
    const { plan } = await ask(c, "plan", { scope: { kind: "since_last" } });
    expect(await ask(c, "accept", { planId: plan.id })).toEqual({ ok: false, error: "invalid_request" });
    w.clock.time = NOW + 60_000;
    expect(await ask(c, "synthesize", { planId: plan.id, destination: destination(w) })).toMatchObject({ ok: true });
    // A synthesis the page discarded (Cancel, unmount) is never accepted: the watermark stays.
    expect((await ask(c, "status")).watermark).toBeNull();
    expect(await ask(c, "accept", { planId: plan.id })).toEqual({ ok: true });
    expect((await ask(c, "status")).watermark).toBe(NOW);
    // Consumed: the plan is gone.
    expect(await ask(c, "accept", { planId: plan.id })).toEqual({ ok: false, error: "plan_expired" });
    expect(await ask(c, "accept", {})).toEqual({ ok: false, error: "invalid_request" });
  });

  it("a synthesis that failed cannot be accepted", async () => {
    const w = briefingWorld({ synthesis: () => "garbage" });
    w.add({ subject: "m", date: NOW - DAY / 2 });
    const c = w.startBackground();
    const { plan, answer } = await brief(w, c, { kind: "since_last" });
    expect(answer).toEqual({ ok: false, error: "invalid_output" });
    expect(await ask(c, "accept", { planId: plan.id })).toEqual({ ok: false, error: "invalid_request" });
    expect((await ask(c, "status")).watermark).toBeNull();
  });

  it("accept of a window briefing changes nothing", async () => {
    const w = briefingWorld();
    w.add({ subject: "m", date: NOW - DAY / 2 });
    const c = w.startBackground();
    const { plan, answer } = await brief(w, c, { kind: "recent", days: 2 }, { accept: false });
    expect(answer).toMatchObject({ ok: true });
    expect(await ask(c, "accept", { planId: plan.id })).toEqual({ ok: true });
    expect((await ask(c, "status")).watermark).toBeNull();
  });
});

describe("copies the background cannot tell apart (same folder, same identity)", () => {
  it("are failed, not sent: every planned chunk is accepted, the other messages are briefed and the counts add up", async () => {
    const w = briefingWorld();
    const twin = { subject: "twin", date: NOW - 60_000, headerMessageId: "twin@x.test", author: "T <t@x.test>", size: 500, text: "same body" };
    w.mailbox.add("acct", "/Inbox", { ...twin, read: false });
    w.mailbox.add("acct", "/Inbox", { ...twin, read: false });
    for (let i = 1; i <= 11; i++) w.add({ subject: `m ${i}`, date: NOW - (i + 1) * 60_000 });
    const c = w.startBackground();
    const { plan, steps, answer } = await brief(w, c, { kind: "unread" });
    expect(plan).toMatchObject({ total: 13, omitted: 0, mode: "summaries" });
    expect(plan.messages.map((m: { subject: string }) => m.subject)).not.toContain("twin");
    expect(steps.every((s) => s.ok === true)).toBe(true);
    expect(answer.briefing.counts).toEqual({ total: 13, processed: 11, omitted: 0, failed: 2 });
    expect(answer.briefing.fullCoverage).toBe(false);
    expect([...w.model.summaries, ...w.model.syntheses].some((s) => s.includes("same body") || s.includes("Subject: twin"))).toBe(false);
  });
});

describe("the window is measured against the plan's asOf", () => {
  it("a clock that advances during the folder scan neither drops the window's oldest message nor admits one dated after asOf", async () => {
    const w = briefingWorld();
    w.add({ subject: "oldest in the window", date: NOW - 2 * DAY + 30 * 60_000 });
    w.add({ subject: "arrived during the scan", date: NOW + 60 * 60_000 });
    let advanced = false;
    const messages = new Proxy(w.mailbox.messages, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver) as (...a: unknown[]) => Promise<unknown>;
        if (key !== "list") return value;
        return (...args: unknown[]) => {
          // The scan takes two hours.
          if (!advanced) (advanced = true), (w.clock.time += 2 * 60 * 60_000);
          return value.apply(target, args);
        };
      },
    });
    const mailApi = new Proxy(w.mailbox, { get: (t, k, r) => (k === "messages" ? messages : Reflect.get(t, k, r)) }) as never;
    const c = w.startBackground({ mailApi });
    const { plan } = await ask(c, "plan", { scope: { kind: "recent", days: 2 } });
    expect(advanced).toBe(true);
    expect(plan.asOf).toBe(NOW);
    expect(plan.messages.map((m: { subject: string }) => m.subject)).toEqual(["oldest in the window"]);
  });
});

describe("a plan does not outlive Clear all local data", () => {
  it("planned, cleared, the same model configured again: the old plan id is plan_expired and nothing is sent", async () => {
    const w = briefingWorld();
    w.add({ subject: "m", date: NOW - 60_000 });
    const c = w.startBackground();
    const { plan } = await ask(c, "plan", { scope: { kind: "unread" } });
    expect(await w.startPage().link.clearAll({ confirmed: true, force: true })).toMatchObject({ status: "cleared" });
    w.configure(w.defaultGenerative);
    w.origins.granted.add(`${GEN_ORIGIN}/*`);
    expect((await ask(c, "status")).destination).not.toBeNull();
    expect(await ask(c, "synthesize", { planId: plan.id, destination: destination(w) })).toEqual({ ok: false, error: "plan_expired" });
    expect(await ask(c, "accept", { planId: plan.id })).toEqual({ ok: false, error: "plan_expired" });
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
  });

  // AC-HARD-5: a stale plan id invalidates only the plans of its own obsolete epoch, never one made after the clear.
  it("a plan made after the clear stays valid when a plan from before it is named", async () => {
    const w = briefingWorld();
    w.add({ subject: "m", date: NOW - 60_000 });
    const c = w.startBackground();
    const { plan: old } = await ask(c, "plan", { scope: { kind: "unread" } });
    expect(await w.startPage().link.clearAll({ confirmed: true, force: true })).toMatchObject({ status: "cleared" });
    w.configure(w.defaultGenerative);
    w.origins.granted.add(`${GEN_ORIGIN}/*`);
    const { plan: fresh } = await ask(c, "plan", { scope: { kind: "unread" } });
    expect(await ask(c, "synthesize", { planId: old.id, destination: destination(w) })).toEqual({ ok: false, error: "plan_expired" });
    expect(await ask(c, "synthesize", { planId: fresh.id, destination: destination(w) })).toMatchObject({ ok: true });
  });
});

// Thunderbird suspends an idle event page (about 30 s) even while the Space is open: the next request starts a new background over the same
// stored records. A plan handed to the page by one background must be served by the next, as long as it lives (its lifetime, the Clear all epoch).
describe("a plan survives an event-page suspension", () => {
  it("planned on one background; summarized, synthesized and accepted on later ones: the briefing completes and the watermark moves", async () => {
    const w = briefingWorld();
    for (let i = 1; i <= 12; i++) w.add({ subject: `m ${i}`, date: NOW - DAY / 2 - i * 60_000 });
    const { plan } = await ask(w.startBackground(), "plan", { scope: { kind: "since_last" } });
    expect(plan).toMatchObject({ mode: "summaries" });
    const refs = plan.messages.map((m: { ref: unknown }) => m.ref);
    expect(await ask(w.startBackground(), "summarize", { planId: plan.id, refs: refs.slice(0, SUMMARIZE_CHUNK), destination: destination(w) })).toMatchObject({ ok: true });
    // A ref the plan did not hand out is still refused by the next background.
    expect(await ask(w.startBackground(), "summarize", { planId: plan.id, refs: [{ ...refs[0], fingerprint: "other" }], destination: destination(w) })).toEqual({ ok: false, error: "invalid_request" });
    expect(await ask(w.startBackground(), "accept", { planId: plan.id })).toEqual({ ok: false, error: "invalid_request" });
    expect(await ask(w.startBackground(), "synthesize", { planId: plan.id, destination: destination(w) })).toMatchObject({ ok: true });
    expect(await ask(w.startBackground(), "accept", { planId: plan.id })).toEqual({ ok: true });
    expect((await ask(w.startBackground(), "status")).watermark).toBe(NOW);
    expect(await ask(w.startBackground(), "accept", { planId: plan.id })).toEqual({ ok: false, error: "plan_expired" });
  });

  it("keeps the newest eight plans across backgrounds: the oldest of nine is plan_expired, the second oldest is not", async () => {
    const w = briefingWorld();
    w.add({ subject: "m", date: NOW - 60_000 });
    const ids: string[] = [];
    for (let i = 0; i < 9; i++) {
      ids.push((await ask(w.startBackground(), "plan", { scope: { kind: "unread" } })).plan.id);
      w.clock.time += 1_000;
    }
    expect(await ask(w.startBackground(), "synthesize", { planId: ids[0], destination: destination(w) })).toEqual({ ok: false, error: "plan_expired" });
    expect(await ask(w.startBackground(), "synthesize", { planId: ids[1], destination: destination(w) })).toMatchObject({ ok: true });
  });

  it("keeps its lifetime and the Clear all binding on the next background", async () => {
    const w = briefingWorld();
    w.add({ subject: "m", date: NOW - 60_000 });
    const { plan: cleared } = await ask(w.startBackground(), "plan", { scope: { kind: "unread" } });
    expect(await w.startPage().link.clearAll({ confirmed: true, force: true })).toMatchObject({ status: "cleared" });
    w.configure(w.defaultGenerative);
    w.origins.granted.add(`${GEN_ORIGIN}/*`);
    expect(await ask(w.startBackground(), "synthesize", { planId: cleared.id, destination: destination(w) })).toEqual({ ok: false, error: "plan_expired" });
    const { plan: fresh } = await ask(w.startBackground(), "plan", { scope: { kind: "unread" } });
    w.clock.time = NOW + PLAN_LIFETIME_MS + 1;
    expect(await ask(w.startBackground(), "synthesize", { planId: fresh.id, destination: destination(w) })).toEqual({ ok: false, error: "plan_expired" });
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
  });
});
