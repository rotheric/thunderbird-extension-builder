import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { FUTURE_INDEXING_KEY } from "../../../src/application";
import { CACHE_COLLECTION, CLASSIFIER_TAG_KEY, CLASSIFIER_WORKFLOW_ID } from "../../../src/reference/classification";
import { folder } from "../../application/onboarding-rig";
import { ARCHIVE, GEN_ORIGIN, INBOX, classifierWorld, deliver, enable, quiesce, start, tagsOf } from "./rig";

const lastRegistration = (w: ReturnType<typeof classifierWorld>) => w.newMail.registrations.at(-1);

describe("AC-CLS-5: the shared listener asks for all folders only when a subscriber's scope needs it", () => {
  it("narrows to inbox events while nothing needs another folder, and widens when the classifier covers a non-inbox folder", async () => {
    const w = classifierWorld();
    const c = start(w);
    await quiesce(c);
    // Registered at start as wide as before, then narrowed once the requirements were read: neither indexing nor the classifier needs more.
    expect(w.newMail.registrations[0]).toBe(true);
    expect(lastRegistration(w)).toBe(false);
    expect(w.newMail.subscriptions).toHaveLength(1);
    await enable(w, c, [INBOX]);
    expect(lastRegistration(w)).toBe(false);
    await enable(w, c, [INBOX, ARCHIVE]);
    expect(lastRegistration(w)).toBe(true);
    expect(w.newMail.subscriptions[0]!.monitorAllFolders).toBe(true);
  });

  it("an inbox-only classifier does not request all folders, but future indexing of a non-inbox folder does (the union)", async () => {
    const w = classifierWorld();
    w.storage.data.set(FUTURE_INDEXING_KEY, { enabled: true, folders: [folder("acct", "/Archive")], epoch: 1, destination: "d" });
    const c = start(w);
    await enable(w, c, [INBOX]);
    await quiesce(c);
    expect(lastRegistration(w)).toBe(true);
    w.storage.data.set(FUTURE_INDEXING_KEY, { enabled: true, folders: [folder("acct", "/Inbox")], epoch: 2, destination: "d" });
    await c.newMailDispatcher.refresh();
    expect(lastRegistration(w)).toBe(false);
    expect(w.newMail.subscriptions).toHaveLength(1);
  });

  it("re-registers the same host listener with the new option, so an event is delivered once", async () => {
    const calls: Array<[unknown, boolean | undefined]> = [];
    const removed: unknown[] = [];
    const { createBrowserNewMailSource } = await import("../../../src/adapters/thunderbird/new-mail");
    const source = createBrowserNewMailSource({ messages: { onNewMailReceived: { addListener: (l, all) => void calls.push([l, all]), removeListener: (l) => void removed.push(l) } } });
    expect(source.update?.({ monitorAllFolders: true })).toBe(false);
    expect(source.subscribe(() => {}, { monitorAllFolders: true })).toBe(true);
    expect(source.update?.({ monitorAllFolders: false })).toBe(true);
    expect(removed).toEqual([calls[0]![0]]);
    expect(calls.map(([l, all]) => [l === calls[0]![0], all])).toEqual([[true, true], [true, false]]);
  });
});

describe("AC-WF-2: new mail is queued, bounded by the configured concurrency, and finished after the runner restarts", () => {
  it("classifies every message of 500 events exactly once with at most c model calls in flight, across a new JobRunner instance", async () => {
    const MESSAGES = 250;
    const c1Concurrency = 2;
    const w = classifierWorld({ inbox: 1, archive: MESSAGES, delayMs: 2 });
    const urgent = new Set(w.uids.archive.filter((_, i) => i % 7 === 0));
    for (const uid of urgent) w.mailbox.setText(uid, `URGENT ${uid}`);
    const c1 = start(w, { backgroundModelConcurrency: c1Concurrency });
    await enable(w, c1, [ARCHIVE]);
    // 500 events: every message twice, in deliveries of two (a redelivery and an overlapping one), plus nothing processed inline.
    const uids = w.uids.archive;
    for (let i = 0; i < 500; i++) {
      const a = uids[i % MESSAGES]!;
      const b = uids[(i + 1) % MESSAGES]!;
      await deliver(w, [a, b]);
    }
    // Nothing is processed inline: once the deliveries are handed over, each is a queued job and no model was asked yet.
    await c1.newMailDispatcher.drain();
    expect((await c1.jobs.list()).filter((j) => j.kind === CLASSIFIER_WORKFLOW_ID).length).toBeGreaterThan(0);
    expect(w.model.state.calls).toBeLessThan(MESSAGES);
    // Suspend part-way (the event page idles out): the runner stops without touching job state; a new one resumes the queue.
    await c1.newMailDispatcher.drain();
    while (w.model.state.calls < 40) await new Promise((r) => setTimeout(r, 2));
    await c1.jobs.dispose();
    const c2 = start(w, { backgroundModelConcurrency: c1Concurrency });
    await c2.jobs.resumeAll();
    await quiesce(c2, 6);
    const jobs = (await c2.jobs.list()).filter((j) => j.kind === CLASSIFIER_WORKFLOW_ID);
    expect(jobs.length).toBeGreaterThan(0);
    expect(jobs.every((j) => j.status === "done")).toBe(true);
    expect(w.model.state.maxInFlight).toBeLessThanOrEqual(c1Concurrency);
    expect(w.model.state.maxInFlight).toBe(c1Concurrency);
    // Every message was answered once; a call cut short by the suspension is the only kind asked again.
    const answered = new Set(w.model.state.items);
    expect(answered.size).toBe(MESSAGES);
    expect(w.model.state.calls).toBeLessThanOrEqual(MESSAGES + c1Concurrency);
    expect(await c2.records.listKeys(CACHE_COLLECTION)).toHaveLength(MESSAGES);
    for (const uid of uids) expect(tagsOf(w, uid)).toEqual(urgent.has(uid) ? [CLASSIFIER_TAG_KEY] : []);
  }, 60_000);
});

describe("AC-INV-4 (first assembly): new-mail bursts with duplicates, out-of-scope folders and runner restarts", () => {
  it("never exceeds c in-flight calls, classifies each in-scope message once and never an out-of-scope one", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.array(fc.nat({ max: 11 }), { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 12 }),
        fc.array(fc.nat({ max: 11 }), { maxLength: 2 }),
        fc.integer({ min: 1, max: 3 }),
        async (events, restarts, concurrency) => {
          const w = classifierWorld({ inbox: 4, archive: 8, delayMs: 1 });
          // Inbox messages are out of scope: the classifier covers the Archive only.
          const pool = [...w.uids.archive, ...w.uids.inbox];
          for (const uid of pool) w.mailbox.setText(uid, `message ${uid}`);
          let c = start(w, { backgroundModelConcurrency: concurrency });
          await enable(w, c, [ARCHIVE]);
          for (const [i, event] of events.entries()) {
            // Repeats within one delivery are kept: a message named twice in one event is still one message.
            await deliver(w, event.map((n) => pool[n % pool.length]!));
            if (restarts.includes(i)) {
              await c.newMailDispatcher.drain();
              await c.jobs.dispose();
              c = start(w, { backgroundModelConcurrency: concurrency });
              await c.jobs.resumeAll();
            }
          }
          await quiesce(c, 6);
          await c.jobs.resumeAll();
          await quiesce(c, 4);
          const delivered = new Set(events.flat().map((n) => pool[n % pool.length]!));
          const inScope = [...delivered].filter((uid) => w.uids.archive.includes(uid));
          expect(w.model.state.maxInFlight).toBeLessThanOrEqual(concurrency);
          // Exactly the in-scope messages were asked about, so no out-of-scope one ever was.
          expect(new Set(w.model.state.items.map(uidOf))).toEqual(new Set(inScope));
          expect(await c.records.listKeys(CACHE_COLLECTION)).toHaveLength(inScope.length);
          // Only a call cut short by a restart is asked again.
          expect(w.model.state.calls).toBeLessThanOrEqual(inScope.length + restarts.length * concurrency);
          expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(w.model.state.calls);
        },
      ),
      { numRuns: 12 },
    );
  }, 120_000);
});

/** The fixture message an asked item came from (its body is `message <uid>`). */
const uidOf = (item: string): number => Number(/message (\d+)$/.exec(item)?.[1] ?? Number.NaN);

describe("AC-INV-4: a delivery that names a message twice classifies it once", () => {
  it("makes one model call and one tag write for a message repeated within one event", async () => {
    const w = classifierWorld();
    const urgent = w.uids.archive[0]!;
    w.mailbox.setText(urgent, "URGENT");
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    await deliver(w, [urgent, urgent, urgent]);
    await quiesce(c);
    expect(w.model.state.calls).toBe(1);
    expect(w.mailbox.calls.update.filter((u) => u.tags.includes(CLASSIFIER_TAG_KEY))).toHaveLength(1);
    expect(tagsOf(w, urgent)).toEqual([CLASSIFIER_TAG_KEY]);
  });
});

describe("AC-WF-2: a delivery is queued, never processed inline", () => {
  it("right after a delivery is handed over, its job is queued and no model was called; the runner classifies it later", async () => {
    const w = classifierWorld();
    // Reading a message body is held until released: classification inline would keep the delivery (and `drain`) waiting on it.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const messages = new Proxy(w.mailbox.messages, {
      get: (target, key, receiver) => {
        const value = Reflect.get(target, key, receiver) as (id: number) => Promise<unknown>;
        return key === "getFull" ? async (id: number) => (await held, value(id)) : value;
      },
    });
    const c = start(w, { mailApi: new Proxy(w.mailbox, { get: (target, key, receiver) => (key === "messages" ? messages : Reflect.get(target, key, receiver)) }) as never });
    await enable(w, c, [ARCHIVE]);
    await deliver(w, w.uids.archive);
    await c.newMailDispatcher.drain();
    const queued = (await c.jobs.list()).filter((j) => j.kind === CLASSIFIER_WORKFLOW_ID);
    expect(queued).toHaveLength(1);
    expect(["queued", "running"]).toContain(queued[0]!.status);
    expect(w.model.state.calls).toBe(0);
    release();
    await quiesce(c);
    expect(w.model.state.calls).toBe(w.uids.archive.length);
  });
});
