// The inbox briefing over the default composition (AC-BRF-1..4): the scopes and the watermark, the budget and its counts, source references that
// name processed messages only, summaries in place of bodies above B_full, the summary cache, the destination binding, and read-only generation.
import { describe, expect, it } from "vitest";
import { SummaryCache, type GuardedActions, type ModuleRequestContext } from "../../../src/application";
import { FULL_BODY_LIMIT, STATE_COLLECTION, SUMMARY_COLLECTION, WATERMARK_KEY } from "../../../src/reference/briefing";
import { PLAN_LIFETIME_MS, briefingRequests } from "../../../src/reference/briefing/requests";
import { SUMMARIZE_CHUNK } from "../../../src/reference/briefing/briefing";
import { capturingLogger } from "../../doubles/projection";
import { createInMemoryRecordStore } from "../../doubles/record-store";
import { GEN_ORIGIN, DAY, NOW, ask, brief, briefingWorld, destination } from "./rig";

const subjectsOf = (plan: { messages: Array<{ subject: string }> }) => plan.messages.map((m) => m.subject);

describe("AC-BRF-1: the unread and recent scopes", () => {
  it("a read new message is only in recent, an unread old message only in unread", async () => {
    const w = briefingWorld();
    w.add({ subject: "read new", date: NOW - DAY / 2, read: true });
    w.add({ subject: "unread old", date: NOW - 40 * DAY, read: false });
    w.add({ subject: "unread new", date: NOW - DAY / 4, read: false });
    const c = w.startBackground();
    const unread = await ask(c, "plan", { scope: { kind: "unread" } });
    const recent = await ask(c, "plan", { scope: { kind: "recent", days: 2 } });
    expect(subjectsOf(unread.plan)).toEqual(["unread new", "unread old"]);
    expect(subjectsOf(recent.plan)).toEqual(["unread new", "read new"]);
    // The window is exact, not whole days: one hour more than the window is out.
    w.add({ subject: "just outside", date: NOW - 2 * DAY - 60 * 60 * 1000, read: true });
    expect(subjectsOf((await ask(c, "plan", { scope: { kind: "recent", days: 2 } })).plan)).toEqual(["unread new", "read new"]);
  });

  it("since last briefing: the watermark advances only on a completed briefing, never on a failed or a window briefing", async () => {
    let fail = false;
    const w = briefingWorld({ synthesis: () => (fail ? "garbage" : JSON.stringify({ developments: [{ title: "t", items: [{ text: "x", sources: [1] }] }] })) });
    w.add({ subject: "yesterday", date: NOW - DAY / 2 });
    const c = w.startBackground();
    expect((await ask(c, "status")).watermark).toBeNull();
    // Before the first briefing: the last day.
    const first = await brief(w, c, { kind: "since_last" });
    expect(first.plan.since).toBe(NOW - DAY);
    expect(first.answer).toMatchObject({ ok: true });
    expect((await ask(c, "status")).watermark).toBe(NOW);

    w.clock.time = NOW + DAY;
    w.add({ subject: "after the briefing", date: NOW + DAY / 2 });
    const second = await ask(c, "plan", { scope: { kind: "since_last" } });
    expect(second.plan.since).toBe(NOW);
    expect(subjectsOf(second.plan)).toEqual(["after the briefing"]);

    fail = true;
    expect((await brief(w, c, { kind: "since_last" })).answer).toEqual({ ok: false, error: "invalid_output" });
    expect((await ask(c, "status")).watermark).toBe(NOW);
    fail = false;
    expect((await brief(w, c, { kind: "recent", days: 3 })).answer).toMatchObject({ ok: true });
    expect((await ask(c, "status")).watermark).toBe(NOW);
    expect((await brief(w, c, { kind: "since_last" })).answer).toMatchObject({ ok: true });
    expect((await ask(c, "status")).watermark).toBe(NOW + DAY);
  });

  it("the watermark never moves back: an older briefing completing later keeps the newer watermark", async () => {
    const w = briefingWorld();
    w.add({ subject: "m", date: NOW - DAY / 2 });
    const c = w.startBackground();
    const early = await ask(c, "plan", { scope: { kind: "since_last" } });
    w.clock.time = NOW + 60_000;
    await brief(w, c, { kind: "since_last" });
    expect((await ask(c, "status")).watermark).toBe(NOW + 60_000);
    expect(await ask(c, "synthesize", { planId: early.plan.id, destination: destination(w) })).toMatchObject({ ok: true });
    expect(await ask(c, "accept", { planId: early.plan.id })).toEqual({ ok: true });
    expect((await ask(c, "status")).watermark).toBe(NOW + 60_000);
  });
});

describe("AC-BRF-2: the budget", () => {
  it("of 60 messages with B = 25 the 25 newest are processed, and processed + omitted + failed = 60 without a claim of full coverage", async () => {
    const w = briefingWorld();
    // Two of the 25 newest never get a valid summary: they fail; the 35 older ones are omitted.
    for (let i = 1; i <= 60; i++) w.add({ subject: `message ${i}${i === 50 || i === 41 ? " GARBAGE" : ""}`, date: NOW - (61 - i) * 60_000 });
    const c = w.startBackground();
    const { plan, steps, answer } = await brief(w, c, { kind: "unread" }, { budget: 25 });
    expect(plan.total).toBe(60);
    expect(plan.omitted).toBe(35);
    expect(subjectsOf(plan).map((s) => Number(/\d+/.exec(s)![0]))).toEqual(Array.from({ length: 25 }, (_, i) => 60 - i));
    expect(steps).toHaveLength(Math.ceil(25 / SUMMARIZE_CHUNK));
    expect(steps.every((s) => s.ok === true)).toBe(true);
    const { counts, fullCoverage } = answer.briefing;
    expect(counts).toEqual({ total: 60, processed: 23, omitted: 35, failed: 2 });
    expect(counts.processed + counts.omitted + counts.failed).toBe(60);
    expect(fullCoverage).toBe(false);
    // Only the 25 newest were sent at all.
    expect(w.model.summaries.some((s) => s.includes("message 35"))).toBe(false);
  });

  it("with messages omitted and none failed it still does not claim full coverage: processed + omitted = total", async () => {
    const w = briefingWorld();
    for (let i = 1; i <= 30; i++) w.add({ subject: `message ${i}`, date: NOW - i * 60_000 });
    const { answer } = await brief(w, w.startBackground(), { kind: "unread" }, { budget: 25 });
    const { counts, fullCoverage } = answer.briefing;
    expect(counts).toEqual({ total: 30, processed: 25, omitted: 5, failed: 0 });
    expect(counts.processed + counts.omitted).toBe(counts.total);
    expect(fullCoverage).toBe(false);
  });

  it("claims full coverage only when every message in scope was processed", async () => {
    const w = briefingWorld();
    for (let i = 1; i <= 3; i++) w.add({ subject: `m ${i}`, date: NOW - i * 60_000 });
    const { answer } = await brief(w, w.startBackground(), { kind: "unread" });
    expect(answer.briefing).toMatchObject({ counts: { total: 3, processed: 3, omitted: 0, failed: 0 }, fullCoverage: true });
  });
});

describe("AC-BRF-3: source references and the synthesis input", () => {
  it("every source reference names a processed message: numbers outside the entries, and a failed message's place, are dropped", async () => {
    const w = briefingWorld({ synthesis: () => JSON.stringify({ developments: [
      { title: "kept", items: [{ text: "a", sources: [1, 2, 2, 99, 0, -1] }, { text: "unsourced", sources: [99] }] },
      { title: "empty", items: [{ text: "b", sources: [42] }] },
    ] }) });
    for (let i = 1; i <= 12; i++) w.add({ subject: `m ${i}${i === 12 ? " GARBAGE" : ""}`, date: NOW - (13 - i) * 60_000 });
    const c = w.startBackground();
    const { answer } = await brief(w, c, { kind: "unread" });
    const { briefing } = answer;
    expect(briefing.counts).toMatchObject({ processed: 11, failed: 1 });
    expect(briefing.developments).toEqual([{ title: "kept", items: [{ text: "a", sources: [0, 1] }] }]);
    const processedSubjects = briefing.messages.map((m: { subject: string }) => m.subject);
    expect(processedSubjects).toHaveLength(11);
    expect(processedSubjects).not.toContain("m 12 GARBAGE");
    // Each source opens a message of the processed set: its ref resolves to that very message.
    for (const index of briefing.developments[0].items[0].sources) {
      const ref = briefing.messages[index].ref;
      expect(await c.context.resolver.resolve(ref)).toMatchObject({ status: "resolved" });
    }
  });

  it(`with more than B_full (${FULL_BODY_LIMIT}) messages in scope the synthesis reads cached summaries, not bodies`, async () => {
    const w = briefingWorld();
    for (let i = 1; i <= FULL_BODY_LIMIT + 1; i++) w.add({ subject: `m ${i}`, date: NOW - i * 60_000 });
    const { plan } = await brief(w, w.startBackground(), { kind: "unread" });
    expect(plan.mode).toBe("summaries");
    expect(w.model.syntheses).toHaveLength(1);
    const input = w.model.syntheses[0]!;
    expect(input).toContain("Summary: summary of m 1");
    expect(input).not.toContain("BODY-SENTINEL");
  });

  it(`with at most B_full messages in scope the synthesis reads the messages and no summary is asked for`, async () => {
    const w = briefingWorld();
    for (let i = 1; i <= FULL_BODY_LIMIT; i++) w.add({ subject: `m ${i}`, date: NOW - i * 60_000 });
    const { plan } = await brief(w, w.startBackground(), { kind: "unread" });
    expect(plan.mode).toBe("bodies");
    expect(w.model.summaries).toEqual([]);
    expect(w.model.syntheses[0]).toContain("BODY-SENTINEL");
  });

  // AC-HARD-7: identical messages in one chunk share one model call, and each gets its outcome.
  it("identical messages within one summary chunk make one model call, and every one of them is summarized", async () => {
    const w = briefingWorld();
    for (let i = 0; i < SUMMARIZE_CHUNK; i++) w.add({ subject: "same", date: NOW - 60_000 });
    const c = w.startBackground();
    const { plan } = await ask(c, "plan", { scope: { kind: "unread" } });
    expect(plan.messages).toHaveLength(SUMMARIZE_CHUNK);
    const answer = await ask(c, "summarize", { planId: plan.id, refs: plan.messages.map((m: { ref: unknown }) => m.ref), destination: destination(w) });
    expect(answer.outcomes).toEqual(Array.from({ length: SUMMARIZE_CHUNK }, () => "summarized"));
    expect(w.model.summaries).toHaveLength(1);
  });

  it("a summary is asked for once: the next briefing over the same messages takes them from the cache, keyed without mail text", async () => {
    const w = briefingWorld();
    for (let i = 1; i <= 12; i++) w.add({ subject: `m ${i}`, date: NOW - i * 60_000 });
    const c = w.startBackground();
    await brief(w, c, { kind: "unread" });
    expect(w.model.summaries).toHaveLength(12);
    const { steps } = await brief(w, c, { kind: "unread" });
    expect(w.model.summaries).toHaveLength(12);
    expect(steps.flatMap((s) => s.outcomes)).toEqual(Array.from({ length: 12 }, () => "cached"));
    expect(w.model.syntheses).toHaveLength(2);
    // The cache keys are hashes; the values are model summaries (never the message text).
    const backgroundRecords = c.records;
    const keys = await backgroundRecords.listKeys(SUMMARY_COLLECTION);
    expect(keys).toHaveLength(12);
    for (const key of keys) {
      expect(key).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(await backgroundRecords.get(SUMMARY_COLLECTION, key))).not.toContain("BODY-SENTINEL");
    }
  });
});

describe("the destination the page showed", () => {
  it("another configured model means changed, and nothing is sent", async () => {
    const w = briefingWorld();
    for (let i = 1; i <= 12; i++) w.add({ subject: `m ${i}`, date: NOW - i * 60_000 });
    const c = w.startBackground();
    const { plan } = await ask(c, "plan", { scope: { kind: "unread" } });
    const shown = destination(w);
    w.configure({ ...w.defaultGenerative, model: "gen-2" });
    const refs = plan.messages.map((m: { ref: unknown }) => m.ref);
    expect(await ask(c, "summarize", { planId: plan.id, refs: refs.slice(0, SUMMARIZE_CHUNK), destination: shown })).toEqual({ ok: false, error: "changed" });
    expect(await ask(c, "synthesize", { planId: plan.id, destination: shown })).toEqual({ ok: false, error: "changed" });
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
  });

  // AC-HARD-1: compared again at the send, not only when the request starts. The change lands after the request's start check, while it reads the mail.
  it.each(["summarize", "synthesize"])("a model saved after %s started and before its send is refused as changed, and nothing is sent", async (type) => {
    const w = briefingWorld();
    for (let i = 1; i <= 3; i++) w.add({ subject: `m ${i}`, date: NOW - i * 60_000 });
    const c = w.startBackground();
    const { plan } = await ask(c, "plan", { scope: { kind: "unread" } });
    const shown = destination(w);
    const getFull = w.mailbox.messages.getFull;
    w.mailbox.messages.getFull = async (id) => {
      w.configure({ ...w.defaultGenerative, model: "gen-2" });
      return getFull(id);
    };
    const refs = plan.messages.map((m: { ref: unknown }) => m.ref);
    expect(await ask(c, type, { planId: plan.id, ...(type === "summarize" ? { refs } : {}), destination: shown })).toEqual({ ok: false, error: "changed" });
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
  });

  it("an endpoint whose host permission was removed is refused before anything is sent", async () => {
    const w = briefingWorld();
    w.add({ subject: "m", date: NOW - 60_000 });
    const c = w.startBackground();
    const { plan } = await ask(c, "plan", { scope: { kind: "unread" } });
    w.origins.granted.clear();
    expect(await ask(c, "synthesize", { planId: plan.id, destination: destination(w) })).toEqual({ ok: false, error: "endpoint_permission_denied" });
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
  });

  it("malformed requests are invalid_request: scope, budget, refs (too many, repeated, malformed) and destination", async () => {
    const w = briefingWorld();
    w.add({ subject: "m", date: NOW - 60_000 });
    const c = w.startBackground();
    const { plan } = await ask(c, "plan", { scope: { kind: "unread" } });
    const ref = plan.messages[0].ref;
    for (const payload of [{ scope: { kind: "recent", days: 0 } }, { scope: { kind: "recent", days: 91 } }, { scope: { kind: "all" } }, { scope: { kind: "unread" }, budget: 51 }, { scope: { kind: "unread" }, budget: 0 }]) expect(await ask(c, "plan", payload)).toEqual({ ok: false, error: "invalid_request" });
    for (const refs of [Array.from({ length: SUMMARIZE_CHUNK + 1 }, () => ref), [ref, ref], [{ ...ref, folderPath: "Inbox" }], "x"]) expect(await ask(c, "summarize", { planId: plan.id, refs, destination: destination(w) })).toEqual({ ok: false, error: "invalid_request" });
    expect(await ask(c, "summarize", { planId: plan.id, refs: [ref], destination: { provider: "x", model: "m", endpoint: null } })).toEqual({ ok: false, error: "invalid_request" });
    // A ref the plan did not hand out is not the plan's to summarize.
    expect(await ask(c, "summarize", { planId: plan.id, refs: [{ ...ref, fingerprint: "other" }], destination: destination(w) })).toEqual({ ok: false, error: "invalid_request" });
    expect(await ask(c, "synthesize", { destination: destination(w) })).toEqual({ ok: false, error: "invalid_request" });
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
  });
});

describe("AC-BRF-4: generating a briefing is read-only", () => {
  it("a whole briefing makes no mailbox write, no open, no tag, no confirmation, and leaves every unread message unread", async () => {
    const w = briefingWorld();
    for (let i = 1; i <= 12; i++) w.add({ subject: `m ${i}`, date: NOW - i * 60_000, read: i % 2 === 0 });
    const unread = async () => (await Promise.all(w.mailbox.uids().map(async (u) => ((await w.mailbox.messages.get(w.mailbox.numericId(u))).read === true ? [] : [u])))).flat();
    const unreadBefore = await unread();
    const c = w.startBackground();
    const { answer } = await brief(w, c, { kind: "recent", days: 1 });
    expect(answer).toMatchObject({ ok: true });
    expect(w.mailbox.calls.update).toEqual([]);
    expect(w.mailbox.calls.move).toEqual([]);
    expect(w.mailbox.calls.create).toEqual([]);
    expect(w.mailbox.calls.open).toEqual([]);
    expect(w.mailbox.calls.tagCreate).toEqual([]);
    expect(await unread()).toEqual(unreadBefore);
  });
});

describe("owned data", () => {
  it("the watermark and the summaries are the briefing's own records, and Clear all local data removes both", async () => {
    const w = briefingWorld();
    w.add({ subject: "m", date: NOW - 60_000 });
    const c = w.startBackground();
    await brief(w, c, { kind: "since_last" });
    expect(await c.records.get(STATE_COLLECTION, WATERMARK_KEY)).toEqual({ at: NOW });
    expect(await c.records.listKeys(SUMMARY_COLLECTION)).toEqual([]);
    for (let i = 1; i <= 11; i++) w.add({ subject: `more ${i}`, date: NOW - 60_000 });
    await brief(w, c, { kind: "unread" });
    expect((await c.records.listKeys(SUMMARY_COLLECTION)).length).toBeGreaterThan(0);
    expect(await w.startPage().link.clearAll({ confirmed: true, force: true })).toMatchObject({ status: "cleared" });
    expect(await c.records.get(STATE_COLLECTION, WATERMARK_KEY)).toBeUndefined();
    expect(await c.records.listKeys(SUMMARY_COLLECTION)).toEqual([]);
  });
});

describe("AC-BRF-4: zero GuardedActions calls", () => {
  it("plan, summarize and synthesize never touch the request's actions: they only hand them to the prompt executor as its authority", async () => {
    const w = briefingWorld();
    for (let i = 1; i <= 12; i++) w.add({ subject: `m ${i}`, date: NOW - i * 60_000 });
    const c = w.startBackground();
    const touched: string[] = [];
    const actions = new Proxy({}, { get: (_target, property) => (touched.push(String(property)), undefined), has: (_target, property) => (touched.push(String(property)), false) }) as unknown as GuardedActions;
    const handed: unknown[] = [];
    const prompts = {
      run: (request: { items: readonly unknown[]; actions: unknown }) => (handed.push(request.actions), { result: Promise.resolve({ results: request.items.map((_, index) => ({ index, status: "ok", value: { summary: `s${index}` }, truncated: false })) }) }),
      runOne: async (request: { actions: unknown }) => (handed.push(request.actions), { status: "ok", value: { developments: [{ title: "t", items: [{ text: "x", sources: [1, 2] }] }] } }),
    } as never;
    const records = createInMemoryRecordStore();
    const handler = briefingRequests({ mail: c.context.mail, records, clock: w.clock, logger: capturingLogger().logger, prompts, background: { modelDestination: async () => ({ signature: destination(w) as never, text: "gen-1", permitted: true }) },
      summaries: new SummaryCache({ records, clock: w.clock, collection: SUMMARY_COLLECTION, promptVersion: "test" }) });
    const context = { actions, signal: new AbortController().signal, grants: { grant: async () => Promise.reject(new Error("no grant")) } } as unknown as ModuleRequestContext;
    const planned = (await handler.handle({ type: "plan", scope: { kind: "since_last" } }, context)) as any;
    const refs = planned.plan.messages.map((m: { ref: unknown }) => m.ref);
    for (let i = 0; i < refs.length; i += SUMMARIZE_CHUNK) expect(await handler.handle({ type: "summarize", planId: planned.plan.id, refs: refs.slice(i, i + SUMMARIZE_CHUNK), destination: destination(w) as never }, context)).toMatchObject({ ok: true });
    expect(await handler.handle({ type: "synthesize", planId: planned.plan.id, destination: destination(w) as never }, context)).toMatchObject({ ok: true, briefing: { counts: { processed: 12 } } });
    expect(touched).toEqual([]);
    expect(handed.length).toBeGreaterThan(0);
    expect(handed.every((a) => a === actions)).toBe(true);
  });
});

describe("planned messages are sent only while they are still where the plan found them (family C)", () => {
  it("a planned message moved to a non-inbox folder before summarize is not summarized and counts as failed", async () => {
    const w = briefingWorld();
    const uids = Array.from({ length: 12 }, (_, i) => w.add({ subject: `m ${i + 1}`, date: NOW - (i + 1) * 60_000 }));
    const c = w.startBackground();
    const { plan } = await ask(c, "plan", { scope: { kind: "unread" } });
    expect(plan.mode).toBe("summaries");
    w.mailbox.moveUid(uids[0]!, "acct", "/Archive");
    const refs = plan.messages.map((m: { ref: unknown }) => m.ref);
    const first = await ask(c, "summarize", { planId: plan.id, refs: refs.slice(0, SUMMARIZE_CHUNK), destination: destination(w) });
    expect(first.outcomes).toEqual(["failed", ...Array.from({ length: SUMMARIZE_CHUNK - 1 }, () => "summarized")]);
    expect(w.model.summaries.some((s) => s.includes("Subject: m 1\n"))).toBe(false);
    for (let i = SUMMARIZE_CHUNK; i < refs.length; i += SUMMARIZE_CHUNK) await ask(c, "summarize", { planId: plan.id, refs: refs.slice(i, i + SUMMARIZE_CHUNK), destination: destination(w) });
    const answer = await ask(c, "synthesize", { planId: plan.id, destination: destination(w) });
    expect(answer.briefing.counts).toEqual({ total: 12, processed: 11, omitted: 0, failed: 1 });
    expect(w.model.syntheses[0]).not.toContain("Subject: m 1\n");
  });

  it("a planned message moved to a non-inbox folder before synthesize is not sent and counts as failed", async () => {
    const w = briefingWorld();
    const uids = Array.from({ length: 3 }, (_, i) => w.add({ subject: `m ${i + 1}`, date: NOW - (i + 1) * 60_000 }));
    const c = w.startBackground();
    const { plan } = await ask(c, "plan", { scope: { kind: "unread" } });
    expect(plan.mode).toBe("bodies");
    w.mailbox.moveUid(uids[1]!, "acct", "/Archive");
    const answer = await ask(c, "synthesize", { planId: plan.id, destination: destination(w) });
    expect(answer.briefing.counts).toEqual({ total: 3, processed: 2, omitted: 0, failed: 1 });
    expect(answer.briefing.messages.map((m: { subject: string }) => m.subject)).toEqual(["m 1", "m 3"]);
    expect(w.model.syntheses[0]).not.toContain("m 2");
  });
});

describe("the plan is the background's: coverage never comes from the page", () => {
  it("an unknown plan id is refused as plan_expired, and a total or asOf the page sends is ignored", async () => {
    const w = briefingWorld();
    for (let i = 1; i <= 3; i++) w.add({ subject: `m ${i}`, date: NOW - i * 60_000 });
    const c = w.startBackground();
    const { plan } = await ask(c, "plan", { scope: { kind: "since_last" } });
    expect(await ask(c, "synthesize", { planId: "made-up", destination: destination(w) })).toEqual({ ok: false, error: "plan_expired" });
    expect(await ask(c, "summarize", { planId: "made-up", refs: [plan.messages[0].ref], destination: destination(w) })).toEqual({ ok: false, error: "plan_expired" });
    const answer = await ask(c, "synthesize", { planId: plan.id, total: 3_000, asOf: NOW + 365 * DAY, destination: destination(w) });
    expect(answer.briefing.counts).toEqual({ total: 3, processed: 3, omitted: 0, failed: 0 });
    expect(await ask(c, "accept", { planId: plan.id, asOf: NOW + 365 * DAY })).toEqual({ ok: true });
    expect((await ask(c, "status")).watermark).toBe(NOW);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(1);
  });

  it("a plan expires: after its lifetime it is refused", async () => {
    const w = briefingWorld();
    w.add({ subject: "m", date: NOW - 60_000 });
    const c = w.startBackground();
    const { plan } = await ask(c, "plan", { scope: { kind: "unread" } });
    w.clock.time = NOW + PLAN_LIFETIME_MS + 1;
    expect(await ask(c, "synthesize", { planId: plan.id, destination: destination(w) })).toEqual({ ok: false, error: "plan_expired" });
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
  });
});
