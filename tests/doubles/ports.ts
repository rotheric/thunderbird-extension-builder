import { AlarmScheduler, createGuardedActions, type DefaultExecutionPolicy } from "../../src/application";
import type { AlarmInfo, AlarmsPort, Clock, ConfirmationRequest, MailActions, MailFolderRef, MailIdentityResolver, MailOpener, MailRef, McpClient, McpServerBinding, McpToolResult, UserConfirmation } from "../../src/domain";

export const ref = (n: number, folderPath = "/Inbox"): MailRef => ({ accountId: "acct", folderPath, messageId: `m${n}@example.test`, fingerprint: `fp${n}`, lastNumericId: n });
export const refs = (count: number): MailRef[] => Array.from({ length: count }, (_, i) => ref(i + 1));

/** Records every call; the raw `MailActions` double the policy tests assert zero calls on. */
export class RecordingMailActions implements MailActions {
  readonly calls: Array<{ method: string; args: unknown[] }> = [];
  async addTag(r: MailRef[], tagKey: string) { this.calls.push({ method: "addTag", args: [r, tagKey] }); }
  async removeTag(r: MailRef[], tagKey: string) { this.calls.push({ method: "removeTag", args: [r, tagKey] }); }
  async move(r: MailRef, folder: MailFolderRef) { this.calls.push({ method: "move", args: [r, folder] }); }
  async createFolder(parent: MailFolderRef, name: string) { this.calls.push({ method: "createFolder", args: [parent, name] }); return { accountId: parent.accountId, path: `${parent.path}/${name}` }; }
}

/** Records every open call. */
export class RecordingMailOpener implements MailOpener {
  readonly calls: MailRef[] = [];
  readonly tagFolders: string[] = [];
  async open(r: MailRef) { this.calls.push(r); }
  async showTagFolder(tagKey: string) { this.tagFolders.push(tagKey); }
}

/** A resolver for tests that are not about identity: every ref resolves to itself. */
export const passThroughResolver: MailIdentityResolver = { resolve: async (r) => ({ status: "resolved", ref: r }) };

/** The two guarded-actions dependencies a test that is not about identity or opening supplies. */
export const rawExtras = () => ({ resolver: passThroughResolver, opener: new RecordingMailOpener() });

export class RecordingMcpClient implements McpClient {
  readonly calls: Array<{ server: string; tool: string; args: Record<string, unknown> }> = [];
  async listTools() { return []; }
  async bind(server: string): Promise<McpServerBinding> { return { generation: 0, signature: server, origin: `https://${server}.example.test` }; }
  async callTool(request: { server: string; tool: string; args: Record<string, unknown> }): Promise<McpToolResult> {
    this.calls.push({ server: request.server, tool: request.tool, args: request.args });
    return { text: "ok" };
  }
}

/** Scripted user: answers each confirmation from `answers` (default: approve) and records the requests. */
export class ScriptedConfirmation implements UserConfirmation {
  readonly requests: ConfirmationRequest[] = [];
  constructor(private answer: boolean | (() => Promise<boolean>) = true) {}
  async confirm(request: ConfirmationRequest) {
    this.requests.push(request);
    return typeof this.answer === "function" ? this.answer() : this.answer;
  }
}

export class FakeClock implements Clock {
  constructor(public time = 1_000_000) {}
  now() { return this.time; }
  advanceMinutes(m: number) { this.time += m * 60_000; }
}

/** `browser.alarms` double: alarms persist in `store` across "background instances"; `fire` delivers to the listeners of every instance built over it. */
export class FakeAlarms implements AlarmsPort {
  readonly created: Array<{ name: string; periodInMinutes: number }> = [];
  readonly listeners: Array<(name: string) => void> = [];
  constructor(readonly store: Map<string, AlarmInfo> = new Map(), private clock: Clock = { now: () => 0 }) {}
  async get(name: string) { return this.store.get(name); }
  async create(name: string, info: { periodInMinutes: number }) {
    this.created.push({ name, periodInMinutes: info.periodInMinutes });
    this.store.set(name, { name, periodInMinutes: info.periodInMinutes, scheduledTime: this.clock.now() + info.periodInMinutes * 60_000 });
  }
  async clear(name: string) { return this.store.delete(name); }
  onAlarm(listener: (name: string) => void) { this.listeners.push(listener); }
  /** A new background instance: same stored alarms, no listeners. */
  restart() { return new FakeAlarms(this.store, this.clock); }
  /** The alarm goes off: its next `scheduledTime` moves forward. The event is not delivered yet (see `deliver`). */
  advance(name: string) {
    const a = this.store.get(name);
    if (a?.periodInMinutes) this.store.set(name, { ...a, scheduledTime: this.clock.now() + a.periodInMinutes * 60_000 });
  }
  /** The `onAlarm` event reaches this instance's listeners. */
  deliver(name: string) {
    for (const l of this.listeners) l(name);
  }
  fire(name: string) {
    this.advance(name);
    this.deliver(name);
  }
}

/** The privileged pieces a `ModuleHost` is built over: a guarded-actions host over recording raw ports, and a scheduler over a fake alarms port. */
export function hostDeps(policy: DefaultExecutionPolicy, confirmation: ScriptedConfirmation = new ScriptedConfirmation(true)) {
  const clock = new FakeClock();
  const alarms = new FakeAlarms(new Map(), clock);
  const mail = new RecordingMailActions();
  const mcp = new RecordingMcpClient();
  const scheduler = new AlarmScheduler({ alarms, clock });
  const guarded = createGuardedActions({ ...rawExtras(), policy, confirmation, mail, mcp });
  return { guarded, scheduler, clock, alarms, mail, mcp, confirmation };
}
