// E2' for the wizard's confirmation: completion is ONE background operation (`tbas.setup.onboarding-complete`) that re-checks the
// reviewed destination first and only then starts the initial indexing and persists the consent. A refusal starts and stores nothing; a
// store failure after the start cancels the job; and what the wizard says is what happened.
import { describe, expect, it } from "vitest";
import { FUTURE_INDEXING_KEY, MODEL_SETTINGS_KEYS, ONBOARDING_KEY, REVIEW_CHANGED_MESSAGE } from "../../src/application";
import type { SettingsStorage } from "../../src/domain";
import { folder, settle, world, type World } from "./onboarding-rig";

const embedCalls = (w: World): number => w.fetchDouble.requests.filter((r) => new URL(r.url).pathname.endsWith("/embeddings")).length;
const OTHER = { provider: "openai-compatible", baseUrl: "https://emb2.example.test/v1", model: "emb-2", apiKey: "k2", dimensions: 4 } as const;

async function wizard(w: World, options: { storage?: SettingsStorage } = {}) {
  w.configure(w.defaultGenerative, w.defaultEmbedding);
  w.mailPermissions.grantRead();
  w.origins.granted.add("https://emb.example.test/*");
  w.origins.granted.add("https://emb2.example.test/*");
  const background = w.startBackground(options.storage ? { settingsStorage: options.storage } : {});
  const page = w.startPage();
  const flow = page.createOnboarding();
  await flow.loadMail();
  flow.selectFolders([folder("acct", "/Inbox")]);
  flow.setInitial({ kind: "all" });
  flow.setFuture(true);
  const review = await flow.review();
  expect(review.problems).toEqual([]);
  return { background, page, flow, reviewed: review.snapshot };
}
const nothingHappened = async (w: World, c: Awaited<ReturnType<typeof wizard>>["background"]) => {
  expect(await c.jobStore.list()).toEqual([]);
  expect(embedCalls(w)).toBe(0);
  expect((await c.onboarding.state()).completed).toBe(false);
  expect(w.storage.data.has(FUTURE_INDEXING_KEY)).toBe(false);
};

describe("the destination changes between the review and the confirmation, with initial and future indexing both chosen", () => {
  it("through the wizard: review_changed, no job exists, nothing was embedded, nothing was stored", async () => {
    const w = world();
    const { background, page, flow, reviewed } = await wizard(w);
    w.storage.data.set(MODEL_SETTINGS_KEYS.embedding, OTHER); // saved again after the review was shown

    const outcome = await flow.confirm(page.guarded.interactive(), reviewed);

    expect(outcome).toMatchObject({ status: "review_changed", message: REVIEW_CHANGED_MESSAGE });
    await settle(background);
    await nothingHappened(w, background);
  });

  it("through the BACKGROUND operation alone (the race the page-side check cannot see): review_changed, no job, no embed, nothing stored", async () => {
    const w = world();
    const { background, reviewed } = await wizard(w);
    w.storage.data.set(MODEL_SETTINGS_KEYS.embedding, OTHER);

    const response = await background.handleSetupMessage({ type: "tbas.setup.onboarding-complete", destination: reviewed.destination, initial: { folders: [folder("acct", "/Inbox")] }, future: { folders: [folder("acct", "/Inbox")] } }, true);

    expect(response).toEqual({ ok: true, result: { status: "review_changed" } });
    await settle(background);
    await nothingHappened(w, background);
    expect(w.fetchDouble.count("https://emb2.example.test")).toBe(0); // not even a dimension probe went to the new endpoint
  });

  it("future indexing only (no job to start, so only the background's own re-check can refuse): review_changed and no opt-in is stored", async () => {
    const w = world();
    const { background, reviewed } = await wizard(w);
    w.storage.data.set(MODEL_SETTINGS_KEYS.embedding, OTHER);
    const response = await background.handleSetupMessage({ type: "tbas.setup.onboarding-complete", destination: reviewed.destination, future: { folders: [folder("acct", "/Inbox")] } }, true);
    expect(response).toEqual({ ok: true, result: { status: "review_changed" } });
    await nothingHappened(w, background);
  });

  it("an untouched review completes: the job started, the opt-in is stored with the reviewed destination and a first epoch", async () => {
    const w = world();
    const { background, page, flow, reviewed } = await wizard(w);
    const outcome = await flow.confirm(page.guarded.interactive(), reviewed);
    expect(outcome).toMatchObject({ status: "completed", start: { status: "started" } });
    await settle(background);
    expect((await background.onboarding.state()).completed).toBe(true);
    expect(await background.onboarding.future()).toMatchObject({ enabled: true, destination: reviewed.destination, epoch: 1, folders: [folder("acct", "/Inbox")] });
    expect((await background.jobStore.list()).length).toBe(1);
  });
});

describe("a failure while persisting the consent after the job started", () => {
  it("the job is cancelled, the error is reported, nothing is recorded as complete, and the wizard says so", async () => {
    const w = world();
    let failWrites = false;
    const failing: SettingsStorage = {
      get: (k) => w.storage.get(k),
      keys: () => w.storage.keys(),
      remove: (k) => w.storage.remove(k),
      set: (k, v) => (failWrites && (k === FUTURE_INDEXING_KEY || k === ONBOARDING_KEY) ? Promise.reject(new Error("quota exceeded")) : w.storage.set(k, v)),
      setMany: (items) => (failWrites && (FUTURE_INDEXING_KEY in items || ONBOARDING_KEY in items) ? Promise.reject(new Error("quota exceeded")) : w.storage.setMany(items)),
    };
    const { background, page, flow, reviewed } = await wizard(w, { storage: failing });
    failWrites = true;

    const outcome = await flow.confirm(page.guarded.interactive(), reviewed);

    expect(outcome).toMatchObject({ status: "failed" });
    const message = (outcome as { message: string }).message;
    expect(message).toMatch(/the completion was not saved/);
    expect(message).toMatch(/earlier steps \(the model and embedding configuration\) are still stored/); // what DID persist is said
    expect(message).toMatch(/restored or left as they were/);
    expect(message).not.toMatch(/no indexing was left running/i); // never claimed: it was not verified
    expect(message).not.toMatch(/nothing was saved/i);
    await settle(background);
    const jobs = await background.jobStore.list();
    expect(jobs).toHaveLength(1); // it had started ...
    expect(jobs[0]!.status).toBe("cancelled"); // ... and was cancelled
    expect((await background.onboarding.state()).completed).toBe(false);
    expect(w.storage.data.has(FUTURE_INDEXING_KEY)).toBe(false);

    // the raw message answers `failed`, without the cause
    const response = await background.handleSetupMessage({ type: "tbas.setup.onboarding-complete", destination: reviewed.destination, initial: { folders: [folder("acct", "/Inbox")] } }, true);
    expect(response).toEqual({ ok: false, error: "failed" });
  });
});

describe("the other refusals start and store nothing, and the wizard's words match", () => {
  it("a lost embedding permission between the page's check and the background's: start_failed permission_denied, no job, nothing stored", async () => {
    const w = world();
    const { background, reviewed } = await wizard(w);
    w.origins.granted.delete("https://emb.example.test/*");
    const response = await background.handleSetupMessage({ type: "tbas.setup.onboarding-complete", destination: reviewed.destination, initial: { folders: [folder("acct", "/Inbox")] }, future: { folders: [folder("acct", "/Inbox")] } }, true);
    expect(response).toEqual({ ok: true, result: { status: "start_failed", start: { status: "permission_denied", what: "embedding" } } });
    await nothingHappened(w, background);
  });

  it("an untrusted sender and a malformed payload are refused before anything happens", async () => {
    const w = world();
    const { background, reviewed } = await wizard(w);
    const message = { type: "tbas.setup.onboarding-complete", destination: reviewed.destination, initial: { folders: [folder("acct", "/Inbox")] } };
    expect(await background.handleSetupMessage(message, false)).toMatchObject({ ok: false, error: "forbidden" });
    expect(await background.handleSetupMessage({ ...message, initial: { folders: "all" } }, true)).toMatchObject({ ok: false, error: "invalid_request" });
    expect(await background.handleSetupMessage({ ...message, future: { folders: [] } }, true)).toMatchObject({ ok: false, error: "invalid_request" });
    await nothingHappened(w, background);
  });

  it("completing with nothing to index stores the completion and no opt-in, and says nothing was indexed", async () => {
    const w = world();
    const { background, page, flow, reviewed } = await wizard(w);
    flow.setInitial({ kind: "none" });
    flow.setFuture(false);
    void reviewed;
    const outcome = await flow.confirm(page.guarded.interactive(), (await flow.review()).snapshot);
    expect(outcome).toMatchObject({ status: "completed", message: "Setup is complete. Nothing was indexed." });
    expect(await background.jobStore.list()).toEqual([]);
    expect(await background.onboarding.future()).toMatchObject({ enabled: false });
  });
});
