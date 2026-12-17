import { MemorySettingsStorage } from "../doubles/settings-storage";
// Enumeration tests over the composition: AC-MAIL-1 (read-only modules get only MailAccess), AC-POL-3 (no delete, send,
// forward or upload anywhere), AC-MAIL-6 (move and createFolder are adapter-only). They enumerate whatever is registered
// when they run, so every later module story re-runs them by registering its module in the composition.
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { createMailAccess, createMailActions, createMailOpener, createIdentityResolver } from "../../src/adapters/thunderbird";
import type { ModuleFactory } from "../../src/application";
import { compose, type Composition } from "../../src/composition";
import type { MailActions } from "../../src/domain";
import { standardMailbox } from "../doubles/mailbox";
import { FakeAlarms } from "../doubles/ports";
import { INSTALLED_MODULES } from "../installed-modules";

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };
const build = (): Composition => compose({ alarms: new FakeAlarms(), indexedDB: new IDBFactory(), mailApi: standardMailbox().mailbox, settingsStorage: new MemorySettingsStorage(["acct"]), logger: quietLogger });

/** The names that must never be an operation of MailActions, a tool, a policy action or a workflow allow-list entry. */
const OUTBOUND_OR_DESTRUCTIVE = /delet|trash|expunge|purge|send|forward|reply|compose|upload|transfer/i;
const MOVE_OR_FOLDER = /move|folder|archive|copy|rename/i;
const MAIL_ACCESS_METHODS = ["getAttachment", "isAccountActive", "listAttachments", "listFolders", "read", "search"];

/** Own and inherited method names of an object (a class instance or a literal). */
function methodNames(o: object): string[] {
  const names = new Set<string>();
  for (let p: object | null = o; p !== null && p !== Object.prototype; p = Object.getPrototypeOf(p)) for (const n of Object.getOwnPropertyNames(p)) if (n !== "constructor" && typeof (o as Record<string, unknown>)[n] === "function") names.add(n);
  return [...names].sort();
}

/** Everything the registry and the registered modules expose as an operation name. */
function registered(c: Composition): { tools: string[]; policyActions: string[]; workflowActions: string[] } {
  const tools = c.registry.list();
  return {
    tools: tools.map((t) => t.name),
    policyActions: tools.map((t) => t.policyAction ?? t.name),
    workflowActions: c.modules.modules().flatMap((m) => (m.workflows ?? []).flatMap((w) => [...w.allowedActions])),
  };
}

describe("read-only modules receive only MailAccess (AC-MAIL-1)", () => {
  /** What a probe module stands for: any module factory a later story adds to the composition. */
  const probe = (id: string): ModuleFactory => () => ({ id });

  it("every registered module's context carries the read-only MailAccess and no mutating mail member", () => {
    const c = build();
    c.modules.instantiate(probe("probe-a"), c.context);
    c.modules.instantiate(probe("probe-b"), c.context);
    const contexts = [...c.modules.contexts()];
    expect(contexts.map(([id]) => id)).toEqual([...INSTALLED_MODULES, "probe-a", "probe-b"]); // not vacuous: the iteration saw the modules
    for (const [id, ctx] of contexts) {
      expect(methodNames(ctx.mail), id).toEqual(MAIL_ACCESS_METHODS);
      expect(methodNames(ctx.resolver), id).toEqual(["resolve"]);
      for (const [name, value] of Object.entries(ctx)) {
        // No field of the context is a raw mutating or opening port.
        if (typeof value !== "object" || value === null) continue;
        expect(methodNames(value).filter((m) => /^(move|createFolder|addTag|removeTag|open)$/.test(m)), `${id}.${name}`).toEqual([]);
      }
      // AC-HARD-2: each module's mail is the host's own read-only view over the composition's MailAccess (scoped to its grants in the
      // background), never the port itself.
      expect(ctx.mail).not.toBe(c.context.mail);
    }
  });

  it("the check is sensitive: a mail port that can move, tag or open would be caught, and the host's view hands a module none of it", () => {
    const c = build();
    const leaky = { ...c.context, mail: { ...c.context.mail, move: async () => {} } };
    expect(methodNames(leaky.mail)).not.toEqual(MAIL_ACCESS_METHODS);
    c.modules.instantiate(probe("leaky"), leaky);
    const ctx = c.modules.contexts().get("leaky")!;
    expect(methodNames(ctx.mail)).toEqual(MAIL_ACCESS_METHODS);
  });

  it("the composition's MailAccess is the adapter's read-only one", () => {
    const c = build();
    expect(methodNames(c.context.mail)).toEqual(MAIL_ACCESS_METHODS);
    expect(Object.keys(c.context).sort()).toEqual(["agent", "background", "clock", "hasReadAccess", "logger", "mail", "projection", "promptExecutor", "records", "requestReadAccess", "resolver", "search", "selection"]);
  });
});

describe("no delete, send, forward or upload operation exists (AC-POL-3)", () => {
  it("the MailActions implementation has exactly the supported operations, none outbound or destructive", () => {
    const mailbox = standardMailbox().mailbox;
    const names = methodNames(createMailActions(mailbox));
    expect(names).toEqual(["addTag", "createFolder", "move", "removeTag"]);
    expect(names.filter((n) => OUTBOUND_OR_DESTRUCTIVE.test(n))).toEqual([]);
    expect(methodNames(createMailAccess(mailbox, { resolver: createIdentityResolver(mailbox) })).filter((n) => OUTBOUND_OR_DESTRUCTIVE.test(n))).toEqual([]);
    expect(methodNames(createMailOpener(mailbox))).toEqual(["open", "showTagFolder"]);
  });

  it("the guarded surface mirrors it: no delete, send, forward or upload method on a module's actions", () => {
    const g = build().guarded.interactive();
    const names = [...methodNames(g.mail), ...methodNames(g.mcp), ...Object.keys(g)];
    expect(names.filter((n) => OUTBOUND_OR_DESTRUCTIVE.test(n))).toEqual([]);
  });

  it("with no MCP server configured, the default composition registers no tool, policy action or workflow of that kind", () => {
    const c = build();
    const r = registered(c);
    expect([...r.tools, ...r.policyActions, ...r.workflowActions].filter((n) => OUTBOUND_OR_DESTRUCTIVE.test(n) || n.startsWith("mcp"))).toEqual([]);
  });

  it("the enumeration is sensitive: a registered tool, policy action or workflow with such a name is reported", () => {
    const c = build();
    c.modules.register({
      id: "bad",
      tools: [{ name: "mail_delete", description: "x", inputSchema: { type: "object", properties: {}, additionalProperties: false }, handler: async () => ({ text: "" }) }],
      workflows: [{ id: "bad-wf", allowedActions: ["mail_forward"], run: () => {} }],
    });
    const r = registered(c);
    expect([...r.tools, ...r.policyActions, ...r.workflowActions].filter((n) => OUTBOUND_OR_DESTRUCTIVE.test(n)).sort()).toEqual(["mail_delete", "mail_delete", "mail_forward"]);
  });

  it("MailActions has no member that is not one of the four supported operations (a fifth would fail the type and this list)", () => {
    const supported: Record<keyof MailActions, true> = { addTag: true, removeTag: true, move: true, createFolder: true };
    expect(methodNames(createMailActions(standardMailbox().mailbox))).toEqual(Object.keys(supported).sort());
  });
});

describe("move and createFolder are adapter-only (AC-MAIL-6)", () => {
  it("neither is a registered tool, a policy action of a tool, or on any workflow's allow-list in the default composition", () => {
    const r = registered(build());
    expect([...r.tools, ...r.policyActions, ...r.workflowActions].filter((n) => MOVE_OR_FOLDER.test(n))).toEqual([]);
  });

  it("the default policy denies them interactively and for any workflow that did not list them", () => {
    const c = build();
    for (const action of ["mail_move", "mail_create_folder"]) {
      expect(c.policy.decide({ action, context: { kind: "interactive" } })).toBe("deny");
      expect(c.policy.decide({ action, context: { kind: "background", workflowId: "any" } })).toBe("deny");
    }
  });

  it("through the composition's guarded actions they are denied by policy and the mailbox sees no call", async () => {
    const { mailbox, uids } = standardMailbox();
    const c = compose({ alarms: new FakeAlarms(), indexedDB: new IDBFactory(), mailApi: mailbox, settingsStorage: new MemorySettingsStorage(["acct"]), logger: quietLogger });
    const ref = (await c.context.mail.search({}, "Hello"))[0]!.ref;
    expect(mailbox.numericId(uids.hello)).toBe(ref.lastNumericId);
    const actions = c.guarded.interactive();
    expect(await actions.mail.move(ref, { accountId: "acct", path: "/Archive" })).toMatchObject({ status: "denied", reason: "policy" });
    expect(await actions.mail.createFolder({ accountId: "acct", path: "/Archive" }, "x")).toMatchObject({ status: "denied", reason: "policy" });
    expect(mailbox.effectCount).toBe(0);
  });

  it("the enumeration is sensitive: registering a move tool is reported", () => {
    const c = build();
    c.modules.register({ id: "mover", tools: [{ name: "mail_move", description: "x", inputSchema: { type: "object", properties: {}, additionalProperties: false }, handler: async () => ({ text: "" }) }] });
    const r = registered(c);
    expect([...r.tools, ...r.policyActions].filter((n) => MOVE_OR_FOLDER.test(n))).toEqual(["mail_move", "mail_move"]);
  });
});
