// What happens AFTER the wizard's completion record is committed is its own set of steps, each with its own failure, and none of them may turn a saved setup
// into "nothing was saved": the destination re-check, the release of the held initial job. A step that did not finish is reported as such (`notices`), and the
// held job is either released anyway (its own gates make that safe) or left held on purpose for `settleHold` (which finds the committed token).
import { describe, expect, it } from "vitest";
import { COMPLETION_UNCONFIRMED_MESSAGE, MODEL_SETTINGS_KEYS, describePostCommitNotices } from "../../src/application";
import type { SettingsStorage } from "../../src/domain";
import { folder, settle, world, type World } from "./onboarding-rig";

const EMB = "https://emb.example.test/*";

/** The world's storage; once `armed()` is true (the commit landed) a read of the embedding settings fails, as a storage read can. */
function failingReadsAfterCommit(w: World, armed: () => boolean): SettingsStorage {
  return {
    get: async (k) => {
      if (armed() && k === MODEL_SETTINGS_KEYS.embedding) throw new Error("storage read failed");
      return w.storage.get(k);
    },
    keys: () => w.storage.keys(),
    remove: (k) => w.storage.remove(k),
    set: (k, v) => w.storage.set(k, v),
    setMany: (items) => w.storage.setMany(items),
  };
}

describe("a failure after the commit does not undo or deny the commit", () => {
  it("the destination re-check cannot read storage after the commit: the outcome says the setup was saved, the job is released and runs", async () => {
    const w = world();
    let committed = false;
    const storage = failingReadsAfterCommit(w, () => committed);
    const base = storage.setMany!.bind(storage);
    storage.setMany = async (items) => {
      await base(items);
      committed = true;
    };
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.mailPermissions.grantRead();
    w.origins.granted.add(EMB);
    const background = w.startBackground({ settingsStorage: storage });
    const page = w.startPage();
    const flow = page.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "all" });
    flow.setFuture(true);
    const review = await flow.review();
    expect(review.problems).toEqual([]);

    const outcome = await flow.confirm(page.guarded.interactive(), review.snapshot);
    expect(outcome.status).toBe("completed");
    expect(outcome.message).toMatch(/Setup was saved/);
    expect(outcome.message).not.toMatch(/nothing was saved/i);
    expect(outcome.message).toMatch(/could not be re-checked/);

    // The commit stands, and the initial job was released (it carries its own destination and is gated at every batch).
    expect((await background.onboarding.state()).completed).toBe(true);
    committed = false; // reads work again for the batches
    await settle(background);
    const [job] = await background.jobStore.list();
    expect(job).toMatchObject({ status: "done" });
    expect(job!.hold).toBeUndefined();
  });
});

describe("the wizard words what did not finish after the commit", () => {
  it("every notice says the setup was saved and what to do, never that nothing was saved", () => {
    for (const notice of ["initial_not_released", "destination_not_rechecked", "new_mail_switched_off"] as const) {
      const message = describePostCommitNotices([notice]);
      expect(message).toMatch(/^Setup was saved\./);
      expect(message).not.toMatch(/nothing was saved/i);
    }
    expect(describePostCommitNotices(["initial_not_released"])).toMatch(/settings/);
  });

  it("a background that gave no answer leaves the commit open: the wizard says it may have been saved, not that nothing was", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.mailPermissions.grantRead();
    w.origins.granted.add(EMB);
    w.startBackground();
    const page = w.startPage({ send: async () => Promise.reject(new Error("the page was closed")) });
    const flow = page.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "none" });
    flow.setFuture(false);
    const review = await flow.review();
    const outcome = await flow.confirm(page.guarded.interactive(), review.snapshot);
    expect(outcome).toMatchObject({ status: "failed", message: COMPLETION_UNCONFIRMED_MESSAGE });
    expect(outcome.message).not.toMatch(/nothing was saved/i);
  });
});
