// Gate-remediation tests for the indexing service: the approved limit across resumes, copy evidence on rewritten records,
// the scan's gates and failure behaviour, the check before the vector write, the position lookup, and the start-time recheck.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { INDEX_SELECTION_COLLECTION, INDEX_WORKFLOW_ID, firstIndexAfter, messageKey } from "../../src/application";
import type { MailRef, PermissionGate } from "../../src/domain";
import { createInMemoryJobStore } from "../doubles/job-store";
import { rig } from "./index-rig";

const waitDone = async (r: ReturnType<typeof rig>, jobs = r.jobs) => {
  await jobs.idle();
  await r.flush();
};
const subjectNumbers = (inputs: string[]) => inputs.map((t) => Number(/^Subject (\d+)/.exec(t)![1])).sort((a, b) => a - b);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe("the approved message limit holds across resumes", () => {
  /** Index `limit` of 25 messages in batches of 16, stop the page after batch 1, and return the rig and the uids (message n has uids[n-1]). */
  async function suspendedAfterFirstBatch() {
    const r = rig({ batchSize: 16 });
    const uids = r.addMessages(25);
    r.embedder.gate = async (call, signal) => {
      if (call === 2) await new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    const started = await r.indexing.start({ scope: r.scope(), limit: 20 }, r.interactive());
    if (started.status !== "started") throw new Error("not started");
    for (let i = 0; i < 50 && r.embedder.reached < 2; i++) await r.flush();
    expect((await r.jobs.get(started.job.id))!.counts.processed).toBe(16);
    await r.jobs.dispose(); // the event page is suspended
    r.embedder.gate = undefined;
    return { r, uids, id: started.job.id };
  }
  const arrivals = (r: ReturnType<typeof rig>) =>
    // Dated between messages 9 and 10: older than the checkpoint, newer than the rest of the original selection, so a re-enumeration would take them first.
    [0, 1, 2].forEach((i) => r.mailbox.add("acct", "/Inbox", r.message(200 + i, { date: Date.UTC(2026, 10, 1) + 9.5 * 3_600_000 + i * 1000 })));

  it("limit 20, a batch of 16 done and deleted: a resume processes at most the 4 that remain of the original selection; new arrivals do not displace them", async () => {
    const { r, uids, id } = await suspendedAfterFirstBatch();
    for (const uid of uids.slice(9)) r.mailbox.delete(uid); // messages 10..25: the 16 processed (newest first) and the 9 outside the selection
    arrivals(r);
    const next = r.build();
    await next.jobs.resumeAll();
    await waitDone(r, next.jobs);
    const done = (await next.jobs.get(id))!;
    expect(done.status).toBe("done");
    expect(done.counts.processed).toBe(20);
    // Messages 25..10 went out in batch 1, and the 4 remaining of the original selection (9..6) in batch 2: nothing else.
    expect(subjectNumbers(r.embedder.inputs)).toEqual(range(6, 25));
    expect(r.embedder.inputs.some((t) => /^Subject 20\d\n/.test(t))).toBe(false); // none of the three arrivals
  });

  it("a message of the original selection that is gone is skipped, not replaced", async () => {
    const { r, uids, id } = await suspendedAfterFirstBatch();
    r.mailbox.delete(uids[7]!); // message 8, one of the 4 left
    arrivals(r);
    const next = r.build();
    await next.jobs.resumeAll();
    await waitDone(r, next.jobs);
    const done = (await next.jobs.get(id))!;
    expect(done.counts).toMatchObject({ processed: 20, skipped: 1 });
    expect(subjectNumbers(r.embedder.inputs)).toEqual([...range(6, 7), ...range(9, 25)]);
  });

  it("the selection is stored once, outside the job record, and is removed by clear(); a job without a limit stores none", async () => {
    const { r, id } = await suspendedAfterFirstBatch();
    const stored = (await r.records.get(INDEX_SELECTION_COLLECTION, id)) as { items: unknown[] } | undefined;
    expect(stored!.items).toHaveLength(20);
    expect(JSON.stringify([...r.jobBacking.values()])).not.toContain("m25@example.test"); // the job record stays small
    const next = r.build();
    await next.indexing.clear();
    expect(await r.records.list(INDEX_SELECTION_COLLECTION)).toEqual([]);
    const plain = rig();
    plain.addMessages(3);
    await plain.indexing.start({ scope: plain.scope() }, plain.interactive());
    await waitDone(plain);
    expect(await plain.records.list(INDEX_SELECTION_COLLECTION)).toEqual([]);
  });

  it("a resumed limited job whose stored selection is gone fails selection_lost instead of re-selecting", async () => {
    const { r, id } = await suspendedAfterFirstBatch();
    await r.records.clear(INDEX_SELECTION_COLLECTION);
    const next = r.build();
    await next.jobs.resumeAll();
    await waitDone(r, next.jobs);
    expect((await next.jobs.get(id))!).toMatchObject({ status: "failed", failure: { kind: "selection_lost" } });
  });
});

describe("a record written by an index job keeps its copy evidence, so a later move is tracked", () => {
  it("index through a job, change the body, re-index, move, scan: the scan reports moved 1 and no stale vector is left", async () => {
    const r = rig();
    const [uid] = r.addMessages(1);
    await r.indexing.start({ scope: r.scope(["/Inbox"]) }, r.interactive());
    await waitDone(r);
    r.mailbox.delete(uid!);
    r.mailbox.add("acct", "/Inbox", r.message(1, { text: "Rewritten body." }));
    await r.indexing.start({ scope: r.scope(["/Inbox"]), restartDone: true }, r.interactive());
    await waitDone(r);
    expect(await r.vectors.count()).toBe(1);
    expect((await r.vectors.list())[0]!.metadata.ref).toMatchObject({ copies: 1 });
    r.mailbox.moveUid(r.mailbox.uids()[0]!, "acct", "/Archive");
    expect(await r.indexing.scan({ actions: r.interactive() })).toEqual({ checked: 1, deleted: 0, moved: 1, ambiguous: 0, unresolved: 0 });
    const left = await r.vectors.list();
    expect(left).toHaveLength(1);
    expect((left[0]!.metadata.ref as unknown as MailRef).folderPath).toBe("/Archive");
  });
});

describe("the scan stops on a failure and on a withdrawn permission, and deletes nothing it was not sure of", () => {
  async function indexedThree(permissions?: PermissionGate) {
    const r = rig(permissions ? { permissions } : {});
    const uids = r.addMessages(3);
    await r.indexing.start({ scope: r.scope() }, r.interactive());
    await waitDone(r);
    const records = await r.vectors.list();
    const byNumber = (n: number) => records.find((v) => (v.metadata.ref as unknown as MailRef).messageId === `m${n}@example.test`)!;
    return { r, uids, records, byNumber };
  }

  it("a resolution that throws for one record keeps that record's vector, counts it unresolved, and the scan goes on to the records after it", async () => {
    const { r, uids, records } = await indexedThree();
    const first = messageKey(records[0]!.metadata.ref as unknown as MailRef);
    const lastRecord = records.at(-1)!;
    r.mailbox.delete(uids[Number(/\d+/.exec((lastRecord.metadata.ref as unknown as MailRef).messageId!)![0]) - 1]!); // the last record's message is gone
    const resolve = r.resolver.resolve.bind(r.resolver);
    r.resolver.resolve = async (ref, options) => {
      if (messageKey(ref) === first) throw new Error("mailbox exploded");
      return resolve(ref, options);
    };
    // An error is never taken for "missing": the failing record's vector stays; the gone message after it is still reconciled.
    expect(await r.indexing.scan({ actions: r.interactive() })).toEqual({ checked: 3, deleted: 1, moved: 0, ambiguous: 0, unresolved: 1 });
    expect((await r.vectors.list()).map((v) => v.id).sort()).toEqual(records.slice(0, -1).map((v) => v.id).sort());
  });

  it("a resolution that throws because the scan was cancelled still ends the scan: nothing after it is touched", async () => {
    const { r, uids, records } = await indexedThree();
    const first = messageKey(records[0]!.metadata.ref as unknown as MailRef);
    r.mailbox.delete(uids[Number(/\d+/.exec((records.at(-1)!.metadata.ref as unknown as MailRef).messageId!)![0]) - 1]!);
    const controller = new AbortController();
    const resolve = r.resolver.resolve.bind(r.resolver);
    r.resolver.resolve = async (ref, options) => {
      if (messageKey(ref) === first) {
        controller.abort();
        throw new Error("aborted underneath");
      }
      return resolve(ref, options);
    };
    await expect(r.indexing.scan({ actions: r.interactive(), signal: controller.signal })).rejects.toBeDefined();
    expect(await r.vectors.count()).toBe(3);
  });

  it("a mail permission revoked before the scan rejects it permission_denied: nothing is resolved and no vector is deleted", async () => {
    let granted = true;
    const { r, uids } = await indexedThree({ has: async () => granted, request: async () => granted });
    r.mailbox.delete(uids[0]!);
    granted = false;
    let resolved = 0;
    const resolve = r.resolver.resolve.bind(r.resolver);
    r.resolver.resolve = async (ref, options) => (resolved++, resolve(ref, options));
    await expect(r.indexing.scan({ actions: r.interactive() })).rejects.toMatchObject({ failure: { kind: "permission_denied" } });
    expect(resolved).toBe(0);
    expect(await r.vectors.count()).toBe(3);
  });

  it("a mail permission revoked during the scan stops it before the next record: the vector of a gone message that was not reached is kept", async () => {
    let granted = true;
    const { r, uids, records } = await indexedThree({ has: async () => granted, request: async () => granted });
    const lastNumber = Number(/\d+/.exec((records.at(-1)!.metadata.ref as unknown as MailRef).messageId!)![0]);
    r.mailbox.delete(uids[lastNumber - 1]!);
    let resolved = 0;
    const resolve = r.resolver.resolve.bind(r.resolver);
    r.resolver.resolve = async (ref, options) => {
      const out = await resolve(ref, options);
      if (++resolved === 2) granted = false; // withdrawn while the second record is being resolved
      return out;
    };
    await expect(r.indexing.scan({ actions: r.interactive() })).rejects.toMatchObject({ failure: { kind: "permission_denied" } });
    expect(resolved).toBe(2);
    expect(await r.vectors.count()).toBe(3);
  });
});

describe("nothing is written once the run was stopped", () => {
  it("a signal that fires after the provider answered, before the vector write, leaves the store empty", async () => {
    const r = rig({ batchSize: 2 });
    r.addMessages(2);
    const started = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (started.status !== "started") throw new Error("not started");
    await waitDone(r);
    const job = (await createInMemoryJobStore(r.jobBacking).get(started.job.id))!;
    await r.vectors.clear();
    const controller = new AbortController();
    const embed = r.embedder.embed.bind(r.embedder);
    r.embedder.embed = async (texts, options) => {
      const out = await embed(texts, options);
      controller.abort(); // the batch was cancelled while the provider's answer was coming back
      return out;
    };
    const scope = r.guarded.workflowScope(INDEX_WORKFLOW_ID);
    await expect(r.indexing.runBatch({ job: { ...job, status: "running", checkpoint: null }, signal: controller.signal, actions: scope.actions, bindParams: async () => undefined })).rejects.toMatchObject({ name: "AbortError" });
    expect(await r.vectors.count()).toBe(0);
  });
});

describe("finding a batch's place in the plan costs O(log n)", () => {
  const compare = (a: { date: string; key: string }, b: { date: string; key: string }) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const plan = Array.from({ length: 10_000 }, (_, i) => ({ date: new Date(Date.UTC(2026, 0, 1) - Math.floor(i / 3) * 60_000).toISOString(), key: `k${String(i).padStart(5, "0")}` }));

  it("property: the same position as a linear scan, in at most ceil(log2(n + 1)) comparisons", () => {
    fc.assert(
      fc.property(fc.integer({ min: -1, max: plan.length }), (position) => {
        const after = position < 0 ? { date: "9999", key: "" } : position >= plan.length ? { date: "0000", key: "~" } : plan[position]!;
        let comparisons = 0;
        const counted = (a: { date: string; key: string }, b: { date: string; key: string }) => (comparisons++, compare(a, b));
        const index = firstIndexAfter(plan, after, counted);
        expect(index).toBe(plan.findIndex((item) => compare(item, after) > 0) === -1 ? plan.length : plan.findIndex((item) => compare(item, after) > 0));
        expect(comparisons).toBeLessThanOrEqual(Math.ceil(Math.log2(plan.length + 1)));
        expect(firstIndexAfter(plan, after)).toBe(index); // the default ordering is the plan's own
      }),
    );
  });
});

describe("start re-checks the user's activation right before the job is persisted", () => {
  it("authority revoked while the provider is being resolved (the dimension probe): denied revoked, and no job is persisted", async () => {
    let hook = () => {};
    const r: ReturnType<typeof rig> = rig({
      provider: async () => {
        hook();
        return r.embedder;
      },
    });
    r.addMessages(2);
    const scope = r.guarded.interactiveScope();
    hook = () => scope.revoke();
    expect(await r.indexing.start({ scope: r.scope() }, scope.actions)).toEqual({ status: "denied", reason: "revoked" });
    expect(await r.jobs.list()).toEqual([]);
    expect(r.embedder.calls).toHaveLength(0);
  });

  it("local data cleared while the provider is being resolved: denied cleared, no job is persisted and nothing is embedded", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let resolving!: () => void;
    const reached = new Promise<void>((resolve) => (resolving = resolve));
    const r: ReturnType<typeof rig> = rig({
      provider: async () => {
        resolving();
        await held;
        return r.embedder;
      },
    });
    r.addMessages(2);
    const starting = r.indexing.start({ scope: r.scope() }, r.interactive());
    await reached;
    const clearing = r.indexing.clear();
    release();
    expect(await starting).toEqual({ status: "denied", reason: "cleared" });
    await clearing;
    await r.jobs.idle();
    await r.flush();
    expect(await r.jobs.list()).toEqual([]);
    expect(r.embedder.calls).toHaveLength(0);
  });
});
