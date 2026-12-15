// E2 at the moment of change: saving another embedding endpoint or model switches the opt-in to future indexing off right away (a new consent epoch,
// `embedding_changed`), and the settings page never claims indexing for a destination nobody reviewed, even for a record that was not switched off.
import { describe, expect, it } from "vitest";
import { MODEL_SETTINGS_KEYS, modelSignature } from "../../src/application";
import { EMB_URL, folder, world } from "./onboarding-rig";

const EMB = "https://emb.example.test/*";

async function optedIn() {
  const w = world();
  w.configure(w.defaultGenerative, w.defaultEmbedding);
  w.mailPermissions.grantRead();
  w.origins.granted.add(EMB);
  const c = w.startBackground();
  const destination = (await c.createOnboarding().review()).embedding.destination;
  await c.onboarding.complete({ at: 1, future: { enabled: true, folders: [folder("acct", "/Inbox")], enabledAt: 1, ...(destination === undefined ? {} : { destination }) } });
  return { w, c };
}

describe("saving the embedding configuration re-checks the consent", () => {
  it("another model: the opt-in is off at once with a new epoch, `embedding_changed`, and the label says new mail is not being indexed", async () => {
    const { w, c } = await optedIn();
    const before = await c.onboarding.future();
    expect(before.enabled).toBe(true);
    expect((await c.loadSettings()).indexing.futureLabel).toMatch(/^On:/);

    const saved = await w.startPage().setup.saveModel("embedding", { ...w.defaultEmbedding, model: "emb-2" });
    expect(saved.status).toBe("saved");

    const after = await c.onboarding.future();
    expect(after).toMatchObject({ enabled: false, epoch: before.epoch + 1, disabled: { reason: "embedding_changed" } });
    expect((await c.loadSettings()).indexing.futureLabel).toMatch(/not indexed|changed/);
  });

  it("saving the very same configuration again leaves the opt-in on", async () => {
    const { w, c } = await optedIn();
    const before = await c.onboarding.future();
    expect((await w.startPage().setup.saveModel("embedding", w.defaultEmbedding)).status).toBe("saved");
    expect(await c.onboarding.future()).toMatchObject({ enabled: true, epoch: before.epoch });
  });

  it("removing the embedding endpoint switches it off as `embedding_not_configured`", async () => {
    const { w, c } = await optedIn();
    expect(await w.startPage().setup.removeModel("embedding", modelSignature(w.defaultEmbedding))).toMatchObject({ status: "removed" });
    expect(await c.onboarding.future()).toMatchObject({ enabled: false, disabled: { reason: "embedding_not_configured" } });
  });
});

describe("the settings label compares the destination now with the reviewed one", () => {
  it("a configuration changed behind the opt-in's back (the record still says enabled): 'new mail is not being indexed: review the setup'", async () => {
    const { w, c } = await optedIn();
    expect((await c.onboarding.future()).enabled).toBe(true);
    w.storage.data.set(MODEL_SETTINGS_KEYS.embedding, { ...w.defaultEmbedding, model: "emb-other", baseUrl: EMB_URL });
    const model = await c.loadSettings();
    expect(model.indexing.future.enabled).toBe(true);
    expect(model.indexing.futureLabel).toMatch(/new mail is not being indexed/);
    expect(model.indexing.futureLabel).toMatch(/Review the setup/);
    expect(model.indexing.futureLabel).not.toMatch(/^On:/);
  });
});

describe("the wizard's commit re-checks the destination it was reviewed for", () => {
  it("an embedding endpoint saved between the review check and the commit: the consent that lands is switched off at once (`embedding_changed`)", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.mailPermissions.grantRead();
    w.origins.granted.add(EMB);
    const c = w.startBackground();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "none" });
    flow.setFuture(true);
    const review = await flow.review();

    // The completion has passed its destination check and waits for the origin's permission; the user saves another model meanwhile.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const atGate = new Promise<void>((r) => (reached = r));
    const has = w.origins.has.bind(w.origins);
    // The flow asks the origin's permission itself before it hands over; the SECOND ask is the background completion's, after its destination check.
    let asks = 0;
    w.origins.has = async (origin: string) => {
      if (++asks === 2) {
        reached();
        await gate;
      }
      return has(origin);
    };
    const confirming = flow.confirm(c.guarded.interactive(), review.snapshot);
    await atGate;
    expect((await w.startPage().setup.saveModel("embedding", { ...w.defaultEmbedding, model: "emb-2" })).status).toBe("saved");
    w.origins.has = has;
    release();

    expect((await confirming).status).toBe("completed");
    expect(await c.onboarding.future()).toMatchObject({ enabled: false, disabled: { reason: "embedding_changed" } });
  });
});
