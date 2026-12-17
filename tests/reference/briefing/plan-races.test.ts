// A kept plan under interleaved requests (the plans live in the module's records, so any background instance may answer): a synthesis that ends
// after the plan was accepted never brings it back, an accept takes the plan only while it is still the accepted-able one, and a summarize
// reads the plan's own refs, never the page's copy of them.
import { describe, expect, it } from "vitest";
import { SummaryCache, type GuardedActions, type ModuleMail, type ModuleRequestContext } from "../../../src/application";
import type { MailRef, RecordStore } from "../../../src/domain";
import { SUMMARY_COLLECTION } from "../../../src/reference/briefing";
import { SUMMARIZE_CHUNK } from "../../../src/reference/briefing/briefing";
import { briefingRequests } from "../../../src/reference/briefing/requests";
import { capturingLogger } from "../../doubles/projection";
import { createInMemoryRecordStore } from "../../doubles/record-store";
import { NOW, briefingWorld, destination } from "./rig";

const PLANS = "briefing-plans";

/**
 * The briefing's request handler in-process over in-memory records. `before.write` / `before.deleteIf`: a one-shot hook run just before the next
 * write (put, update) or compare-and-delete of a plan, to land another request exactly there. `reads`: the refs the handler read mail by.
 */
function rig(messages: number) {
  const w = briefingWorld();
  for (let i = 1; i <= messages; i++) w.add({ subject: `m ${i}`, date: NOW - i * 60_000 });
  const c = w.startBackground();
  const base = createInMemoryRecordStore();
  const before: { write?: () => Promise<void>; deleteIf?: () => Promise<void> } = {};
  const fire = async (collection: string, which: "write" | "deleteIf") => {
    const hook = collection === PLANS ? before[which] : undefined;
    before[which] = collection === PLANS ? undefined : before[which];
    await hook?.();
  };
  const records: RecordStore = {
    ...base,
    put: async (col, key, value) => (await fire(col, "write"), base.put(col, key, value)),
    update: async (col, key, fn) => (await fire(col, "write"), base.update(col, key, fn)),
    deleteIf: async (col, key, keep) => (await fire(col, "deleteIf"), base.deleteIf(col, key, keep)),
  };
  const reads: MailRef[] = [];
  const mail = c.context.mail;
  const recording: ModuleMail = {
    listFolders: () => mail.listFolders(),
    search: (s, q, l, o) => mail.search(s, q, l, o),
    read: (ref, o) => (reads.push(ref), mail.read(ref, o)),
    listAttachments: (ref, o) => mail.listAttachments(ref, o),
    getAttachment: (ref, p, o) => mail.getAttachment(ref, p, o),
  };
  const prompts = {
    run: (request: { items: readonly unknown[] }) => ({ result: Promise.resolve({ results: request.items.map((_, index) => ({ index, status: "ok", value: { summary: `s${index}` }, truncated: false })) }) }),
    runOne: async () => ({ status: "ok", value: { developments: [{ title: "t", items: [{ text: "x", sources: [1] }] }] } }),
  } as never;
  const handler = briefingRequests({ mail: recording, records, clock: w.clock, logger: capturingLogger().logger, prompts, background: { modelDestination: async () => ({ signature: destination(w) as never, text: "gen-1", permitted: true }) }, summaries: new SummaryCache({ records, clock: w.clock, collection: SUMMARY_COLLECTION, promptVersion: "test" }) });
  const context = { actions: {} as GuardedActions, signal: new AbortController().signal, grants: { grant: async () => Promise.reject(new Error("no grant")) } } as unknown as ModuleRequestContext;
  const ask = (type: string, payload: Record<string, unknown> = {}): Promise<any> => handler.handle({ type, ...payload } as never, context) as Promise<any>;
  return { w, base, before, reads, ask, dest: destination(w) };
}

describe("a late synthesis never brings back an accepted plan", () => {
  it("accept lands just before the synthesis records its outcome: the plan stays used up, a second accept is plan_expired", async () => {
    const r = rig(3);
    const { plan } = await r.ask("plan", { scope: { kind: "since_last" } });
    expect(await r.ask("synthesize", { planId: plan.id, destination: r.dest })).toMatchObject({ ok: true });
    const accepted: unknown[] = [];
    r.before.write = async () => void accepted.push(await r.ask("accept", { planId: plan.id }));
    expect(await r.ask("synthesize", { planId: plan.id, destination: r.dest })).toMatchObject({ ok: true });
    expect(accepted).toEqual([{ ok: true }]);
    expect(await r.ask("accept", { planId: plan.id })).toEqual({ ok: false, error: "plan_expired" });
    expect(await r.ask("synthesize", { planId: plan.id, destination: r.dest })).toEqual({ ok: false, error: "plan_expired" });
    expect((await r.ask("status")).watermark).toBe(NOW);
    expect(await r.base.listKeys(PLANS)).toEqual([]);
  });
});

describe("accept takes the plan only while it is still accepted-able", () => {
  it("a synthesis over a cut input that lands between accept's read and its removal: refused, the watermark stays, the plan stays", async () => {
    const r = rig(3);
    const { plan } = await r.ask("plan", { scope: { kind: "since_last" } });
    expect(await r.ask("synthesize", { planId: plan.id, destination: r.dest })).toMatchObject({ ok: true });
    r.before.deleteIf = async () => {
      const stored = (await r.base.get(PLANS, plan.id)) as Record<string, unknown>;
      await r.base.put(PLANS, plan.id, { ...stored, synthesized: false } as never);
    };
    expect(await r.ask("accept", { planId: plan.id })).toEqual({ ok: false, error: "invalid_request" });
    expect((await r.ask("status")).watermark).toBeNull();
    expect(await r.ask("synthesize", { planId: plan.id, destination: r.dest })).toMatchObject({ ok: true });
    expect(await r.ask("accept", { planId: plan.id })).toEqual({ ok: true });
  });

  it("two accepts of one plan: only the first moves the watermark", async () => {
    const r = rig(3);
    const { plan } = await r.ask("plan", { scope: { kind: "since_last" } });
    await r.ask("synthesize", { planId: plan.id, destination: r.dest });
    const second: unknown[] = [];
    r.before.deleteIf = async () => void second.push(await r.ask("accept", { planId: plan.id }));
    expect(await r.ask("accept", { planId: plan.id })).toEqual({ ok: false, error: "plan_expired" });
    expect(second).toEqual([{ ok: true }]);
  });
});

describe("summarize reads the plan's own refs, never the page's copy of them", () => {
  it("a page ref with its copy count altered or dropped is read as the plan holds it", async () => {
    const r = rig(12);
    const { plan } = await r.ask("plan", { scope: { kind: "unread" } });
    expect(plan.mode).toBe("summaries");
    const own: MailRef[] = plan.messages.slice(0, 2).map((m: { ref: MailRef }) => m.ref);
    expect(own.every((ref) => typeof ref.copies === "number")).toBe(true);
    const { copies: _dropped, ...withoutCopies } = own[1]!;
    const paged = [{ ...own[0]!, copies: own[0]!.copies! + 5, lastNumericId: own[0]!.lastNumericId + 1000 }, withoutCopies];
    r.reads.length = 0;
    expect(await r.ask("summarize", { planId: plan.id, refs: paged, destination: r.dest })).toMatchObject({ ok: true });
    expect(r.reads).toEqual(own);
    expect(SUMMARIZE_CHUNK).toBeGreaterThanOrEqual(2);
  });
});
