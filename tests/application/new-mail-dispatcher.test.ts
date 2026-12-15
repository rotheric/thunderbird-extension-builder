import { describe, expect, it, vi } from "vitest";
import { createBrowserNewMailSource } from "../../src/adapters/thunderbird/new-mail";
import type { TbFolder, TbMessageList } from "../../src/adapters/thunderbird/api";
import { NewMailDispatcher } from "../../src/application/new-mail-dispatcher";
import type { MailFolderRef, NewMailEvent } from "../../src/domain";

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
