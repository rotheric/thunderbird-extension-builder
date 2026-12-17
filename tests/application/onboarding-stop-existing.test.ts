// The wizard's choice is authoritative. A rerun that chooses no initial indexing and no future indexing promises (in its review) that nothing will be sent;
// the commit therefore stops the indexing that is already running or waiting, and gives it back exactly when the commit fails.
import { describe, expect, it } from "vitest";
import { INDEX_JOB_KIND, ONBOARDING_KEY, OnboardingStore, STOP_EXISTING_NOTE, STOP_NEW_NOTE, type OnboardingFlow } from "../../src/application";
import type { SettingsStorage } from "../../src/domain";
import { MemorySettingsStorage } from "../doubles/settings-storage";
import { EMB_URL, folder, settle, world, type World } from "./onboarding-rig";

const EMB_ORIGIN = new URL(EMB_URL).origin;
const EMB = "https://emb.example.test/*";
const embedVectors = (request: { body: any }) =>
  new Response(JSON.stringify({ object: "list", data: (request.body.input as string[]).map((_, i) => ({ object: "embedding", index: i, embedding: [1, 0, 0, 0] })) }), { status: 200, headers: { "content-type": "application/json" } });
const pause = async (n = 15) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

/** An embedding endpoint whose every request waits until `open()` (or the request's abort). */
function slowEmbedding(ignoreAbort = false) {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  const route = async (request: { body: any }, signal: AbortSignal | undefined) => {
    await Promise.race([opened, new Promise<void>((_, reject) => ignoreAbort || signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }))]);
    return embedVectors(request);
  };
  return { route, open };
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

async function start(options: { fail?: { fail: boolean }; ignoreAbort?: boolean } = {}) {
  const slow = slowEmbedding(options.ignoreAbort === true);
  const w = world({ fetchRoutes: { [EMB_ORIGIN]: slow.route as never } });
  w.configure(w.defaultGenerative, w.defaultEmbedding);
  w.mailPermissions.grantRead();
  w.origins.granted.add(EMB);
  const background = w.startBackground(options.fail ? { settingsStorage: gatedStorage(w, options.fail) } : {});
  const page = w.startPage();
  const wizard = async (): Promise<OnboardingFlow> => {
    const flow = page.createOnboarding();
    await flow.loadMail();
    return flow;
  };
  return { w, slow, background, page, wizard };
}

describe("a wizard rerun that chooses no indexing stops the indexing that already exists", () => {
  it("omitting search setup preserves the running job, its token and future consent", async () => {
    const { slow, background, page, wizard } = await start();
    const first = await wizard();
    first.selectFolders([folder("acct", "/Inbox")]);
    first.setInitial({ kind: "all" });
    first.setFuture(true);
    try {
      expect(await first.confirm(page.guarded.interactive(), (await first.review()).snapshot)).toMatchObject({ status: "completed" });
      await pause();
      const before = await background.onboarding.state();
      const consent = await background.onboarding.future();
      expect(consent.enabled).toBe(true);
      await expect(page.link.completeOnboarding({ keepIndexing: true, future: { folders: [] } })).rejects.toThrow();
      expect(await page.link.completeOnboarding({ keepIndexing: true })).toEqual({ status: "completed" });
      expect(await background.onboarding.state()).toEqual(before);
      expect(await background.onboarding.future()).toEqual(consent);
      expect(await background.jobStore.list()).toMatchObject([{ status: "running" }]);
    } finally {
      slow.open();
      await settle(background);
    }
  });

  it("the review says so; after the commit the running initial job is cancelled and nothing more is embedded", async () => {
    const { w, slow, background, page, wizard } = await start();
    const first = await wizard();
    first.selectFolders([folder("acct", "/Inbox")]);
    first.setInitial({ kind: "all" });
    first.setFuture(false);
    expect(await first.confirm(page.guarded.interactive(), (await first.review()).snapshot)).toMatchObject({ status: "completed", start: { status: "started" } });
    await pause();
    const [running] = await background.jobStore.list();
    expect(running).toMatchObject({ kind: INDEX_JOB_KIND, status: "running" }); // its first batch is waiting on the endpoint
    expect(w.fetchDouble.count(EMB_ORIGIN)).toBeGreaterThan(0);

    const rerun = await wizard();
    rerun.setInitial({ kind: "none" });
    rerun.setFuture(false);
    const review = await rerun.review();
    expect(review.problems).toEqual([]);
    expect(review.initial.text).toContain(STOP_EXISTING_NOTE.trim());
    expect(review.future.text).toContain(STOP_NEW_NOTE.trim());
    expect(review.egress).toMatch(/nothing will be indexed/);

    const outcome = await rerun.confirm(page.guarded.interactive(), review.snapshot);
    expect(outcome).toMatchObject({ status: "completed", message: expect.stringContaining("Stopped 1 running or waiting indexing job;") }); // the outcome says what happened to it
    const sentAtCommit = w.fetchDouble.count(EMB_ORIGIN);
    slow.open(); // whatever the stopped batch was waiting for
    await settle(background);
    await background.jobs.resumeAll(); // a wake does not bring it back
    await settle(background);

    expect(w.fetchDouble.count(EMB_ORIGIN)).toBe(sentAtCommit); // no further embed call after the commit
    const after = await background.jobStore.get(running!.id);
    expect(after?.status).toBe("cancelled");
    expect(after?.checkpoint).toEqual(running!.checkpoint); // its progress is kept
  });

  it("a rerun that chooses initial none with future ON stops the existing initial job too, and keeps the new opt-in", async () => {
    const { slow, background, page, wizard } = await start();
    const first = await wizard();
    first.selectFolders([folder("acct", "/Inbox")]);
    first.setInitial({ kind: "all" });
    await first.confirm(page.guarded.interactive(), (await first.review()).snapshot);
    await pause();
    const rerun = await wizard();
    rerun.selectFolders([folder("acct", "/Inbox")]);
    rerun.setInitial({ kind: "none" });
    rerun.setFuture(true);
    expect(await rerun.confirm(page.guarded.interactive(), (await rerun.review()).snapshot)).toMatchObject({ status: "completed" });
    slow.open();
    await settle(background);
    const jobs = await background.jobStore.list();
    expect(jobs.filter((j) => j.kind === INDEX_JOB_KIND && j.status !== "cancelled")).toEqual([]);
    expect(await background.onboarding.future()).toMatchObject({ enabled: true });
  });

  it("a commit that fails gives the stopped indexing back: the job is not cancelled and continues to the end", async () => {
    const gates = { fail: false };
    const { w, slow, background, page, wizard } = await start({ fail: gates });
    const first = await wizard();
    first.selectFolders([folder("acct", "/Inbox")]);
    first.setInitial({ kind: "all" });
    first.setFuture(false);
    await first.confirm(page.guarded.interactive(), (await first.review()).snapshot);
    await pause();
    const [running] = await background.jobStore.list();
    expect(running).toMatchObject({ status: "running" });

    gates.fail = true;
    const rerun = await wizard();
    rerun.setInitial({ kind: "none" });
    rerun.setFuture(false);
    const outcome = await rerun.confirm(page.guarded.interactive(), (await rerun.review()).snapshot);
    expect(outcome).toMatchObject({ status: "failed" });

    const restored = await background.jobStore.get(running!.id);
    expect(restored?.status).not.toBe("cancelled"); // given back (and picked up again by the runner)
    expect(restored).toMatchObject({ params: running!.params, checkpoint: running!.checkpoint, counts: running!.counts, createdAt: running!.createdAt });
    slow.open();
    await settle(background);
    expect((await background.jobStore.get(running!.id))?.status).toBe("done");
    expect(w.fetchDouble.count(EMB_ORIGIN)).toBeGreaterThan(0);
    expect((await background.onboarding.state()).completed).toBe(true); // the first confirmation's completion stands; the failed rerun changed nothing
  });

  it("the commit waits for the stopped run to end: a batch that does not honour the abort is awaited before anything is stored", async () => {
    const { slow, background, page, wizard } = await start({ ignoreAbort: true });
    const first = await wizard();
    first.selectFolders([folder("acct", "/Inbox")]);
    first.setInitial({ kind: "all" });
    await first.confirm(page.guarded.interactive(), (await first.review()).snapshot);
    await pause();
    const rerun = await wizard();
    rerun.setInitial({ kind: "none" });
    rerun.setFuture(false);
    let answered = false;
    const confirming = rerun.confirm(page.guarded.interactive(), (await rerun.review()).snapshot).then((o) => ((answered = true), o));
    await pause(40);
    expect(answered).toBe(false); // the in-flight batch has not ended, so nothing is committed yet
    slow.open();
    expect(await confirming).toMatchObject({ status: "completed" });
    await settle(background);
  });

  it("a job another actor changed after the stop (even only its stamp) is not rolled back over", async () => {
    const { background } = await start();
    const store = background.jobStore;
    await store.put({ id: "j2", kind: INDEX_JOB_KIND, status: "paused", checkpoint: null, params: { scope: { folders: [folder("acct", "/Inbox")] }, space: { providerId: "p", modelId: "m", dimensions: 4 } } as never, counts: { total: 0, processed: 0, embedded: 0, skipped: 0, failed: 0 } as never, createdAt: 1, updatedAt: 1 });
    const stopped = await background.indexing.cancelInitialJobs();
    await store.update("j2", (cur) => ({ ...cur!, updatedAt: 99 })); // still cancelled, but not the record the stop wrote
    expect(await stopped.restore()).toBe(0);
    expect((await store.get("j2"))?.status).toBe("cancelled");
  });

  it("a job that was started again by someone else after the stop is not rolled back over", async () => {
    const { background } = await start();
    const store = background.jobStore;
    await store.put({ id: "j1", kind: INDEX_JOB_KIND, status: "paused", checkpoint: null, params: { scope: { folders: [folder("acct", "/Inbox")] }, space: { providerId: "p", modelId: "m", dimensions: 4 } } as never, counts: { total: 0, processed: 0, embedded: 0, skipped: 0, failed: 0 } as never, createdAt: 1, updatedAt: 1 });
    const stopped = await background.indexing.cancelInitialJobs();
    expect(stopped.count).toBe(1);
    expect((await store.get("j1"))?.status).toBe("cancelled");
    await store.update("j1", (cur) => ({ ...cur!, status: "failed", updatedAt: 99 })); // another actor changed it meanwhile
    expect(await stopped.restore()).toBe(0);
    expect((await store.get("j1"))?.status).toBe("failed");
  });
});

describe("future off cancels the new-mail jobs of the superseded opt-in", () => {
  it("completing with the opt-in off withdraws the epoch it superseded, also when it was already off", async () => {
    const withdrawn: number[] = [];
    const store = new OnboardingStore(new MemorySettingsStorage(), { onFutureWithdrawn: async (epoch) => void withdrawn.push(epoch) });
    await store.complete({ at: 1, future: { enabled: true, folders: [folder("acct", "/Inbox")], enabledAt: 1, destination: "d" } });
    const on = (await store.future()).epoch;
    await store.complete({ at: 2 }); // the rerun chose future off
    expect(withdrawn).toContain(on);
    expect(await store.future()).toMatchObject({ enabled: false });
  });
});
