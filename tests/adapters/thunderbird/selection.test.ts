import { afterEach, describe, expect, it, vi } from "vitest";
import { MailApiUnavailableError, createBrowserMailApi, createBrowserPermissionGate, createMailSelection } from "../../../src/adapters/thunderbird";
import { standardMailbox } from "../../doubles/mailbox";

describe("MailSelection over mailTabs", () => {
  it("returns the refs of the selected messages in real folders and the displayed real folders", async () => {
    const { mailbox, uids } = standardMailbox();
    mailbox.selected = [mailbox.numericId(uids.hello), mailbox.numericId(uids.old)];
    mailbox.displayed = [{ accountId: "acct", path: "/Inbox" }, { accountId: "acct", path: "/Starred" }];
    const selection = createMailSelection(mailbox);
    expect((await selection.selectedRefs()).map((r) => [r.messageId, r.folderPath]).sort()).toEqual([["hello@example.test", "/Inbox"], ["old@example.test", "/Archive"]]);
    // The saved search "/Starred" is virtual: never a source.
    expect(await selection.displayedFolders()).toEqual([{ accountId: "acct", path: "/Inbox" }]);
  });

  it("a caller that stops during the selection's pagination issues no further continueList, and the read rejects with the abort", async () => {
    const { mailbox, uids } = standardMailbox();
    mailbox.pageSize = 1;
    mailbox.selected = [mailbox.numericId(uids.hello), mailbox.numericId(uids.old), mailbox.numericId(uids.report)];
    const controller = new AbortController();
    const original = mailbox.messages.continueList;
    let pages = 0;
    mailbox.messages.continueList = async (id) => {
      pages++;
      controller.abort();
      return original(id);
    };
    await expect(createMailSelection(mailbox).selectedRefs({ signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(pages).toBe(1); // three pages in all: the second continueList is never issued
    // already stopped: not even the tab query
    const query = mailbox.mailTabs.query;
    let queries = 0;
    mailbox.mailTabs.query = async (q) => (queries++, query(q));
    await expect(createMailSelection(mailbox).selectedRefs({ signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(queries).toBe(0);
  });

  it("a window without a mail tab (mailTabs.query finds none) is an empty selection, not an error, and no selection call is made", async () => {
    const { mailbox } = standardMailbox();
    mailbox.hasMailTab = false;
    const asked: string[] = [];
    mailbox.mailTabs.getSelectedMessages = async () => (asked.push("messages"), { id: null, messages: [] });
    mailbox.mailTabs.getSelectedFolders = async () => (asked.push("folders"), []);
    const selection = createMailSelection(mailbox);
    expect(await selection.selectedRefs()).toEqual([]);
    expect(await selection.displayedFolders()).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("asks for the selection of the active mail tab of the current window", async () => {
    const { mailbox } = standardMailbox();
    const seen: unknown[] = [];
    mailbox.mailTabs.query = async (q) => (seen.push(q), [{ id: 7 }]);
    mailbox.mailTabs.getSelectedMessages = async (id) => (seen.push(id), { id: null, messages: [] });
    await createMailSelection(mailbox).selectedRefs();
    expect(seen).toEqual([{ active: true, currentWindow: true }, 7]);
  });

  it("any other failure is surfaced, not reported as an empty selection: a failing continueList, a failing selection call, a failing query", async () => {
    const { mailbox, uids } = standardMailbox();
    mailbox.pageSize = 1;
    mailbox.selected = [mailbox.numericId(uids.hello), mailbox.numericId(uids.old)];
    mailbox.messages.continueList = async () => {
      throw new Error("continueList failed");
    };
    const selection = createMailSelection(mailbox);
    await expect(selection.selectedRefs()).rejects.toThrow("continueList failed");

    const folders = standardMailbox().mailbox;
    folders.mailTabs.getSelectedFolders = async () => {
      throw new Error("unexpected API error");
    };
    await expect(createMailSelection(folders).displayedFolders()).rejects.toThrow("unexpected API error");

    const q = standardMailbox().mailbox;
    q.mailTabs.query = async () => {
      throw new Error("query failed");
    };
    await expect(createMailSelection(q).selectedRefs()).rejects.toThrow("query failed");
  });
});

describe("MailSelection when the mail API is not available", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a missing mailTabs namespace (the permission is not granted) is rethrown, not reported as an empty selection", async () => {
    vi.stubGlobal("browser", {});
    const selection = createMailSelection(createBrowserMailApi());
    await expect(selection.selectedRefs()).rejects.toBeInstanceOf(MailApiUnavailableError);
    await expect(selection.displayedFolders()).rejects.toBeInstanceOf(MailApiUnavailableError);
  });
});

describe("browser PermissionGate", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("maps has/request onto permissions.contains/request, looked up per call", async () => {
    const calls: string[] = [];
    vi.stubGlobal("browser", { permissions: { contains: async (p: { permissions: string[] }) => (calls.push(`contains:${p.permissions}`), true), request: async (p: { permissions: string[] }) => (calls.push(`request:${p.permissions}`), false) } });
    const gate = createBrowserPermissionGate();
    expect(await gate.has(["messagesUpdate"])).toBe(true);
    expect(await gate.request(["messagesTags", "messagesTagsList"])).toBe(false);
    expect(calls).toEqual(["contains:messagesUpdate", "request:messagesTags,messagesTagsList"]);
  });

  it("creating the gate touches no API; using it without browser.permissions throws", () => {
    vi.stubGlobal("browser", undefined);
    const gate = createBrowserPermissionGate();
    expect(() => gate.has(["x"])).toThrow(/permissions is not available/);
  });
});
