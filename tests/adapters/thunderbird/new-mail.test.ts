// `messages.onNewMailReceived` delivers a paged MessageList. The source reads EVERY page (`messages.continueList`, as the mail
// adapters do for every other list, AC-MAIL-4) before it tells the listener, so a delivery of more messages than one page holds is
// never silently cut to its first page.
import { describe, expect, it } from "vitest";
import { createBrowserNewMailSource } from "../../../src/adapters/thunderbird";
import type { NewMailEvent } from "../../../src/domain";
import type { TbFolder, TbHeader, TbMessageList } from "../../../src/adapters/thunderbird/api";

const INBOX: TbFolder = { id: "f1", accountId: "acct", path: "/Inbox", name: "Inbox" };
const header = (id: number, folder: TbFolder = INBOX): TbHeader => ({ id, headerMessageId: `m${id}@x.test`, folder, date: 1, author: "a", subject: `s${id}`, size: 1 });

function host(pages: TbMessageList[], failOn?: number) {
  let listener: ((folder: TbFolder, list: TbMessageList) => void) | undefined;
  const asked: string[] = [];
  const api = {
    messages: {
      onNewMailReceived: { addListener: (l: (folder: TbFolder, list: TbMessageList) => void) => (listener = l) },
      continueList: async (id: string) => {
        asked.push(id);
        if (failOn !== undefined && asked.length === failOn) throw new Error("the list expired");
        const next = pages[asked.length];
        if (!next) throw new Error("no such page");
        return next;
      },
    },
  };
  return { api, asked, deliver: (folder: TbFolder = INBOX) => listener!(folder, pages[0]!) };
}
const tick = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

describe("the new-mail source reads every page of the delivered list", () => {
  it("a three-page delivery reaches the listener once, with the refs of all pages in order", async () => {
    const h = host([
      { id: "list-1", messages: [header(1), header(2)] },
      { id: "list-1", messages: [header(3), header(4)] },
      { id: null, messages: [header(5)] },
    ]);
    const events: NewMailEvent[] = [];
    expect(createBrowserNewMailSource(h.api).subscribe((e) => events.push(e))).toBe(true);
    h.deliver();
    await tick();
    expect(h.asked).toEqual(["list-1", "list-1"]);
    expect(events).toHaveLength(1);
    expect(events[0]!.folder).toEqual({ accountId: "acct", path: "/Inbox" });
    expect(events[0]!.refs.map((r) => r.messageId)).toEqual(["m1@x.test", "m2@x.test", "m3@x.test", "m4@x.test", "m5@x.test"]);
  });

  it("a one-page delivery does not call continueList", async () => {
    const h = host([{ id: null, messages: [header(1)] }]);
    const events: NewMailEvent[] = [];
    createBrowserNewMailSource(h.api).subscribe((e) => events.push(e));
    h.deliver();
    await tick();
    expect(h.asked).toEqual([]);
    expect(events[0]!.refs).toHaveLength(1);
  });

  it("a page that cannot be read ends the read: the refs before it are delivered and the error is reported", async () => {
    const h = host([{ id: "l", messages: [header(1)] }, { id: "l", messages: [header(2)] }], 1);
    const events: NewMailEvent[] = [];
    const errors: unknown[] = [];
    createBrowserNewMailSource(h.api, { onError: (e) => errors.push(e) }).subscribe((e) => events.push(e));
    h.deliver();
    await tick();
    expect(events).toHaveLength(1);
    expect(events[0]!.refs.map((r) => r.messageId)).toEqual(["m1@x.test"]);
    expect(errors).toHaveLength(1);
  });

  it("a delivery for a virtual or unified folder is ignored", async () => {
    const h = host([{ id: null, messages: [header(1)] }]);
    const events: NewMailEvent[] = [];
    createBrowserNewMailSource(h.api).subscribe((e) => events.push(e));
    h.deliver({ id: "v", path: "/Virtual", name: "V", isVirtual: true });
    await tick();
    expect(events).toEqual([]);
  });
});

it("a failed eligibility read discards the delivery before continuing", async () => {
  const h = host([{ id: "list", messages: [header(1)] }]);
  const events: NewMailEvent[] = [];
  createBrowserNewMailSource(h.api).subscribe((event) => events.push(event), {
    beforePage: async () => { throw new Error("storage unavailable"); },
  });
  h.deliver();
  await tick();
  expect(h.asked).toEqual([]);
  expect(events).toEqual([]);
});

// AC-CONS-16: re-registering the listener with another folder option never leaves a state that claims a registration the host does not have.
describe("re-registering the new-mail listener is failure-safe (AC-CONS-16)", () => {
  function registrations(failures: number) {
    const listeners = new Map<(folder: TbFolder, list: TbMessageList) => void, boolean>();
    let failing = 0;
    const api = {
      messages: {
        onNewMailReceived: {
          addListener: (l: (folder: TbFolder, list: TbMessageList) => void, all?: boolean) => {
            if (failing > 0) {
              failing--;
              throw new Error("the host refused the listener");
            }
            listeners.set(l, all === true);
          },
          removeListener: (l: (folder: TbFolder, list: TbMessageList) => void) => void listeners.delete(l),
        },
      },
    };
    return {
      api,
      listeners,
      failNext: () => void (failing = failures),
      fire: () => [...listeners.keys()].forEach((l) => l(INBOX, { id: null, messages: [header(1)] })),
    };
  }

  it("addListener throwing once during an update restores the previous registration and reports no change", async () => {
    const h = registrations(1);
    const source = createBrowserNewMailSource(h.api);
    const events: NewMailEvent[] = [];
    expect(source.subscribe((e) => events.push(e), { monitorAllFolders: true })).toBe(true);
    h.failNext();
    expect(source.update!({ monitorAllFolders: false })).toBe(false);
    expect([...h.listeners.values()]).toEqual([true]);
    h.fire();
    await tick();
    expect(events).toHaveLength(1);
    // The restored option is the one remembered: a later successful update starts from it.
    expect(source.update!({ monitorAllFolders: false })).toBe(true);
    expect([...h.listeners.values()]).toEqual([false]);
    // And a successful update is remembered: the next failed one restores the option it set, not the first.
    h.failNext();
    expect(source.update!({ monitorAllFolders: true })).toBe(false);
    expect([...h.listeners.values()]).toEqual([false]);
  });

  it("removeListener throwing leaves the previous registration standing and reports no change", () => {
    const h = registrations(0);
    const source = createBrowserNewMailSource(h.api);
    source.subscribe(() => {}, { monitorAllFolders: false });
    h.api.messages.onNewMailReceived.removeListener = () => { throw new Error("busy"); };
    expect(source.update!({ monitorAllFolders: true })).toBe(false);
    expect([...h.listeners.values()]).toEqual([false]);
  });

  it("addListener throwing on the update and on the restore throws, and a later subscribe registers again", async () => {
    const h = registrations(2);
    const source = createBrowserNewMailSource(h.api);
    const events: NewMailEvent[] = [];
    source.subscribe((e) => events.push(e), { monitorAllFolders: true });
    h.failNext();
    expect(() => source.update!({ monitorAllFolders: false })).toThrow("the host refused the listener");
    expect(h.listeners.size).toBe(0);
    // Nothing is registered, so there is nothing to update.
    expect(source.update!({ monitorAllFolders: true })).toBe(false);
    expect(source.subscribe((e) => events.push(e), { monitorAllFolders: false })).toBe(true);
    expect([...h.listeners.values()]).toEqual([false]);
    h.fire();
    await tick();
    expect(events).toHaveLength(1);
  });
});
