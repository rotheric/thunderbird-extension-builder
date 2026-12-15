// E2' arrival-order semantics: a delivery is judged against the consent it ARRIVED under. A delivery queued behind other work is never embedded because the
// consent changed (was given, or was given again for another destination) while it waited.
import { describe, expect, it } from "vitest";
import type { MailRef, NewMailEvent } from "../../src/domain";
import { NewMailIndexer, OnboardingStore, type JobView } from "../../src/application";
import { MemorySettingsStorage } from "../doubles/settings-storage";
import { FakeClock } from "../doubles/ports";

const INBOX = { accountId: "acct", path: "/Inbox" };
const ref = (n: number): MailRef => ({ accountId: "acct", folderPath: "/Inbox", messageId: `m${n}@example.test`, fingerprint: `fp${n}` }) as unknown as MailRef;
const event = (n: number): NewMailEvent => ({ folder: INBOX, refs: [ref(n)] });
const jobView = { id: "j", kind: "index", status: "queued" } as unknown as JobView;

function rig() {
  const storage = new MemorySettingsStorage();
  const store = new OnboardingStore(storage);
  let destination: string | undefined = "dest-1";
  const submitted: Array<{ refs: MailRef[]; epoch: number | undefined; destination: string | undefined }> = [];
  let blocker: Promise<void> | undefined;
  const indexer = new NewMailIndexer({
    store,
    submit: async (refs, context) => {
      submitted.push({ refs, epoch: context.future.epoch, destination: context.future.destination });
      await blocker;
      return jobView;
    },
    authority: () => ({ actions: {} as never, revoke() {}, child: () => { throw new Error("unused"); } }) as never,
    destination: async () => destination,
    clock: new FakeClock(),
  });
  const consent = (on: boolean, dest: string | undefined = "dest-1") => store.complete({ at: 1, future: on ? { enabled: true, folders: [INBOX], enabledAt: 1, ...(dest === undefined ? {} : { destination: dest }) } : { enabled: false, folders: [] } });
  /** Holds the queue: the first delivery blocks inside `submit` until `release()`. */
  const hold = () => {
    let release!: () => void;
    blocker = new Promise<void>((resolve) => (release = () => { blocker = undefined; resolve(); }));
    return release;
  };
  return { store, indexer, submitted, consent, hold, setDestination: (d: string) => (destination = d) };
}

describe("a delivery is judged against the consent it arrived under", () => {
  it("it arrived while the opt-in was off, queued behind another delivery, and the opt-in was switched on while it waited: nothing is embedded for it", async () => {
    const t = rig();
    await t.consent(true);
    const release = t.hold();
    const first = t.indexer.handle(event(1)); // under consent; blocks in submit
    await new Promise((r) => setTimeout(r, 10));
    await t.consent(false); // withdrawn while the first is in flight
    const second = t.indexer.handle(event(2)); // arrives with the opt-in off, behind the first
    await new Promise((r) => setTimeout(r, 10));
    await t.consent(true); // switched on again before its turn comes
    release();
    expect(await first).toMatchObject({ status: "queued" });
    expect(await second).toMatchObject({ status: "ignored", reason: "future_indexing_off" });
    expect(t.submitted.map((s) => s.refs[0]!.messageId)).toEqual(["m1@example.test"]);
  });

  it("it arrived under one epoch and the opt-in was confirmed again for ANOTHER destination (the configuration follows) while it waited: nothing is embedded for it", async () => {
    const t = rig();
    await t.consent(true, "dest-1");
    const release = t.hold();
    const first = t.indexer.handle(event(1));
    await new Promise((r) => setTimeout(r, 10));
    const second = t.indexer.handle(event(2)); // arrives under epoch 1 / dest-1
    await new Promise((r) => setTimeout(r, 10));
    t.setDestination("dest-2");
    await t.consent(true, "dest-2"); // the user re-confirms for the new endpoint: the epoch moves, destination and configuration agree again
    release();
    await first;
    expect(await second).toMatchObject({ status: "ignored", reason: "consent_changed" });
    expect(t.submitted.map((s) => s.refs[0]!.messageId)).toEqual(["m1@example.test"]);
  });

  it("with the consent unchanged, a queued delivery is indexed, under the epoch it arrived under", async () => {
    const t = rig();
    await t.consent(true);
    const epoch = (await t.store.future()).epoch;
    const release = t.hold();
    const first = t.indexer.handle(event(1));
    await new Promise((r) => setTimeout(r, 10));
    const second = t.indexer.handle(event(2));
    release();
    expect(await first).toMatchObject({ status: "queued" });
    expect(await second).toMatchObject({ status: "queued" });
    expect(t.submitted).toEqual([
      { refs: [ref(1)], epoch, destination: "dest-1" },
      { refs: [ref(2)], epoch, destination: "dest-1" },
    ]);
  });
});
