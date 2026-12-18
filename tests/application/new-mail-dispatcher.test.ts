import { describe, expect, it, vi } from "vitest";
import { createBrowserNewMailSource } from "../../src/adapters/thunderbird/new-mail";
import type { TbFolder, TbMessageList } from "../../src/adapters/thunderbird/api";
import { NewMailDispatcher } from "../../src/application/new-mail-dispatcher";
import type { MailFolderRef, NewMailEvent, NewMailSource } from "../../src/domain";

const inbox: TbFolder = { id: "in", accountId: "a", path: "/Inbox", name: "Inbox" };
const page = (n: number, id: string | null = null): TbMessageList => ({
  id, messages: [{ id: n, headerMessageId: String(n), folder: inbox, date: 1, author: "a", subject: "s", size: 1 }],
});
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function host(next: (id: string) => Promise<TbMessageList> = async () => page(2)) {
  let listener!: (folder: TbFolder, list: TbMessageList) => void;
  const addListener = vi.fn((fn: typeof listener, _all?: boolean) => { listener = fn; });
  const continueList = vi.fn(next);
  const source = createBrowserNewMailSource({ messages: { onNewMailReceived: { addListener }, continueList } });
  return { source, addListener, continueList, fire: (id: string | null = "two") => listener(inbox, page(1, id)) };
}

function consumer() {
  return {
    monitorAllFolders: false,
    arrive: vi.fn(() => true),
    eligible: vi.fn(async (folder: MailFolderRef, enabled: boolean) => enabled && folder.path === inbox.path),
    handle: vi.fn(async (_event: NewMailEvent, _enabled: boolean) => {}),
  };
}

describe("shared new mail dispatch (AC-CONS-4)", () => {
  it("retries missing permission synchronously and registers the union of scopes only once", () => {
    const dispatcher = new NewMailDispatcher();
    const h = host();
    dispatcher.add(consumer());
    dispatcher.add({ ...consumer(), monitorAllFolders: true });
    expect(dispatcher.subscribe(createBrowserNewMailSource({}))).toBe(false);
    expect(dispatcher.subscribe(h.source)).toBe(true);
    expect(dispatcher.subscribe(h.source)).toBe(true);
    expect(h.addListener).toHaveBeenCalledExactlyOnceWith(expect.any(Function), true);
    expect(() => dispatcher.add(consumer())).toThrow();
  });

  it("re-registers the same listener with the union of the subscribers' current needs (AC-CLS-5)", async () => {
    const dispatcher = new NewMailDispatcher();
    let wide = false;
    let fail = false;
    const addListener = vi.fn((_fn: unknown, _all?: boolean) => {});
    const removeListener = vi.fn((_fn: unknown) => {});
    const source = createBrowserNewMailSource({ messages: { onNewMailReceived: { addListener, removeListener } } });
    dispatcher.add(consumer());
    dispatcher.add({ ...consumer(), monitorAllFolders: async () => (fail ? Promise.reject(new Error("unreadable")) : wide) });
    // Before its needs are read a dynamic subscriber counts as wide, so nothing it may need is missed at start.
    expect(dispatcher.subscribe(source)).toBe(true);
    expect(addListener).toHaveBeenLastCalledWith(expect.any(Function), true);
    expect(await dispatcher.refresh()).toBe(true);
    expect(dispatcher.monitorsAllFolders).toBe(false);
    expect(addListener).toHaveBeenLastCalledWith(expect.any(Function), false);
    expect(removeListener).toHaveBeenCalledWith(addListener.mock.calls[0]![0]);
    wide = true;
    expect(await dispatcher.refresh()).toBe(true);
    expect(await dispatcher.refresh()).toBe(false); // unchanged: not registered again
    expect(addListener.mock.calls.map(([fn, all]) => [fn === addListener.mock.calls[0]![0], all])).toEqual([[true, true], [true, false], [true, true]]);
    // A need that cannot be read is treated as wide.
    wide = false;
    fail = true;
    expect(await dispatcher.refresh()).toBe(false);
    expect(dispatcher.monitorsAllFolders).toBe(true);
    expect(addListener).toHaveBeenCalledTimes(3);
  });

  it("never continues for disabled or out-of-scope consumers, even if enabled after arrival", async () => {
    const dispatcher = new NewMailDispatcher();
    const h = host();
    const disabled = consumer();
    disabled.arrive.mockReturnValue(false);
    const other = consumer();
    other.eligible.mockImplementation(async (folder) => folder.path === "/Archive");
    dispatcher.add(disabled);
    dispatcher.add(other);
    dispatcher.subscribe(h.source);
    h.fire();
    expect(disabled.arrive).toHaveBeenCalledOnce();
    expect(other.arrive).toHaveBeenCalledOnce();
    disabled.arrive.mockReturnValue(true);
    await turn();
    expect(h.continueList).not.toHaveBeenCalled();
    expect(disabled.handle).not.toHaveBeenCalled();
    expect(other.handle).not.toHaveBeenCalled();
  });

  it("reads each page once for overlapping scopes and drops a revoked consumer for the entire delivery", async () => {
    const dispatcher = new NewMailDispatcher();
    const revoked = consumer();
    const kept = consumer();
    const h = host(async (id) => {
      revoked.eligible.mockResolvedValue(id !== "two");
      return id === "two" ? page(2, "three") : page(3);
    });
    dispatcher.add(revoked);
    dispatcher.add(kept);
    dispatcher.subscribe(h.source);
    h.fire();
    await turn();
    expect(h.continueList.mock.calls).toEqual([["two"], ["three"]]);
    expect(revoked.eligible).toHaveBeenCalledTimes(2);
    expect(revoked.handle).not.toHaveBeenCalled();
    expect(kept.eligible).toHaveBeenCalledTimes(3);
    expect(kept.handle).toHaveBeenCalledOnce();
    expect(kept.handle.mock.calls[0]![0].refs.map((ref) => ref.lastNumericId)).toEqual([1, 2, 3]);
  });

  it.each(["three", null])("stops at revocation while fetching page two (next id %s)", async (next) => {
    const dispatcher = new NewMailDispatcher();
    const only = consumer();
    const h = host(async () => {
      only.eligible.mockResolvedValue(false);
      return page(2, next);
    });
    dispatcher.add(only);
    dispatcher.subscribe(h.source);
    h.fire();
    await turn();
    expect(h.continueList).toHaveBeenCalledExactlyOnceWith("two");
    expect(only.handle).not.toHaveBeenCalled();
  });

  it("isolates failed snapshots, gates, mutating handlers and their errors from another subscriber", async () => {
    const dispatcher = new NewMailDispatcher();
    const h = host();
    const fail = () => { throw new Error("private"); };
    const skipped = consumer();
    dispatcher.add({ ...skipped, arrive: fail });
    dispatcher.add({ ...skipped, arrive: async () => fail(), eligible: async () => true, handle: async (event) => skipped.handle(event, true) });
    dispatcher.add({ ...skipped, eligible: async () => fail() });
    dispatcher.add({
      ...consumer(),
      eligible: async (folder) => { folder.path = "/Other"; return true; },
      handle: async (event) => {
        event.folder.path = "/Other";
        event.refs[0]!.lastNumericId = 99;
        event.refs.pop();
        fail();
      },
    });
    const token = Promise.resolve("accepted");
    const handle = vi.fn(async (_event: NewMailEvent, _token: typeof token) => {});
    dispatcher.add({ monitorAllFolders: false, arrive: () => token, eligible: async () => true, handle });
    dispatcher.subscribe(h.source);
    h.fire();
    await turn();
    expect(skipped.handle).not.toHaveBeenCalled();
    expect(handle).toHaveBeenCalledOnce();
    const [event, arrival] = handle.mock.calls[0]!;
    expect(arrival).toBe(token);
    expect(event.folder.path).toBe("/Inbox");
    expect(event.refs.map((ref) => ref.lastNumericId)).toEqual([1, 2]);
  });

  it("drains from the final eligibility check through completion of all handlers", async () => {
    const dispatcher = new NewMailDispatcher();
    const h = host();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const fast = consumer();
    dispatcher.add({ ...consumer(), handle: async () => pending });
    dispatcher.add(fast);
    dispatcher.subscribe(h.source);
    h.fire(null);
    const done = vi.fn();
    const drain = dispatcher.drain().then(done);
    await turn();
    expect(fast.handle).toHaveBeenCalledOnce();
    expect(done).not.toHaveBeenCalled();
    release();
    await drain;
    expect(done).toHaveBeenCalledOnce();
  });
});

it("advances on fresh consent without waiting for a stalled sibling and stops on withdrawal", async () => {
  const dispatcher = new NewMailDispatcher(undefined, 50);
  const healthy = consumer();
  const h = host(async () => {
    healthy.eligible.mockResolvedValue(false);
    return page(2, "three");
  });
  const slow = consumer();
  dispatcher.add({ ...slow, eligible: () => new Promise(() => {}) });
  dispatcher.add(healthy);
  dispatcher.subscribe(h.source);
  h.fire();
  await turn();
  expect(h.continueList).toHaveBeenCalledExactlyOnceWith("two");
  await vi.waitFor(() => expect(healthy.eligible).toHaveBeenCalledTimes(2));
  await new Promise((resolve) => setTimeout(resolve, 70));
  expect(h.continueList).toHaveBeenCalledTimes(1);
  expect(healthy.handle).not.toHaveBeenCalled();
  expect(slow.handle).not.toHaveBeenCalled();
});

it("delivers to the healthy subscriber while a sibling snapshot is stuck", async () => {
  const dispatcher = new NewMailDispatcher(undefined, 50);
  const healthy = consumer();
  const h = host();
  dispatcher.add({ monitorAllFolders: false, arrive: () => new Promise<boolean>(() => {}), eligible: async () => true, handle: async () => {} });
  dispatcher.add(healthy);
  dispatcher.subscribe(h.source);
  h.fire();
  await turn();
  expect(healthy.handle).toHaveBeenCalledOnce();
  await dispatcher.drain();
});

it("a re-registration the host lost leaves the dispatcher unsubscribed, and it subscribes again at once with the current union (AC-CONS-16, C3)", async () => {
  const warnings: string[] = [];
  const dispatcher = new NewMailDispatcher({ debug() {}, info() {}, warn: (m: string) => void warnings.push(m), error() {} });
  let listener: ((event: NewMailEvent) => void) | undefined;
  const subscribe = vi.fn((fn: (event: NewMailEvent, arrival: unknown) => void, options?: { arrival?: () => unknown }) => {
    listener = (event) => fn(event, options!.arrival!());
    return true;
  });
  const update = vi.fn((_options: { monitorAllFolders: boolean }): boolean => {
    listener = undefined;
    throw new Error("the host refused the listener");
  });
  const source = { subscribe: subscribe as NewMailSource["subscribe"], update };
  const fixed = consumer();
  dispatcher.add(fixed);
  dispatcher.add({ ...consumer(), monitorAllFolders: async () => false });
  expect(dispatcher.subscribe(source)).toBe(true);
  expect(dispatcher.subscribed).toBe(true);
  expect(subscribe).toHaveBeenLastCalledWith(expect.any(Function), expect.objectContaining({ monitorAllFolders: true }));

  expect(await dispatcher.refresh()).toBe(false);
  expect(update).toHaveBeenCalledOnce();
  expect(warnings).toHaveLength(1);
  // The retry is scheduled, not waited for: no wake, grant or approval change is needed to subscribe again.
  await turn();
  expect(dispatcher.subscribed).toBe(true);
  expect(subscribe).toHaveBeenCalledTimes(2);
  expect(subscribe).toHaveBeenLastCalledWith(expect.any(Function), expect.objectContaining({ monitorAllFolders: false }));
  expect(dispatcher.monitorsAllFolders).toBe(false);
  expect(update).toHaveBeenCalledOnce();
  listener!({ folder: { accountId: "a", path: "/Inbox" }, refs: [{ accountId: "a", folderPath: "/Inbox", messageId: "1", fingerprint: "f", lastNumericId: 1 }] });
  await turn();
  expect(fixed.handle).toHaveBeenCalledOnce();
  // Subscribed again: an unchanged union neither updates nor subscribes.
  expect(await dispatcher.refresh()).toBe(false);
  expect(subscribe).toHaveBeenCalledTimes(2);
});

it("retries a lost registration a bounded number of times, then on the next refresh; a throwing subscribe is a failed one (C3)", async () => {
  const warnings: string[] = [];
  const dispatcher = new NewMailDispatcher({ debug() {}, info() {}, warn: (m: string) => void warnings.push(m), error() {} });
  let available = true;
  const subscribe = vi.fn((): boolean => {
    if (!available) throw new Error("not available");
    return true;
  });
  const update = vi.fn((): boolean => {
    throw new Error("the host refused the listener");
  });
  const source = { subscribe: subscribe as unknown as NewMailSource["subscribe"], update };
  dispatcher.add({ ...consumer(), monitorAllFolders: async () => false });
  expect(dispatcher.subscribe(source)).toBe(true);
  available = false;
  expect(await dispatcher.refresh()).toBe(false);
  for (let i = 0; i < 20; i++) await turn();
  // The first refresh plus three immediate retries, and no more.
  expect(subscribe).toHaveBeenCalledTimes(4);
  expect(dispatcher.subscribed).toBe(false);
  available = true;
  expect(await dispatcher.refresh()).toBe(true);
  expect(dispatcher.subscribed).toBe(true);
  expect(subscribe).toHaveBeenCalledTimes(5);
});

it("after a lost listener whose immediate retries failed, a later read-permission grant subscribes again: the dispatcher owns the state (C3)", async () => {
  const { world } = await import("./onboarding-rig");
  const w = world();
  w.mailPermissions.grantRead();
  let wide = false;
  let ctx!: import("../../src/application").ModuleContext;
  w.startBackground({ modules: [(context) => {
    ctx = context;
    return { id: "watcher", newMail: [{ ...consumer(), monitorAllFolders: async () => wide }] };
  }] });
  for (let i = 0; i < 10; i++) await turn();
  expect(w.newMail.subscriptions).toHaveLength(1);
  // The host loses the listener while its folder option is updated, and is unavailable for the immediate retries.
  const update = w.newMail.update.bind(w.newMail);
  w.newMail.update = () => {
    w.newMail.subscriptions.pop();
    w.newMail.available = false;
    throw new Error("the listener could not be re-registered");
  };
  wide = !w.newMail.subscriptions[0]!.monitorAllFolders;
  await ctx.background.newMailChanged();
  for (let i = 0; i < 20; i++) await turn();
  expect(w.newMail.subscriptions).toHaveLength(0);
  w.newMail.update = update;
  w.newMail.available = true;
  w.events.added({ permissions: ["messagesRead"] });
  for (let i = 0; i < 10; i++) await turn();
  expect(w.newMail.subscriptions).toHaveLength(1);
  expect(w.newMail.subscriptions[0]!.monitorAllFolders).toBe(wide);
});

it("a widening the host refused (the old registration restored) is retried, a bounded number of times (round 3)", async () => {
  const dispatcher = new NewMailDispatcher({ debug() {}, info() {}, warn() {}, error() {} });
  const subscribe = vi.fn((): boolean => true);
  let refuse = 0;
  const update = vi.fn((_o: { monitorAllFolders: boolean }): boolean => (refuse-- > 0 ? false : true));
  const source = { subscribe: subscribe as unknown as NewMailSource["subscribe"], update };
  let wide = false;
  dispatcher.add({ ...consumer(), monitorAllFolders: async () => wide });
  expect(dispatcher.subscribe(source)).toBe(true);
  await dispatcher.refresh();
  expect(dispatcher.monitorsAllFolders).toBe(false);
  update.mockClear();
  refuse = 2;
  wide = true;
  expect(await dispatcher.refresh()).toBe(false);
  for (let i = 0; i < 20; i++) await turn();
  expect(update).toHaveBeenCalledTimes(3);
  expect(dispatcher.monitorsAllFolders).toBe(true);
  // Always refused: the first try and three immediate retries, then only the next refresh.
  refuse = Number.POSITIVE_INFINITY;
  update.mockClear();
  wide = false;
  expect(await dispatcher.refresh()).toBe(false);
  for (let i = 0; i < 20; i++) await turn();
  expect(update).toHaveBeenCalledTimes(4);
  expect(dispatcher.monitorsAllFolders).toBe(true);
});

describe("new mail and account activation", () => {
  it("switching one account off drops only that account's arrivals in flight", async () => {
    const { AccountActivation } = await import("../../src/application/account-activation");
    const { ClearLatch } = await import("../../src/application/clear-latch");
    const { MemorySettingsStorage } = await import("../doubles/settings-storage");
    const accounts = new AccountActivation(new MemorySettingsStorage(["a", "b"]), async () => [{ id: "a", name: "A" }, { id: "b", name: "B" }], new ClearLatch());
    // The arrival's own read of the active accounts answers at once; the eligibility check's read waits until the toggle is done.
    let release!: () => void;
    let toggled!: Promise<void>;
    let reads = 0;
    const activeIds = async () => {
      if (reads++ === 1) await toggled;
      return accounts.activeIds();
    };
    const run = async (off: string) => {
      reads = 0;
      toggled = new Promise<void>((resolve) => { release = resolve; });
      const dispatcher = new NewMailDispatcher(undefined, undefined, activeIds, (ids) => accounts.signal(ids));
      const h = host();
      const c = consumer();
      dispatcher.add(c);
      dispatcher.subscribe(h.source);
      h.fire(null);
      await turn();
      await accounts.set(off, false);
      release();
      for (let i = 0; i < 10; i++) await turn();
      await accounts.set(off, true);
      return c.handle.mock.calls.length;
    };
    expect(await run("b")).toBeGreaterThan(0);
    expect(await run("a")).toBe(0);
  });
});
