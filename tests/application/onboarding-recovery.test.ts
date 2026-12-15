// Class xvi in the wizard's completion: every step of its rollback can fail on its own, and what the wizard tells the user depends on whether the rollback finished.
//  - the stop of the earlier indexing is all-or-nothing, and the completion that fails after it leaves every job as it was;
//  - a rollback that cannot finish is REPORTED (the wizard says which, in words that are true), and what it leaves behind is recovered by the next wake from the store alone;
//  - the wording of a refusal says whether the INDEX or ALL local data is being cleared.
import { describe, expect, it } from "vitest";
import { EndpointOps, EndpointSetup, COMPLETION_FAILED_MESSAGE, COMPLETION_ROLLBACK_INCOMPLETE_MESSAGE, ClearInProgressError, ClearLatch, CompletionRolledBackError, INDEX_JOB_KIND, JOB_WAKE_ID, ONBOARDING_KEY, OnboardingFlow, BackgroundLinkError, ROLLBACK_INCOMPLETE, clearingSentence, handleSetupRequest, refuseWhileClearing } from "../../src/application";
import type { JobRecord, JobStore, ModelConfig, SettingsStorage } from "../../src/domain";
import { folder, settle, world, type World } from "./onboarding-rig";

const EMB = "https://emb.example.test/*";
const pause = async (n = 15) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

const failingCommit = (w: World, gates: { fail: boolean }): SettingsStorage => ({
  get: (k) => w.storage.get(k),
  keys: () => w.storage.keys(),
  remove: (k) => w.storage.remove(k),
  set: (k, v) => (gates.fail && k === ONBOARDING_KEY ? Promise.reject(new Error("quota exceeded")) : w.storage.set(k, v)),
  setMany: async (items) => {
    if (gates.fail && ONBOARDING_KEY in items) throw new Error("quota exceeded");
    return w.storage.setMany(items);
  },
});

/** A job store whose writes fail where `rule` says so (decided on the record as it is in the store: a rejected write changes nothing). */
function flaky() {
  const rule: { fails?: (id: string, current: JobRecord | undefined) => boolean } = {};
  const wrap = (store: JobStore): JobStore => ({
    ...store,
    update: async (id, fn) => {
      if (rule.fails?.(id, await store.get(id))) throw new Error("the store rejected the write");
      return store.update(id, fn);
    },
  });
  return { rule, wrap };
}

async function start(options: { commit?: { fail: boolean }; flaky?: ReturnType<typeof flaky> } = {}) {
  const w = world();
  w.configure(w.defaultGenerative, w.defaultEmbedding);
  w.mailPermissions.grantRead();
  w.origins.granted.add(EMB);
  const background = w.startBackground({ ...(options.commit ? { settingsStorage: failingCommit(w, options.commit) } : {}), ...(options.flaky ? { wrapJobStore: options.flaky.wrap } : {}) });
  const page = w.startPage();
  const wizard = async (): Promise<OnboardingFlow> => {
    const flow = page.createOnboarding();
    await flow.loadMail();
    return flow;
  };
  const confirm = async (flow: OnboardingFlow) => flow.confirm(page.guarded.interactive(), (await flow.review()).snapshot);
  return { w, background, page, wizard, confirm };
}

const seeded = (id: string, createdAt: number, extra: Partial<JobRecord> = {}): JobRecord => ({
  id,
  kind: INDEX_JOB_KIND,
  status: "paused",
  checkpoint: { after: null },
  params: { scope: { folders: [folder("acct", "/Inbox")] }, space: { providerId: "p", modelId: "m", dimensions: 4 } } as never,
  counts: { total: 6, processed: 2, embedded: 2, reused: 0, skipped: 0 },
  createdAt,
  updatedAt: createdAt,
  ...extra,
});

describe("the stop of the earlier indexing is all-or-nothing", () => {
  it("three matching jobs, the second cancel write fails: the first is back exactly as it was, the completion reports failure, and nothing is committed", async () => {
    const f = flaky();
    const { background, wizard, confirm } = await start({ flaky: f });
    const jobs = [seeded("j1", 1), seeded("j2", 2), seeded("j3", 3)];
    for (const j of jobs) await background.jobStore.put(j);
    f.rule.fails = (id, cur) => id === "j2" && cur?.status === "paused";
    const flow = await wizard();
    flow.setInitial({ kind: "none" });
    flow.setFuture(false);
    const outcome = await confirm(flow);
    f.rule.fails = undefined;

    expect(outcome).toMatchObject({ status: "failed", message: COMPLETION_FAILED_MESSAGE });
    for (const j of jobs) expect(await background.jobStore.get(j.id)).toEqual(j); // j1 was cancelled and put back; j2 and j3 were never changed
    expect((await background.onboarding.state()).completed).toBe(false);
  });
});

describe("a rollback that cannot finish is reported, and the next wake finishes it from the store", () => {
  it("the commit fails and the cancel of the held job fails too: the wizard says some jobs could not be put back; the wake alarm exists; the next wake cancels the held job", async () => {
    const f = flaky();
    const gates = { fail: false };
    const { w, background, wizard, confirm } = await start({ commit: gates, flaky: f });
    const flow = await wizard();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "all" });
    flow.setFuture(false);
    gates.fail = true;
    f.rule.fails = (_id, cur) => cur?.hold !== undefined; // every write to the held job fails: the rollback's cancel included
    const outcome = await confirm(flow);
    f.rule.fails = undefined;

    expect(outcome).toEqual({ status: "failed", message: COMPLETION_ROLLBACK_INCOMPLETE_MESSAGE });
    expect(outcome.status === "failed" && outcome.message).not.toMatch(/restored or left as they were/);
    const [held] = await background.jobStore.list();
    expect(held).toMatchObject({ status: "queued", hold: { token: expect.any(Number) } }); // not runnable: still held
    expect((await background.onboarding.state()).completed).toBe(false);
    expect(await background.scheduler.isScheduled(JOB_WAKE_ID)).toBe(true); // the held write scheduled the wake that will settle it

    w.clock.advanceMinutes(1);
    await background.jobs.resumeAll(); // the next wake: no completion record carries the hold's token
    await settle(background);
    expect((await background.jobStore.get(held!.id))?.status).toBe("cancelled");
    expect(w.fetchDouble.requests.filter((r) => r.url.includes("emb.example")).length).toBe(0); // it never ran: nothing was sent
    expect(await background.scheduler.isScheduled(JOB_WAKE_ID)).toBe(false);
  });

  it("a finished job rebuilt by the wizard whose rollback fails is done again after the next wake (it is not left cancelled)", async () => {
    const f = flaky();
    const gates = { fail: false };
    const { w, background, wizard, confirm } = await start({ commit: gates, flaky: f });
    const first = await wizard();
    first.selectFolders([folder("acct", "/Inbox")]);
    first.setInitial({ kind: "all" });
    first.setFuture(false);
    expect(await confirm(first)).toMatchObject({ status: "completed" });
    await settle(background);
    const [done] = await background.jobStore.list();
    expect(done).toMatchObject({ status: "done" });

    // The same scope again: the wizard rebuilds the finished job under a hold; the commit fails and so does every write that would put the job back.
    const again = await wizard();
    again.selectFolders([folder("acct", "/Inbox")]);
    again.setInitial({ kind: "all" });
    again.setFuture(false);
    gates.fail = true;
    f.rule.fails = (_id, cur) => cur?.hold !== undefined;
    expect(await confirm(again)).toEqual({ status: "failed", message: COMPLETION_ROLLBACK_INCOMPLETE_MESSAGE });
    f.rule.fails = undefined;
    expect((await background.jobStore.get(done!.id))?.hold).toBeDefined();

    w.clock.advanceMinutes(1);
    await background.jobs.resumeAll();
    await settle(background);
    expect(await background.jobStore.get(done!.id)).toEqual(done); // done, with its counts and epoch: exactly as before
  });

  it("the stopped jobs cannot all be put back: the wizard says so (the message of the incomplete rollback), and what is left is cancelled, never running", async () => {
    const f = flaky();
    const gates = { fail: false };
    const { background, wizard, confirm } = await start({ commit: gates, flaky: f });
    for (const j of [seeded("j1", 1), seeded("j2", 2)]) await background.jobStore.put(j);
    const flow = await wizard();
    flow.setInitial({ kind: "none" });
    flow.setFuture(false);
    gates.fail = true;
    f.rule.fails = (id, cur) => id === "j2" && cur?.status === "cancelled"; // j2 can be cancelled, but its restore write fails
    const outcome = await confirm(flow);
    f.rule.fails = undefined;
    expect(outcome).toEqual({ status: "failed", message: COMPLETION_ROLLBACK_INCOMPLETE_MESSAGE });
    expect(await background.jobStore.get("j1")).toEqual(seeded("j1", 1)); // the other record was still put back
    expect((await background.jobStore.get("j2"))?.status).toBe("cancelled");
  });

  it("the wizard's message says what is true in each case (completion not saved; earlier-step settings stay; jobs restored or left as they were) and never claims that no indexing was left running", () => {
    expect(COMPLETION_FAILED_MESSAGE).toMatch(/completion was not saved/);
    expect(COMPLETION_FAILED_MESSAGE).toMatch(/earlier steps \(the model and embedding configuration\) are still stored/);
    expect(COMPLETION_FAILED_MESSAGE).toMatch(/restored or left as they were/);
    expect(COMPLETION_ROLLBACK_INCOMPLETE_MESSAGE).toMatch(/completion was not saved/);
    expect(COMPLETION_ROLLBACK_INCOMPLETE_MESSAGE).toMatch(/earlier steps/);
    expect(COMPLETION_ROLLBACK_INCOMPLETE_MESSAGE).toMatch(/could not be put back/);
    for (const text of [COMPLETION_FAILED_MESSAGE, COMPLETION_ROLLBACK_INCOMPLETE_MESSAGE]) expect(text).not.toMatch(/no indexing was left running|nothing was saved/i);
  });

  it("the background's `failed` reply names an incomplete rollback, and the wizard (in process or over the link) words it", async () => {
    const deps = (complete: () => Promise<never>) => ({ mail: undefined as never, complete, embedding: async () => undefined, destination: async () => undefined, requestReadAccess: async () => ({ granted: true, message: "" }), mailAllowed: async () => true, embeddingAllowed: async () => true, clock: { now: () => 1 } });
    const confirmWith = (complete: () => Promise<never>) => {
      const flow = new OnboardingFlow(deps(complete));
      return flow.review().then((review) => flow.confirm({} as never, review.snapshot));
    };
    expect(await confirmWith(() => Promise.reject(new CompletionRolledBackError("incomplete", new Error("x"))))).toEqual({ status: "failed", message: COMPLETION_ROLLBACK_INCOMPLETE_MESSAGE });
    expect(await confirmWith(() => Promise.reject(new BackgroundLinkError("refused", "failed", ROLLBACK_INCOMPLETE)))).toEqual({ status: "failed", message: COMPLETION_ROLLBACK_INCOMPLETE_MESSAGE });
    expect(await confirmWith(() => Promise.reject(new BackgroundLinkError("refused", "failed")))).toEqual({ status: "failed", message: COMPLETION_FAILED_MESSAGE });
    const reply = await handleSetupRequest(
      { indexing: { clear: async () => {} }, cleaner: { run: async () => ({}) as never }, endpoint: {} as never, completeOnboarding: () => Promise.reject(new CompletionRolledBackError("incomplete", new Error("x"))), interactive: () => ({}) as never },
      { type: "tbas.setup.onboarding-complete" },
      true,
    );
    expect(reply).toEqual({ ok: false, error: "failed", message: ROLLBACK_INCOMPLETE });
  });
});

describe("a refusal says whether the index or all local data is being cleared", () => {
  it("the latch knows what it is held for: index, all, or the widest of several", () => {
    const latch = new ClearLatch();
    expect(latch.reason()).toBeUndefined();
    const index = latch.hold("index");
    expect(latch.reason()).toBe("index");
    const all = latch.hold();
    expect(latch.reason()).toBe("all");
    all();
    expect(latch.reason()).toBe("index");
    index();
    expect(latch.held()).toBe(false);
  });

  it("the refusal's text names the clear that is running", () => {
    const latch = new ClearLatch();
    const release = latch.hold("index");
    expect(() => refuseWhileClearing(latch, "starting a job")).toThrow("starting a job was refused: the index is being cleared");
    release();
    const all = latch.hold();
    expect(() => refuseWhileClearing(latch, "starting a job")).toThrow("starting a job was refused: local data is being cleared");
    all();
    expect(clearingSentence("index")).toBe("The index is being cleared");
    expect(clearingSentence("all")).toBe("Local data is being cleared");
  });

  it("the page words it from the background's reply: the index is not described as local data", async () => {
    const deps = (reason: "index" | undefined) => ({
      mail: undefined as never,
      complete: () => Promise.reject(new BackgroundLinkError("refused", "clearing", reason)),
      embedding: async () => undefined,
      destination: async () => undefined,
      requestReadAccess: async () => ({ granted: true, message: "" }),
      mailAllowed: async () => true,
      embeddingAllowed: async () => true,
      clock: { now: () => 1 },
    });
    const confirmWith = async (reason: "index" | undefined) => {
      const flow = new OnboardingFlow(deps(reason));
      return flow.confirm({} as never, (await flow.review()).snapshot);
    };
    expect(await confirmWith("index")).toMatchObject({ status: "failed", message: expect.stringMatching(/^The index is being cleared, so the setup was not completed/) });
    expect(await confirmWith(undefined)).toMatchObject({ status: "failed", message: expect.stringMatching(/^Local data is being cleared, so the setup was not completed/) });
    // In process, the composition's own refusal carries the reason.
    const inProcess = new OnboardingFlow({ ...deps(undefined), complete: () => Promise.reject(new ClearInProgressError("completing the setup", "index")) });
    expect(await inProcess.confirm({} as never, (await inProcess.review()).snapshot)).toMatchObject({ message: expect.stringMatching(/^The index is being cleared/) });
  });

  it("the setup handler answers `clearing` with the reason of the latch that is held", async () => {
    const latch = new ClearLatch();
    const deps = { indexing: { clear: async () => {} }, cleaner: { run: async () => ({}) as never }, endpoint: {} as never, completeOnboarding: async () => ({ status: "review_changed" as const }), interactive: () => ({}) as never, latch };
    const release = latch.hold("index");
    expect(await handleSetupRequest(deps, { type: "tbas.setup.onboarding-complete" }, true)).toEqual({ ok: false, error: "clearing", message: "index" });
    release();
    const all = latch.hold();
    expect(await handleSetupRequest(deps, { type: "tbas.setup.onboarding-complete" }, true)).toEqual({ ok: false, error: "clearing" });
    all();
  });

  it("an endpoint operation refused during a clear says which: the index, or all local data (on the background, and as the page words it from the reply)", async () => {
    const latch = new ClearLatch();
    const config: ModelConfig = { provider: "openai-compatible", baseUrl: "https://emb.example.test/v1", model: "m", apiKey: "k", dimensions: 4 };
    const ops = new EndpointOps({ models: { get: async () => undefined, set: async () => {}, clear: async () => {} } as never, mcp: { list: async () => [] } as never, origins: { remove: async () => true }, createClient: () => ({}) as never, latch });
    const index = latch.hold("index");
    expect(await ops.saveModel("embedding", config)).toMatchObject({ status: "failed", kind: "clearing", message: "The index is being cleared, so nothing was changed. Try again when it is done." });
    index();
    const all = latch.hold();
    expect(await ops.saveModel("embedding", config)).toMatchObject({ status: "failed", kind: "clearing", message: "Local data is being cleared, so nothing was changed. Try again when it is done." });
    all();
    // The page's side: the background's `clearing` reply carries `message: "index"` when only the index is cleared.
    const reply = (detail: string | undefined) => async () => ({ ok: false, error: "clearing", ...(detail === undefined ? {} : { message: detail }) });
    const { createBackgroundLink, createRemoteEndpointBackend } = await import("../../src/application");
    const viaLink = (detail: string | undefined) => new EndpointSetup({ origins: { request: async () => true }, backend: createRemoteEndpointBackend(createBackgroundLink(reply(detail))) });
    expect(await viaLink("index").saveModel("embedding", config)).toMatchObject({ kind: "clearing", message: expect.stringMatching(/^The index is being cleared/) });
    expect(await viaLink(undefined).saveModel("embedding", config)).toMatchObject({ kind: "clearing", message: expect.stringMatching(/^Local data is being cleared/) });
  });

  it("`Clear index` holds the latch for the index (and releases it), so what it refuses says so", async () => {
    const { w, background } = await start();
    void w;
    const reasons: Array<string | undefined> = [];
    // The latch is the composition's own: observe what it is held for while the clear runs, through a refusal the clear itself provokes.
    const clearing = background.indexing.clear();
    const refused = await background.jobs.submit({ id: "x", kind: INDEX_JOB_KIND, params: {} }).then(() => undefined, (error: unknown) => error);
    reasons.push(refused instanceof ClearInProgressError ? refused.reason : undefined);
    await clearing;
    expect(reasons).toEqual(["index"]);
    await pause();
  });
});
