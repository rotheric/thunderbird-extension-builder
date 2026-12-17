// The background shell of the UI integrations (S14): the Space and the menu entries at start, a menu click handed every selected message (all pages)
// with interactive authority and then the view it names, the display script registered only once both of its permissions are granted, and the
// inline panel answered from caches for the message the asking tab displays.
import { describe, expect, it, vi } from "vitest";
import { createJsonSchemaValidator } from "../../src/adapters/pi";
import { ClearLatch, DISPLAY_SCRIPT, DefaultExecutionPolicy, ModuleHost, PROVIDER_WIRE_CONSTRAINTS, SPACE_PAGE, ToolRegistryImpl, UiIntegrations, type GuardedActions, type InsightContribution, type MenuClick, type ModuleRegistration } from "../../src/application";
import type { DisplayScript, MailRef, MenuClickInfo, MenuEntry, SpaceEntry, UiHost } from "../../src/domain";
import { hostDeps, ref } from "../doubles/ports";

/** A recording `UiHost`: a click names its entry (`menuItemId`) and carries its refs as `pages` (what the real host drains across pages). */
class FakeUiHost implements UiHost {
  readonly calls: string[] = [];
  spaces: SpaceEntry[] = [];
  menus: MenuEntry[] = [];
  readonly scripts: DisplayScript[] = [];
  readonly opened: string[] = [];
  displayed = new Map<number, MailRef[]>();
  fail = new Set<string>();
  async ensureSpace(space: SpaceEntry) {
    this.calls.push("ensureSpace");
    if (this.fail.has("space")) throw new Error("no spaces");
    this.spaces.push(space);
  }
  async setMenus(entries: readonly MenuEntry[]) {
    this.calls.push("setMenus");
    if (this.fail.has("menus")) throw new Error("no menus");
    this.menus = entries.map((e) => ({ ...e, contexts: [...e.contexts] }));
  }
  clickOf(click: unknown): MenuClickInfo | undefined {
    const c = click as { menuItemId?: unknown; folder?: string };
    return typeof c?.menuItemId === "string" ? { menuItemId: c.menuItemId, ...(c.folder === undefined ? {} : { folder: c.folder }) } : undefined;
  }
  async clickedMessages(click: unknown) {
    this.calls.push("clickedMessages");
    if (this.fail.has("collect")) throw new Error("continueList failed");
    return ((click as { pages?: MailRef[][] }).pages ?? []).flat();
  }
  async displayedIn(tabId: number) {
    if (this.fail.has("displayed")) throw new Error("no messagesRead");
    return this.displayed.get(tabId) ?? [];
  }
  async registerDisplayScript(script: DisplayScript) {
    this.scripts.push(script);
  }
  async openPage(path: string) {
    this.opened.push(path);
  }
}

const logger = () => {
  const lines: Array<{ level: string; message: string }> = [];
  return { lines, logger: { info: (message: string) => void lines.push({ level: "info", message }), warn: (message: string) => void lines.push({ level: "warn", message }) } };
};

function setup(registrations: ModuleRegistration[], options: { granted?: string[]; latch?: ClearLatch; mail?: { read: (ref: MailRef) => Promise<null> } } = {}) {
  const registry = new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS });
  const policy = new DefaultExecutionPolicy();
  const deps = hostDeps(policy);
  const modules = new ModuleHost({ registry, workflows: policy, guarded: deps.guarded, scheduler: deps.scheduler });
  for (const r of registrations) modules.register(r);
  const host = new FakeUiHost();
  const granted = new Set(options.granted ?? []);
  const log = logger();
  const insights: InsightContribution[] = registrations.flatMap((r) => (r.insights ? [r.insights] : []));
  const ui = new UiIntegrations({ host, menus: () => modules.moduleMenus(), insights: () => insights, permissions: { has: async (p) => p.every((x) => granted.has(x)) }, logger: log.logger, ...(options.latch ? { latch: options.latch } : {}), ...(options.mail ? { mail: options.mail as never } : {}) });
  return { ui, host, granted, log, deps };
}

describe("start", () => {
  it("creates the Space on the Space page and one message_list entry per module menu, named `<module>.<menu>`", async () => {
    const onClick = () => {};
    const { ui, host } = setup([
      { id: "filter", menus: [{ id: "run", title: "Run the prompt filter on these messages", contexts: ["message_list"], onClick }] },
      { id: "classification", menus: [{ id: "analyze", title: "Classify", contexts: ["message_list"], onClick }] },
      { id: "plain" },
    ]);
    await ui.start();
    expect(host.spaces).toEqual([{ name: "tbas", title: "Agent", page: SPACE_PAGE }]);
    expect(SPACE_PAGE).toBe("ui/pages/space.html");
    expect(host.menus).toEqual([
      { id: "filter.run", title: "Run the prompt filter on these messages", contexts: ["message_list"] },
      { id: "classification.analyze", title: "Classify", contexts: ["message_list"] },
    ]);
  });

  it("a failing Space does not stop the menus (and the reverse); each failure is logged, start never rejects", async () => {
    const { ui, host, log } = setup([{ id: "filter", menus: [{ id: "run", title: "Run", contexts: ["message_list"], onClick: () => {} }] }]);
    host.fail.add("space");
    await ui.start();
    expect(host.menus).toHaveLength(1);
    host.fail.clear();
    host.fail.add("menus");
    await ui.start();
    expect(host.spaces).toHaveLength(1);
    expect(log.lines.filter((l) => l.level === "warn")).toHaveLength(2);
  });
});

describe("a menu click", () => {
  const twoPages = [[ref(1), ref(2)], [ref(3)]];

  it("hands the module every selected message of every page, the folder, and live interactive actions; then opens the view it names", async () => {
    const seen: Array<{ click: MenuClick; context: GuardedActions["context"]; live: boolean }> = [];
    let saved: GuardedActions | undefined;
    const { ui, host } = setup([
      {
        id: "filter",
        views: [{ id: "filter", title: "Filter", mount: () => {} }],
        menus: [{ id: "run", title: "Run", contexts: ["message_list"], opensView: "filter", onClick: async (click, actions) => void (seen.push({ click, context: actions.context, live: actions.isLive() }), (saved = actions)) }],
      },
    ]);
    await ui.handleMenuClick({ menuItemId: "filter.run", folder: "Inbox", pages: twoPages });
    expect(seen).toEqual([{ click: { refs: [ref(1), ref(2), ref(3)], folder: "Inbox" }, context: { kind: "interactive" }, live: true }]);
    expect(saved!.isLive()).toBe(false); // revoked once the click settled
    expect(host.opened).toEqual([`${SPACE_PAGE}#filter`]);
  });

  it("the module gets a copy of the refs, without a folder when the host reports none, and nothing is opened when the menu names no view", async () => {
    const clicks: MenuClick[] = [];
    const { ui, host } = setup([{ id: "m", menus: [{ id: "x", title: "X", contexts: ["message_list"], onClick: (click) => void clicks.push(click) }] }]);
    const pages = [[ref(1)]];
    await ui.handleMenuClick({ menuItemId: "m.x", pages });
    clicks[0]!.refs[0]!.fingerprint = "changed";
    expect(pages[0]![0]!.fingerprint).toBe("fp1");
    expect(clicks[0]).toEqual({ refs: [{ ...ref(1), fingerprint: "changed" }] });
    expect(host.opened).toEqual([]);
  });

  it("a view id is encoded into the page's hash", async () => {
    const { ui, host } = setup([{ id: "m", menus: [{ id: "x", title: "X", contexts: ["message_list"], opensView: "a b#c", onClick: () => {} }] }]);
    await ui.handleMenuClick({ menuItemId: "m.x" });
    expect(host.opened).toEqual([`${SPACE_PAGE}#a%20b%23c`]);
  });

  it("an entry that is not ours, or a click with no entry id, is ignored: nothing is collected, nothing runs", async () => {
    let ran = 0;
    const { ui, host } = setup([{ id: "m", menus: [{ id: "x", title: "X", contexts: ["message_list"], opensView: "v", onClick: () => void ran++ }] }]);
    for (const click of [{ menuItemId: "m.y" }, { menuItemId: "other.x" }, { menuItemId: "x" }, {}, null]) await ui.handleMenuClick(click);
    expect(ran).toBe(0);
    expect(host.calls).toEqual([]);
    expect(host.opened).toEqual([]);
  });

  it("a failing collection or a throwing handler is logged, never rethrown, and opens no view", async () => {
    let ran = 0;
    const { ui, host, log } = setup([
      { id: "m", menus: [{ id: "x", title: "X", contexts: ["message_list"], opensView: "v", onClick: () => void ran++ }] },
      { id: "n", menus: [{ id: "y", title: "Y", contexts: ["message_list"], opensView: "v", onClick: async () => { throw new Error("boom"); } }] },
    ]);
    host.fail.add("collect");
    await expect(ui.handleMenuClick({ menuItemId: "m.x" })).resolves.toBeUndefined();
    expect(ran).toBe(0);
    host.fail.clear();
    await expect(ui.handleMenuClick({ menuItemId: "n.y" })).resolves.toBeUndefined();
    expect(host.opened).toEqual([]);
    expect(log.lines.filter((l) => l.level === "warn").map((l) => l.message)).toEqual(["a menu click could not be handled", "a menu click could not be handled"]);
  });
});

describe("the message display script", () => {
  it.each<[string[], boolean]>([[[], false], [["scripting"], false], [["messagesRead"], false], [["scripting", "messagesRead"], true]])("with %j granted it is registered: %s", async (granted, registered) => {
    const { ui, host } = setup([], { granted });
    await ui.permissionsChanged();
    expect(host.scripts).toEqual(registered ? [DISPLAY_SCRIPT] : []);
  });

  it("registers the classic panel script and is not registered when the permission check fails", async () => {
    expect(DISPLAY_SCRIPT).toEqual({ id: "tbas-inline-panel", file: "ui/message-display/panel.js" });
    const host = new FakeUiHost();
    const ui = new UiIntegrations({ host, menus: () => [], insights: () => [], permissions: { has: async () => Promise.reject(new Error("no permissions API")) }, logger: logger().logger });
    await ui.permissionsChanged();
    expect(host.scripts).toEqual([]);
  });
});

describe("the inline panel's question", () => {
  it("is answered with the cached insights of the one message the sender tab displays, each contribution handed a copy of the ref", async () => {
    const asked: MailRef[] = [];
    const { ui, host } = setup([
      { id: "a", insights: { cached: async (r) => (asked.push(r), (r.fingerprint = "changed"), { title: "Summary", text: "Short." }) } },
      { id: "b", insights: { cached: async (r) => (asked.push(r), { title: "Category", text: "Work" }) } },
      { id: "c", insights: { cached: async () => undefined } },
    ]);
    host.displayed.set(4, [ref(1)]);
    expect(await ui.handleInlineMessage(4)).toEqual({ ok: true, insights: [{ title: "Summary", text: "Short." }, { title: "Category", text: "Work" }] });
    expect(asked[1]).toEqual(ref(1));
    expect(host.displayed.get(4)).toEqual([ref(1)]);
  });

  it("a contribution that throws before it returns a promise leaves no reader open: the displayed message cannot be read afterwards", async () => {
    let kept: ((options?: { countCopies?: boolean }) => Promise<unknown>) | undefined;
    let reads = 0;
    const { ui, host } = setup([{ id: "a", insights: { cached: (_r, o) => { kept = o.read; throw new Error("broken before its promise"); } } }], { mail: { read: async () => (reads++, null) } });
    host.displayed.set(4, [ref(1)]);
    expect(await ui.handleInlineMessage(4)).toEqual({ ok: true, insights: [] });
    await expect(kept!()).rejects.toThrow(/only while its lookup runs/);
    expect(reads).toBe(0);
  });

  it.each<[string, number | undefined, MailRef[] | "fail"]>([
    ["no sender tab", undefined, [ref(1)]],
    ["no message displayed", 4, []],
    ["several messages displayed", 4, [ref(1), ref(2)]],
    ["the displayed messages cannot be read", 4, "fail"],
  ])("%s: no_message, no cache asked", async (_name, tabId, shown) => {
    let asked = 0;
    const { ui, host } = setup([{ id: "a", insights: { cached: async () => (asked++, { title: "t", text: "x" }) } }]);
    if (shown === "fail") host.fail.add("displayed");
    else host.displayed.set(4, shown);
    expect(await ui.handleInlineMessage(tabId)).toEqual({ ok: false, error: "no_message" });
    expect(asked).toBe(0);
  });

  it("drops answers that are not a title and a text, logs and skips a contribution that throws", async () => {
    const { ui, host, log } = setup([
      { id: "a", insights: { cached: async () => ({ title: 1, text: "x" }) as never } },
      { id: "b", insights: { cached: async () => ({ title: "t" }) as never } },
      { id: "c", insights: { cached: async () => { throw new Error("cache broken"); } } },
      { id: "d", insights: { cached: async () => null as never } },
      { id: "e", insights: { cached: async () => ({ title: "Kept", text: "yes", extra: "<b>" }) as never } },
    ]);
    host.displayed.set(4, [ref(1)]);
    expect(await ui.handleInlineMessage(4)).toEqual({ ok: true, insights: [{ title: "Kept", text: "yes" }] });
    expect(log.lines.some((l) => l.message === "a cached result for the inline panel could not be read")).toBe(true);
  });

  it("during a clear it answers `clearing`, before any read and when the clear began while it read", async () => {
    const latch = new ClearLatch();
    let asked = 0;
    let release: (() => void) | undefined;
    const { ui, host } = setup([{ id: "a", insights: { cached: () => (asked++, new Promise((resolve) => (release = () => resolve({ title: "t", text: "x" })))) } }], { latch });
    host.displayed.set(4, [ref(1)]);
    const end = latch.hold();
    expect(await ui.handleInlineMessage(4)).toEqual({ ok: false, error: "clearing" });
    expect(asked).toBe(0);
    end();
    const answer = ui.handleInlineMessage(4);
    await vi.waitFor(() => expect(asked).toBe(1));
    latch.hold();
    release!();
    expect(await answer).toEqual({ ok: false, error: "clearing" });
  });
});
