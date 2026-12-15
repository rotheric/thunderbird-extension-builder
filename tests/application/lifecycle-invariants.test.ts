// Gate-remediation tests (round 4): the job lifecycle invariants written at the top of src/application/job-runner.ts.
//   (a) egress requires persisted progress   (b) every effect is gated immediately before it
//   (c) clear() invalidates all in-flight work   (d) per-wake work is bounded and resumable across instances
import { describe, expect, it } from "vitest";
import { INDEX_SELECTION_COLLECTION, INDEX_WORKFLOW_ID, MAX_RUNS_WITHOUT_PROGRESS, QUARANTINE_MAX_ATTEMPTS, messageKey, type JobBatchContext, type JobHandler } from "../../src/application";
import type { JobRecord, JobStore, Logger, MailRef, PermissionGate, RecordStore, VectorStore } from "../../src/domain";
import { createInMemoryJobStore } from "../doubles/job-store";
import { fakeVector, rig } from "./index-rig";

const ticks = async (n = 40) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};
const waitDone = async (r: ReturnType<typeof rig>, jobs = r.jobs) => {
  await jobs.idle();
  await r.flush();
};
const workflowActions = (r: ReturnType<typeof rig>) => r.guarded.workflowScope(INDEX_WORKFLOW_ID).actions;
const hangUntilAborted = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
/** A job store that rejects the writes that move a checkpoint or finish a job while `broken()` (the start write still works). */
const unwritableCheckpoints =
  (broken: () => boolean) =>
  (inner: JobStore): JobStore => ({
    ...inner,
    update: (id, fn) =>
      inner.update(id, (cur) => {
        const next = fn(cur);
        if (broken() && cur && next && (next.status === "failed" || next.status === "done" || JSON.stringify(next.checkpoint) !== JSON.stringify(cur.checkpoint))) throw new Error("disk full");
        return next;
      }),
  });

describe("(a) egress requires persisted progress: every run writes before it reads or sends", () => {
  it("a store that stops taking writes after the first embedding request: six fresh wakes send nothing more", async () => {
    let broken = false;
    const r = rig({
      batchSize: 4,
      wrapJobStore: (inner) => ({ ...inner, update: (id, fn) => (broken ? Promise.reject(new Error("disk full")) : inner.update(id, fn)) }),
    });
    r.addMessages(20);
    r.embedder.gate = async () => {
      broken = true; // the first request leaves; from now on no write is taken
    };
    await r.indexing.start({ scope: r.scope() }, r.interactive());
    await waitDone(r);
    await ticks();
    expect(r.embedder.calls).toHaveLength(1);
    // The job is `running` in the store. Each wake is a fresh runner instance with an empty memory.
    for (let wake = 0; wake < 6; wake++) {
      const next = r.build();
      await next.jobs.resumeAll();
      await waitDone(r, next.jobs);
      await ticks();
      r.clock.advanceMinutes(10);
    }
    expect(r.embedder.calls).toHaveLength(1);
    expect(r.embedder.reached).toBe(1);
    expect(r.mailbox.calls.open).toHaveLength(0);
  });

  it("a wake with an unwritable store holds the job and does not call runBatch at all", async () => {
    let broken = false;
    const r = rig({ wrapJobStore: (inner) => ({ ...inner, update: (id, fn) => (broken ? Promise.reject(new Error("disk full")) : inner.update(id, fn)) }) });
    let batches = 0;
    const handler: JobHandler = {
      kind: "spin",
      async runBatch(ctx: JobBatchContext) {
        batches++;
        broken = true;
        return { checkpoint: { n: batches }, counts: ctx.job.counts, done: false };
      },
    };
    r.jobs.register(handler);
    await r.jobs.submit({ id: "spin:1", kind: "spin", params: {} });
    await waitDone(r);
    expect(batches).toBe(1);
    for (let wake = 0; wake < 4; wake++) {
      const next = r.build();
      next.jobs.register(handler);
      await next.jobs.resumeAll();
      await waitDone(r, next.jobs);
    }
    expect(batches).toBe(1);
  });

  it("a job that starts runs without ever checkpointing fails persistently (no_progress) after a bounded number of runs, across instances", async () => {
    const r = rig();
    let batches = 0;
    const handler: JobHandler = {
      kind: "hang",
      // An event page that idles out inside its first batch, every time.
      runBatch: (ctx: JobBatchContext) => (batches++, hangUntilAborted(ctx.signal)),
    };
    r.jobs.register(handler);
    await r.jobs.submit({ id: "hang:1", kind: "hang", params: {} });
    await r.flush();
    await r.jobs.dispose();
    for (let wake = 1; wake < MAX_RUNS_WITHOUT_PROGRESS; wake++) {
      const next = r.build();
      next.jobs.register(handler);
      await next.jobs.resumeAll();
      await r.flush();
      await next.jobs.dispose();
    }
    expect(batches).toBe(MAX_RUNS_WITHOUT_PROGRESS);
    expect((await createInMemoryJobStore(r.jobBacking).get("hang:1"))!.status).toBe("running");
    const last = r.build();
    last.jobs.register(handler);
    await last.jobs.resumeAll();
    await waitDone(r, last.jobs);
    expect(batches).toBe(MAX_RUNS_WITHOUT_PROGRESS); // the next wake did not run it
    expect(await last.jobs.get("hang:1")).toMatchObject({ status: "failed", failure: { kind: "no_progress" } });
    // It is failed for good: more wakes start nothing; a user start gives it a new bound.
    const again = r.build();
    again.jobs.register(handler);
    await again.jobs.resumeAll();
    await waitDone(r, again.jobs);
    expect(batches).toBe(MAX_RUNS_WITHOUT_PROGRESS);
    await again.jobs.resume("hang:1");
    await r.flush();
    expect(batches).toBe(MAX_RUNS_WITHOUT_PROGRESS + 1);
    await again.jobs.dispose();
  });

  it("a checkpoint resets the counter: runs that make progress are never counted against the bound", async () => {
    const r = rig();
    let batches = 0;
    const handler: JobHandler = {
      kind: "slow",
      async runBatch(ctx: JobBatchContext) {
        batches++;
        if (batches % 2 === 1) return { checkpoint: { n: batches }, counts: ctx.job.counts, done: false };
        return hangUntilAborted(ctx.signal); // every second batch is interrupted by the idle timeout
      },
    };
    r.jobs.register(handler);
    await r.jobs.submit({ id: "slow:1", kind: "slow", params: {} });
    await r.flush();
    await r.jobs.dispose();
    for (let wake = 0; wake < MAX_RUNS_WITHOUT_PROGRESS * 3; wake++) {
      const next = r.build();
      next.jobs.register(handler);
      await next.jobs.resumeAll();
      await r.flush();
      await next.jobs.dispose();
    }
    expect((await createInMemoryJobStore(r.jobBacking).get("slow:1"))!.status).toBe("running");
    expect(batches).toBeGreaterThan(MAX_RUNS_WITHOUT_PROGRESS * 3);
  });
});

describe("a quarantine entry does not outlive the reason for it", () => {
  /** A job whose records cannot be written: held until QUARANTINE_MAX_ATTEMPTS is used up. Returns the rig and a counter of batches. */
  async function maxedOut(options: { logger?: Logger } = {}) {
    let broken = true;
    const r = rig({ wrapJobStore: unwritableCheckpoints(() => broken), ...options });
    const state = { batches: 0 };
    const handler: JobHandler = {
      kind: "spin",
      async runBatch(ctx: JobBatchContext) {
        state.batches++;
        await new Promise((resolve) => setTimeout(resolve, 0)); // a batch that completes would otherwise starve the timers of a test
        return { checkpoint: { n: state.batches }, counts: { ...ctx.job.counts, processed: state.batches }, done: false };
      },
    };
    r.jobs.register(handler);
    await r.jobs.submit({ id: "spin:1", kind: "spin", params: {} });
    await waitDone(r);
    for (let step = 0; step < 10; step++) {
      r.clock.advanceMinutes(2 ** step);
      await r.jobs.resumeAll();
      await waitDone(r);
      await ticks(10);
    }
    expect(state.batches).toBe(QUARANTINE_MAX_ATTEMPTS);
    broken = false; // the store recovers
    return { r, state, handler, store: createInMemoryJobStore(r.jobBacking), recover: () => (broken = false), breakAgain: () => (broken = true) };
  }

  it.each([
    ["rebuild", (r: ReturnType<typeof rig>) => r.jobs.rebuild("spin:1")],
    ["resume", (r: ReturnType<typeof rig>) => r.jobs.resume("spin:1")],
    ["submit", (r: ReturnType<typeof rig>) => r.jobs.submit({ id: "spin:1", kind: "spin", params: {} })],
  ])("maxed out, the store recovers, the job was stopped elsewhere, the user restarts it by %s: it runs", async (_name, restart) => {
    const { r, state, store } = await maxedOut();
    await store.update("spin:1", (cur) => ({ ...cur!, status: "cancelled" })); // another page (or an earlier session) stopped it
    const before = state.batches;
    await restart(r);
    await r.flush();
    await r.jobs.dispose(); // the spin handler never finishes
    expect(state.batches).toBeGreaterThan(before);
  });

  it("maxed out, then cancel and start again: it runs", async () => {
    const { r, state } = await maxedOut();
    await r.jobs.cancel("spin:1");
    const before = state.batches;
    await r.jobs.submit({ id: "spin:1", kind: "spin", params: {} });
    await r.flush();
    await r.jobs.dispose();
    expect(state.batches).toBeGreaterThan(before);
  });

  it("clearAll forgets every hold: the same id started again afterwards is not held", async () => {
    const { r, state, store } = await maxedOut();
    await store.update("spin:1", (cur) => ({ ...cur!, status: "done" })); // not something clearAll cancels
    await r.jobs.clearAll();
    const before = state.batches;
    await r.jobs.submit({ id: "spin:1", kind: "spin", params: {} });
    await r.flush();
    await r.jobs.dispose();
    expect(state.batches).toBeGreaterThan(before);
  });

  it("a recovered store ends the hold: the next failure counts from one again", async () => {
    const attempts: number[] = [];
    const logger: Logger = { debug() {}, info() {}, error() {}, warn: (message: string, fields?: Record<string, unknown>) => void (message.includes("held back") && attempts.push(fields!.attempts as number)) } as unknown as Logger;
    let broken = false;
    const r = rig({ wrapJobStore: unwritableCheckpoints(() => broken), logger });
    let batches = 0;
    const handler: JobHandler = {
      kind: "flaky",
      async runBatch(ctx: JobBatchContext) {
        batches++;
        if (batches === 2 || batches === 4) broken = true; // the store breaks while these batches run
        if (batches === 3) broken = false;
        return { checkpoint: { n: batches }, counts: ctx.job.counts, done: false };
      },
    };
    r.jobs.register(handler);
    await r.jobs.submit({ id: "flaky:1", kind: "flaky", params: {} });
    await waitDone(r);
    await ticks();
    expect(attempts).toEqual([1]); // batch 2 could not be recorded
    broken = false;
    r.clock.advanceMinutes(2);
    await r.jobs.resumeAll(); // batch 3 is recorded (the store took a write), batch 4 breaks it again
    await waitDone(r);
    await ticks();
    expect(batches).toBe(4);
    expect(attempts).toEqual([1, 1]);
  });
});

describe("(b) every effect is gated immediately before it", () => {
  /** A rig whose mail permission is withdrawn the moment the first message has been read. */
  function revokedWhileReading() {
    let granted = true;
    const permissions: PermissionGate = { has: async () => granted, request: async () => granted };
    const r = rig({ permissions, batchSize: 4 });
    const read = r.mail.read.bind(r.mail);
    r.mail.read = (async (...args: Parameters<typeof read>) => {
      const out = await read(...args);
      granted = false;
      return out;
    }) as typeof r.mail.read;
    return r;
  }

  it("a permission withdrawn while the batch reads: indexMessages fails permission_denied and the provider is never called", async () => {
    const r = revokedWhileReading();
    r.addMessages(3);
    const refs = await r.refsOf();
    await expect(r.indexing.indexMessages(refs, { actions: workflowActions(r) })).rejects.toMatchObject({ failure: { kind: "permission_denied" } });
    expect(r.embedder.reached).toBe(0);
    expect(await r.vectors.count()).toBe(0);
  });

  it("a permission withdrawn while a job's batch reads: the job fails permission_denied, nothing is sent, nothing is written", async () => {
    const r = revokedWhileReading();
    r.addMessages(6);
    const started = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (started.status !== "started") throw new Error("not started");
    await waitDone(r);
    expect(await r.jobs.get(started.job.id)).toMatchObject({ status: "failed", failure: { kind: "permission_denied" } });
    expect(r.embedder.reached).toBe(0);
    expect(await r.vectors.count()).toBe(0);
  });

  it("a permission withdrawn between the provider's answer and the vector write: nothing is written", async () => {
    let granted = true;
    const r = rig({ permissions: { has: async () => granted, request: async () => granted } });
    r.addMessages(2);
    const refs = await r.refsOf();
    r.embedder.hold = async () => {
      granted = false; // after the request left, before the answer is stored
    };
    await expect(r.indexing.indexMessages(refs, { actions: workflowActions(r) })).rejects.toMatchObject({ failure: { kind: "permission_denied" } });
    expect(await r.vectors.count()).toBe(0);
  });

  describe("the scan, after the resolution of the last record and immediately before it deletes or re-keys", () => {
    async function indexedThree() {
      const r = rig();
      const uids = r.addMessages(3);
      await r.indexing.start({ scope: r.scope() }, r.interactive());
      await waitDone(r);
      const records = await r.vectors.list();
      const last = records.at(-1)!;
      const number = Number(/\d+/.exec((last.metadata.ref as unknown as MailRef).messageId!)![0]);
      r.mailbox.delete(uids[number - 1]!); // the last record's message is gone: a delete is due
      return { r, last };
    }
    const afterResolving = (r: ReturnType<typeof rig>, last: { metadata: { ref?: unknown } }, then: () => void) => {
      const lastKey = messageKey(last.metadata.ref as MailRef);
      const resolve = r.resolver.resolve.bind(r.resolver);
      r.resolver.resolve = async (ref, options) => {
        const out = await resolve(ref, options);
        if (messageKey(ref) === lastKey) then();
        return out;
      };
    };

    it("a permission withdrawn during that resolution: no delete", async () => {
      let granted = true;
      const r0 = rig({ permissions: { has: async () => granted, request: async () => granted } });
      const uids = r0.addMessages(3);
      await r0.indexing.start({ scope: r0.scope() }, r0.interactive());
      await waitDone(r0);
      const last = (await r0.vectors.list()).at(-1)!;
      r0.mailbox.delete(uids[Number(/\d+/.exec((last.metadata.ref as unknown as MailRef).messageId!)![0]) - 1]!);
      afterResolving(r0, last, () => (granted = false));
      await expect(r0.indexing.scan({ actions: r0.interactive() })).rejects.toMatchObject({ failure: { kind: "permission_denied" } });
      expect(await r0.vectors.count()).toBe(3);
    });

    it("the scan cancelled during that resolution: no delete", async () => {
      const { r, last } = await indexedThree();
      const controller = new AbortController();
      afterResolving(r, last, () => controller.abort());
      await expect(r.indexing.scan({ actions: r.interactive(), signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
      expect(await r.vectors.count()).toBe(3);
    });

    it("the authority revoked during that resolution: no delete", async () => {
      const { r, last } = await indexedThree();
      const scope = r.guarded.workflowScope(INDEX_WORKFLOW_ID);
      afterResolving(r, last, () => scope.revoke());
      await expect(r.indexing.scan({ actions: scope.actions })).rejects.toMatchObject({ failure: { kind: "revoked" } });
      expect(await r.vectors.count()).toBe(3);
    });

    it("a permission withdrawn during the resolution of a moved message: nothing is re-keyed and nothing deleted", async () => {
      let granted = true;
      const r = rig({ permissions: { has: async () => granted, request: async () => granted } });
      const [uid] = r.addMessages(1, "/Archive");
      await r.indexing.start({ scope: r.scope(["/Archive"]) }, r.interactive());
      await waitDone(r);
      const [before] = await r.vectors.list();
      r.mailbox.moveUid(uid!, "acct", "/Inbox");
      afterResolving(r, before!, () => (granted = false));
      await expect(r.indexing.scan({ actions: r.interactive() })).rejects.toMatchObject({ failure: { kind: "permission_denied" } });
      expect((await r.vectors.list()).map((v) => v.id)).toEqual([before!.id]);
    });

    it("a permission withdrawn during the resolution of a moved message whose destination is already indexed: the old vector is not dropped", async () => {
      let granted = true;
      const r = rig({ permissions: { has: async () => granted, request: async () => granted } });
      const [uid] = r.addMessages(1, "/Archive");
      await r.indexing.start({ scope: r.scope(["/Archive"]) }, r.interactive());
      await waitDone(r);
      const [old] = await r.vectors.list();
      r.mailbox.moveUid(uid!, "acct", "/Inbox");
      await r.indexing.start({ scope: r.scope(["/Inbox"]) }, r.interactive()); // the moved copy is indexed on its own
      await waitDone(r);
      expect(await r.vectors.count()).toBe(2);
      afterResolving(r, old!, () => (granted = false));
      await expect(r.indexing.scan({ actions: r.interactive() })).rejects.toMatchObject({ failure: { kind: "permission_denied" } });
      expect(await r.vectors.count()).toBe(2);
    });
  });
});

describe("(c) clear() invalidates all in-flight work", () => {
  /** An embedder that ignores the abort signal and answers when released: the provider's answer arrives after clear(). */
  function pendingEmbed(r: ReturnType<typeof rig>) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    r.embedder.embed = async (texts) => {
      r.embedder.calls.push([...texts]);
      await released;
      return texts.map((t) => Float32Array.from(fakeVector(t)));
    };
    return release;
  }

  it("a direct indexMessages call with a pending embed: clear() resolves it, and the vector count is 0", async () => {
    const r = rig();
    r.addMessages(3);
    const refs = await r.refsOf();
    const release = pendingEmbed(r);
    const direct = r.indexing.indexMessages(refs, { actions: workflowActions(r) });
    const outcome = direct.then(() => "finished", (error: unknown) => error);
    for (let i = 0; i < 50 && r.embedder.calls.length === 0; i++) await r.flush();
    expect(r.embedder.calls).toHaveLength(1);
    let settled = false;
    const cleared = r.indexing.clear().then(() => (settled = true));
    await r.flush();
    expect(settled).toBe(false); // clear() waits for the call it invalidated: nothing of it is still running when the stores are emptied
    release(); // the provider answers after clear() began
    await cleared;
    expect(await outcome).not.toBe("finished");
    expect(await r.vectors.count()).toBe(0);
    expect(await r.records.list(INDEX_SELECTION_COLLECTION)).toEqual([]);
  });

  it("clear() aborts a pending request instead of waiting for a slow provider", async () => {
    const r = rig();
    r.addMessages(3);
    const refs = await r.refsOf();
    r.embedder.hold = (_call, signal) => hangUntilAborted(signal!); // a provider that honours the abort and otherwise never answers
    const direct = r.indexing.indexMessages(refs, { actions: workflowActions(r) });
    const outcome = direct.then(() => "finished", (error: unknown) => error);
    for (let i = 0; i < 50 && r.embedder.calls.length === 0; i++) await r.flush();
    await r.indexing.clear(); // returns without anyone answering the request
    expect(await outcome).toMatchObject({ message: "cleared" });
    expect(await r.vectors.count()).toBe(0);
  });

  it("a scan re-key whose resolution is pending: clear() ends the scan, and no vector reappears", async () => {
    const r = rig();
    const [uid] = r.addMessages(1, "/Archive");
    await r.indexing.start({ scope: r.scope(["/Archive"]) }, r.interactive());
    await waitDone(r);
    r.mailbox.moveUid(uid!, "acct", "/Inbox");
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const resolve = r.resolver.resolve.bind(r.resolver);
    let resolving = false;
    r.resolver.resolve = async (ref, options) => {
      const out = await resolve(ref, options);
      resolving = true;
      await released; // ignores the signal: the answer comes back after clear() began
      return out;
    };
    const scan = r.indexing.scan({ actions: r.interactive() });
    const outcome = scan.then(() => "finished", (error: unknown) => error);
    for (let i = 0; i < 50 && !resolving; i++) await r.flush();
    const cleared = r.indexing.clear();
    await r.flush();
    release();
    await cleared;
    expect(await outcome).not.toBe("finished");
    expect(await r.vectors.count()).toBe(0);
  });

  it("a batch run directly (not through clear's own bookkeeping) cannot write after clear(): the generation moved", async () => {
    const r = rig();
    r.addMessages(3);
    const started = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (started.status !== "started") throw new Error("not started");
    await waitDone(r);
    const job = (await createInMemoryJobStore(r.jobBacking).get(started.job.id))!;
    await r.vectors.clear();
    const release = pendingEmbed(r);
    const never = new AbortController(); // nobody aborts this batch
    const batch = r.indexing.runBatch({ job: { ...job, status: "running", checkpoint: null, counts: { total: 0, processed: 0, embedded: 0, reused: 0, skipped: 0 } } as JobRecord, signal: never.signal, actions: workflowActions(r), bindParams: async () => undefined });
    const outcome = batch.then(() => "finished", (error: unknown) => error);
    for (let i = 0; i < 50 && r.embedder.calls.length === 0; i++) await r.flush();
    await r.indexing.clear();
    release();
    expect(await outcome).toMatchObject({ failure: { kind: "cleared" } });
    expect(await r.vectors.count()).toBe(0);
  });

  it("a registered job in flight with an embed that ignores the abort: clear() waits, and nothing is written afterwards", async () => {
    const r = rig({ batchSize: 4 });
    r.addMessages(10);
    const release = pendingEmbed(r);
    const started = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (started.status !== "started") throw new Error("not started");
    for (let i = 0; i < 50 && r.embedder.calls.length === 0; i++) await r.flush();
    const cleared = r.indexing.clear();
    await r.flush();
    release();
    await cleared;
    await r.flush();
    expect(await r.vectors.count()).toBe(0);
    expect(await r.jobs.list()).toEqual([]);
    expect(await r.records.list(INDEX_SELECTION_COLLECTION)).toEqual([]);
  });
});

describe("(d) the backfill of a resumed unlimited job is bounded and resumes where it stopped", () => {
  /** Counts what the service asks of the vector store. */
  function counting() {
    const calls = { get: 0, idsInSpace: 0 };
    const wrap = (inner: VectorStore): VectorStore => ({
      ...inner,
      get: (id) => (calls.get++, inner.get(id)),
      idsInSpace: (space) => (calls.idsInSpace++, inner.idsInSpace(space)),
    });
    return { calls, wrap };
  }
  const subjectOf = (text: string) => text.split("\n")[0]!;
  const suspendedAfterFirstBatch = async (r: ReturnType<typeof rig>) => {
    const base = r.embedder.calls.length;
    r.embedder.gate = async (call, signal) => {
      if (call === base + 2) await hangUntilAborted(signal!);
    };
    const started = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (started.status !== "started") throw new Error("not started");
    for (let i = 0; i < 50 && r.embedder.reached < base + 2; i++) await r.flush();
    await r.jobs.pause(started.job.id);
    await waitDone(r);
    r.embedder.gate = undefined;
    return started.job.id;
  };

  it("the lookup is one keys-only read: the vector store sees one idsInSpace and a get only per message the batches handle", async () => {
    const { calls, wrap } = counting();
    const r = rig({ batchSize: 40, wrapVectors: wrap });
    r.addMessages(120);
    const id = await suspendedAfterFirstBatch(r);
    expect((await r.jobs.get(id))!.counts.processed).toBe(40);
    expect(calls.idsInSpace).toBe(0);
    calls.get = 0;
    r.mailbox.add("acct", "/Inbox", r.message(999, { subject: "Subject 999" })); // sorts before the checkpoint
    await r.jobs.resume(id);
    await waitDone(r);
    expect((await r.jobs.get(id))!.status).toBe("done");
    expect(calls.idsInSpace).toBe(1);
    // 40 items lie behind the checkpoint: one lookup per candidate would add 40 gets. The batches themselves get once per message they handle: 1 backfilled + 80 left.
    expect(calls.get).toBe(81);
  });

  it("a backfill interrupted mid-way is continued by the next instance, not restarted: no message is embedded twice", async () => {
    const r = rig({ batchSize: 4 });
    r.addMessages(12);
    const id = await suspendedAfterFirstBatch(r);
    expect((await r.jobs.get(id))!.counts.processed).toBe(4);
    for (let n = 100; n < 110; n++) r.mailbox.add("acct", "/Inbox", r.message(n, { subject: `Subject ${n}` })); // 10 arrivals behind the checkpoint
    // The resumed run backfills in batches of 4; the second backfill batch hangs and the event page is suspended.
    const base = r.embedder.calls.length;
    r.embedder.gate = async (call, signal) => {
      if (call === base + 2) await hangUntilAborted(signal!);
    };
    await r.jobs.resume(id);
    for (let i = 0; i < 50 && r.embedder.reached < base + 2; i++) await r.flush();
    await r.jobs.dispose();
    r.embedder.gate = undefined;
    const written = await r.vectors.count();
    expect(written).toBe(4 + 4); // the first batch and the first backfill batch
    const next = r.build();
    await next.jobs.resumeAll();
    await waitDone(r, next.jobs);
    expect((await next.jobs.get(id))!.status).toBe("done");
    const subjects = r.embedder.inputs.map(subjectOf);
    expect(subjects).toHaveLength(22);
    expect(new Set(subjects).size).toBe(22); // nothing embedded twice
    expect(await r.vectors.count()).toBe(22);
  });
});

describe("(d) the start-up sweep reads no values, runs at start-up only, and never removes a newer generation", () => {
  /** A RecordStore that records which methods the sweep uses. */
  function spied() {
    const used: string[] = [];
    const wrap = (inner: RecordStore): RecordStore =>
      new Proxy(inner, {
        get(target, name: string) {
          const member = (target as unknown as Record<string, unknown>)[name];
          return typeof member === "function"
            ? (...args: unknown[]) => {
                used.push(name);
                return (member as (...a: unknown[]) => unknown).apply(target, args);
              }
            : member;
        },
      });
    return { used, wrap };
  }
  const job = (id: string, status: JobRecord["status"], epoch = 0): JobRecord => ({ id, kind: "index", status, checkpoint: null, params: null, counts: { total: 0, processed: 0, embedded: 0, reused: 0, skipped: 0 }, epoch, createdAt: 1, updatedAt: 1 });

  it("lists keys, reads no selection, removes the orphans and keeps the live ones", async () => {
    const { used, wrap } = spied();
    const r = rig({ wrapRecords: wrap });
    const big = { epoch: 0, items: Array.from({ length: 50 }, () => ["d", "a", "f", null, "fp", 1]) };
    const jobs = createInMemoryJobStore(r.jobBacking);
    await jobs.put(job("index:done", "done"));
    await jobs.put(job("index:paused", "paused"));
    for (const key of ["index:done", "index:paused", "index:gone"]) await r.records.put(INDEX_SELECTION_COLLECTION, key, big);
    const next = r.build();
    await next.jobs.resumeAll({ startup: true });
    await waitDone(r, next.jobs);
    expect((await r.records.list(INDEX_SELECTION_COLLECTION)).map((e) => e.key)).toEqual(["index:paused"]);
    expect(used).toContain("listKeys");
    expect(used).not.toContain("list"); // no value was read to find the keys
    expect(used).not.toContain("get");
  });

  it("a wake alarm or a plain event-page start never sweeps; a start-up sweeps once per instance", async () => {
    const { used, wrap } = spied();
    const r = rig({ wrapRecords: wrap });
    const next = r.build();
    for (let i = 0; i < 4; i++) await next.jobs.resumeAll();
    expect(used).toEqual([]);
    await next.jobs.resumeAll({ startup: true });
    await next.jobs.resumeAll({ startup: true });
    expect(used).toEqual(["listKeys"]);
  });

  it("a rebuild between the listing and the delete keeps the new generation's selection", async () => {
    const r = rig({ batchSize: 4 });
    r.addMessages(10);
    const finished = await r.indexing.start({ scope: r.scope(), limit: 6 }, r.interactive());
    if (finished.status !== "started") throw new Error("not started");
    await waitDone(r);
    expect((await r.jobs.get(finished.job.id))!.status).toBe("done");
    await r.records.put(INDEX_SELECTION_COLLECTION, finished.job.id, { epoch: 0, items: [] }); // the leftover a crash would have left
    await r.vectors.clear(); // the rebuilt job has to embed again, so it stays unfinished while its selection exists
    const base = r.embedder.calls.length;
    r.embedder.gate = async (call, signal) => {
      if (call === base + 1) await hangUntilAborted(signal!);
    };
    const snapshot = await createInMemoryJobStore(r.jobBacking).list(); // what the sweep saw: done, generation 0
    await r.indexing.sweep(async () => {
      await r.jobs.rebuild(finished.job.id); // generation 1 starts and stores its selection before the delete
      for (let i = 0; i < 50 && (((await r.records.get(INDEX_SELECTION_COLLECTION, finished.job.id)) as { epoch: number } | undefined)?.epoch ?? 0) !== 1; i++) await r.flush();
      return snapshot;
    });
    const kept = (await r.records.get(INDEX_SELECTION_COLLECTION, finished.job.id)) as { epoch: number; items: unknown[] } | undefined;
    expect(kept?.epoch).toBe(1);
    expect(kept?.items).toHaveLength(6);
    await r.jobs.dispose();
  });

  it("user operations that create or restart jobs wait for the start-up sweep", async () => {
    const r = rig();
    let release!: () => void;
    const open = new Promise<void>((resolve) => (release = resolve));
    r.jobs.register({ kind: "noop", runBatch: async (ctx) => ({ checkpoint: null, counts: ctx.job.counts, done: true }), sweep: () => open });
    const sweeping = r.jobs.resumeAll({ startup: true });
    let submitted = false;
    const submit = r.jobs.submit({ id: "noop:1", kind: "noop", params: {} }).then(() => (submitted = true));
    await ticks(10);
    expect(submitted).toBe(false);
    release();
    await Promise.all([sweeping, submit]);
    expect(submitted).toBe(true);
  });
});
