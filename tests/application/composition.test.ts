import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserAlarms, type AlarmsApi } from "../../src/adapters/thunderbird/alarms";
import { ALARM_PREFIX, PortUnavailableError, toolGate, type GuardedActionsHost, type ModuleContext } from "../../src/application";
import { compose } from "../../src/composition";
import type { MailActions, McpClient } from "../../src/domain";
import { FakeAlarms, FakeClock, ScriptedConfirmation } from "../doubles/ports";
import { FakeMailbox, standardMailbox } from "../doubles/mailbox";
import { MemorySettingsStorage } from "../doubles/settings-storage";
import { INSTALLED_MODULES, installed } from "../installed-modules";


function app(extra: { confirmation?: ScriptedConfirmation; alarms?: FakeAlarms; mailbox?: FakeMailbox } = {}) {
  const clock = new FakeClock();
  const alarms = extra.alarms ?? new FakeAlarms(new Map(), clock);
  const composition = compose({ alarms, clock, indexedDB: new IDBFactory(), mailApi: extra.mailbox ?? standardMailbox().mailbox, confirmation: extra.confirmation ?? new ScriptedConfirmation(true), settingsStorage: new MemorySettingsStorage(["acct"]), logger: { debug() {}, info() {}, warn() {}, error() {} } });
  return { ...composition, alarms, clock };
}

describe("composition root", () => {
  it("starts with nothing scheduled; the default composition registers every installed reference module, and the only tools are the chat's three read tools (the schedule is off by default)", () => {
    const c = app();
    expect(c.alarms.store.size).toBe(0);
    expect(c.alarms.listeners).toHaveLength(1);
    expect(c.registry.list().map((t) => t.name).sort()).toEqual(installed("chat") ? ["mail_read", "mail_search", "mail_selected"] : []);
    // Every one of them is a read: the interactive policy allows it without a prompt.
    for (const t of c.registry.list()) expect(c.policy.decide({ action: t.policyAction ?? t.name, context: { kind: "interactive" } }), t.name).toBe("allow");
    expect(c.modules.modules().map((m) => m.id)).toEqual([...INSTALLED_MODULES]);
    // No module has a handler. The one menu is the filter's message-list entry (S14, AC-UI-2): a user's click, which opens the filter view.
    // Only the classifier has a workflow: it runs only as jobs for new mail it was enabled for (off by default, AC-CLS-2).
    for (const m of c.modules.modules()) {
      expect(m.workflows ?? [], m.id).toEqual(m.id === "classification" ? [{ id: "classification", allowedActions: ["mail_tag"] }] : []);
      expect(m.handlers ?? [], m.id).toEqual([]);
      expect((m.menus ?? []).map((menu) => [menu.id, menu.contexts, menu.opensView]), m.id).toEqual(m.id === "filter" ? [["analyze", ["message_list"], "filter"]] : []);
    }
    expect(c.modules.modules().find((m) => m.id === "filter")?.tools ?? []).toEqual([]);
  });

  it("the module context holds no raw MailActions or McpClient and no way to choose who actions act as (AC-POL-5)", () => {
    const c = app();
    let ctx: ModuleContext | undefined;
    c.modules.instantiate((given) => {
      ctx = given;
      return { id: "probe" };
    }, c.context);
    // @ts-expect-error ModuleContext has no raw mail actions
    const rawMail: MailActions | undefined = ctx!.actions;
    // @ts-expect-error ModuleContext has no raw MCP client
    const rawMcp: McpClient | undefined = ctx!.mcp;
    // @ts-expect-error ModuleContext has no guarded-actions host: authority is bound at dispatch, not fetched
    const host: GuardedActionsHost | undefined = ctx!.guarded;
    expect(rawMail).toBeUndefined();
    expect(rawMcp).toBeUndefined();
    expect(host).toBeUndefined();
    expect(Object.keys(ctx!).sort()).toEqual(["agent", "background", "clock", "hasReadAccess", "logger", "mail", "projection", "promptExecutor", "records", "requestReadAccess", "resolver", "search", "selection", "workflows"]);
    expect(Object.keys(ctx!.workflows).sort()).toEqual(["cancel", "run", "schedule"]);
    // The services the composition root keeps for itself carry no runner either, and no raw scheduler.
    expect(Object.keys(c.context).sort()).toEqual(["agent", "background", "clock", "hasReadAccess", "logger", "mail", "projection", "promptExecutor", "records", "requestReadAccess", "resolver", "search", "selection"]);
  });

  it("wires the mail adapters over the Thunderbird API and the real MCP client behind the policy (no server configured: connect_failed, nothing sent)", async () => {
    const c = app({ confirmation: new ScriptedConfirmation(true) });
    // interactive MCP: policy says confirm, the user approves, the real client has no such server configured.
    await expect(c.guarded.interactive().mcp.callTool("s", "t", {})).rejects.toMatchObject({ name: "McpError", kind: "connect_failed", code: "unknown_server", delivery: "no" });
    expect((await c.context.mail.listFolders()).map((f) => f.path).sort()).toEqual(["/Archive", "/Inbox"]);
    // Default confirmation declines (fail closed): nothing reaches the port.
    const declined = compose({ settingsStorage: new MemorySettingsStorage(["acct"]), alarms: new FakeAlarms(), indexedDB: new IDBFactory(), mailApi: standardMailbox().mailbox });
    const some = (await declined.context.mail.search({})).map((s) => s.ref).slice(0, 2);
    expect(await declined.guarded.interactive().mail.addTag(some, "tbas_result")).toEqual({ status: "denied", reason: "declined", action: "mail_tag" });
  });

  it("uses a working RecordStore (IndexedDB adapter over the supplied factory)", async () => {
    const c = app();
    await c.records.put("c", "k", { v: 1 });
    expect(await c.records.get("c", "k")).toEqual({ v: 1 });
    void IDBKeyRange; // the adapter takes the global in a browser; the fake needs it only for range reads
  });

  it("a fresh background instance (new compose over the same alarms) still has the schedule registered (AC-WF-1)", async () => {
    const first = app();
    await first.scheduler.schedule("briefing", 30, () => {});
    expect(first.alarms.created).toHaveLength(1);

    const second = app({ alarms: first.alarms.restart() });
    expect(await second.scheduler.isScheduled("briefing")).toBe(true);
    const fn = vi.fn();
    await second.scheduler.schedule("briefing", 30, fn);
    expect(second.alarms.created).toEqual([]);
    second.clock.advanceMinutes(30);
    second.alarms.fire(`${ALARM_PREFIX}briefing`);
    await second.scheduler.idle();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("end to end: a registered tag tool, called by the agent loop's tool path, asks once with tag and count, validates input first", async () => {
    const confirmation = new ScriptedConfirmation(true);
    const tagged: unknown[] = [];
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
    for (let i = 0; i < 40; i++) mailbox.add("acct", "/Inbox", { headerMessageId: `m${i}@x`, date: 1_000 + i, author: "a", subject: `s${i}`, size: i });
    const c = app({ confirmation, mailbox });
    const inbox = (await c.context.mail.search({})).map((s) => s.ref);
    // What S6/S7 will do: a module registers a tool whose handler goes through GuardedActions.
    const raw = { calls: 0 };
    c.modules.register({
      id: "demo",
      tools: [
        {
          name: "mail_tag",
          description: "tag messages",
          inputSchema: { type: "object", properties: { count: { type: "integer", minimum: 1 }, tag: { type: "string", pattern: "^[a-z0-9_]+$" } }, required: ["count", "tag"], additionalProperties: false },
          handler: async ({ count, tag }) => {
            const r = await c.guarded.interactive().mail.addTag(inbox.slice(0, count as number), tag as string);
            tagged.push(r);
            if (r.status === "denied") return { text: `denied: ${r.reason}`, isError: true };
            raw.calls++;
            return { text: "tagged" };
          },
        },
      ],
    });
    const def = c.registry.toAgentTools("openai", c.guarded.interactive()).find((t) => t.name === "mail_tag");
    const gate = toolGate(c.guarded.interactive(), c.registry, "openai");
    expect(await gate({ name: def!.name, args: {} })).toEqual({ allow: true });
    const signal = new AbortController().signal;

    expect(await def!.execute({ count: 0, tag: "BAD TAG" }, { signal })).toMatchObject({ isError: true });
    expect(confirmation.requests).toEqual([]); // invalid input: zero handler calls, no prompt

    // One confirmation for 40 messages (the refs were reconciled first), then the adapter tags them all.
    await expect(def!.execute({ count: 40, tag: "tbas_result" }, { signal })).resolves.toMatchObject({ text: "tagged" });
    expect(confirmation.requests).toEqual([{ kind: "tag", operation: "add", tagKey: "tbas_result", messageCount: 40 }]);
    expect(tagged).toEqual([{ status: "ok", value: undefined }]);
    expect(mailbox.tagFolderMembers("tbas_result")).toHaveLength(40);
  });
});

describe("Thunderbird alarms adapter", () => {
  const api = (): AlarmsApi & { added: Array<(a: { name: string; scheduledTime: number }) => void> } => {
    const store = new Map<string, { name: string; scheduledTime: number; periodInMinutes?: number }>();
    const added: Array<(a: { name: string; scheduledTime: number }) => void> = [];
    return {
      added,
      get: async (n) => store.get(n),
      create: (n, i) => void store.set(n, { name: n, scheduledTime: 5, ...(i.periodInMinutes === undefined ? {} : { periodInMinutes: i.periodInMinutes }) }),
      clear: async (n) => store.delete(n),
      onAlarm: { addListener: (l) => void added.push(l) },
    };
  };

  it("maps browser.alarms onto AlarmsPort", async () => {
    const a = api();
    const port = createBrowserAlarms(a);
    expect(await port.get("x")).toBeUndefined();
    await port.create("x", { periodInMinutes: 7 });
    expect(await port.get("x")).toEqual({ name: "x", scheduledTime: 5, periodInMinutes: 7 });
    const seen: string[] = [];
    port.onAlarm((n) => seen.push(n));
    a.added[0]!({ name: "x", scheduledTime: 1 });
    expect(seen).toEqual(["x"]);
    expect(await port.clear("x")).toBe(true);
  });
});

describe("start-up survives a missing optional API", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });
  const errors = () => {
    const seen: unknown[][] = [];
    return { seen, logger: { debug() {}, info() {}, warn() {}, error: (...a: unknown[]) => void seen.push(a) } };
  };

  it("compose() without browser.alarms does not throw: scheduling is disabled, logged, and schedule() rejects", async () => {
    vi.stubGlobal("browser", { runtime: {} });
    const { seen, logger } = errors();
    const c = compose({ indexedDB: new IDBFactory(), logger });
    expect(seen.map(([m]) => m)).toEqual(["browser.alarms is unavailable; scheduling is disabled"]);
    expect(await c.scheduler.isScheduled("x")).toBe(false);
    await expect(c.scheduler.schedule("x", 5, () => {})).rejects.toBeInstanceOf(PortUnavailableError);
  });

  it("compose() survives a browser.alarms whose listener registration throws", () => {
    vi.stubGlobal("browser", { alarms: { onAlarm: { addListener: () => { throw new Error("no listener for you"); } } } });
    const { seen, logger } = errors();
    expect(() => compose({ indexedDB: new IDBFactory(), logger })).not.toThrow();
    expect(seen).toHaveLength(1);
  });

  it("the background page registers runtime.onInstalled even when browser.alarms is absent", async () => {
    const onInstalled = vi.fn();
    vi.stubGlobal("browser", { runtime: { onInstalled: { addListener: onInstalled }, onMessage: { addListener: () => {} }, onStartup: { addListener: () => {} } } });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    await import("../../src/background/index");
    expect(onInstalled).toHaveBeenCalledTimes(1);
  });

  it("the runtime.onMessage listener returns undefined synchronously for a message that is not a tbas.jobs.* one, and a Promise only for its own", async () => {
    let listener: ((message: unknown, sender: unknown) => unknown) | undefined;
    vi.stubGlobal("browser", { runtime: { id: "tbas@example.test", getURL: () => "moz-extension://x/", onInstalled: { addListener: () => {} }, onMessage: { addListener: (fn: typeof listener) => (listener = fn) }, onStartup: { addListener: () => {} } } });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await import("../../src/background/index");
    for (const other of [{ type: "other.thing" }, { type: "tbas.jobsX" }, { type: 5 }, {}, null, "tbas.jobs.list", 42]) expect(listener!(other, {}), JSON.stringify(other)).toBeUndefined();
    const own = listener!({ type: "tbas.jobs.list" }, { id: "tbas@example.test", url: "moz-extension://x/page.html" });
    expect(own).toBeInstanceOf(Promise);
    await (own as Promise<unknown>).catch(() => {});
  });

  it("the background page registers runtime.onInstalled before composing, so a composition failure cannot prevent it", async () => {
    const onInstalled = vi.fn();
    vi.stubGlobal("browser", { runtime: { onInstalled: { addListener: onInstalled }, onMessage: { addListener: () => {} }, onStartup: { addListener: () => {} } } });
    vi.doMock("../../src/composition", () => ({ compose: () => { throw new Error("composition exploded"); } }));
    await expect(import("../../src/background/index")).rejects.toThrow("composition exploded");
    vi.doUnmock("../../src/composition");
    expect(onInstalled).toHaveBeenCalledTimes(1);
  });
});

describe("background event page", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("registers its alarm and install listeners synchronously when it loads (a fresh instance after suspension)", async () => {
    const onAlarm = vi.fn();
    const onInstalled = vi.fn();
    vi.stubGlobal("browser", {
      runtime: { onInstalled: { addListener: onInstalled }, onMessage: { addListener: () => {} }, onStartup: { addListener: () => {} } },
      alarms: { get: async () => undefined, create: () => {}, clear: async () => false, onAlarm: { addListener: onAlarm } },
    });
    await import("../../src/background/index");
    expect(onAlarm).toHaveBeenCalledTimes(1);
    expect(onInstalled).toHaveBeenCalledTimes(1);
  });
});

it("a job named after the index workflow cannot borrow its permissions", async () => {
  const { jobs } = app();
  const runBatch = vi.fn();
  jobs.register({ kind: "index-job", runBatch });
  await jobs.submit({ id: "collision", kind: "index-job", params: null });
  await jobs.idle();
  expect(runBatch).not.toHaveBeenCalled();
  expect(await jobs.get("collision")).toMatchObject({ status: "failed", failure: { kind: "no_authority" } });
});
