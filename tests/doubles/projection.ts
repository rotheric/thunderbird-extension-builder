// Harness for the projection and prompt-filter tests: the REAL mail adapters, resolver, GuardedActions and
// ProjectionService over the fixture mailbox, an in-memory RecordStore and a scripted user.
import { createIdentityResolver, createMailAccess, createMailActions, createMailOpener, createMailSelection } from "../../src/adapters/thunderbird";
import { DefaultExecutionPolicy, ProjectionServiceImpl, TAG_PERMISSIONS, createGuardedActions, type GuardedActions, type GuardedActionsHost } from "../../src/application";
import type { Logger, MailRef, PermissionGate, RecordStore } from "../../src/domain";
import { FakeMailbox } from "./mailbox";
import { FakeClock, RecordingMcpClient, ScriptedConfirmation } from "./ports";
import { createInMemoryRecordStore, type RecordBacking } from "./record-store";

/** `browser.permissions` double: records every request; `allow` decides; granted permissions are remembered. */
export class FakePermissions implements PermissionGate {
  readonly requests: string[][] = [];
  readonly granted = new Set<string>();
  constructor(public allow = true) {}
  async has(permissions: string[]) {
    return permissions.every((p) => this.granted.has(p));
  }
  request(permissions: string[]): Promise<boolean> {
    this.requests.push([...permissions]);
    if (this.allow) for (const p of permissions) this.granted.add(p);
    return Promise.resolve(this.allow);
  }
  grantAll() {
    for (const p of TAG_PERMISSIONS) this.granted.add(p);
    return this;
  }
}

export interface CapturedLogs {
  logger: Logger;
  lines: string[];
}

/** A logger that keeps every call as one JSON line, for "never logs mail text" assertions. */
export function capturingLogger(): CapturedLogs {
  const lines: string[] = [];
  const at = (level: string) => (message: string, fields?: Record<string, unknown>) => {
    lines.push(JSON.stringify({ level, message, fields }, (_k, v) => (v instanceof Error ? { name: v.name, message: v.message } : v)));
  };
  return { logger: { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") }, lines };
}

/** A fixture mailbox with `count` messages in /Inbox; message i has subject `Subject i` and body `BODY-SENTINEL-i keyword-i`. */
export function messageBox(count: number, options: { tags?: (i: number) => string[]; read?: (i: number) => boolean } = {}): { mailbox: FakeMailbox; uids: number[] } {
  const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
  const uids: number[] = [];
  for (let i = 0; i < count; i++) {
    uids.push(
      mailbox.add("acct", "/Inbox", {
        headerMessageId: `m${i}@example.test`,
        date: Date.UTC(2026, 11, 1) + i * 3_600_000,
        author: "Alice <alice@example.test>",
        subject: `Subject ${i}`,
        size: 100 + i,
        text: `BODY-SENTINEL-${i} keyword-${i}`,
        read: options.read?.(i) ?? false,
        tags: options.tags?.(i) ?? [],
      }),
    );
  }
  return { mailbox, uids };
}

export interface HarnessOptions {
  mailbox: FakeMailbox;
  confirmation?: ScriptedConfirmation;
  permissions?: FakePermissions;
  backing?: RecordBacking;
  logger?: Logger;
  /** Acknowledge the IMAP tag-sync notice up front (most tests are not about it). */
  acknowledged?: boolean;
}

export function projectionHarness(options: HarnessOptions) {
  const { mailbox } = options;
  const clock = new FakeClock();
  const backing: RecordBacking = options.backing ?? new Map();
  const records: RecordStore = createInMemoryRecordStore(backing);
  const permissions = options.permissions ?? new FakePermissions(true).grantAll();
  const confirmation = options.confirmation ?? new ScriptedConfirmation(true);
  const resolver = createIdentityResolver(mailbox);
  const mail = createMailAccess(mailbox, { resolver, clock });
  const policy = new DefaultExecutionPolicy();
  const mcp = new RecordingMcpClient();
  const guarded: GuardedActionsHost = createGuardedActions({ policy, confirmation, mail: createMailActions(mailbox), opener: createMailOpener(mailbox), resolver, mcp, ...(options.logger ? { logger: options.logger } : {}) });
  /** A service over the shared records and mailbox: a second one models a restarted background page. */
  const service = () => new ProjectionServiceImpl({ records, resolver, permissions, clock, ...(options.logger ? { logger: options.logger } : {}) });
  const first = service();
  // The notice acknowledgement is written straight into the backing storage, so it is there before the first await.
  if (options.acknowledged !== false) backing.set("projection", new Map([["tag-sync-ack", JSON.stringify({ acknowledgedAt: 0 })]]));
  return { mailbox, clock, backing, records, permissions, confirmation, resolver, mail, selection: createMailSelection(mailbox), policy, guarded, actions: guarded.interactive(), mcp, service, projection: first };
}

export type Harness = ReturnType<typeof projectionHarness>;

/** Refs as the adapter issues them for the given uids (in that order). */
export async function refsFor(h: Harness, uids: number[]): Promise<MailRef[]> {
  const all = await h.mail.search({});
  const byId = new Map(all.map((s) => [h.mailbox.uidOfNumeric(s.ref.lastNumericId), s.ref] as const));
  return uids.map((u) => byId.get(u)!);
}

export interface CallLog {
  calls: string[];
  actions: GuardedActions;
}

/** Wraps `actions` so every call (any method of `mail`, `mcp`, and `decide`) is recorded: the "zero GuardedActions calls" meter (AC-FILT-2). */
export function recordingActions(actions: GuardedActions): CallLog {
  const calls: string[] = [];
  // A plain copy, not a Proxy: `actions.mail` is frozen, and a Proxy `get` trap may not return a different value for a frozen property.
  const wrap = <T extends object>(prefix: string, target: T): T =>
    Object.fromEntries(
      Object.entries(target).map(([name, v]) => [
        name,
        typeof v !== "function"
          ? v
          : (...args: unknown[]) => {
              calls.push(`${prefix}${name}`);
              return (v as (...a: unknown[]) => unknown).apply(target, args);
            },
      ]),
    ) as T;
  const proxy = { context: actions.context, mail: wrap("mail.", actions.mail), mcp: wrap("mcp.", actions.mcp), decide: (a: string) => (calls.push("decide"), actions.decide(a)), isLive: () => actions.isLive(), onRevoked: (l: () => void) => actions.onRevoked(l) } as GuardedActions;
  return { calls, actions: proxy };
}
