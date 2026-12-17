import { describe, expect, it, afterEach } from "vitest";
import { ClearInProgressError, FUTURE_INDEXING_KEY, MODEL_SETTINGS_KEYS, ONBOARDING_KEY, OnboardingStore, type OnboardingFlow, AlarmScheduler, ClearLatch, DefaultExecutionPolicy, INDEX_JOB_KIND, JobRunner, McpStaleSelectionError, STOP_OTHER_NOTE, createGuardedActions, type JobBatchContext, type JobHandler } from "../../src/application";
import { type SettingsStorage, emptyCounts, type JobHold, type JobRecord, type JobStore } from "../../src/domain";
import { MemorySettingsStorage } from "../doubles/settings-storage";
import { folder, settle, world, type World, EMB_URL } from "./onboarding-rig";
import { IDBFactory } from "fake-indexeddb";
import { compose } from "../../src/composition";
import { startMockMcp, type MockMcp } from "../mock-mcp-server";
import { allowAllOrigins } from "../doubles/origins";
import { createInMemoryJobStore } from "../doubles/job-store";
import { standardMailbox } from "../doubles/mailbox";
import { FakeAlarms, FakeClock, RecordingMailActions, RecordingMcpClient, ScriptedConfirmation, rawExtras } from "../doubles/ports";

describe("Confirmation and rollback", () => {
  // E2': the wizard's completion is a TRANSACTION. Snapshot: the reviewed choices are an immutable snapshot, sent with the confirmation and executed
  // exactly. Single write: the completion flag and the consent are ONE storage write. Rollback: it undoes exactly what this transaction created. The
  // clear barrier includes the completion that is still writing.

  const EMB = "https://emb.example.test/*";
  const hangUntilAborted = (_r: unknown, signal: AbortSignal | undefined) => new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
  const waitFor = async (check: () => boolean | Promise<boolean>): Promise<void> => {
    for (let i = 0; i < 300 && !(await check()); i++) await new Promise((r) => setTimeout(r, 10));
    expect(await check()).toBe(true);
  };
  const flushTimers = async (n = 12) => {
    for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
  };

  interface Gates {
    /** Rejects the onboarding or consent key in a write (set or setMany). */
    failOnboardingFlag: boolean;
    /** Called with each `setMany` before it is applied; its promise holds the write. */
    holdSetMany?: (items: Record<string, unknown>) => Promise<void>;
  }

  /** The world's storage with a switch that fails the completion flag's write and a hook that holds a `setMany` in flight. */
  function gatedStorage(w: World, gates: Gates): SettingsStorage {
    return {
      get: (k) => w.storage.get(k),
      keys: () => w.storage.keys(),
      remove: (k) => w.storage.remove(k),
      set: (k, v) => (gates.failOnboardingFlag && k === ONBOARDING_KEY ? Promise.reject(new Error("quota exceeded")) : w.storage.set(k, v)),
      setMany: async (items) => {
        await gates.holdSetMany?.(items);
        if (gates.failOnboardingFlag && ONBOARDING_KEY in items) throw new Error("quota exceeded");
        return w.storage.setMany(items);
      },
    };
  }

  async function wizard(w: World, options: { storage?: SettingsStorage; send?: (message: unknown, deliver: (m: unknown) => Promise<unknown>) => Promise<unknown>; fresh?: boolean } = {}) {
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.mailPermissions.grantRead();
    w.origins.granted.add(EMB);
    const background = w.background() && !options.fresh ? w.background()! : w.startBackground(options.storage ? { settingsStorage: options.storage } : {});
    const deliver = async (message: unknown) => (await background.handleJobMessage(message, true)) ?? (await background.handleSetupMessage(message, true));
    const page = w.startPage(options.send ? { send: (message) => options.send!(message, deliver) } : {});
    const flow: OnboardingFlow = page.createOnboarding();
    await flow.loadMail();
    return { background, page, flow };
  }
  async function choose(flow: OnboardingFlow, choices: { folders: Array<ReturnType<typeof folder>>; initial: Parameters<OnboardingFlow["setInitial"]>[0]; future: boolean }) {
    flow.selectFolders(choices.folders);
    flow.setInitial(choices.initial);
    flow.setFuture(choices.future);
    const review = await flow.review();
    expect(review.problems).toEqual([]);
    return review.snapshot;
  }

  describe("Snapshot: a confirmation executes exactly the review that was shown", () => {
    it("an edit made while the confirmation is pending changes nothing: the job and the consent are the snapshot's, and Back is refused", async () => {
      const w = world();
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const sent: Array<Record<string, unknown>> = [];
      let reached!: () => void;
      const atBackground = new Promise<void>((resolve) => (reached = resolve));
      const { background, page, flow } = await wizard(w, {
        send: async (message, deliver) => {
          if ((message as { type?: string }).type === "tbas.setup.onboarding-complete") {
            sent.push(message as Record<string, unknown>);
            reached();
            await held;
          }
          return deliver(message);
        },
      });
      const snapshot = await choose(flow, { folders: [folder("acct", "/Inbox")], initial: { kind: "all" }, future: true });

      const pending = flow.confirm(page.guarded.interactive(), snapshot);
      await atBackground;
      expect(flow.confirming).toBe(true);
      // The user (or a stale handler) edits everything while the confirmation is in flight.
      flow.selectFolders([folder("acct", "/Archive"), folder("other", "/Inbox")]);
      flow.setInitial({ kind: "none" });
      flow.setFuture(false);
      flow.goto("welcome");
      expect(flow.back()).toBe(flow.step);
      release();
      const outcome = await pending;

      expect(outcome).toMatchObject({ status: "completed", start: { status: "started" } });
      expect(sent[0]).toMatchObject({ initial: { folders: [folder("acct", "/Inbox")] }, future: { folders: [folder("acct", "/Inbox")] } });
      await settle(background);
      const jobs = await background.jobStore.list();
      expect(jobs).toHaveLength(1);
      expect(jobs[0]!.params).toMatchObject({ scope: { folders: [folder("acct", "/Inbox")] } });
      expect(await background.onboarding.future()).toMatchObject({ enabled: true, folders: [folder("acct", "/Inbox")] });
      // The wizard is editable again once it answered.
      expect(flow.confirming).toBe(false);
      expect(flow.folders).toEqual([folder("acct", "/Inbox")]); // the edits made while pending were refused, not applied
    });

    it("a review that is stale (the choices changed after it was shown) is review_changed: nothing is sent to the background, nothing started", async () => {
      const w = world();
      const sent: unknown[] = [];
      const { background, page, flow } = await wizard(w, { send: async (message, deliver) => (sent.push(message), deliver(message)) });
      const snapshot = await choose(flow, { folders: [folder("acct", "/Inbox")], initial: { kind: "all" }, future: false });
      sent.length = 0;
      flow.selectFolders([folder("acct", "/Inbox"), folder("acct", "/Archive")]); // the user went back and added a folder; the old review is still on screen

      const outcome = await flow.confirm(page.guarded.interactive(), snapshot);

      expect(outcome).toMatchObject({ status: "review_changed" });
      expect(sent).toEqual([]);
      expect(await background.jobStore.list()).toEqual([]);
      expect((await background.onboarding.state()).completed).toBe(false);
    });

    it("the snapshot is frozen and carries every reviewed choice", async () => {
      const w = world();
      const { flow } = await wizard(w);
      const snapshot = await choose(flow, { folders: [folder("acct", "/Inbox")], initial: { kind: "recent", n: "3" }, future: true });
      expect(snapshot).toMatchObject({ folders: [folder("acct", "/Inbox")], initial: { kind: "recent", limit: 3 }, future: true });
      expect(snapshot.destination).toEqual(expect.any(String));
      expect(Object.isFrozen(snapshot)).toBe(true);
      expect(Object.isFrozen(snapshot.folders)).toBe(true);
      flow.selectFolders([]);
      expect(snapshot.folders).toEqual([folder("acct", "/Inbox")]); // a later edit cannot reach into it
    });

    it("a second confirmation while one is pending is refused", async () => {
      const w = world();
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let reached!: () => void;
      const atBackground = new Promise<void>((resolve) => (reached = resolve));
      const { page, flow } = await wizard(w, { send: async (message, deliver) => ((message as { type?: string }).type === "tbas.setup.onboarding-complete" ? (reached(), await held, deliver(message)) : deliver(message)) });
      const snapshot = await choose(flow, { folders: [folder("acct", "/Inbox")], initial: { kind: "none" }, future: true });
      const first = flow.confirm(page.guarded.interactive(), snapshot);
      await atBackground;
      expect(await flow.confirm(page.guarded.interactive(), snapshot)).toMatchObject({ status: "blocked" });
      release();
      expect(await first).toMatchObject({ status: "completed" });
    });
  });

  describe("Single write: the flag and the consent are ONE storage write", () => {
    it("when the write fails the previous flag and the previous consent are fully intact, no new consent is active, and the wizard says it failed", async () => {
      const w = world();
      const gates: Gates = { failOnboardingFlag: false };
      const { background, page, flow } = await wizard(w, { storage: gatedStorage(w, gates) });
      // The first completion: the Inbox is opted in.
      expect(await flow.confirm(page.guarded.interactive(), await choose(flow, { folders: [folder("acct", "/Inbox")], initial: { kind: "none" }, future: true }))).toMatchObject({ status: "completed" });
      const flagBefore = structuredClone(w.storage.data.get(ONBOARDING_KEY));
      const consentBefore = structuredClone(w.storage.data.get(FUTURE_INDEXING_KEY));
      expect(consentBefore).toMatchObject({ enabled: true, folders: [folder("acct", "/Inbox")] });

      // Setup run again with other folders; the write of the flag fails (a quota error, say). Only the flag's write fails: with two writes the new consent would already be stored.
      gates.failOnboardingFlag = true;
      const again = page.createOnboarding();
      await again.loadMail();
      const outcome = await again.confirm(page.guarded.interactive(), await choose(again, { folders: [folder("acct", "/Archive")], initial: { kind: "none" }, future: true }));

      expect(outcome).toMatchObject({ status: "failed" });
      const message = (outcome as { message: string }).message;
      expect(message).toMatch(/the completion was not saved/);
      expect(message).toMatch(/earlier steps \(the model and embedding configuration\) are still stored/); // what DID persist is said
      expect(message).toMatch(/restored or left as they were/);
      expect(message).not.toMatch(/no indexing was left running/i); // never claimed: it was not verified
      expect(message).not.toMatch(/nothing was saved/i);
      expect(w.storage.data.get(ONBOARDING_KEY)).toEqual(flagBefore);
      expect(w.storage.data.get(FUTURE_INDEXING_KEY)).toEqual(consentBefore);
      expect(await background.onboarding.future()).toMatchObject({ enabled: true, folders: [folder("acct", "/Inbox")], epoch: (consentBefore as { epoch: number }).epoch });
    });

    it("OnboardingStore.complete writes both keys in one setMany call and never with a separate set", async () => {
      const calls: string[] = [];
      const inner = new MemorySettingsStorage();
      const storage: SettingsStorage = {
        get: (k) => inner.get(k),
        keys: () => inner.keys(),
        remove: (k) => inner.remove(k),
        set: (k, v) => (calls.push(`set ${k}`), inner.set(k, v)),
        setMany: (items) => (calls.push(`setMany ${Object.keys(items).sort().join(",")}`), inner.setMany(items)),
      };
      await new OnboardingStore(storage).complete({ at: 1, future: { enabled: true, folders: [folder("acct", "/Inbox")], enabledAt: 1 } });
      expect(calls).toEqual([`setMany ${[FUTURE_INDEXING_KEY, ONBOARDING_KEY].sort().join(",")}`]);
    });
  });

  describe("Rollback: a failed completion undoes exactly what it created", () => {
    it("a job that was already running before the confirmation is NOT cancelled when the store fails", async () => {
      const w = world({ fetchRoutes: { "https://emb.example.test": [hangUntilAborted] } });
      const gates: Gates = { failOnboardingFlag: false };
      const { background, page, flow } = await wizard(w, { storage: gatedStorage(w, gates) });
      const snapshot = await choose(flow, { folders: [folder("acct", "/Inbox")], initial: { kind: "all" }, future: false });
      // The same scope is already being indexed (started earlier, for instance by the previous run of the wizard).
      const earlier = await background.indexing.start({ scope: { folders: [folder("acct", "/Inbox")] }, ...(snapshot.destination === undefined ? {} : { expectedDestination: snapshot.destination }) }, background.guarded.interactive());
      if (earlier.status !== "started") throw new Error("not started");
      await waitFor(async () => (await background.jobs.get(earlier.job.id))?.status === "running");
      gates.failOnboardingFlag = true;

      const outcome = await flow.confirm(page.guarded.interactive(), snapshot);

      expect(outcome).toMatchObject({ status: "failed" });
      expect((await background.jobs.get(earlier.job.id))?.status).toBe("running"); // not this transaction's: left alone
      expect((await background.onboarding.state()).completed).toBe(false);
      await background.jobs.cancel(earlier.job.id);
      await settle(background);
    });

    it("a job this transaction created IS cancelled when the store fails (the control)", async () => {
      const w = world({ fetchRoutes: { "https://emb.example.test": [hangUntilAborted] } });
      const gates: Gates = { failOnboardingFlag: true };
      const { background, page, flow } = await wizard(w, { storage: gatedStorage(w, gates) });
      const outcome = await flow.confirm(page.guarded.interactive(), await choose(flow, { folders: [folder("acct", "/Inbox")], initial: { kind: "all" }, future: false }));
      expect(outcome).toMatchObject({ status: "failed" });
      const jobs = await background.jobStore.list();
      expect(jobs).toHaveLength(1);
      await waitFor(async () => (await background.jobStore.list())[0]!.status === "cancelled");
    });
  });

  describe("Running the wizard again for a finished job", () => {
    const messageIdsIndexed = async (c: Awaited<ReturnType<typeof wizard>>["background"]) => (await c.vectors.list()).map((v) => (v.metadata.ref as { messageId: string }).messageId).sort();

    it("the newest N include the messages that arrived since: the done job is restarted, and the outcome says so", async () => {
      const w = world();
      const { background, page, flow } = await wizard(w);
      const first = await flow.confirm(page.guarded.interactive(), await choose(flow, { folders: [folder("acct", "/Inbox")], initial: { kind: "recent", n: 3 }, future: false }));
      expect(first).toMatchObject({ status: "completed", start: { status: "started", how: "started" } });
      await settle(background);
      expect(await messageIdsIndexed(background)).toEqual(["inbox4@x.test", "inbox5@x.test", "inbox6@x.test"]);

      // Three newer messages arrive; the user runs the setup again with the same choices.
      for (const i of [7, 8, 9]) w.mailbox.add("acct", "/Inbox", { headerMessageId: `inbox${i}@x.test`, date: Date.UTC(2026, 10, i), author: "A <a@x.test>", subject: `inbox ${i}`, size: 100 + i, text: `Body inbox ${i}` });
      const again = page.createOnboarding();
      await again.loadMail();
      const second = await again.confirm(page.guarded.interactive(), await choose(again, { folders: [folder("acct", "/Inbox")], initial: { kind: "recent", n: 3 }, future: false }));
      expect(second).toMatchObject({ status: "completed", start: { status: "started", how: "restarted" } });
      await settle(background);

      const ids = await messageIdsIndexed(background);
      for (const id of ["inbox7@x.test", "inbox8@x.test", "inbox9@x.test"]) expect(ids).toContain(id);
    });

    it("an interrupted (cancelled) job resumes from its checkpoint instead, and a running one is reported unchanged", async () => {
      const w = world({ fetchRoutes: { "https://emb.example.test": [hangUntilAborted] } });
      const { background, flow } = await wizard(w);
      const snapshot = await choose(flow, { folders: [folder("acct", "/Inbox")], initial: { kind: "all" }, future: false });
      const request = { scope: { folders: [folder("acct", "/Inbox")] }, ...(snapshot.destination === undefined ? {} : { expectedDestination: snapshot.destination }) };
      const started = await background.indexing.start(request, background.guarded.interactive());
      if (started.status !== "started") throw new Error("not started");
      await waitFor(async () => (await background.jobs.get(started.job.id))?.status === "running");
      expect(await background.indexing.start({ ...request, restartDone: true }, background.guarded.interactive())).toMatchObject({ status: "started", how: "unchanged" });
      await background.jobs.cancel(started.job.id);
      await settle(background);
      expect(await background.indexing.start({ ...request, restartDone: true }, background.guarded.interactive())).toMatchObject({ status: "started", how: "resumed" });
      await background.jobs.cancel(started.job.id);
      await settle(background);
    });
  });

  describe("The clear barrier includes the onboarding completion", () => {
    it("a completion whose write is in flight when the clear starts: after `cleared` no onboarding flag and no consent key exists", async () => {
      const w = world();
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let inFlight!: () => void;
      const writing = new Promise<void>((resolve) => (inFlight = resolve));
      const gates: Gates = { failOnboardingFlag: false, holdSetMany: async () => (inFlight(), await held) };
      const { background, page, flow } = await wizard(w, { storage: gatedStorage(w, gates) });
      const snapshot = await choose(flow, { folders: [folder("acct", "/Inbox")], initial: { kind: "none" }, future: true });

      const completing = flow.confirm(page.guarded.interactive(), snapshot);
      await writing; // the completion is mid-write: past its latch check, inside the store's single write

      const clearing = background.handleSetupMessage({ type: "tbas.setup.clear-all", confirmed: true }, true);
      await flushTimers(); // the clear runs its steps while the write is still held
      release();
      const [outcome, cleared] = await Promise.all([completing, clearing]);

      expect(cleared).toMatchObject({ ok: true, clear: { status: "cleared" } });
      expect(outcome.status).not.toBe("review_changed");
      expect(w.storage.data.has(ONBOARDING_KEY)).toBe(false);
      expect(w.storage.data.has(FUTURE_INDEXING_KEY)).toBe(false);
      expect([...w.storage.data.keys()].filter((k) => k.startsWith("tbas."))).toEqual([]);
      expect(await background.onboarding.future()).toMatchObject({ enabled: false });
      void MODEL_SETTINGS_KEYS;
    });

    it("a mutation that was queued before the barrier commits nothing after it (store level)", async () => {
      const inner = new MemorySettingsStorage();
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let blocked = false;
      const storage: SettingsStorage = {
        get: (k) => inner.get(k),
        keys: () => inner.keys(),
        remove: (k) => inner.remove(k),
        setMany: (items) => inner.setMany(items),
        // The first write (the claim) is held, so the completion queues behind it.
        set: async (k, v) => {
          if (!blocked) {
            blocked = true;
            await held;
          }
          return inner.set(k, v);
        },
      };
      const store = new OnboardingStore(storage);
      const claim = store.claimOpen();
      const completion = store.complete({ at: 1, future: { enabled: true, folders: [folder("acct", "/Inbox")], enabledAt: 1 } });
      const refused = completion.then(() => "committed", (error: unknown) => (error instanceof ClearInProgressError ? "refused" : "failed"));
      store.barrier(); // a clear began after both were enqueued
      release();
      await claim;
      expect(await refused).toBe("refused");
      await store.idle();
      expect(inner.data.has(FUTURE_INDEXING_KEY)).toBe(false);
      expect((inner.data.get(ONBOARDING_KEY) as { completed?: boolean }).completed).not.toBe(true);
    });
  });

  describe("Rollback restores a resumed or rebuilt job to the record it replaced", () => {
    it("a done job, then a wizard rerun whose commit fails: the job is still done, with its counts and epoch exactly as before", async () => {
      const w = world();
      const gates: Gates = { failOnboardingFlag: false };
      const { background, page, flow } = await wizard(w, { storage: gatedStorage(w, gates) });
      const choices = { folders: [folder("acct", "/Inbox")], initial: { kind: "all" } as const, future: false };
      expect(await flow.confirm(page.guarded.interactive(), await choose(flow, choices))).toMatchObject({ status: "completed" });
      await settle(background);
      const [before] = await background.jobStore.list();
      expect(before).toMatchObject({ status: "done" });
      expect(before!.counts.embedded).toBeGreaterThan(0);
      expect(before!.hold).toBeUndefined();

      // The same scope again (an explicit request: the done job is rebuilt, held), and the commit fails.
      gates.failOnboardingFlag = true;
      const rerun = page.createOnboarding();
      await rerun.loadMail();
      const outcome = await rerun.confirm(page.guarded.interactive(), await choose(rerun, choices));
      expect(outcome).toMatchObject({ status: "failed" });
      await settle(background);

      const after = await background.jobStore.get(before!.id);
      expect(after).toEqual(before); // not cancelled, not queued, not rebuilt: the record it was
    });
  });
});

describe("Superseding earlier jobs", () => {
  // (xviii) Previously authorised background work that a newer user choice supersedes is superseded: the wizard's initial choice is authoritative for every initial job,
  // a host permission granted for a test nobody saved is given back, an MCP tool selection is bound to the server revision the page displayed, and an abandoned hold
  // never undoes a restart the user made.

  const EMB_ORIGIN = new URL(EMB_URL).origin;
  const EMB = "https://emb.example.test/*";
  const pause = async (n = 15) => {
    for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const embedVectors = (request: { body: any }) =>
    new Response(JSON.stringify({ object: "list", data: (request.body.input as string[]).map((_, i) => ({ object: "embedding", index: i, embedding: [1, 0, 0, 0] })) }), { status: 200, headers: { "content-type": "application/json" } });
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>((r) => (open = r));
    return { opened, open };
  };

  describe("the wizard's initial choice is authoritative for every initial job (class xviii)", () => {
    function slowEmbedding() {
      const g = gate();
      const route = async (request: { body: any }, signal: AbortSignal | undefined) => {
        await Promise.race([g.opened, new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }))]);
        return embedVectors(request);
      };
      return { route, open: g.open };
    }
    function gatedStorage(w: World, gates: { fail: boolean }): SettingsStorage {
      return {
        get: (k) => w.storage.get(k),
        keys: () => w.storage.keys(),
        remove: (k) => w.storage.remove(k),
        set: (k, v) => (gates.fail && k === ONBOARDING_KEY ? Promise.reject(new Error("quota exceeded")) : w.storage.set(k, v)),
        setMany: async (items) => {
          if (gates.fail && ONBOARDING_KEY in items) throw new Error("quota exceeded");
          return w.storage.setMany(items);
        },
      };
    }
    async function start(gates: { fail: boolean } = { fail: false }) {
      const slow = slowEmbedding();
      const w = world({ fetchRoutes: { [EMB_ORIGIN]: slow.route as never } });
      w.configure(w.defaultGenerative, w.defaultEmbedding);
      w.mailPermissions.grantRead();
      w.origins.granted.add(EMB);
      const background = w.startBackground({ settingsStorage: gatedStorage(w, gates) });
      const page = w.startPage();
      const wizard = async (): Promise<OnboardingFlow> => {
        const flow = page.createOnboarding();
        await flow.loadMail();
        return flow;
      };
      return { w, slow, background, page, wizard };
    }
    const choose = (flow: OnboardingFlow, path: string, initial: Parameters<OnboardingFlow["setInitial"]>[0]) => {
      flow.selectFolders([folder("acct", path)]);
      flow.setInitial(initial);
      flow.setFuture(false);
    };

    it("Inbox (all), then a rerun with Archive (newest 10): the review says it, the Inbox job is cancelled and embeds nothing more, the Archive job runs", async () => {
      const { w, slow, background, page, wizard } = await start();
      const first = await wizard();
      choose(first, "/Inbox", { kind: "all" });
      expect(await first.confirm(page.guarded.interactive(), (await first.review()).snapshot)).toMatchObject({ status: "completed", start: { status: "started" } });
      await pause();
      const [inbox] = await background.jobStore.list();
      expect(inbox).toMatchObject({ kind: INDEX_JOB_KIND, status: "running" });

      const rerun = await wizard();
      choose(rerun, "/Archive", { kind: "recent", n: 10 });
      const review = await rerun.review();
      expect(review.initial.text).toContain(STOP_OTHER_NOTE.trim().slice(0, 60)); // disclosed before the confirmation
      const outcome = await rerun.confirm(page.guarded.interactive(), review.snapshot);
      expect(outcome).toMatchObject({ status: "completed", start: { status: "started" }, message: expect.stringContaining("Stopped 1 other indexing job") });

      const stopped = await background.jobStore.get(inbox!.id);
      expect(stopped?.status).toBe("cancelled");
      const processedAtCommit = stopped!.counts.processed;
      slow.open();
      await settle(background);
      await background.jobs.resumeAll();
      await settle(background);
      const after = await background.jobStore.get(inbox!.id);
      expect(after).toMatchObject({ status: "cancelled", checkpoint: stopped!.checkpoint });
      expect(after!.counts.processed).toBe(processedAtCommit); // the Inbox job made no further progress
      const archive = (await background.jobStore.list()).find((j) => j.id !== inbox!.id && j.kind === INDEX_JOB_KIND);
      expect(archive).toMatchObject({ status: "done" });
      expect(w.fetchDouble.count(EMB_ORIGIN)).toBeGreaterThan(0);
    });

    it("an identical scope keeps the existing job (it continues; nothing is stopped)", async () => {
      const { slow, background, page, wizard } = await start();
      const first = await wizard();
      choose(first, "/Inbox", { kind: "all" });
      await first.confirm(page.guarded.interactive(), (await first.review()).snapshot);
      await pause();
      const [running] = await background.jobStore.list();
      const rerun = await wizard();
      choose(rerun, "/Inbox", { kind: "all" });
      const outcome = await rerun.confirm(page.guarded.interactive(), (await rerun.review()).snapshot);
      expect(outcome).toMatchObject({ status: "completed", start: { status: "started", how: "unchanged" } });
      expect(outcome.status === "completed" && outcome.message).not.toContain("Stopped");
      slow.open();
      await settle(background);
      expect((await background.jobStore.get(running!.id))?.status).toBe("done");
    });

    it("a commit that fails gives the Inbox job back exactly, and the Archive job it started is cancelled", async () => {
      const gates = { fail: false };
      const { slow, background, page, wizard } = await start(gates);
      const first = await wizard();
      choose(first, "/Inbox", { kind: "all" });
      await first.confirm(page.guarded.interactive(), (await first.review()).snapshot);
      await pause();
      const [inbox] = await background.jobStore.list();
      expect(inbox).toMatchObject({ status: "running" });

      gates.fail = true;
      const rerun = await wizard();
      choose(rerun, "/Archive", { kind: "recent", n: 10 });
      expect(await rerun.confirm(page.guarded.interactive(), (await rerun.review()).snapshot)).toMatchObject({ status: "failed" });
      const restored = await background.jobStore.get(inbox!.id);
      expect(restored?.status).not.toBe("cancelled");
      expect(restored).toMatchObject({ params: inbox!.params, checkpoint: inbox!.checkpoint, counts: inbox!.counts, createdAt: inbox!.createdAt });
      const others = (await background.jobStore.list()).filter((j) => j.id !== inbox!.id);
      expect(others.every((j) => j.status === "cancelled")).toBe(true);
      slow.open();
      await settle(background);
      expect((await background.jobStore.get(inbox!.id))?.status).toBe("done");
    });
  });

  describe("a hold that is abandoned never undoes a restart the user made (class xviii)", () => {
    function build(settle: () => Promise<"release" | "cancel" | "wait">) {
      const clock = new FakeClock();
      const inner = createInMemoryJobStore();
      const store: JobStore = { ...inner };
      const policy = new DefaultExecutionPolicy();
      policy.allowWorkflow("job-x", []);
      const guarded = createGuardedActions({ ...rawExtras(), policy, confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() });
      const handler: JobHandler = { kind: "step", async runBatch(ctx: JobBatchContext) { return { checkpoint: { n: 1 }, counts: { ...ctx.job.counts, processed: 1 }, done: true }; } };
      const jobs = new JobRunner({ store, scheduler: new AlarmScheduler({ alarms: new FakeAlarms(new Map(), clock), clock }), clock, authority: () => guarded.workflowScope("job-x"), latch: new ClearLatch(), settleHold: settle });
      jobs.register(handler);
      return { jobs, inner, clock };
    }
    const hold: JobHold = { requires: "onboarding", token: 1 };
    const stored = (): JobRecord => ({ id: "a", kind: "step", status: "done", checkpoint: { n: 9 }, params: {}, counts: { ...emptyCounts(), processed: 9, total: 9 }, createdAt: 1, updatedAt: 1 });

    it("a held job that was paused and rebuilt survives the abandonment of its hold", async () => {
      const { jobs, inner, clock } = build(async () => "cancel");
      await jobs.submitDetailed({ id: "a", kind: "step", params: {} }, { hold });
      expect((await inner.get("a"))?.hold?.placedAt).toBeDefined();
      clock.advanceMinutes(1);
      await jobs.pause("a");
      clock.advanceMinutes(1);
      const rebuilt = await jobs.rebuild("a");
      expect(rebuilt?.status).toBe("queued");
      expect((await inner.get("a"))?.hold).toBeUndefined(); // a user restart carries its own authority
      await jobs.resumeAll(); // the settlement decides "cancel" for the abandoned hold
      await pause();
      expect((await inner.get("a"))?.status).not.toBe("cancelled");
      await jobs.dispose();
    });

    it("a job the user paused while held is not cancelled by the abandoned hold, and a hold's undo does not overwrite a user's later write", async () => {
      const { jobs, inner, clock } = build(async () => "cancel");
      await inner.update("a", () => stored());
      await jobs.submitDetailed({ id: "a", kind: "step", params: {} }, { hold, restartDone: true }); // restarted under the hold, `previous` is the done record
      clock.advanceMinutes(1);
      await jobs.pause("a"); // the user's own write
      expect(await jobs.restoreHeld("a", stored(), hold)).toBe(false); // the failed completion's undo does not apply to it
      await jobs.resumeAll();
      await pause();
      expect((await inner.get("a"))?.status).toBe("paused");
      expect((await inner.get("a"))?.counts.processed).toBe(0); // not put back to the old done record
      await jobs.dispose();
    });

    it("an untouched hold is still abandoned and undone (the stamp does not weaken the recovery)", async () => {
      const { jobs, inner } = build(async () => "cancel");
      await inner.update("a", () => stored());
      await jobs.submitDetailed({ id: "a", kind: "step", params: {} }, { hold, restartDone: true });
      await jobs.resumeAll();
      await pause();
      expect(await inner.get("a")).toMatchObject({ status: "done", counts: { processed: 9 } });
      await jobs.dispose();
    });
  });

  describe("a host permission granted for a test that was never saved is given back (class xviii)", () => {
    const embedding = { provider: "openai-compatible" as const, baseUrl: EMB_URL, model: "emb-1", apiKey: "sk-x", dimensions: 4 };

    it("test, then abandon: no permission is left", async () => {
      const w = world();
      const page = w.startPage();
      expect(await page.setup.testModel("embedding", embedding)).toMatchObject({ status: "ok" });
      expect(w.origins.granted.has(EMB)).toBe(false);
      expect(w.origins.removed).toContain(EMB);
      // the same for a failed test
      const failing = world({ fetchRoutes: { [EMB_ORIGIN]: (() => new Response("no", { status: 500 })) as never } });
      expect(await failing.startPage().setup.testModel("embedding", embedding)).toMatchObject({ status: "failed" });
      expect(failing.origins.granted.has(EMB)).toBe(false);
    });

    it("a stored configuration that uses the origin keeps it through a test", async () => {
      const w = world();
      const page = w.startPage();
      expect(await page.setup.saveModel("generative", { ...embedding, model: "g" })).toMatchObject({ status: "saved" });
      expect(await page.setup.testModel("embedding", embedding)).toMatchObject({ status: "ok" });
      expect(w.origins.granted.has(EMB)).toBe(true);
    });

    it("a test that finishes while a save of the same origin is in flight keeps the permission, and the save is stored", async () => {
      const storageGate = gate();
      const w = world();
      const inner = w.storage;
      const gated: SettingsStorage = {
        get: (k) => inner.get(k),
        keys: () => inner.keys(),
        remove: (k) => inner.remove(k),
        set: async (k, v) => {
          if (k === MODEL_SETTINGS_KEYS.embedding) await storageGate.opened;
          return inner.set(k, v);
        },
        setMany: (items) => inner.setMany(items),
      };
      w.startBackground({ settingsStorage: gated });
      const page = w.startPage();
      const test = page.setup.testModel("embedding", embedding);
      const save = page.setup.saveModel("embedding", embedding);
      setTimeout(() => storageGate.open(), 30);
      expect(await save).toMatchObject({ status: "saved" });
      expect(await test).toMatchObject({ status: "ok" });
      expect(w.origins.granted.has(EMB)).toBe(true);
      expect((await inner.get(MODEL_SETTINGS_KEYS.embedding)) as unknown).toMatchObject({ model: "emb-1" });
    });

    it("a save that arrives after the permission was given back stores nothing (permission_needed: the user did not refuse)", async () => {
      const w = world();
      const background = w.startBackground();
      const reply = await background.handleSetupMessage({ type: "tbas.setup.endpoint", op: "model-save", role: "embedding", config: embedding }, true);
      expect(reply).toMatchObject({ ok: true, result: { status: "permission_needed" } });
      expect(await w.storage.get(MODEL_SETTINGS_KEYS.embedding)).toBeUndefined();
    });

    it("Clear all local data gives up an origin that was granted for a test and is used by nothing", async () => {
      const w = world();
      w.configure(w.defaultGenerative, w.defaultEmbedding);
      w.origins.granted.add(EMB);
      w.origins.granted.add("https://orphan.example.test/*");
      const background = w.startBackground();
      expect(await background.cleaner.run({ force: true })).toMatchObject({ status: "cleared" });
      expect(w.origins.removed).toEqual(expect.arrayContaining([EMB, "https://orphan.example.test/*"]));
      expect([...w.origins.granted]).toEqual([]);
    });
  });

  describe("an MCP tool selection is bound to the server revision the page displayed (class xviii)", () => {
    const open: MockMcp[] = [];
    afterEach(async () => {
      await Promise.all(open.splice(0).map((m) => m.close()));
    });
    const mock = async (tools: Array<{ name: string }>) => {
      const m = await startMockMcp({ tools });
      open.push(m);
      return m;
    };
    const app = () => {
      const clock = new FakeClock();
      return { ...compose({ alarms: new FakeAlarms(new Map(), clock), clock, indexedDB: new IDBFactory(), mailApi: standardMailbox().mailbox, confirmation: new ScriptedConfirmation(true), settingsStorage: new MemorySettingsStorage(), origins: allowAllOrigins, logger: { debug() {}, info() {}, warn() {}, error() {} } }), clock };
    };

    it("another tab changes the endpoint and rediscovers: the stale tab's enable is rejected, nothing is stored, and a current revision is accepted", async () => {
      const [m1, m2] = [await mock([{ name: "send" }, { name: "read" }]), await mock([{ name: "send" }, { name: "delete" }])];
      const a = app();
      await a.mcp.save({ id: "s", name: "S", url: m1.url, auth: { kind: "none" }, enabledTools: [] });
      await a.mcp.discover("s");
      const shown = (await a.mcp.snapshot("s"))!.revision; // what this tab displays (one snapshot: MCP selection authority)
      expect(shown).toMatch(/./);
      // The other tab: another endpoint, rediscovered.
      a.clock.advanceMinutes(1);
      await a.mcp.save({ id: "s", name: "S", url: m2.url, auth: { kind: "none" }, enabledTools: [] });
      await a.mcp.discover("s");
      await expect(a.mcp.setEnabledTools("s", { enable: ["send"], disable: [] }, shown)).rejects.toBeInstanceOf(McpStaleSelectionError);
      expect((await a.mcp.list())[0]?.enabledTools).toEqual([]);
      expect(await a.handleSetupMessage({ type: "tbas.setup.endpoint", op: "mcp-tools", id: "s", enable: ["send"], disable: [], revision: shown }, true)).toMatchObject({ ok: true, result: { status: "stale" } });
      expect(a.registry.list().some((t) => t.name.includes("send"))).toBe(false);
      const current = await a.mcp.revision("s");
      expect(current).not.toBe(shown);
      expect(await a.handleSetupMessage({ type: "tbas.setup.endpoint", op: "mcp-tools", id: "s", enable: ["send"], disable: [], revision: current }, true)).toMatchObject({ ok: true, result: { status: "saved" } });
      // Toggling a tool does not make a selection on the same discovery stale: a delta still carrying the revision from before the toggle is applied.
      expect(await a.handleSetupMessage({ type: "tbas.setup.endpoint", op: "mcp-tools", id: "s", enable: [], disable: ["send"], revision: current }, true)).toMatchObject({ ok: true, result: { status: "saved" } });
      expect((await a.mcp.list())[0]?.enabledTools).toEqual([]);
    });
  });

  describe("a projection asked for while local data is being cleared does not start (class xviii)", () => {
    it("is refused with nothing tagged and no ledger written; after the clear it runs again", async () => {
      const { ProjectionServiceImpl, ClearLatch: Latch } = await import("../../src/application");
      const { messageBox, projectionHarness, refsFor } = await import("../doubles/projection");
      const { mailbox, uids } = messageBox(3);
      const h = projectionHarness({ mailbox });
      const latch = new Latch();
      const service = new ProjectionServiceImpl({ records: h.records, resolver: h.resolver, permissions: h.permissions, clock: h.clock, latch });
      const refs = await refsFor(h, uids);
      const release = latch.hold("all");
      const refused = await service.project(h.actions, { refs });
      expect(refused).toMatchObject({ status: "failed", message: expect.stringContaining("being cleared") });
      expect(mailbox.effectCount).toBe(0);
      expect(await service.ledger()).toEqual([]);
      release();
      expect(await service.project(h.actions, { refs })).toMatchObject({ status: "projected", tagged: 3 });
    });
  });

  describe("a job row names the destination its mail text goes to (class xvii)", () => {
    it("the summary of an index job carries provider, model, origin and path", async () => {
      const w = world();
      w.configure(w.defaultGenerative, w.defaultEmbedding);
      w.mailPermissions.grantRead();
      w.origins.granted.add(EMB);
      const background = w.startBackground();
      const page = w.startPage();
      const flow = page.createOnboarding();
      await flow.loadMail();
      flow.selectFolders([folder("acct", "/Inbox")]);
      flow.setInitial({ kind: "all" });
      await flow.confirm(page.guarded.interactive(), (await flow.review()).snapshot);
      await settle(background);
      const [job] = await background.jobs.list();
      expect(job?.summary?.destination).toContain("https://emb.example.test/v1");
      expect(job?.summary?.destination).toContain('"emb-1"');
    });
  });
});
