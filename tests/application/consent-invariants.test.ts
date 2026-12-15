// Invariant E2 (docs/architecture.md, "Egress and consent invariants"): background egress under persisted consent is bound to the
// configuration the user reviewed. Whatever changes the destination (the endpoint, the provider, the model) after the review
// invalidates the consent: the start is refused with `review_changed`, and an opt-in for future mail switches itself off.
import { describe, expect, it } from "vitest";
import { MODEL_SETTINGS_KEYS } from "../../src/application";
import type { ModelConfig } from "../../src/domain";
import { folder, refsOf, settle, world, type World, confirmFlow } from "./onboarding-rig";

const EMB = "https://emb.example.test/*";
const OTHER = "https://other-emb.example.test/*";
const embedUrls = (w: World): string[] => w.fetchDouble.requests.map((r) => new URL(r.url)).filter((u) => u.pathname.endsWith("/embeddings")).map((u) => u.origin);
const otherEndpoint = (w: World): ModelConfig => ({ ...w.defaultEmbedding, baseUrl: "https://other-emb.example.test/v1" });

function ready() {
  const w = world({ fetchRoutes: { "https://other-emb.example.test": (r: { body: any }) => new Response(JSON.stringify({ object: "list", data: (r.body.input as string[]).map((_t, i) => ({ object: "embedding", index: i, embedding: [1, 2, 3, 4] })) }), { status: 200 }) } });
  w.configure(w.defaultGenerative, w.defaultEmbedding);
  w.mailPermissions.grantRead();
  w.origins.granted.add(EMB).add(OTHER);
  return { w, c: w.startBackground() };
}

describe("E2: the confirmation is bound to the destination that was shown", () => {
  it.each([
    ["an initial index", { kind: "all" as const }, false],
    ["future-only indexing", { kind: "none" as const }, true],
  ])("%s: an endpoint saved between the review and the confirmation starts nothing and stores no consent", async (_name, initial, future) => {
    const { w, c } = ready();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial(initial);
    flow.setFuture(future);
    const review = await flow.review();
    expect(review.embedding.destination).toBeDefined();

    w.storage.data.set(MODEL_SETTINGS_KEYS.embedding, otherEndpoint(w)); // saved in another tab while the review was on screen
    const outcome = await flow.confirm(c.guarded.interactive(), review.snapshot);
    expect(outcome).toMatchObject({ status: "review_changed" });
    expect(outcome.message).toMatch(/changed/);
    await settle(c);
    expect(w.fetchDouble.requests).toEqual([]);
    expect(await c.jobStore.list()).toEqual([]);
    expect((await c.onboarding.state()).completed).toBe(false);
    expect((await c.onboarding.future()).enabled).toBe(false);

    // the review that is shown next describes the new destination and can be confirmed
    const next = await flow.review();
    expect(next.embedding.destination).not.toBe(review.embedding.destination);
    expect((await flow.confirm(c.guarded.interactive(), next.snapshot)).status).toBe("completed");
  });

  it("the background refuses a start whose destination is not the configured one, before any probe or request", async () => {
    const { w, c } = ready();
    const review = await (async () => {
      const flow = c.createOnboarding();
      await flow.loadMail();
      flow.selectFolders([folder("acct", "/Inbox")]);
      return flow.review();
    })();
    w.storage.data.set(MODEL_SETTINGS_KEYS.embedding, otherEndpoint(w));
    const outcome = await c.indexing.start({ scope: { folders: [folder("acct", "/Inbox")] }, expectedDestination: review.embedding.destination }, c.guarded.interactive());
    expect(outcome).toEqual({ status: "denied", reason: "review_changed" });
    expect(w.fetchDouble.requests).toEqual([]);
    expect(await c.jobStore.list()).toEqual([]);
  });
});

describe("E2: an opt-in for future mail ends when the destination changes", () => {
  async function optedIn() {
    const { w, c } = ready();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "none" });
    flow.setFuture(true);
    expect((await confirmFlow(flow, c.guarded.interactive())).status).toBe("completed");
    return { w, c };
  }

  it("new mail after the endpoint was changed embeds nothing (to either endpoint) and shows the opt-in as off, with the reason", async () => {
    const { w, c } = await optedIn();
    const [first] = await refsOf(w, [w.uids.inbox[0]!]);
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: [first!] });
    await c.newMailDispatcher.drain();
    await settle(c);
    expect(embedUrls(w)).toEqual(["https://emb.example.test"]); // control: with the reviewed destination the mail is embedded

    w.storage.data.set(MODEL_SETTINGS_KEYS.embedding, otherEndpoint(w));
    const [second] = await refsOf(w, [w.uids.inbox[1]!]);
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: [second!] });
    await c.newMailDispatcher.drain();
    await settle(c);
    expect(embedUrls(w)).toEqual(["https://emb.example.test"]);
    expect((await c.onboarding.future()).enabled).toBe(false);
    expect((await c.onboarding.future()).disabled?.reason).toBe("embedding_changed");
    const model = await c.loadSettings();
    expect(model.indexing.future.enabled).toBe(false);
    expect(model.indexing.futureLabel).toMatch(/embedding endpoint or model changed/);

    // and it stays off: a third event does nothing either
    const [third] = await refsOf(w, [w.uids.inbox[2]!]);
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: [third!] });
    await c.newMailDispatcher.drain();
    await settle(c);
    expect(embedUrls(w)).toEqual(["https://emb.example.test"]);
  });

  it("a changed model of the same endpoint counts too", async () => {
    const { w, c } = await optedIn();
    w.storage.data.set(MODEL_SETTINGS_KEYS.embedding, { ...w.defaultEmbedding, model: "emb-2" });
    const [ref] = await refsOf(w, [w.uids.inbox[0]!]);
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: [ref!] });
    await c.newMailDispatcher.drain();
    await settle(c);
    expect(w.fetchDouble.requests).toEqual([]);
    expect((await c.onboarding.future()).disabled?.reason).toBe("embedding_changed");
  });

  it("an unchanged configuration saved again keeps the opt-in", async () => {
    const { w, c } = await optedIn();
    w.storage.data.set(MODEL_SETTINGS_KEYS.embedding, { ...w.defaultEmbedding });
    const [ref] = await refsOf(w, [w.uids.inbox[0]!]);
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: [ref!] });
    await c.newMailDispatcher.drain();
    await settle(c);
    expect(embedUrls(w)).toEqual(["https://emb.example.test"]);
    expect((await c.onboarding.future()).enabled).toBe(true);
  });
});

describe("E1/E2: future-only indexing checks the permissions before it persists the opt-in", () => {
  it.each([
    ["the embedding endpoint's host permission is denied", (w: World) => w.origins.granted.delete(EMB), "embedding"],
    ["the mail read permission is denied", (w: World) => w.mailPermissions.granted.clear(), "mail"],
  ])("%s: nothing is persisted and the outcome says which permission is missing", async (_name, deny, what) => {
    const { w, c } = ready();
    w.origins.allow = false;
    w.mailPermissions.allow = false;
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "none" });
    flow.setFuture(true);
    deny(w);
    const outcome = await confirmFlow(flow, c.guarded.interactive());
    expect(outcome).toMatchObject({ status: "start_failed", start: { status: "permission_denied", what } });
    expect((await c.onboarding.state()).completed).toBe(false);
    expect((await c.onboarding.future()).enabled).toBe(false);
    expect(w.fetchDouble.requests).toEqual([]);
    expect(w.storage.data.get("tbas.indexing.future")).toBeUndefined();
  });
});
