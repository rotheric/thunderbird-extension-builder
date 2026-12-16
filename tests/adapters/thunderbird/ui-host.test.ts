// `UiHost` over the host's UI APIs (S14): the Space is created once, the menu entries are replaced as a whole, a click's selection is read across
// every page of its message list (AC-UI-2), the message display script is registered once, and the extension's own pages open in a tab.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createUiHost } from "../../../src/adapters/thunderbird";
import { FakeMailbox, standardMailbox } from "../../doubles/mailbox";

/** A recording double of the UI namespaces `createUiHost` takes. */
function apis(options: { spaces?: string[]; registered?: string[] } = {}) {
  const calls: string[] = [];
  const spaces = [...(options.spaces ?? [])];
  const registered = [...(options.registered ?? [])];
  const double = {
    spaces: {
      create: async (name: string, url: string, button?: { title?: string }) => (calls.push(`spaces.create ${name} ${url} ${button?.title}`), spaces.push(name), {}),
      query: async (q: { name?: string }) => (calls.push(`spaces.query ${q.name}`), spaces.filter((s) => s === q.name).map((name) => ({ name }))),
    },
    menus: {
      removeAll: async () => void calls.push("menus.removeAll"),
      create: (p: { id: string; title: string; contexts: string[] }, callback?: () => void) => {
        calls.push(`menus.create ${p.id} ${p.title} ${p.contexts.join(",")}`);
        setTimeout(() => callback?.(), 0);
        return p.id;
      },
    },
    scripting: {
      messageDisplay: {
        getRegisteredScripts: async (filter?: { ids?: string[] }) => (calls.push(`scripting.get ${filter?.ids}`), registered.filter((id) => filter?.ids?.includes(id) ?? true).map((id) => ({ id }))),
        registerScripts: async (scripts: Array<{ id: string; js: string[] }>) => {
          for (const s of scripts) (calls.push(`scripting.register ${s.id} ${s.js.join(",")}`), registered.push(s.id));
        },
      },
    },
    tabs: { create: async (p: { url: string; active?: boolean }) => (calls.push(`tabs.create ${p.url} ${p.active}`), {}) },
    runtime: { getURL: (path: string) => `moz-extension://uuid/${path}` },
  };
  return { double, calls };
}

describe("the Space", () => {
  it("is created once with the page's extension URL and its title; a Space that exists already is left as it is", async () => {
    const { double, calls } = apis();
    const host = createUiHost(new FakeMailbox(), double);
    await host.ensureSpace({ name: "tbas", title: "Agent", page: "ui/pages/space.html" });
    await host.ensureSpace({ name: "tbas", title: "Agent", page: "ui/pages/space.html" });
    expect(calls).toEqual(["spaces.query tbas", "spaces.create tbas moz-extension://uuid/ui/pages/space.html Agent", "spaces.query tbas"]);
  });

  it("a missing spaces namespace rejects the call, not the host's creation", async () => {
    const { double } = apis();
    const host = createUiHost(new FakeMailbox(), { ...double, spaces: undefined });
    await expect(host.ensureSpace({ name: "tbas", title: "Agent", page: "p.html" })).rejects.toThrow(/browser.spaces is not available/);
  });
});

describe("menu entries", () => {
  it("removes every entry, then creates each in order, waiting for each creation", async () => {
    const { double, calls } = apis();
    await createUiHost(new FakeMailbox(), double).setMenus([
      { id: "filter.run", title: "Run the filter", contexts: ["message_list"] },
      { id: "classification.go", title: "Classify", contexts: ["message_list", "tools_menu"] },
    ]);
    expect(calls).toEqual(["menus.removeAll", "menus.create filter.run Run the filter message_list", "menus.create classification.go Classify message_list,tools_menu"]);
  });

  it.each<[string, unknown, unknown]>([
    ["an entry with the shown folder", { menuItemId: "filter.run", displayedFolder: { name: "Inbox", path: "/Inbox" } }, { menuItemId: "filter.run", folder: "Inbox" }],
    ["an entry without a folder", { menuItemId: "filter.run" }, { menuItemId: "filter.run" }],
    ["a folder without a name", { menuItemId: "a", displayedFolder: { path: "/x" } }, { menuItemId: "a" }],
    ["a numeric id", { menuItemId: 3 }, undefined],
    ["not an object", "filter.run", undefined],
    ["null", null, undefined],
  ])("clickOf reads the entry id and the folder name: %s", (_name, click, expected) => {
    expect(createUiHost(new FakeMailbox(), apis().double).clickOf(click)).toEqual(expected);
  });
});

describe("the messages a click selected", () => {
  it("are read across every page of the click's message list (three pages)", async () => {
    const { mailbox, uids } = standardMailbox();
    const all = [uids.hello, uids.report, uids.old].map((u) => mailbox.numericId(u));
    mailbox.pageSize = 1;
    mailbox.selected = all;
    const first = await mailbox.mailTabs.getSelectedMessages(1); // a paged list as the host hands it in `info.selectedMessages`
    const refs = await createUiHost(mailbox, apis().double).clickedMessages({ menuItemId: "m", selectedMessages: first });
    expect(refs.map((r) => r.messageId)).toEqual(["hello@example.test", "report@example.test", "old@example.test"]);
    expect(mailbox.calls.continueList).toBe(2);
  });

  it("a click without a selection (no messagesRead, or another context) is empty", async () => {
    const host = createUiHost(new FakeMailbox(), apis().double);
    for (const click of [{ menuItemId: "m" }, { menuItemId: "m", selectedMessages: { id: null } }, undefined]) expect(await host.clickedMessages(click)).toEqual([]);
  });

  it("an aborted signal stops between pages", async () => {
    const { mailbox, uids } = standardMailbox();
    mailbox.pageSize = 1;
    mailbox.selected = [uids.hello, uids.report, uids.old].map((u) => mailbox.numericId(u));
    const first = await mailbox.mailTabs.getSelectedMessages(1);
    await expect(createUiHost(mailbox, apis().double).clickedMessages({ selectedMessages: first }, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
    expect(mailbox.calls.continueList).toBe(0);
  });
});

describe("the messages a tab displays", () => {
  it("are the tab's own (paged or a plain array); none, or no getDisplayedMessages, is empty", async () => {
    const { mailbox, uids } = standardMailbox();
    mailbox.shownMessages.set(4, [mailbox.numericId(uids.hello)]);
    const host = createUiHost(mailbox, apis().double);
    expect((await host.displayedIn(4)).map((r) => r.messageId)).toEqual(["hello@example.test"]);
    mailbox.displayedAsArray = true;
    expect((await host.displayedIn(4)).map((r) => r.messageId)).toEqual(["hello@example.test"]);
    expect(await host.displayedIn(5)).toEqual([]);
    const withoutRead = { ...mailbox, messages: mailbox.messages, messageDisplay: { open: mailbox.messageDisplay.open } } as unknown as FakeMailbox;
    expect(await createUiHost(withoutRead, apis().double).displayedIn(4)).toEqual([]);
  });
});

describe("the message display script", () => {
  it("is registered once: a script registered already (it outlives the event page) is not registered again", async () => {
    const { double, calls } = apis();
    const host = createUiHost(new FakeMailbox(), double);
    await host.registerDisplayScript({ id: "tbas-inline-panel", file: "ui/message-display/panel.js" });
    await host.registerDisplayScript({ id: "tbas-inline-panel", file: "ui/message-display/panel.js" });
    expect(calls).toEqual(["scripting.get tbas-inline-panel", "scripting.register tbas-inline-panel ui/message-display/panel.js", "scripting.get tbas-inline-panel"]);
  });

  it("without scripting (or its messageDisplay part) the registration rejects", async () => {
    const { double } = apis();
    await expect(createUiHost(new FakeMailbox(), { ...double, scripting: undefined }).registerDisplayScript({ id: "x", file: "x.js" })).rejects.toThrow(/scripting/);
    await expect(createUiHost(new FakeMailbox(), { ...double, scripting: {} }).registerDisplayScript({ id: "x", file: "x.js" })).rejects.toThrow(/scripting.messageDisplay/);
  });
});

describe("opening an extension page", () => {
  it("opens the page's extension URL in a new active tab", async () => {
    const { double, calls } = apis();
    await createUiHost(new FakeMailbox(), double).openPage("ui/pages/space.html#filter");
    expect(calls).toEqual(["tabs.create moz-extension://uuid/ui/pages/space.html#filter true"]);
  });
});

describe("the browser global", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is looked up per call when no apis are injected: creating the host touches nothing", async () => {
    const touched: string[] = [];
    vi.stubGlobal("browser", new Proxy({}, { get: (_t, prop) => (touched.push(String(prop)), undefined) }));
    const host = createUiHost(new FakeMailbox());
    expect(touched).toEqual([]);
    const { double, calls } = apis();
    vi.stubGlobal("browser", double);
    await host.openPage("ui/pages/space.html");
    expect(calls).toEqual(["tabs.create moz-extension://uuid/ui/pages/space.html true"]);
  });
});
