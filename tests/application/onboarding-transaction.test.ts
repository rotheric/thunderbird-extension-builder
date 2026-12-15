// E2': the wizard's completion is a TRANSACTION. Snapshot: the reviewed choices are an immutable snapshot, sent with the confirmation and executed
// exactly. Single write: the completion flag and the consent are ONE storage write. Rollback: it undoes exactly what this transaction created. The
// clear barrier includes the completion that is still writing.
import { describe, expect, it } from "vitest";
import { ClearInProgressError, FUTURE_INDEXING_KEY, MODEL_SETTINGS_KEYS, ONBOARDING_KEY, OnboardingStore, type OnboardingFlow, type ReviewSnapshot } from "../../src/application";
import type { SettingsStorage } from "../../src/domain";
import { MemorySettingsStorage } from "../doubles/settings-storage";
import { folder, settle, world, type World } from "./onboarding-rig";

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
    const { background, page, flow } = await wizard(w);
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

    const clearing = background.handleSetupMessage({ type: "tbas.setup.clear-all" }, true);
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
