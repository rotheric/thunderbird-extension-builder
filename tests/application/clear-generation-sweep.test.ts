// Defect class (xxii) (docs/architecture.md): a check of a transient condition ("is the clearing latch held now?") misses a clear that started AND finished
// between two check points. The consumers that read across awaits and then act observe the latch from their start (`observeClear`: generations, not
// booleans). One test per consumer the sweep fixed: the install key, the new-mail indexer, the wizard's completion.
import { describe, expect, it } from "vitest";
import { ClearInProgressError, ClearLatch, INSTALL_KEY_STORAGE_KEY, NewMailIndexer, OnboardingStore, createInstallKey, type JobView } from "../../src/application";
import type { MailRef, NewMailEvent } from "../../src/domain";
import { FakeClock } from "../doubles/ports";
import { createBrowserNewMailSource } from "../../src/adapters/thunderbird";
import type { TbFolder, TbHeader, TbMessageList } from "../../src/adapters/thunderbird/api";

const TB_INBOX: TbFolder = { id: "f1", accountId: "acct", path: "/Inbox", name: "Inbox" };
import { MemorySettingsStorage } from "../doubles/settings-storage";
import { folder, settle, world } from "./onboarding-rig";

/** Takes the latch and gives it back at once: a whole clear, start to finish, as one step. */
const wholeClear = (latch: ClearLatch, reason: "index" | "all" = "index") => latch.hold(reason)();

describe("(xxii) the install key", () => {
  it("a clear that starts and finishes while storage is read: no key is written after it", async () => {
    const latch = new ClearLatch();
    const storage = new MemorySettingsStorage();
    const get = storage.get.bind(storage);
    storage.get = async (key: string) => {
      const value = await get(key);
      if (key === INSTALL_KEY_STORAGE_KEY) wholeClear(latch, "all");
      return value;
    };
    const key = createInstallKey(storage, { latch });
    await expect(key.key()).rejects.toBeInstanceOf(ClearInProgressError);
    expect(await get(INSTALL_KEY_STORAGE_KEY)).toBeUndefined();
  });
});

describe("(xxii) the new-mail indexer", () => {
  it("a Clear index that starts and finishes while a delivery is judged: the delivery is dropped, never submitted as a job", async () => {
    const INBOX = { accountId: "acct", path: "/Inbox" };
    const ref = { accountId: "acct", folderPath: "/Inbox", messageId: "m1@example.test", fingerprint: "fp1" } as unknown as MailRef;
    const event: NewMailEvent = { folder: INBOX, refs: [ref] };
    const latch = new ClearLatch();
    const store = new OnboardingStore(new MemorySettingsStorage());
    await store.complete({ at: 1, future: { enabled: true, folders: [INBOX], enabledAt: 1, destination: "dest-1" } });
    const submitted: MailRef[][] = [];
    const indexer = new NewMailIndexer({
      store,
      submit: async (refs) => (submitted.push(refs), { id: "j", kind: "index", status: "queued" } as unknown as JobView),
      authority: () => ({ actions: {} as never, revoke() {}, child: () => { throw new Error("unused"); } }) as never,
      // The destination read is the last await before the submit: the whole clear runs inside it.
      destination: async () => (wholeClear(latch), "dest-1"),
      clock: new FakeClock(),
      latch,
    });
    expect(await indexer.handle(event)).toEqual({ status: "ignored", reason: "clearing" });
    expect(submitted).toEqual([]);
  });

  // The clear observation is part of the ARRIVAL (`arrive()`), with the consent: a clear that runs entirely while the delivery waits (for its later pages,
  // or behind another event in the queue) is noticed, though the latch is free again when the delivery's turn comes.
  const indexerFor = async (latch: ClearLatch, submit: (refs: MailRef[]) => Promise<JobView>) => {
    const INBOX = { accountId: "acct", path: "/Inbox" };
    const store = new OnboardingStore(new MemorySettingsStorage());
    await store.complete({ at: 1, future: { enabled: true, folders: [INBOX], enabledAt: 1, destination: "dest-1" } });
    return new NewMailIndexer({
      store,
      submit,
      authority: () => ({ actions: {} as never, revoke() {}, child: () => { throw new Error("unused"); } }) as never,
      destination: async () => "dest-1",
      clock: new FakeClock(),
      latch,
    });
  };
  const header = (id: number): TbHeader => ({ id, headerMessageId: `m${id}@x.test`, folder: TB_INBOX, date: 1, author: "a", subject: `s${id}`, size: 1 });
  const tick = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  };

  it("a Clear index that starts and finishes while a paged delivery's second page is fetched: nothing is submitted", async () => {
    const latch = new ClearLatch();
    const submitted: MailRef[][] = [];
    const indexer = await indexerFor(latch, async (refs) => (submitted.push(refs), { id: "j", kind: "index", status: "queued" } as unknown as JobView));
    let fire!: (folder: TbFolder, list: TbMessageList) => void;
    let releasePage!: () => void;
    const pageGate = new Promise<void>((resolve) => (releasePage = resolve));
    const api = {
      messages: {
        onNewMailReceived: { addListener: (l: typeof fire) => (fire = l) },
        continueList: async () => {
          await pageGate;
          return { id: null, messages: [header(2)] } satisfies TbMessageList;
        },
      },
    };
    const outcomes: Array<Promise<unknown>> = [];
    createBrowserNewMailSource(api).subscribe((event, arrival) => void outcomes.push(indexer.handle(event, arrival)), { arrival: () => indexer.arrive() });
    fire(TB_INBOX, { id: "list-1", messages: [header(1)] });
    await tick();
    wholeClear(latch); // the whole Clear index runs during the pagination
    releasePage();
    await tick();
    expect(await Promise.all(outcomes)).toEqual([{ status: "ignored", reason: "clearing" }]);
    expect(submitted).toEqual([]);
  });

  // AC-CONS-13 (S25): the future-indexing consent epoch IS reused after Clear all (the record is deleted with every `tbas.*` key, and the next opt-in
  // starts again from 0), so an epoch comparison alone would accept the old delivery. What closes it is the arrival's clear observation, taken
  // before the first page: any clear since then (a Clear all as well as a Clear index) drops the delivery, whatever the epoch reads afterwards.
  it("Clear all and a new opt-in at the SAME epoch while a paged delivery's second page is fetched: nothing is submitted", async () => {
    const latch = new ClearLatch();
    const INBOX = { accountId: "acct", path: "/Inbox" };
    const storage = new MemorySettingsStorage();
    const store = new OnboardingStore(storage);
    const optIn = () => store.complete({ at: 1, future: { enabled: true, folders: [INBOX], enabledAt: 1, destination: "dest-1" } });
    await optIn();
    const before = (await store.future()).epoch;
    const submitted: MailRef[][] = [];
    const indexer = new NewMailIndexer({
      store,
      submit: async (refs) => (submitted.push(refs), { id: "j", kind: "index", status: "queued" } as unknown as JobView),
      authority: () => ({ actions: {} as never, revoke() {}, child: () => { throw new Error("unused"); } }) as never,
      destination: async () => "dest-1",
      clock: new FakeClock(),
      latch,
    });
    let fire!: (folder: TbFolder, list: TbMessageList) => void;
    let releasePage!: () => void;
    const pageGate = new Promise<void>((resolve) => (releasePage = resolve));
    const api = {
      messages: {
        onNewMailReceived: { addListener: (l: typeof fire) => (fire = l) },
        continueList: async () => {
          await pageGate;
          return { id: null, messages: [header(2)] } satisfies TbMessageList;
        },
      },
    };
    const outcomes: Array<Promise<unknown>> = [];
    createBrowserNewMailSource(api).subscribe((event, arrival) => void outcomes.push(indexer.handle(event, arrival)), { arrival: () => indexer.arrive() });
    fire(TB_INBOX, { id: "list-1", messages: [header(1)] });
    await tick();
    // Clear all deletes every `tbas.*` key; the user goes through the wizard again with the same choice.
    const release = latch.hold("all");
    for (const key of await storage.keys()) await storage.remove(key);
    release();
    await optIn();
    expect((await store.future()).epoch).toBe(before);
    releasePage();
    await tick();
    expect(await Promise.all(outcomes)).toEqual([{ status: "ignored", reason: "clearing" }]);
    expect(submitted).toEqual([]);
  });

  it("a Clear index that starts and finishes while a delivery waits behind another event: that delivery is not submitted", async () => {
    const latch = new ClearLatch();
    const submitted: MailRef[][] = [];
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => (releaseFirst = resolve));
    const indexer = await indexerFor(latch, async (refs) => {
      submitted.push(refs);
      if (submitted.length === 1) await firstHeld; // the first event's submit is slow
      return { id: `j${submitted.length}`, kind: "index", status: "queued" } as unknown as JobView;
    });
    const ref = (n: number) => ({ accountId: "acct", folderPath: "/Inbox", messageId: `m${n}@example.test`, fingerprint: `fp${n}` }) as unknown as MailRef;
    const INBOX = { accountId: "acct", path: "/Inbox" };
    const first = indexer.handle({ folder: INBOX, refs: [ref(1)] });
    await tick();
    expect(submitted).toHaveLength(1);
    const second = indexer.handle({ folder: INBOX, refs: [ref(2)] }); // arrives now, queued behind the first
    await tick();
    wholeClear(latch); // the whole Clear index runs while the second waits in the queue
    releaseFirst();
    expect(await first).toMatchObject({ status: "queued" });
    expect(await second).toEqual({ status: "ignored", reason: "clearing" });
    expect(submitted).toHaveLength(1);
  });
});

describe("(xxii) the wizard's completion", () => {
  it("a Clear index that starts and finishes after the initial job was stored and before the commit: nothing is committed", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.mailPermissions.grantRead();
    w.origins.granted.add("https://emb.example.test/*");
    const background = w.startBackground();
    const page = w.startPage();
    const flow = page.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "all" });
    flow.setFuture(true);
    const review = await flow.review();
    expect(review.problems).toEqual([]);
    // The settings' "Clear index", run in the window between the held start and the commit (it deletes the held job and releases the latch again).
    const cancelInitialJobs = background.indexing.cancelInitialJobs.bind(background.indexing);
    background.indexing.cancelInitialJobs = async (...args: Parameters<typeof cancelInitialJobs>) => {
      await background.indexing.clear();
      return cancelInitialJobs(...args);
    };
    const response = await background.handleSetupMessage({ type: "tbas.setup.onboarding-complete", destination: review.snapshot.destination, initial: { folders: [folder("acct", "/Inbox")] }, future: { folders: [folder("acct", "/Inbox")] } }, true);
    expect(response).not.toMatchObject({ ok: true, result: { status: "completed" } });
    await settle(background);
    expect((await background.onboarding.state()).completed).toBe(false);
    expect((await background.onboarding.future()).enabled).toBe(false);
  });
});
