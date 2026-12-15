// Gate-remediation tests (round 3): the indexing scope is validated at the boundary and part of the job identity, a resumed
// unlimited job indexes what arrived behind its checkpoint, the scan does not revisit what it re-keyed, and a selection whose
// job is done or gone is swept at runner start.
import { describe, expect, it } from "vitest";
import { INDEX_SELECTION_COLLECTION, JobParamsMismatchError, canonicalScope, handleJobRequest, parseIndexScope } from "../../src/application";
import type { MailRef } from "../../src/domain";
import { rig } from "./index-rig";

const waitDone = async (r: ReturnType<typeof rig>, jobs = r.jobs) => {
  await jobs.idle();
  await r.flush();
};
const handlerDeps = (r: ReturnType<typeof rig>) => ({ jobs: r.jobs, indexing: r.indexing, interactive: () => r.interactive() });
const goodRef: MailRef = { accountId: "acct", folderPath: "/Inbox", messageId: "m1@example.test", fingerprint: "fp", lastNumericId: 4 };

describe("the indexing scope: strict validation and a complete job identity", () => {
  it("an unread-only start after an unrestricted cancelled job is rejected and does not resume that job", async () => {
    const r = rig({ batchSize: 4 });
    r.addMessages(12);
    r.embedder.gate = async (call, signal) => {
      if (call === 2) await new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    const first = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (first.status !== "started") throw new Error("not started");
    for (let i = 0; i < 50 && r.embedder.reached < 2; i++) await r.flush();
    await r.jobs.cancel(first.job.id);
    await waitDone(r);
    expect((await r.jobs.get(first.job.id))!.status).toBe("cancelled");
    const callsBefore = r.embedder.calls.length;

    const narrowed = await r.indexing.start({ scope: { ...r.scope(), unreadOnly: true } as never }, r.interactive());
    expect(narrowed).toMatchObject({ status: "invalid" });
    expect((narrowed as { message: string }).message).toContain("unreadOnly");
    const days = await r.indexing.start({ scope: { ...r.scope(), lastDays: 7 } as never }, r.interactive());
    expect(days).toMatchObject({ status: "invalid" });
    await waitDone(r);
    const jobs = await r.jobs.list();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.status).toBe("cancelled");
    expect(r.embedder.calls.length).toBe(callsBefore);
  });

  it("rejects unknown scope fields and malformed values, in start and at the message boundary", async () => {
    const r = rig();
    r.addMessages(2);
    const malformed: unknown[] = [
      { ...r.scope(), bogus: 1 },
      { ...r.scope(), mailbox: "all" },
      { accountIds: "acct" },
      { accountIds: ["acct", 7] },
      { accountIds: [""] },
      { folderPaths: { 0: "/Inbox" } },
      { refs: "x" },
      { refs: [{}] },
      { refs: [{ ...goodRef, extra: true }] },
      { refs: [{ ...goodRef, fingerprint: undefined }] },
      { refs: [{ ...goodRef, lastNumericId: "4" }] },
      { refs: [{ ...goodRef, messageId: 5 }] },
      { accountIds: ["acct"], unreadOnly: true },
      { accountIds: ["acct"], lastDays: 3 },
      null,
      [],
      "x",
    ];
    for (const scope of malformed) {
      expect(parseIndexScope(scope).ok, JSON.stringify(scope)).toBe(false);
      expect(await r.indexing.start({ scope: scope as never }, r.interactive()), JSON.stringify(scope)).toMatchObject({ status: "invalid" });
      const response = await handleJobRequest(handlerDeps(r), { type: "tbas.jobs.start-index", scope }, true);
      expect(response, JSON.stringify(scope)).toMatchObject({ ok: false, error: "invalid_request" });
    }
    expect(await handleJobRequest(handlerDeps(r), { type: "tbas.jobs.start-index", scope: r.scope(), limit: "5" }, true)).toMatchObject({ ok: false, error: "invalid_request" });
    expect(await handleJobRequest(handlerDeps(r), { type: "tbas.jobs.start-index", scope: { accountIds: ["acct"], unreadOnly: true } }, true)).toMatchObject({ ok: false, error: "invalid_request", message: expect.stringContaining("unreadOnly") });
    expect(await r.jobs.list()).toEqual([]);
    expect(r.embedder.calls).toEqual([]);
  });

  it("accepts the supported fields and stores a normalized copy of exactly those", async () => {
    const parsed = parseIndexScope({ accountIds: ["acct"], folderPaths: ["/Inbox"], refs: [{ ...goodRef, copies: 1 }], folderless: undefined });
    expect(parsed).toEqual({ ok: true, scope: { accountIds: ["acct"], folderPaths: ["/Inbox"], refs: [{ ...goodRef, copies: 1 }] } });
    const r = rig();
    r.addMessages(2);
    const response = await handleJobRequest(handlerDeps(r), { type: "tbas.jobs.start-index", scope: { ...r.scope(), junk: undefined } }, true);
    expect(response).toMatchObject({ ok: true, start: { status: "started" } });
  });

  it("every filter present in a scope changes its canonical form", () => {
    const base = { accountIds: ["acct"] };
    const forms = [canonicalScope(base), canonicalScope({ ...base, unreadOnly: true }), canonicalScope({ ...base, lastDays: 7 }), canonicalScope({ ...base, lastDays: 8 })].map((f) => JSON.stringify(f));
    expect(new Set(forms).size).toBe(4);
  });

  it("submit refuses a stored job of the same id whose params differ, instead of resuming it", async () => {
    const r = rig({ batchSize: 4 });
    r.addMessages(8);
    const first = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (first.status !== "started") throw new Error("not started");
    await waitDone(r);
    // A record written under an older derivation: same id, stopped, but the scope it carries is filtered.
    const stored = JSON.parse(r.jobBacking.get(first.job.id)!) as { status: string; params: { scope: Record<string, unknown> } };
    stored.status = "cancelled";
    stored.params.scope.unreadOnly = true;
    r.jobBacking.set(first.job.id, JSON.stringify(stored));
    await expect(r.indexing.start({ scope: r.scope() }, r.interactive())).rejects.toBeInstanceOf(JobParamsMismatchError);
    expect(JSON.parse(r.jobBacking.get(first.job.id)!).status).toBe("cancelled");
  });
});

describe("an unlimited job resumed after new mail arrived", () => {
  it("indexes the messages that sort before the checkpoint, and embeds nothing twice", async () => {
    const r = rig({ batchSize: 8 });
    r.addMessages(20);
    r.embedder.gate = async (call, signal) => {
      if (call === 2) await new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    const started = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (started.status !== "started") throw new Error("not started");
    for (let i = 0; i < 50 && r.embedder.reached < 2; i++) await r.flush();
    await r.jobs.pause(started.job.id);
    await waitDone(r);
    expect((await r.jobs.get(started.job.id))!).toMatchObject({ status: "paused", counts: { processed: 8 } });

    // Newer than everything indexed so far: it sorts before the checkpoint.
    r.mailbox.add("acct", "/Inbox", r.message(99, { subject: "Subject 99" }));
    r.embedder.gate = undefined;
    await r.jobs.resume(started.job.id);
    await waitDone(r);

    const done = (await r.jobs.get(started.job.id))!;
    expect(done.status).toBe("done");
    expect(done.counts).toMatchObject({ processed: 21, total: 21, embedded: 21 });
    const subjects = r.embedder.inputs.map((t) => t.split("\n")[0]!);
    expect(subjects).toContain("Subject 99");
    expect(new Set(subjects).size).toBe(subjects.length); // no message embedded twice
    expect(subjects).toHaveLength(21);
    expect(await r.vectors.count()).toBe(21);
  });

  it("a resume with nothing new behind the checkpoint embeds nothing extra", async () => {
    const r = rig({ batchSize: 8 });
    r.addMessages(20);
    r.embedder.gate = async (call, signal) => {
      if (call === 2) await new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    const started = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (started.status !== "started") throw new Error("not started");
    for (let i = 0; i < 50 && r.embedder.reached < 2; i++) await r.flush();
    await r.jobs.pause(started.job.id);
    await waitDone(r);
    r.embedder.gate = undefined;
    await r.jobs.resume(started.job.id);
    await waitDone(r);
    expect((await r.jobs.get(started.job.id))!.counts).toMatchObject({ processed: 20, total: 20, embedded: 20 });
    expect(r.embedder.inputs).toHaveLength(20);
  });
});

describe("the scan and the messages it re-keys", () => {
  it("a message moved to a folder whose id sorts later is counted once: checked 1, moved 1", async () => {
    const r = rig();
    const [uid] = r.addMessages(1, "/Archive");
    await r.indexing.start({ scope: r.scope(["/Archive"]) }, r.interactive());
    await waitDone(r);
    expect(await r.vectors.count()).toBe(1);
    r.mailbox.moveUid(uid!, "acct", "/Inbox"); // ["acct","/Inbox",...] sorts after ["acct","/Archive",...]
    expect(await r.indexing.scan({ actions: r.interactive() })).toEqual({ checked: 1, deleted: 0, moved: 0 + 1, ambiguous: 0, unresolved: 0 });
    expect(await r.vectors.count()).toBe(1);
  });
});

describe("selections of finished or vanished jobs", () => {
  it("a selection left behind by a crash between the done write and completed() is gone after the next runtime start-up; live ones stay", async () => {
    const r = rig({ batchSize: 4 });
    r.addMessages(10);
    const finished = await r.indexing.start({ scope: r.scope(), limit: 6 }, r.interactive());
    if (finished.status !== "started") throw new Error("not started");
    await waitDone(r);
    expect((await r.jobs.get(finished.job.id))!.status).toBe("done");
    expect(await r.records.get(INDEX_SELECTION_COLLECTION, finished.job.id)).toBeUndefined();
    // The state a crash leaves: the job is done, its selection was never deleted.
    const leftover = { epoch: 0, items: [] };
    await r.records.put(INDEX_SELECTION_COLLECTION, finished.job.id, leftover);
    await r.records.put(INDEX_SELECTION_COLLECTION, "index:vanished", leftover); // a job record that no longer exists

    // A paused limited job keeps its selection (it is resumable within its limit).
    const base = r.embedder.calls.length;
    r.embedder.gate = async (call, signal) => {
      if (call === base + 2) await new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    const paused = await r.indexing.start({ scope: r.scope(), limit: 9 }, r.interactive());
    if (paused.status !== "started") throw new Error("not started");
    for (let i = 0; i < 50 && r.embedder.reached < base + 2; i++) await r.flush();
    await r.jobs.pause(paused.job.id);
    await waitDone(r);
    expect(await r.records.get(INDEX_SELECTION_COLLECTION, paused.job.id)).toBeDefined();
    await r.jobs.dispose();

    const next = r.build();
    await next.jobs.resumeAll({ startup: true });
    await waitDone(r, next.jobs);
    expect(await r.records.get(INDEX_SELECTION_COLLECTION, finished.job.id)).toBeUndefined();
    expect(await r.records.get(INDEX_SELECTION_COLLECTION, "index:vanished")).toBeUndefined();
    expect(await r.records.get(INDEX_SELECTION_COLLECTION, paused.job.id)).toBeDefined();
    expect((await next.jobs.get(paused.job.id))!.status).toBe("paused");
  });
});
