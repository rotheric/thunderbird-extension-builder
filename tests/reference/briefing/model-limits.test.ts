// The briefing within the model's limits: a synthesis whose input was cut to the model's context is never a full briefing and is not accepted
// (AC-BRF-2), and one summarize request runs all of its messages at once, so each fits the 30 s request deadline on its own.
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONCURRENCY, PromptExecutorImpl, SummaryCache, type ModuleRequestContext } from "../../../src/application";
import type { MailMessage, MailRef } from "../../../src/domain";
import { FULL_BODY_LIMIT, SUMMARIZE_CHUNK, SUMMARY_COLLECTION, summarizeMessages } from "../../../src/reference/briefing/briefing";
import { briefingRequests } from "../../../src/reference/briefing/requests";
import { capturingLogger } from "../../doubles/projection";
import { createInMemoryRecordStore } from "../../doubles/record-store";
import { DAY, NOW, ask, brief, briefingWorld, destination } from "./rig";

const developments = { developments: [{ title: "t", items: [{ text: "x", sources: [1] }] }] };

describe("a synthesis whose input was cut to fit the model", () => {
  it("is answered with truncated and no full-coverage claim, and cannot be accepted (the watermark stays)", async () => {
    const w = briefingWorld();
    w.add({ subject: "m", date: NOW - DAY / 2 });
    const c = w.startBackground();
    const records = createInMemoryRecordStore();
    const prompts = { run: () => { throw new Error("no summaries in bodies mode"); }, runOne: async () => ({ status: "ok", value: developments, truncated: true }) } as never;
    const handler = briefingRequests({ mail: c.context.mail, records, clock: w.clock, logger: capturingLogger().logger, prompts, background: { modelDestination: async () => ({ signature: destination(w) as never, text: "gen-1", permitted: true }) },
      summaries: new SummaryCache({ records, clock: w.clock, collection: SUMMARY_COLLECTION, promptVersion: "test" }) });
    const context = { actions: {}, signal: new AbortController().signal, grants: {} } as unknown as ModuleRequestContext;
    const planned = (await handler.handle({ type: "plan", scope: { kind: "since_last" } }, context)) as any;
    const answer = (await handler.handle({ type: "synthesize", planId: planned.plan.id, destination: destination(w) as never }, context)) as any;
    expect(answer).toMatchObject({ ok: true, briefing: { truncated: true, fullCoverage: false, counts: { total: 1, processed: 1, omitted: 0, failed: 0 } } });
    expect(await handler.handle({ type: "accept", planId: planned.plan.id }, context)).toEqual({ ok: false, error: "invalid_request" });
    expect(await records.get("briefing-state", "watermark")).toBeUndefined();
  });

  it("over the real client: four long messages and a small context budget are cut, and the briefing says so", async () => {
    const w = briefingWorld({ synthesis: () => JSON.stringify(developments) });
    w.configure({ ...w.defaultGenerative, contextBudget: 2_500 });
    for (let i = 1; i <= 4; i++) w.add({ subject: `long ${i}`, date: NOW - i * 60_000, text: `${"a long paragraph of mail text ".repeat(120)} END-${i}` });
    const c = w.startBackground();
    const { plan, answer } = await brief(w, c, { kind: "since_last" }, { accept: false });
    expect(answer).toMatchObject({ ok: true, briefing: { truncated: true, fullCoverage: false } });
    expect(await ask(c, "accept", { planId: plan.id })).toEqual({ ok: false, error: "invalid_request" });
    expect((await ask(c, "status")).watermark).toBeNull();
  });
});

describe("a summary made from a message cut to fit the model", () => {
  it("makes the briefing truncated: no full-coverage claim, no accept, and the next briefing over the cached summary says so again", async () => {
    const w = briefingWorld();
    // Room for the synthesis over eleven summaries, not for the one very long message.
    w.configure({ ...w.defaultGenerative, contextBudget: 2_000, capabilities: { maxOutputTokens: 500 } });
    w.add({ subject: "very long", date: NOW - 60_000, text: `${"a long paragraph of mail text ".repeat(600)} END` });
    for (let i = 1; i <= FULL_BODY_LIMIT; i++) w.add({ subject: `short ${i}`, date: NOW - (i + 1) * 60_000 });
    const c = w.startBackground();
    const first = await brief(w, c, { kind: "since_last" }, { accept: false });
    expect(first.plan.mode).toBe("summaries");
    expect(first.answer).toMatchObject({ ok: true, briefing: { truncated: true, fullCoverage: false, counts: { processed: FULL_BODY_LIMIT + 1, omitted: 0, failed: 0 } } });
    expect(await ask(c, "accept", { planId: first.plan.id })).toEqual({ ok: false, error: "invalid_request" });
    expect((await ask(c, "status")).watermark).toBeNull();
    const asked = w.model.summaries.length;
    const second = await brief(w, c, { kind: "since_last" }, { accept: false });
    // Every summary came from the cache, the cut one with its flag.
    expect(w.model.summaries).toHaveLength(asked);
    expect(second.answer).toMatchObject({ ok: true, briefing: { truncated: true, fullCoverage: false } });
    expect(await ask(c, "accept", { planId: second.plan.id })).toEqual({ ok: false, error: "invalid_request" });
  });
});

describe("a message whose body the briefing cuts before sending it (6,000 characters)", () => {
  const LONG = `${"x".repeat(6_500)} THE-END`;

  it("in summaries mode: its summary is cached as truncated, and the briefing claims no full coverage and cannot be accepted", async () => {
    const w = briefingWorld();
    w.add({ subject: "long", date: NOW - 60_000, text: LONG });
    for (let i = 1; i <= FULL_BODY_LIMIT; i++) w.add({ subject: `short ${i}`, date: NOW - (i + 1) * 60_000 });
    const c = w.startBackground();
    const { plan, answer } = await brief(w, c, { kind: "since_last" }, { accept: false });
    expect(plan.mode).toBe("summaries");
    expect(w.model.summaries.some((s) => s.includes("THE-END"))).toBe(false);
    const stored = await Promise.all((await c.records.listKeys(SUMMARY_COLLECTION)).map((k) => c.records.get(SUMMARY_COLLECTION, k)));
    expect(stored.filter((v: any) => v.truncated === true).map((v: any) => v.summary)).toEqual(["summary of long"]);
    expect(answer).toMatchObject({ ok: true, briefing: { truncated: true, fullCoverage: false, counts: { processed: FULL_BODY_LIMIT + 1, omitted: 0, failed: 0 } } });
    expect(await ask(c, "accept", { planId: plan.id })).toEqual({ ok: false, error: "invalid_request" });
    expect((await ask(c, "status")).watermark).toBeNull();
  });

  it("in bodies mode: the briefing over the cut message claims no full coverage and cannot be accepted", async () => {
    const w = briefingWorld({ synthesis: () => JSON.stringify(developments) });
    w.add({ subject: "long", date: NOW - 60_000, text: LONG });
    const c = w.startBackground();
    const { plan, answer } = await brief(w, c, { kind: "since_last" }, { accept: false });
    expect(plan.mode).toBe("bodies");
    expect(answer).toMatchObject({ ok: true, briefing: { truncated: true, fullCoverage: false } });
    expect(await ask(c, "accept", { planId: plan.id })).toEqual({ ok: false, error: "invalid_request" });
    expect((await ask(c, "status")).watermark).toBeNull();
  });
});

describe("a plan synthesized again", () => {
  it("is accepted only for its latest synthesis: clean, then truncated, means accept is refused", async () => {
    const w = briefingWorld();
    w.add({ subject: "m", date: NOW - DAY / 2 });
    const c = w.startBackground();
    const records = createInMemoryRecordStore();
    let truncated = false;
    const prompts = { run: () => { throw new Error("no summaries in bodies mode"); }, runOne: async () => ({ status: "ok", value: developments, truncated }) } as never;
    const handler = briefingRequests({ mail: c.context.mail, records, clock: w.clock, logger: capturingLogger().logger, prompts, background: { modelDestination: async () => ({ signature: destination(w) as never, text: "gen-1", permitted: true }) },
      summaries: new SummaryCache({ records, clock: w.clock, collection: SUMMARY_COLLECTION, promptVersion: "test" }) });
    const context = { actions: {}, signal: new AbortController().signal, grants: {} } as unknown as ModuleRequestContext;
    const planned = (await handler.handle({ type: "plan", scope: { kind: "since_last" } }, context)) as any;
    expect(await handler.handle({ type: "synthesize", planId: planned.plan.id, destination: destination(w) as never }, context)).toMatchObject({ ok: true, briefing: { truncated: false } });
    truncated = true;
    expect(await handler.handle({ type: "synthesize", planId: planned.plan.id, destination: destination(w) as never }, context)).toMatchObject({ ok: true, briefing: { truncated: true } });
    expect(await handler.handle({ type: "accept", planId: planned.plan.id }, context)).toEqual({ ok: false, error: "invalid_request" });
    expect(await records.get("briefing-state", "watermark")).toBeUndefined();
  });
});

describe("one summarize request fits the request deadline", () => {
  afterEach(() => vi.useRealTimers());

  it("a chunk is never larger than the executor runs at once", () => {
    expect(SUMMARIZE_CHUNK).toBeLessThanOrEqual(DEFAULT_CONCURRENCY);
  });

  /** Summarizes `delays.length` messages whose model call takes `delays[i]` ms, under a 30 s request deadline, on a fake clock. */
  async function summarize(delays: number[]) {
    // Only the timers are fake: the content hashing (WebCrypto) settles on its own, before the clock moves.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let started = 0;
    const ref = (i: number): MailRef => ({ accountId: "a", folderPath: "/Inbox", fingerprint: `f${i}`, lastNumericId: i, messageId: `m${i}@x` });
    const message = (r: MailRef): MailMessage => ({ ref: r, subject: `s${r.lastNumericId}`, from: "f", date: "d", text: `body ${r.lastNumericId}`, attachments: [] }) as unknown as MailMessage;
    const mail = { read: async (r: MailRef) => message(r) } as never;
    const client = {
      capabilities: () => ({ structuredOutput: false }),
      complete: (request: { messages: Array<{ text: string }>; signal?: AbortSignal }) => new Promise((resolve, reject) => {
        const n = Number(/body (\d+)/.exec(request.messages[0]!.text)![1]);
        started++;
        const timer = setTimeout(() => resolve({ text: JSON.stringify({ summary: `summary ${n}` }), toolCalls: [], stopReason: "stop", truncated: false }), delays[n]!);
        request.signal?.addEventListener("abort", () => (clearTimeout(timer), reject(request.signal!.reason)));
      }),
    };
    const records = createInMemoryRecordStore();
    const summaries = new SummaryCache({ records, clock: { now: () => NOW }, collection: SUMMARY_COLLECTION, promptVersion: "test" });
    const prompts = new PromptExecutorImpl({ models: async () => client as never });
    const deadline = new AbortController();
    setTimeout(() => deadline.abort(new Error("deadline")), 30_000);
    const signature = { provider: "openai-compatible", model: "gen-1", endpoint: "https://gen.example.test/v1" } as const;
    const outcome = summarizeMessages({ mail, records, clock: { now: () => NOW }, logger: capturingLogger().logger, summaries, prompts, destination: async () => signature }, delays.map((_, i) => ref(i)), signature, {} as never, deadline.signal)
      .then((o) => ({ ok: true as const, outcomes: o }), (error: unknown) => ({ ok: false as const, error }));
    // Work between model calls takes no clock time: the reads and keys finish before the clock starts, and every step of it settles (real
    // macrotasks included, as WebCrypto's) before the clock moves on by 100 ms.
    const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
    for (let i = 0; i < 1_000 && started < Math.min(delays.length, DEFAULT_CONCURRENCY); i++) await settle();
    for (let t = 0; t < 31_000; t += 100) (await vi.advanceTimersByTimeAsync(100), await settle());
    return { outcome: await outcome, stored: (await records.listKeys(SUMMARY_COLLECTION)).length };
  }

  it("a full chunk of misses at 16 s each: every summary is stored", async () => {
    const { outcome, stored } = await summarize(Array.from({ length: SUMMARIZE_CHUNK }, () => 16_000));
    expect(outcome).toEqual({ ok: true, outcomes: Array.from({ length: SUMMARIZE_CHUNK }, () => "summarized") });
    expect(stored).toBe(SUMMARIZE_CHUNK);
  });

  it("one miss at 26 s fails alone: the other two are stored", async () => {
    const { outcome, stored } = await summarize([16_000, 26_000, 16_000]);
    expect(outcome).toEqual({ ok: true, outcomes: ["summarized", "failed", "summarized"] });
    expect(stored).toBe(2);
  });
});
