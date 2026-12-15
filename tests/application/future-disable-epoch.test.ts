// A stale judgement must not switch off a newer consent: `disableFuture` compares the epoch the decision was made about with the stored one inside the
// store's serialized mutation, so an event that read epoch e cannot disable the record the user re-confirmed as epoch e + 1.
import { describe, expect, it } from "vitest";
import { JobFailureError, NewMailIndexer, OnboardingStore, PermissionWatcher, type NewMailContext } from "../../src/application";
import type { JobView } from "../../src/application";
import type { MailRef, NewMailEvent } from "../../src/domain";
import { FakeClock } from "../doubles/ports";
import { MemorySettingsStorage } from "../doubles/settings-storage";

const FOLDER = { accountId: "acct", path: "/Inbox" };
const ref: MailRef = { accountId: "acct", folderPath: "/Inbox", messageId: "m@x", fingerprint: "f", lastNumericId: 1 };
const event: NewMailEvent = { folder: FOLDER, refs: [ref] };
const consent = (destination: string, at: number) => ({ enabled: true as const, folders: [FOLDER], enabledAt: at, destination });

describe("OnboardingStore.disableFuture(observedEpoch)", () => {
  it("switches the record off only when the stored epoch is the observed one", async () => {
    const store = new OnboardingStore(new MemorySettingsStorage());
    await store.complete({ at: 1, future: consent("d1", 1) });
    const e1 = (await store.future()).epoch;
    expect(await store.disableFuture("embedding_changed", 2, e1 + 5)).toBe(false); // a decision about another epoch
    expect((await store.future()).enabled).toBe(true);
    expect(await store.disableFuture("embedding_changed", 2, e1)).toBe(true);
    expect(await store.future()).toMatchObject({ enabled: false, epoch: e1 + 1, disabled: { reason: "embedding_changed" } });
  });

  it("the comparison is inside the serialized mutation: a re-confirmation queued first wins, and the older decision then writes nothing", async () => {
    const store = new OnboardingStore(new MemorySettingsStorage());
    await store.complete({ at: 1, future: consent("d1", 1) });
    const observed = (await store.future()).epoch;
    const recomplete = store.complete({ at: 2, future: consent("d2", 2) }); // enqueued before the stale disable
    const stale = store.disableFuture("embedding_changed", 3, observed);
    await recomplete;
    expect(await stale).toBe(false);
    expect(await store.future()).toMatchObject({ enabled: true, destination: "d2", epoch: observed + 1 });
    expect((await store.future()).disabled).toBeUndefined();
  });
});

describe("OnboardingStore.disableFutureIfDestinationDiffers", () => {
  it("switches the opt-in off, with a new epoch and the reason, when the configured destination is not the reviewed one", async () => {
    const store = new OnboardingStore(new MemorySettingsStorage());
    await store.complete({ at: 1, future: consent("d1", 1) });
    const e1 = (await store.future()).epoch;
    expect(await store.disableFutureIfDestinationDiffers("d2", 5)).toBe(true);
    expect(await store.future()).toMatchObject({ enabled: false, epoch: e1 + 1, disabled: { reason: "embedding_changed", at: 5 } });
    expect(await store.disableFutureIfDestinationDiffers("d3", 6)).toBe(false); // already off: nothing written
    expect((await store.future()).epoch).toBe(e1 + 1);
  });

  it("an endpoint that was removed is `embedding_not_configured`; the same destination leaves the opt-in alone", async () => {
    const store = new OnboardingStore(new MemorySettingsStorage());
    await store.complete({ at: 1, future: consent("d1", 1) });
    const e1 = (await store.future()).epoch;
    expect(await store.disableFutureIfDestinationDiffers("d1", 2)).toBe(false);
    expect((await store.future()).enabled).toBe(true);
    expect(await store.disableFutureIfDestinationDiffers(undefined, 3)).toBe(true);
    expect(await store.future()).toMatchObject({ enabled: false, epoch: e1 + 1, disabled: { reason: "embedding_not_configured" } });
  });

  it("is decided on the record as it is when the mutation runs: a re-confirmation for the new destination queued first is not switched off", async () => {
    const store = new OnboardingStore(new MemorySettingsStorage());
    await store.complete({ at: 1, future: consent("d1", 1) });
    const recomplete = store.complete({ at: 2, future: consent("d2", 2) });
    const check = store.disableFutureIfDestinationDiffers("d2", 3);
    await recomplete;
    expect(await check).toBe(false);
    expect(await store.future()).toMatchObject({ enabled: true, destination: "d2" });
  });
});

describe("NewMailIndexer: a stale event cannot disable newer consent", () => {
  const rig = async (hooks: { endpointAllowed?: (store: OnboardingStore) => Promise<boolean>; destination?: (store: OnboardingStore) => Promise<string | undefined>; submit?: (store: OnboardingStore) => Promise<JobView> }) => {
    const store = new OnboardingStore(new MemorySettingsStorage());
    await store.complete({ at: 1, future: consent("d1", 1) });
    const submitted: unknown[] = [];
    const indexer = new NewMailIndexer({
      store,
      submit: async (refs: NewMailEvent["refs"], _context: NewMailContext) => (hooks.submit ? hooks.submit(store) : (submitted.push(refs), { id: "j" } as JobView)),
      authority: () => ({ actions: { isLive: () => true } as never, revoke: () => undefined }) as never,
      ...(hooks.endpointAllowed ? { endpointAllowed: () => hooks.endpointAllowed!(store) } : {}),
      ...(hooks.destination ? { destination: () => hooks.destination!(store) } : {}),
      clock: new FakeClock(),
    });
    return { store, indexer, submitted };
  };

  it("the endpoint permission judged missing for epoch e, while the user re-confirms (epoch e + 1): the newer consent stays on", async () => {
    const r = await rig({
      endpointAllowed: async (store) => {
        await store.complete({ at: 9, future: consent("d2", 9) }); // the user confirms the wizard again while this event is being judged
        return false;
      },
    });
    const before = (await r.store.future()).epoch;
    expect(await r.indexer.handle(event)).toMatchObject({ status: "failed", reason: "permission_denied" });
    expect(await r.store.future()).toMatchObject({ enabled: true, destination: "d2", epoch: before + 1 });
    expect((await r.store.future()).disabled).toBeUndefined();
  });

  it("the destination judged changed for epoch e, while the user re-confirms for the new destination: the newer consent stays on", async () => {
    const r = await rig({
      destination: async (store) => {
        await store.complete({ at: 9, future: consent("d2", 9) });
        return "d2"; // the configuration now is d2; the event read the consent for d1 first, so it judges it changed
      },
    });
    const before = (await r.store.future()).epoch;
    expect(await r.indexer.handle(event)).toMatchObject({ status: "failed", reason: "embedding_changed" });
    expect(await r.store.future()).toMatchObject({ enabled: true, destination: "d2", epoch: before + 1 });
    expect(r.submitted).toEqual([]);
  });

  it.each(["embedding_changed", "permission_denied"])("the job could not be made for epoch e (%s) while the user re-confirms: the newer consent stays on", async (kind) => {
    const r = await rig({
      submit: async (store) => {
        await store.complete({ at: 9, future: consent("d2", 9) });
        throw new JobFailureError(kind);
      },
    });
    const before = (await r.store.future()).epoch;
    expect(await r.indexer.handle(event)).toMatchObject({ status: "failed", reason: kind });
    expect(await r.store.future()).toMatchObject({ enabled: true, destination: "d2", epoch: before + 1 });
    expect((await r.store.future()).disabled).toBeUndefined();
  });

  it.each([
    ["embedding_changed", "embedding_changed"],
    ["permission_denied", "mail_permission_removed"],
  ])("the control: a job that fails %s with no re-confirmation switches the consent off", async (kind, reason) => {
    const r = await rig({
      submit: async () => {
        throw new JobFailureError(kind);
      },
    });
    await r.indexer.handle(event);
    expect(await r.store.future()).toMatchObject({ enabled: false, disabled: { reason } });
  });

  it("the control: with no re-confirmation in between the same judgement switches the consent off with its reason", async () => {
    const r = await rig({ endpointAllowed: async () => false });
    expect(await r.indexer.handle(event)).toMatchObject({ status: "failed", reason: "permission_denied" });
    expect(await r.store.future()).toMatchObject({ enabled: false, disabled: { reason: "endpoint_permission_removed" } });
  });
});

describe("PermissionWatcher: a removal judged against an older consent cannot disable a newer one", () => {
  const watcher = (store: OnboardingStore, embeddingOrigin: () => Promise<string | undefined>) =>
    new PermissionWatcher({ store, jobs: { failRunning: async () => 0 }, embeddingOrigin, clock: new FakeClock() });

  it("the user re-confirms the wizard while the removal is being judged: the newer consent stays on", async () => {
    const store = new OnboardingStore(new MemorySettingsStorage());
    await store.complete({ at: 1, future: consent("d1", 1) });
    const before = (await store.future()).epoch;
    const w = watcher(store, async () => {
      await store.complete({ at: 9, future: consent("d2", 9) }); // re-confirmed for another endpoint during the read
      return "https://old.example.test/*";
    });
    const outcome = await w.handleRemoved({ permissions: [], origins: ["https://old.example.test/*"] });
    expect(outcome).toMatchObject({ embeddingOriginRemoved: true, futureDisabled: false });
    expect(await store.future()).toMatchObject({ enabled: true, destination: "d2", epoch: before + 1 });
  });

  it("the control: an unchanged consent is switched off by the same removal", async () => {
    const store = new OnboardingStore(new MemorySettingsStorage());
    await store.complete({ at: 1, future: consent("d1", 1) });
    const outcome = await watcher(store, async () => "https://old.example.test/*").handleRemoved({ permissions: [], origins: ["https://old.example.test/*"] });
    expect(outcome).toMatchObject({ futureDisabled: true });
    expect(await store.future()).toMatchObject({ enabled: false, disabled: { reason: "endpoint_permission_removed" } });
  });
});
