// Invariant S4 (docs/architecture.md, "Semantic search and the index scan (S11)"): the AC-EMB-5 scan has a production caller, runs on wake and
// periodically, bounded per run (a chunk, pages, a cursor that is a key), under a fresh index-job workflow scope, and never during a clear,
// without the mail permission or over an empty store.
import { describe, expect, it } from "vitest";
import { ALARM_PREFIX, ClearLatch, INDEX_SCAN_COLLECTION, INDEX_SCAN_CURSOR_KEY, INDEX_SCAN_SCHEDULE_ID, INDEX_WORKFLOW_ID, IndexScanSchedule, SCAN_PERIOD_MINUTES, messageKey, vectorId, type ActionsScope } from "../../src/application";
import type { MailRef, PermissionGate, VectorStore } from "../../src/domain";
import { FakeMailbox } from "../doubles/mailbox";
import { grantAll, rig } from "./index-rig";

const SCAN_ALARM = ALARM_PREFIX + INDEX_SCAN_SCHEDULE_ID;

/** A rig with `count` messages in /Inbox, all indexed (one vector each). */
async function indexed(count: number, options: Parameters<typeof rig>[0] = {}) {
  const r = rig(options);
  const uids = r.addMessages(count);
  const started = await r.indexing.start({ scope: r.scope() }, r.interactive());
  expect(started.status).toBe("started");
  await r.jobs.idle();
  await r.flush();
  expect(r.vectorBacking.size).toBe(count);
  return { ...r, uids };
}

function schedule(r: Awaited<ReturnType<typeof indexed>>, extra: Partial<ConstructorParameters<typeof IndexScanSchedule>[0]> = {}) {
  const scopes: ActionsScope[] = [];
  const s = new IndexScanSchedule({
    indexing: r.indexing,
    scheduler: r.scheduler,
    authority: () => {
      const scope = r.guarded.workflowScope(INDEX_WORKFLOW_ID);
      scopes.push(scope);
      return scope;
    },
    permissions: grantAll,
    vectors: r.vectors,
    records: r.records,
    clock: r.clock,
    chunk: { maxRecords: 3, pageSize: 2 },
    ...extra,
  });
  return { s, scopes };
}

const refOfVector = (r: { vectorBacking: Map<string, { metadata: Record<string, unknown> }> }, id: string) => r.vectorBacking.get(id)!.metadata.ref as unknown as MailRef;

describe("IndexingService.scanChunk: one bounded part of the scan (S4, AC-EMB-5)", () => {
  it("looks at no more than maxRecords vectors per part, writes the cursor (a key, no mail data) after each page, and wraps to the start at the end", async () => {
    const r = await indexed(7);
    const ids = [...r.vectorBacking.keys()].sort();
    const seen: string[] = [];
    const actions = r.guarded.forWorkflow(INDEX_WORKFLOW_ID);
    const parts = [];
    for (let i = 0; i < 4; i++) {
      const part = await r.indexing.scanChunk({ actions, maxRecords: 3, pageSize: 2 });
      parts.push(part);
      const cursor = (await r.records.get(INDEX_SCAN_COLLECTION, INDEX_SCAN_CURSOR_KEY)) as Record<string, unknown>;
      seen.push(String(cursor.after ?? "<start>"));
      expect(Object.keys(cursor).sort()).toEqual(cursor.after === undefined ? ["at"] : ["after", "at"]); // a key and a time, nothing else
    }
    expect(parts.map((p) => p.checked)).toEqual([3, 3, 1, 3]);
    expect(parts.map((p) => p.complete)).toEqual([false, false, true, false]);
    // Part 3 reached the end (1 vector, then an empty page): the cursor goes back to the start, and part 4 begins again from the first id.
    expect(seen).toEqual([ids[2], ids[5], "<start>", ids[2]]);
  });

  it("a part deletes the vector of a deleted message and re-keys a moved one with ONE atomic conditional replace", async () => {
    const replaces: Array<[string[], string[]]> = [];
    const r = await indexed(3, { wrapVectors: (inner: VectorStore): VectorStore => ({ ...inner, replaceIf: (changes) => (changes.forEach((c) => replaces.push([[...(c.remove ?? [])], (c.put ?? []).map((x) => x.id)])), inner.replaceIf(changes)) }) });
    const [a, b] = r.uids;
    const before = new Map([...r.vectorBacking.keys()].map((id) => [refOfVector(r, id).lastNumericId, id] as const));
    const movedId = before.get(r.mailbox.numericId(b!))!;
    r.mailbox.delete(a!);
    r.mailbox.moveUid(b!, "acct", "/Archive");
    const part = await r.indexing.scanChunk({ actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID), maxRecords: 10 });
    expect(part).toMatchObject({ checked: 3, deleted: 1, moved: 1, ambiguous: 0, complete: true });
    expect(r.vectorBacking.size).toBe(2);
    const moved = replaces.find(([remove, put]) => remove.includes(movedId) && put.length > 0);
    expect(moved).toBeDefined();
    expect(moved![1]).toHaveLength(1);
    expect(refOfVector(r, moved![1][0]!).folderPath).toBe("/Archive");
  });

  it("stops at the time budget and goes on from its cursor in the next part", async () => {
    const r = await indexed(6);
    const actions = r.guarded.forWorkflow(INDEX_WORKFLOW_ID);
    // Each resolution moves the clock by 10 s; a 15 s budget ends the part after the page in which it ran out.
    const resolve = r.resolver.resolve.bind(r.resolver);
    r.resolver.resolve = async (ref, o) => {
      r.clock.time += 10_000;
      return resolve(ref, o);
    };
    const first = await r.indexing.scanChunk({ actions, maxRecords: 100, pageSize: 2, budgetMs: 15_000 });
    expect(first).toMatchObject({ checked: 2, complete: false });
    const second = await r.indexing.scanChunk({ actions, maxRecords: 100, pageSize: 2, budgetMs: 1_000_000 });
    expect(second).toMatchObject({ checked: 4, complete: true });
  });

  it("a clear that runs while a part is resolving leaves no cursor behind (E4: the write goes through the generation gate)", async () => {
    const r = await indexed(4);
    const resolve = r.resolver.resolve.bind(r.resolver);
    let release!: () => void;
    let reached!: () => void;
    const atResolve = new Promise<void>((res) => (reached = res));
    r.resolver.resolve = async (ref, o) => {
      reached();
      await new Promise<void>((res) => (release = res));
      return resolve(ref, o);
    };
    const part = r.indexing.scanChunk({ actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID), maxRecords: 10, pageSize: 2 });
    await atResolve;
    const cleared = r.indexing.clear();
    release();
    await expect(part).rejects.toBeTruthy();
    await cleared;
    expect(await r.records.list(INDEX_SCAN_COLLECTION)).toEqual([]);
    expect(r.vectorBacking.size).toBe(0);
  });

  it("deleteStores removes the cursor with the vectors", async () => {
    const r = await indexed(2);
    await r.indexing.scanChunk({ actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID), maxRecords: 1 });
    expect(await r.records.get(INDEX_SCAN_COLLECTION, INDEX_SCAN_CURSOR_KEY)).toBeDefined();
    await r.indexing.deleteStores();
    expect(await r.records.get(INDEX_SCAN_COLLECTION, INDEX_SCAN_CURSOR_KEY)).toBeUndefined();
  });

  it("refuses while the clearing latch is held, and a revoked authority reads nothing", async () => {
    const latch = new ClearLatch();
    const r = await indexed(2, { latch });
    const release = latch.hold("index");
    await expect(r.indexing.scanChunk({ actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID) })).rejects.toMatchObject({ name: "ClearInProgressError" });
    release();
    const scope = r.guarded.workflowScope(INDEX_WORKFLOW_ID);
    scope.revoke();
    await expect(r.indexing.scanChunk({ actions: scope.actions })).rejects.toMatchObject({ failure: { kind: "revoked" } });
    expect(await r.records.list(INDEX_SCAN_COLLECTION)).toEqual([]);
  });
});

describe("IndexScanSchedule: the scan is scheduled on wake and periodically (S4)", () => {
  it("wake attaches the periodic alarm and runs a first part; a fresh cursor makes the next wake not due; the alarm runs it anyway, once per period", async () => {
    const r = await indexed(5);
    const { s, scopes } = schedule(r);
    const first = await s.wake();
    expect(first).toMatchObject({ status: "ran", report: { checked: 3 } });
    expect(r.alarmStore.get(SCAN_ALARM)?.periodInMinutes).toBe(SCAN_PERIOD_MINUTES);
    // Every run had its own index-job scope, revoked when it ended.
    expect(scopes).toHaveLength(1);
    expect(scopes[0]!.actions.isLive()).toBe(false);
    expect(scopes[0]!.actions.context).toEqual({ kind: "background", workflowId: INDEX_WORKFLOW_ID });
    expect(await s.wake()).toEqual({ status: "skipped", reason: "not_due" });
    r.clock.time += SCAN_PERIOD_MINUTES * 60_000;
    await r.alarms.fire(SCAN_ALARM);
    await r.scheduler.idle();
    expect(scopes).toHaveLength(2); // the alarm ran the second part
    expect(((await r.records.get(INDEX_SCAN_COLLECTION, INDEX_SCAN_CURSOR_KEY)) as { after?: string }).after).toBeUndefined(); // 5 vectors: done, wrapped
  });

  it("a vector of a deleted message is gone after the scheduled runs, with no caller but the schedule", async () => {
    const r = await indexed(4);
    r.mailbox.delete(r.uids[1]!);
    const { s } = schedule(r);
    await s.wake();
    await s.run();
    expect(r.vectorBacking.size).toBe(3);
  });

  it("skips while a clear holds the latch, without the mail permission and over an empty store: no authority minted, no vector read", async () => {
    const latch = new ClearLatch();
    let lists = 0;
    const r = await indexed(2, { latch, wrapVectors: (inner: VectorStore): VectorStore => ({ ...inner, list: (o) => (lists++, inner.list(o)) }) });
    const denied: PermissionGate = { has: async () => false, request: async () => false };
    const release = latch.hold("all");
    const held = schedule(r, { latch });
    expect(await held.s.run()).toEqual({ status: "skipped", reason: "clearing" });
    release();
    const noMail = schedule(r, { permissions: denied });
    expect(await noMail.s.run()).toEqual({ status: "skipped", reason: "no_permission" });
    const r0 = rig();
    const none = new IndexScanSchedule({ indexing: r0.indexing, scheduler: r0.scheduler, authority: () => r0.guarded.workflowScope(INDEX_WORKFLOW_ID), permissions: grantAll, vectors: r0.vectors, records: r0.records, clock: r0.clock });
    expect(await none.run()).toEqual({ status: "skipped", reason: "empty" });
    expect([...held.scopes, ...noMail.scopes]).toEqual([]);
    expect(lists).toBe(0);
  });

  it("the latch is checked again after the awaits before the run: a clear that began during the permission read gets no scan", async () => {
    const latch = new ClearLatch();
    const r = await indexed(2, { latch });
    let release: (() => void) | undefined;
    const slow: PermissionGate = { has: async () => ((release = latch.hold("all")), true), request: async () => true };
    const { s, scopes } = schedule(r, { latch, permissions: slow });
    expect(await s.run()).toEqual({ status: "skipped", reason: "clearing" });
    release!();
    expect(scopes).toEqual([]);
  });

  it("one run at a time: a second run while one works answers busy", async () => {
    const r = await indexed(3);
    const resolve = r.resolver.resolve.bind(r.resolver);
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    r.resolver.resolve = async (ref, o) => (await held, resolve(ref, o));
    const { s } = schedule(r);
    const first = s.run();
    await r.flush();
    expect(await s.run()).toEqual({ status: "skipped", reason: "busy" });
    release();
    expect((await first).status).toBe("ran");
  });

  it("a run that fails reports it and keeps the schedule usable", async () => {
    let broken = false;
    const r = await indexed(2, { wrapVectors: (inner: VectorStore): VectorStore => ({ ...inner, list: async (...args) => (broken ? Promise.reject(new Error("store down")) : inner.list(...args)) }) });
    broken = true;
    const { s, scopes } = schedule(r);
    expect(await s.run()).toEqual({ status: "failed", errorName: "Error" });
    expect(scopes[0]!.actions.isLive()).toBe(false);
    broken = false;
    expect((await s.run()).status).toBe("ran");
  });

  it("(vi) a resolution that never answers and ignores its signal does not hold a clear: cancelAll ends the part, and nothing is deleted", async () => {
    const r = await indexed(2);
    r.mailbox.delete(r.uids[0]!);
    let asked = 0;
    r.resolver.resolve = () => (asked++, new Promise(() => {}));
    const part = r.indexing.scanChunk({ actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID), maxRecords: 10 });
    part.catch(() => undefined);
    for (let i = 0; i < 20 && asked === 0; i++) await r.flush();
    expect(asked).toBe(1);
    await r.indexing.cancelAll(); // the clear's first step: it must not wait for the stalled resolution
    await expect(part).rejects.toBeDefined();
    expect(r.vectorBacking.size).toBe(2);
  });

  it("one record whose resolution always throws never stalls the scan: it is kept and counted unresolved, and the records after it are reconciled over the next runs", async () => {
    const r = await indexed(7);
    const ids = [...r.vectorBacking.keys()].sort();
    const poisoned = ids[0]!; // the first record of every pass
    // The messages of the LAST two records are deleted: only a scan that gets past the poisoned record (and on across runs) reaches them.
    const gone = ids.slice(-2);
    for (const id of gone) r.mailbox.delete(r.uids.find((u) => r.mailbox.numericId(u) === refOfVector(r, id).lastNumericId)!);
    const resolve = r.resolver.resolve.bind(r.resolver);
    r.resolver.resolve = async (ref, o) => {
      if (messageKey(ref) === messageKey(refOfVector(r, poisoned))) throw new Error("this one always fails");
      return resolve(ref, o);
    };
    const { s } = schedule(r); // chunks of 3 in pages of 2
    const reports = [];
    for (let i = 0; i < 3; i++) {
      const run = await s.run();
      expect(run.status).toBe("ran");
      if (run.status === "ran") reports.push(run.report);
    }
    expect(reports.map((p) => p.unresolved)).toEqual([1, 0, 0]);
    expect(reports.reduce((n, p) => n + p.deleted, 0)).toBe(2);
    expect([...r.vectorBacking.keys()].sort()).toEqual(ids.filter((id) => !gone.includes(id)));
    expect(r.vectorBacking.has(poisoned)).toBe(true); // an error is never taken for "missing"
  });

  it("vectorId of a moved message is its new place: the scheduled part leaves exactly one vector per message (no duplicate hit in search)", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
    const r = await indexed(2, { mailbox });
    r.mailbox.moveUid(r.uids[0]!, "acct", "/Archive");
    const { s } = schedule(r, { chunk: { maxRecords: 10 } });
    await s.run();
    const refs = [...r.vectorBacking.keys()].map((id) => refOfVector(r, id));
    expect(refs.map((ref) => ref.folderPath).sort()).toEqual(["/Archive", "/Inbox"]);
    for (const [id, record] of r.vectorBacking) expect(id).toBe(vectorId(record.space, refOfVector(r, id)));
  });
});

describe("the part's budget is a deadline signal: a lookup that never settles ends the part within its budget (S4, vi)", () => {
  it("a never-settling lookup on record 1: the run ends within its budget, the keep-alive ends with it, the cursor is saved, and the next run goes on", async () => {
    const r = await indexed(3);
    const ids = [...r.vectorBacking.keys()].sort();
    const hanging = messageKey(refOfVector(r, ids[0]!));
    // The message of the LAST record is deleted: only a run that gets past the hanging record reconciles it.
    r.mailbox.delete(r.uids.find((u) => r.mailbox.numericId(u) === refOfVector(r, ids[2]!).lastNumericId)!);
    const resolve = r.resolver.resolve.bind(r.resolver);
    r.resolver.resolve = (ref, o) => (messageKey(ref) === hanging ? new Promise(() => {}) : resolve(ref, o)); // ignores its signal, never answers
    const kept: Array<"started" | "ended"> = [];
    const { s } = schedule(r, {
      chunk: { maxRecords: 10, pageSize: 2, budgetMs: 50 },
      keepAlive: async (work) => {
        kept.push("started");
        try {
          return await work();
        } finally {
          kept.push("ended");
        }
      },
    });
    const began = Date.now();
    const first = await s.run();
    expect(Date.now() - began).toBeLessThan(2_000);
    expect(kept).toEqual(["started", "ended"]);
    expect(first).toMatchObject({ status: "ran", report: { checked: 1, unresolved: 1, deleted: 0 } });
    // The cursor is saved through the record the part completed (the hanging one, as `unresolved`: its vector is kept).
    expect(((await r.records.get(INDEX_SCAN_COLLECTION, INDEX_SCAN_CURSOR_KEY)) as Record<string, unknown>).after).toBe(ids[0]);
    expect(r.vectorBacking.has(ids[0]!)).toBe(true);
    // The next run goes on after it and reconciles the rest.
    r.clock.advanceMinutes(SCAN_PERIOD_MINUTES);
    const second = await s.run();
    expect(second).toMatchObject({ status: "ran", report: { checked: 2, deleted: 1 } });
    expect([...r.vectorBacking.keys()].sort()).toEqual(ids.slice(0, 2));
  });

  it("a lookup cut by the deadline after other records were completed: the cursor stops before it, and the next run starts with it", async () => {
    const r = await indexed(3);
    const ids = [...r.vectorBacking.keys()].sort();
    const cutOnce = messageKey(refOfVector(r, ids[1]!));
    let hangs = true;
    const resolve = r.resolver.resolve.bind(r.resolver);
    r.resolver.resolve = (ref, o) => (hangs && messageKey(ref) === cutOnce ? new Promise(() => {}) : resolve(ref, o));
    const actions = r.guarded.forWorkflow(INDEX_WORKFLOW_ID);
    const part = await r.indexing.scanChunk({ actions, maxRecords: 10, pageSize: 5, budgetMs: 50 });
    expect(part).toMatchObject({ checked: 1, unresolved: 0, complete: false });
    expect(((await r.records.get(INDEX_SCAN_COLLECTION, INDEX_SCAN_CURSOR_KEY)) as Record<string, unknown>).after).toBe(ids[0]);
    hangs = false;
    const next = await r.indexing.scanChunk({ actions, maxRecords: 10, pageSize: 5, budgetMs: 1_000 });
    expect(next).toMatchObject({ checked: 2, complete: true });
  });
});
