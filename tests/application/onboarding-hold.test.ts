// The wizard's initial job is stored HELD (not runnable) and released only after the completion record is committed: nothing is read from the
// mailbox or sent to the embedding endpoint before the user's confirmation is durable. A stalled or failing commit, or a restart between the
// job's submit and the commit, neither runs nor sends the job; a restart after the commit releases it.
import { describe, expect, it } from "vitest";
import { ONBOARDING_COMMIT_HOLD, ONBOARDING_KEY, type OnboardingFlow } from "../../src/application";
import type { SettingsStorage } from "../../src/domain";
import { folder, settle, world, type World } from "./onboarding-rig";

const EMB = "https://emb.example.test/*";
const embedCalls = (w: World): number => w.fetchDouble.requests.filter((r) => new URL(r.url).pathname.endsWith("/embeddings")).length;
const flushTimers = async (n = 16) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};
const never = new Promise<never>(() => undefined);

/** The world's storage whose `setMany` (the one write of the completion) is routed through `around`. */
function storageWith(w: World, around: (items: Record<string, unknown>, apply: () => Promise<void>) => Promise<void>): SettingsStorage {
  return {
    get: (k) => w.storage.get(k),
    keys: () => w.storage.keys(),
    remove: (k) => w.storage.remove(k),
    set: (k, v) => w.storage.set(k, v),
    setMany: (items) => around(items, () => w.storage.setMany(items)),
  };
}

async function wizard(w: World, settingsStorage: SettingsStorage, embedding = w.defaultEmbedding) {
  w.configure(w.defaultGenerative, embedding);
  w.mailPermissions.grantRead();
  w.origins.granted.add(EMB);
  const background = w.startBackground({ settingsStorage });
  const page = w.startPage();
  const flow: OnboardingFlow = page.createOnboarding();
  await flow.loadMail();
  flow.selectFolders([folder("acct", "/Inbox")]);
  flow.setInitial({ kind: "all" });
  flow.setFuture(false);
  const review = await flow.review();
  expect(review.problems).toEqual([]);
  return { background, page, flow, snapshot: review.snapshot };
}

const heldJobs = async (c: { jobStore: { list(): Promise<Array<{ status: string; hold?: { requires: string; token: number } }>> } }) => (await c.jobStore.list()).filter((j) => j.hold !== undefined);

describe("the initial job does not run before the onboarding confirmation is committed", () => {
  it("while the commit write stalls: the job exists, held and queued, and zero embed calls and zero mail reads happen; after the commit it runs", async () => {
    const w = world();
    let reached!: () => void;
    const atWrite = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => (release = resolve));
    const { background, page, flow, snapshot } = await wizard(w, storageWith(w, async (_items, apply) => (reached(), await stalled, apply())));
    const confirming = flow.confirm(page.guarded.interactive(), snapshot);
    await atWrite;
    const reads = w.mailbox.calls.continueList;
    await flushTimers();
    await background.jobs.resumeAll(); // a wake alarm at this very moment (it must not settle a commit that is in flight, nor start the job)
    await flushTimers();

    const held = await heldJobs(background);
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ status: "queued", hold: { requires: ONBOARDING_COMMIT_HOLD } });
    expect(embedCalls(w)).toBe(0);
    expect(w.fetchDouble.requests).toHaveLength(0);
    expect(w.mailbox.calls.continueList).toBe(reads);
    expect((await background.onboarding.state()).completed).toBe(false);

    release();
    expect(await confirming).toMatchObject({ status: "completed" });
    await settle(background);
    expect(embedCalls(w)).toBeGreaterThan(0);
    const [job] = await background.jobStore.list();
    expect(job).toMatchObject({ status: "done" });
    expect(job!.hold).toBeUndefined();
    expect((await background.onboarding.state()).completedAt).toBeDefined();
  });

  it("an embedding configuration that states no dimensions: not even the dimension probe leaves before the commit; it is sent by the first batch after the release", async () => {
    const w = world();
    let reached!: () => void;
    const atWrite = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => (release = resolve));
    const { dimensions: _dimensions, ...withoutDimensions } = w.defaultEmbedding;
    void _dimensions;
    const { background, page, flow, snapshot } = await wizard(w, storageWith(w, async (_items, apply) => (reached(), await stalled, apply())), withoutDimensions);
    const confirming = flow.confirm(page.guarded.interactive(), snapshot);
    await atWrite;
    await flushTimers();
    expect(w.fetchDouble.requests).toHaveLength(0); // no probe, no embedding, no request of any kind
    expect((await heldJobs(background))[0]).toMatchObject({ params: { space: { modelId: "emb-1" } } });
    release();
    expect(await confirming).toMatchObject({ status: "completed" });
    await settle(background);
    expect(embedCalls(w)).toBeGreaterThan(1); // the probe and the batches, after the commit
    expect((await background.jobStore.list())[0]).toMatchObject({ status: "done" });
  });

  it("a failing commit write: zero embed calls, the held job is cancelled and its hold is gone", async () => {
    const w = world();
    const { background, page, flow, snapshot } = await wizard(w, storageWith(w, async (items) => { if (ONBOARDING_KEY in items) throw new Error("quota exceeded"); }));
    expect(await flow.confirm(page.guarded.interactive(), snapshot)).toMatchObject({ status: "failed" });
    await settle(background);
    expect(embedCalls(w)).toBe(0);
    const [job] = await background.jobStore.list();
    expect(job).toMatchObject({ status: "cancelled" });
    expect(job!.hold).toBeUndefined();
  });

  it("a restart between the job's submit and the commit: the held job is cancelled at the next start and nothing is sent", async () => {
    const w = world();
    let reached!: () => void;
    const atWrite = new Promise<void>((resolve) => (reached = resolve));
    const { background, page, flow, snapshot } = await wizard(w, storageWith(w, async () => (reached(), await never)));
    void flow.confirm(page.guarded.interactive(), snapshot);
    await atWrite;
    await background.jobs.dispose(); // the event page is gone; the write never lands

    const restarted = w.startBackground();
    await restarted.jobs.resumeAll();
    await settle(restarted);

    expect(embedCalls(w)).toBe(0);
    expect(w.fetchDouble.requests).toHaveLength(0);
    const [job] = await restarted.jobStore.list();
    expect(job).toMatchObject({ status: "cancelled" });
    expect(job!.hold).toBeUndefined();
    expect((await restarted.onboarding.state()).completed).toBe(false);
    // The cancelled job is not resumed by a later wake either.
    await restarted.jobs.resumeAll();
    await settle(restarted);
    expect(embedCalls(w)).toBe(0);
  });

  it("a restart after the commit landed but before the job was released: the next start releases it and the messages are indexed", async () => {
    const w = world();
    let reached!: () => void;
    const atWrite = new Promise<void>((resolve) => (reached = resolve));
    const { background, page, flow, snapshot } = await wizard(w, storageWith(w, async (_items, apply) => (await apply(), reached(), await never)));
    void flow.confirm(page.guarded.interactive(), snapshot);
    await atWrite;
    await background.jobs.dispose(); // the process died after the write, before `release`
    expect(embedCalls(w)).toBe(0);
    expect(await heldJobs(background)).toHaveLength(1);

    const restarted = w.startBackground();
    await restarted.jobs.resumeAll();
    await settle(restarted);

    expect(embedCalls(w)).toBeGreaterThan(0);
    const [job] = await restarted.jobStore.list();
    expect(job).toMatchObject({ status: "done" });
    expect(job!.hold).toBeUndefined();
  });

  it("a held job is not runnable even when the runner is asked to resume it directly", async () => {
    const w = world();
    let reached!: () => void;
    const atWrite = new Promise<void>((resolve) => (reached = resolve));
    const { background, page, flow, snapshot } = await wizard(w, storageWith(w, async () => (reached(), await never)));
    void flow.confirm(page.guarded.interactive(), snapshot);
    await atWrite;
    const [job] = await background.jobStore.list();
    await background.jobs.pause(job!.id);
    await background.jobs.resume(job!.id); // the user's own controls cannot bypass the hold
    await settle(background);
    expect(embedCalls(w)).toBe(0);
    expect((await background.jobStore.list())[0]).toMatchObject({ status: "queued", hold: { requires: ONBOARDING_COMMIT_HOLD } });
    await background.jobs.dispose();
  });
});
