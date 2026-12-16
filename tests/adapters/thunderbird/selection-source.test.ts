// S6.1 (deferred finding S6 idx1): the selection and the displayed folders come from the window's active mail tab, or, when the active tab is not a
// mail tab (the Space, the filter opened from a menu, an extension page), from the window's most recently used mail tab, else its first; `source()`
// says which. `displayedMessages()` reads the messages the window's active tab displays.
import { afterEach, describe, expect, it, vi } from "vitest";
import { MailApiUnavailableError, createBrowserMailApi, createMailSelection } from "../../../src/adapters/thunderbird";
import { standardMailbox, type FixtureTab } from "../../doubles/mailbox";

/** The standard mailbox with these tabs; each mail tab selects one message of its own (`hello` in tab 1, `report` in 2, `old` in 3). */
function windowWith(tabs: FixtureTab[]) {
  const { mailbox, uids } = standardMailbox();
  const pick = [uids.hello, uids.report, uids.old];
  mailbox.windowTabs = tabs.map((t, i) => (t.kind === "mail" ? { ...t, selected: [mailbox.numericId(pick[i % 3]!)] } : t));
  return { mailbox, uids, selection: createMailSelection(mailbox) };
}
const inbox = { accountId: "acct", path: "/Inbox" };
const archive = { accountId: "acct", path: "/Archive" };
const subjects = async (selection: ReturnType<typeof createMailSelection>) => (await selection.selectedRefs()).map((r) => r.messageId);

describe("which mail tab the selection reads", () => {
  it("the active mail tab wins over a more recently used one", async () => {
    const { selection } = windowWith([
      { id: 1, kind: "mail", active: true, lastAccessed: 10, folder: inbox },
      { id: 2, kind: "mail", lastAccessed: 99, folder: archive },
    ]);
    expect(await subjects(selection)).toEqual(["hello@example.test"]);
    expect(await selection.displayedFolders()).toEqual([inbox]);
    expect(await selection.source()).toEqual({ tabId: 1, active: true, folder: "Inbox" });
  });

  it("with the Space (a content tab) active, the most recently used mail tab, reported as not active", async () => {
    const { selection } = windowWith([
      { id: 1, kind: "mail", lastAccessed: 10, folder: inbox },
      { id: 2, kind: "mail", lastAccessed: 30, folder: archive },
      { id: 3, kind: "mail", lastAccessed: 20, folder: inbox },
      { id: 4, kind: "content", active: true, lastAccessed: 40 },
    ]);
    expect(await subjects(selection)).toEqual(["report@example.test"]);
    expect(await selection.displayedFolders()).toEqual([archive]);
    expect(await selection.source()).toEqual({ tabId: 2, active: false, folder: "Archive" });
  });

  it("when the host reports no lastAccessed, the first mail tab; a tab that reports one beats tabs that do not", async () => {
    const first = windowWith([{ id: 5, kind: "mail" }, { id: 6, kind: "mail" }, { id: 7, kind: "content", active: true }]);
    expect(await first.selection.source()).toEqual({ tabId: 5, active: false });
    expect(await subjects(first.selection)).toEqual(["hello@example.test"]);
    const reported = windowWith([{ id: 5, kind: "mail" }, { id: 6, kind: "mail", lastAccessed: 1 }, { id: 7, kind: "content", active: true }]);
    expect(await reported.selection.source()).toEqual({ tabId: 6, active: false });
  });

  it("a window with no mail tab at all: no source, an empty selection, no displayed folder", async () => {
    const { selection } = windowWith([{ id: 4, kind: "content", active: true }]);
    expect(await selection.source()).toBeUndefined();
    expect(await selection.selectedRefs()).toEqual([]);
    expect(await selection.displayedFolders()).toEqual([]);
  });

  it("the default single mail tab is the active one (existing callers are unchanged)", async () => {
    const { mailbox } = standardMailbox();
    expect(await createMailSelection(mailbox).source()).toEqual({ tabId: 1, active: true });
  });

  it("an aborted signal stops source() before it queries", async () => {
    const { mailbox, selection } = windowWith([{ id: 1, kind: "mail", active: true }]);
    const query = vi.spyOn(mailbox.mailTabs, "query");
    await expect(selection.source({ signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(query).not.toHaveBeenCalled();
  });
});

describe("the messages the active tab displays", () => {
  it("are the active tab's (a paged list is drained across pages), whatever the other tabs display", async () => {
    const { mailbox, uids, selection } = windowWith([{ id: 1, kind: "mail" }, { id: 8, kind: "message", active: true }]);
    mailbox.pageSize = 1;
    mailbox.shownMessages.set(1, [mailbox.numericId(uids.old)]);
    mailbox.shownMessages.set(8, [mailbox.numericId(uids.hello), mailbox.numericId(uids.report)]);
    expect((await selection.displayedMessages()).map((r) => r.messageId)).toEqual(["hello@example.test", "report@example.test"]);
    expect(mailbox.calls.continueList).toBe(1);
  });

  it("an older host's plain array is read as is", async () => {
    const { mailbox, uids, selection } = windowWith([{ id: 8, kind: "message", active: true }]);
    mailbox.displayedAsArray = true;
    mailbox.shownMessages.set(8, [mailbox.numericId(uids.report)]);
    expect((await selection.displayedMessages()).map((r) => r.messageId)).toEqual(["report@example.test"]);
  });

  it("none displayed, or no active tab: empty", async () => {
    expect(await windowWith([{ id: 8, kind: "message", active: true }]).selection.displayedMessages()).toEqual([]);
    expect(await windowWith([{ id: 8, kind: "message" }]).selection.displayedMessages()).toEqual([]);
  });

  describe("when the API it needs is missing", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("rejects (MailApiUnavailableError) instead of reporting no message: without messagesRead the host offers no getDisplayedMessages, and the popup then offers to allow reading mail", async () => {
      const { mailbox } = standardMailbox();
      const withoutRead = { ...mailbox, messageDisplay: { open: mailbox.messageDisplay.open }, tabs: mailbox.tabs, messages: mailbox.messages } as unknown as typeof mailbox;
      await expect(createMailSelection(withoutRead).displayedMessages()).rejects.toBeInstanceOf(MailApiUnavailableError);
      vi.stubGlobal("browser", { tabs: { query: async () => [{ id: 1 }] }, messageDisplay: {} });
      await expect(createMailSelection(createBrowserMailApi()).displayedMessages()).rejects.toBeInstanceOf(MailApiUnavailableError);
      vi.stubGlobal("browser", {});
      await expect(createMailSelection(createBrowserMailApi()).displayedMessages()).rejects.toBeInstanceOf(MailApiUnavailableError);
    });
  });
});
