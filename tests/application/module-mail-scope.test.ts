// AC-HARD-2, mail: the host enforces the scope the user approved for mail that module background code reads. A call made under live interactive
// authority the host minted (a page request, a view, a chat turn's tool call) reads as before; every other call (a workflow run, a job batch, a
// new-mail handler, a lifecycle hook, an insight, a workflow scope's own actions) reads only inside the folders of its module's active grants, judged
// before the read and again after its last await. The first part drives `scopedModuleMail` over the shipping mail adapter; the second goes through
// the background composition, one entry point at a time.
import { describe, expect, it } from "vitest";
import { createIdentityResolver, createMailAccess } from "../../src/adapters/thunderbird";
import { DefaultExecutionPolicy, MailScopeError, TAG_PERMISSIONS, modelSignature, scopedModuleMail, type GrantOutcome, type GrantSpec, type GuardedActions, type ModuleContext, type ModuleRegistration } from "../../src/application";
import { MailUnresolvedError, untilAborted, type MailFolderRef, type MailMessage, type MailRef, type UiHost } from "../../src/domain";
import { standardMailbox, issueRefs } from "../doubles/mailbox";
import { FakeClock, hostDeps } from "../doubles/ports";
import { folder, refsOf, settle, world } from "./onboarding-rig";

const ARCHIVE: MailFolderRef = { accountId: "acct", path: "/Archive" };
const INBOX: MailFolderRef = { accountId: "acct", path: "/Inbox" };

async function unit(granted: MailFolderRef[] = [ARCHIVE]) {
  const { mailbox, uids } = standardMailbox();
  const resolver = createIdentityResolver(mailbox);
  const base = createMailAccess(mailbox, { resolver, clock: new FakeClock() });
  const host = hostDeps(new DefaultExecutionPolicy()).guarded;
  // `approvals`: the identities of the grants the folders come from (`WorkflowGrants.mailScope`); a replacement mints new ones.
  const state = { folders: [...granted], approvals: ["a1"], live: true, scopes: 0, resolves: 0, onRead: undefined as (() => void) | undefined, onCall: undefined as (() => void) | undefined, held: undefined as Promise<void> | undefined, atResolve: undefined as (() => void) | undefined };
  // Every read of the base port may run `onCall` as it starts and `onRead` while it is in flight (a grant switched off, a message moved, during the read).
  const during = <T>(read: () => Promise<T>) => async (): Promise<T> => {
    state.onCall?.();
    const value = await read();
    state.onRead?.();
    return value;
  };
  const watched = {
    listFolders: () => during(() => base.listFolders())(),
    search: (...a: Parameters<typeof base.search>) => during(() => base.search(...a))(),
    read: (...a: Parameters<typeof base.read>) => during(() => base.read(...a))(),
    listAttachments: (...a: Parameters<typeof base.listAttachments>) => during(() => base.listAttachments(...a))(),
    getAttachment: (...a: Parameters<typeof base.getAttachment>) => during(() => base.getAttachment(...a))(),
  };
  // Every content fetch the mail API serves (a body, an attachment list, an attachment's bytes), by the folder the message is in as it is served.
  const fetched: Array<{ call: string; path: string | undefined }> = [];
  const api = mailbox.messages;
  for (const call of ["getFull", "listAttachments", "getAttachmentFile"] as const) {
    const real = api[call].bind(api) as (id: number, ...rest: unknown[]) => Promise<unknown>;
    (api as unknown as Record<string, unknown>)[call] = async (id: number, ...rest: unknown[]) => {
      fetched.push({ call, path: (await api.get(id)).folder?.path });
      return real(id, ...rest);
    };
  }
  const mail = scopedModuleMail({
    mail: watched,
    // Counted apart from the adapter's own resolver: `resolves` is every lookup the scoped port itself makes (each enumerates message headers).
    // `held`: every lookup waits for it first, as a lookup stalled at the mail API does; like the resolver, a fired `signal` stops it.
    resolver: {
      resolve: async (...a: Parameters<typeof resolver.resolve>) => {
        state.resolves++;
        if (state.held !== undefined) {
          state.atResolve?.();
          await untilAborted(state.held, a[1]?.signal);
        }
        return resolver.resolve(...a);
      },
    },
    interactive: (actions) => host.owns(actions, "interactive") && actions.isLive(),
    scope: async () => {
      state.scopes++;
      const folders = [...state.folders];
      return { folders, approvals: [...state.approvals], live: () => state.live };
    },
  });
  const refs = await issueRefs(mailbox);
  return { mail, mailbox, uids, host, state, fetched, hello: refs.get(uids.hello)!, report: refs.get(uids.report)!, old: refs.get(uids.old)! };
}

const refused = (promise: Promise<unknown>) => expect(promise).rejects.toBeInstanceOf(MailScopeError);

describe("scopedModuleMail: background reads stay inside the granted folders", () => {
  it("listFolders lists only the granted folders; with no grant, none", async () => {
    const u = await unit();
    expect((await u.mail.listFolders()).map((f) => f.path)).toEqual(["/Archive"]);
    u.state.folders = [];
    expect(await u.mail.listFolders()).toEqual([]);
  });

  it("read: a message in a granted folder is read; one outside is refused before anything is read", async () => {
    const u = await unit();
    expect((await u.mail.read(u.old))?.subject).toBe("Old");
    let reads = 0;
    u.state.onRead = () => void reads++;
    await refused(u.mail.read(u.hello));
    expect(reads).toBe(0);
  });

  it("search: a refs scope and an exact folders scope inside the grant are answered; every wider scope is refused", async () => {
    const u = await unit();
    expect((await u.mail.search({ refs: [u.old] })).map((s) => s.subject)).toEqual(["Old"]);
    expect((await u.mail.search({ folders: [ARCHIVE], unreadOnly: false })).map((s) => s.subject)).toEqual(["Old"]);
    for (const scope of [{}, { unreadOnly: true }, { lastDays: 3 }, { accountIds: ["acct"] }, { folderPaths: ["/Archive"] }, { folders: [ARCHIVE, INBOX] }, { refs: [u.old, u.hello] }, { refs: [u.old], accountIds: ["acct"] }]) {
      await refused(u.mail.search(scope));
    }
  });

  it("attachments: listed and fetched only for a message whose current folder is granted", async () => {
    const u = await unit([INBOX]);
    expect((await u.mail.listAttachments(u.report)).map((a) => a.name)).toEqual(["report.pdf"]);
    expect((await u.mail.getAttachment(u.report, "1.3"))?.info.name).toBe("report.pdf");
    u.state.folders = [ARCHIVE];
    await refused(u.mail.listAttachments(u.report));
    await refused(u.mail.getAttachment(u.report, "1.3"));
    // The ref names the granted folder, but the message is somewhere else now: its resolved location decides.
    u.mailbox.moveUid(u.uids.report, "acct", "/Archive");
    u.state.folders = [INBOX];
    await refused(u.mail.listAttachments(u.report));
    await refused(u.mail.getAttachment(u.report, "1.3"));
  });

  it("attachments: with no grant, or for a ref outside the grant, refused before the message is looked up", async () => {
    const reads = [(u: Awaited<ReturnType<typeof unit>>) => u.mail.listAttachments(u.report), (u: Awaited<ReturnType<typeof unit>>) => u.mail.getAttachment(u.report, "1.3")];
    for (const granted of [[], [ARCHIVE]]) {
      for (const read of reads) {
        const u = await unit(granted);
        let calls = 0;
        u.state.onCall = () => void calls++;
        await refused(read(u));
        expect({ resolves: u.state.resolves, calls }).toEqual({ resolves: 0, calls: 0 });
      }
    }
    // A ref whose message moved into the grant is still a ref outside it (as for `read`): refused, nothing looked up.
    for (const read of reads) {
      const u = await unit([ARCHIVE]);
      u.mailbox.moveUid(u.uids.report, "acct", "/Archive");
      await refused(read(u));
      expect(u.state.resolves).toBe(0);
    }
  });

  it("attachments: a message moved out of the grant as the read starts (the adapter follows it) or while it is in flight is refused", async () => {
    for (const moved of ["onCall", "onRead"] as const) {
      for (const read of [(u: Awaited<ReturnType<typeof unit>>) => u.mail.listAttachments(u.report), (u: Awaited<ReturnType<typeof unit>>) => u.mail.getAttachment(u.report, "1.3")]) {
        const u = await unit([INBOX]);
        u.state[moved] = () => u.mailbox.moveUid(u.uids.report, "acct", "/Archive");
        await refused(read(u));
      }
    }
  });

  // The scoped read resolves the ref first and judges where the message is now: a message that moved out of the grant after its ref was issued is
  // refused before any content is fetched, and the adapter reads only at that judged location (it does not follow a further move).
  const contentReads = [
    ["read", (u: Awaited<ReturnType<typeof unit>>) => u.mail.read(u.report)],
    ["read (throwUnresolved)", (u: Awaited<ReturnType<typeof unit>>) => u.mail.read(u.report, { throwUnresolved: true })],
    ["listAttachments", (u: Awaited<ReturnType<typeof unit>>) => u.mail.listAttachments(u.report)],
    ["getAttachment", (u: Awaited<ReturnType<typeof unit>>) => u.mail.getAttachment(u.report, "1.3")],
  ] as const;

  it.each(contentReads)("%s: a message moved from a granted folder to an ungranted one is refused, and no content is fetched", async (_name, read) => {
    const u = await unit([INBOX]);
    u.mailbox.moveUid(u.uids.report, "acct", "/Archive");
    await refused(read(u));
    expect(u.fetched).toEqual([]);
  });

  it.each(contentReads)("%s: a message moved out between the scope check and the read is refused, and no content is fetched", async (_name, read) => {
    const u = await unit([INBOX]);
    u.state.onCall = () => u.mailbox.moveUid(u.uids.report, "acct", "/Archive");
    await refused(read(u));
    expect(u.fetched.filter((f) => f.path !== "/Inbox")).toEqual([]);
  });

  it.each(contentReads)("%s: in scope, the content is fetched in the granted folder and handed over", async (_name, read) => {
    const u = await unit([INBOX]);
    expect(await read(u)).toBeTruthy();
    expect(u.fetched.length).toBeGreaterThan(0);
    expect(u.fetched.every((f) => f.path === "/Inbox")).toBe(true);
  });

  it.each(contentReads)("%s: a message moved out of the grant while its content is being fetched is refused, not handed over", async (_name, read) => {
    const u = await unit([INBOX]);
    u.state.onRead = () => u.mailbox.moveUid(u.uids.report, "acct", "/Archive");
    await refused(read(u));
  });

  it("read: a caller that pins the read (followMoves: false) is answered at its own ref, never at a granted folder the message moved to", async () => {
    const u = await unit([INBOX, ARCHIVE]);
    u.mailbox.moveUid(u.uids.report, "acct", "/Archive");
    expect(await u.mail.read(u.report, { followMoves: false })).toBeNull();
    await expect(u.mail.read(u.report, { followMoves: false, throwUnresolved: true })).rejects.toBeInstanceOf(MailUnresolvedError);
    expect(u.fetched).toEqual([]);
    // Unpinned, the same read follows the move inside the grant.
    expect((await u.mail.read(u.report))?.subject).toBe("Report");
  });

  it.each([
    ["listAttachments", (u: Awaited<ReturnType<typeof unit>>) => u.mail.listAttachments(u.report, { followMoves: false })],
    ["getAttachment", (u: Awaited<ReturnType<typeof unit>>) => u.mail.getAttachment(u.report, "1.3", { followMoves: false })],
  ] as const)("%s: a caller-pinned read (followMoves: false) of a message moved to another granted folder is MailUnresolvedError, and nothing is fetched", async (_name, read) => {
    const u = await unit([INBOX, ARCHIVE]);
    u.mailbox.moveUid(u.uids.report, "acct", "/Archive");
    await expect(read(u)).rejects.toBeInstanceOf(MailUnresolvedError);
    expect(u.fetched).toEqual([]);
  });

  // A batch cancelled while the scoped read is looking its message up (before the read, after a read that found it, after one that found nothing)
  // rejects with the cancellation at once: it does not wait for the lookup.
  it.each([
    ["before the read", (_u: Awaited<ReturnType<typeof unit>>, hold: () => void): void => hold()],
    ["after a read that found the message", (u: Awaited<ReturnType<typeof unit>>, hold: () => void): void => void (u.state.onRead = hold)],
    ["after a read that found nothing", (u: Awaited<ReturnType<typeof unit>>, hold: () => void): void => void ((u.state.onCall = (): void => u.mailbox.delete(u.uids.report)), (u.state.onRead = hold))],
  ] as const)("read: a batch cancelled during a held lookup %s rejects without waiting for it", async (_name, arrange) => {
    const u = await unit([INBOX]);
    const controller = new AbortController();
    const reason = new Error("batch cancelled");
    arrange(u, () => {
      u.state.held = new Promise<void>(() => undefined);
      u.state.atResolve = () => queueMicrotask(() => controller.abort(reason));
    });
    const outcome = u.mail.read(u.report, { signal: controller.signal }).then(() => "answered", (e: unknown) => (e === reason ? "cancelled" : e));
    expect(await Promise.race([outcome, new Promise((r) => setTimeout(() => r("waiting"), 200))])).toBe("cancelled");
  });

  it("read: a message deleted before the read still reads as null (or MailUnresolvedError with throwUnresolved), not as a scope refusal", async () => {
    const u = await unit([INBOX]);
    u.state.onCall = () => u.mailbox.delete(u.uids.report);
    expect(await u.mail.read(u.report)).toBeNull();
    const v = await unit([INBOX]);
    v.state.onCall = () => v.mailbox.delete(v.uids.report);
    await expect(v.mail.read(v.report, { throwUnresolved: true })).rejects.toBeInstanceOf(MailUnresolvedError);
    expect([...u.fetched, ...v.fetched]).toEqual([]);
  });

  it("interactive reads still follow a moved message into any folder", async () => {
    const u = await unit([]);
    const actions = u.host.interactiveScope().actions;
    u.mailbox.moveUid(u.uids.report, "acct", "/Archive");
    expect((await u.mail.read(u.report, { actions }))?.subject).toBe("Report");
    expect(await u.mail.listAttachments(u.report, { actions })).toHaveLength(1);
    expect((await u.mail.getAttachment(u.report, "1.3", { actions }))?.info.name).toBe("report.pdf");
  });

  it("a message moved out of the grant is not handed over: read is refused, search drops it", async () => {
    const u = await unit();
    u.mailbox.moveUid(u.uids.old, "acct", "/Inbox");
    await refused(u.mail.read(u.old));
    expect(await u.mail.search({ refs: [u.old] })).toEqual([]);
  });

  it("a grant switched off between two reads: the first is answered, the second refused", async () => {
    const u = await unit();
    expect((await u.mail.read(u.old))?.subject).toBe("Old");
    u.state.folders = [];
    await refused(u.mail.read(u.old));
  });

  it("a grant switched off while a read is in flight: nothing read is handed over (checked again after the read)", async () => {
    for (const read of [(u: Awaited<ReturnType<typeof unit>>) => u.mail.read(u.old), (u: Awaited<ReturnType<typeof unit>>) => u.mail.listAttachments(u.old), (u: Awaited<ReturnType<typeof unit>>) => u.mail.getAttachment(u.old, "1.3")]) {
      const u = await unit();
      u.state.onRead = () => void (u.state.folders = []);
      await refused(read(u));
    }
    // A listing is cut to what the scope covers after the read: nothing.
    const u = await unit();
    u.state.onRead = () => void (u.state.folders = []);
    expect(await u.mail.search({ refs: [u.old] })).toEqual([]);
    expect(await u.mail.listFolders()).toEqual([]);
  });

  it("a scope that is no longer live after the read (a revoke, a supersession, Clear all) hands nothing over", async () => {
    const u = await unit();
    u.state.onRead = () => void (u.state.live = false);
    await refused(u.mail.read(u.old));
    await refused(u.mail.search({ refs: [u.old] }));
    await refused(u.mail.listFolders());
  });

  it("a grant replaced while a read is in flight (other approvals, even for the same folders): nothing read is handed over", async () => {
    for (const read of [(u: Awaited<ReturnType<typeof unit>>) => u.mail.read(u.old), (u: Awaited<ReturnType<typeof unit>>) => u.mail.search({ refs: [u.old] }), (u: Awaited<ReturnType<typeof unit>>) => u.mail.listFolders(), (u: Awaited<ReturnType<typeof unit>>) => u.mail.listAttachments(u.old), (u: Awaited<ReturnType<typeof unit>>) => u.mail.getAttachment(u.old, "1.3")]) {
      const u = await unit();
      u.state.onRead = () => void (u.state.approvals = ["a2"]);
      await refused(read(u));
    }
    // The same approvals before and after (in another order, say): handed over.
    const u = await unit();
    u.state.approvals = ["a1", "b1"];
    u.state.onRead = () => void (u.state.approvals = ["b1", "a1"]);
    expect((await u.mail.read(u.old))?.subject).toBe("Old");
  });

  it("live interactive authority (and a tool call's delegated child of it) reads every folder, as before", async () => {
    const u = await unit([]);
    const scope = u.host.interactiveScope();
    const child = u.host.delegate(scope.actions);
    expect((await u.mail.read(u.hello, { actions: scope.actions }))?.subject).toBe("Hello");
    expect((await u.mail.search({}, undefined, undefined, { actions: child.actions })).map((s) => s.subject).sort()).toEqual(["Hello", "Old", "Report"]);
    expect((await u.mail.listFolders({ actions: scope.actions })).map((f) => f.path)).toEqual(["/Inbox", "/Archive"]);
    expect(await u.mail.listAttachments(u.report, { actions: child.actions })).toHaveLength(1);
    expect(u.state.scopes).toBe(0);
  });

  it("a revoked interactive scope, a workflow scope and actions this host did not mint are background reads: scoped", async () => {
    const u = await unit();
    const revoked = u.host.interactiveScope();
    revoked.revoke();
    const foreign = { ...u.host.interactiveScope().actions } as GuardedActions;
    for (const actions of [revoked.actions, u.host.workflowScope("wf").actions, foreign]) {
      await refused(u.mail.read(u.hello, { actions }));
      expect((await u.mail.read(u.old, { actions }))?.subject).toBe("Old");
    }
  });

  it("an interactive scope revoked while its read is in flight hands over only what the grant covers", async () => {
    const u = await unit();
    const scope = u.host.interactiveScope();
    u.state.onRead = () => scope.revoke();
    await refused(u.mail.read(u.hello, { actions: scope.actions }));
  });

  it("the refusal carries no mail data", async () => {
    const u = await unit();
    const error = await u.mail.read(u.hello).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MailScopeError);
    expect((error as Error).name).toBe("MailScopeError");
    expect(JSON.stringify({ message: (error as Error).message })).not.toMatch(/Hello|Inbox|hello@example/);
  });
});

// --- Through the background composition: every entry point a module has in the background.

const TAG = "tbas_scoped";
const WF = "scoped";
type Attempt = "read" | "null" | string;

class InlineHost implements UiHost {
  displayed = new Map<number, MailRef[]>();
  async ensureSpace() {}
  async setMenus() {}
  clickOf() { return undefined; }
  async clickedMessages() { return []; }
  async displayedIn(tabId: number) { return this.displayed.get(tabId) ?? []; }
  async registerDisplayScript() {}
  async openPage() {}
}

async function composed() {
  const w = world();
  w.configure(w.defaultGenerative);
  for (const p of TAG_PERMISSIONS) w.mailPermissions.granted.add(p);
  w.origins.granted.add("https://gen.example.test/*");
  const uiHost = new InlineHost();
  const seen: Record<string, Attempt[]> = {};
  const attempt = async (where: string, read: () => Promise<MailMessage | null>) => {
    const outcome = await read().then((m) => (m === null ? "null" : "read"), (e: unknown) => (e instanceof Error ? e.name : "error"));
    (seen[where] ??= []).push(outcome);
  };
  let ctx!: ModuleContext;
  const target = { ref: undefined as MailRef | undefined };
  const factory = (context: ModuleContext): ModuleRegistration => {
    ctx = context;
    return {
      id: WF,
      workflows: [{ id: WF, allowedActions: ["mail_tag"], run: async () => attempt("workflow", () => ctx.mail.read(target.ref!)) }],
      jobs: [{ workflowId: WF, handler: { runBatch: async () => (await attempt("job", () => ctx.mail.read(target.ref!)), { checkpoint: 1, counts: { total: 1, processed: 1, embedded: 0, reused: 0, skipped: 0 }, done: true }) } }],
      newMail: [{ monitorAllFolders: async () => true, arrive: () => undefined, eligible: async () => true, handle: async (event) => attempt("new_mail", () => ctx.mail.read(event.refs[0]!)) }],
      lifecycle: { tagKeys: [TAG], modelChanged: async () => attempt("lifecycle", () => ctx.mail.read(target.ref!)) },
      // The inline panel's lookup: through the module's mail it is background (refused outside the grant); the host-bound read of the displayed ref is not.
      insights: { cached: async (_ref, options) => (await attempt("insight", () => ctx.mail.read(target.ref!)), await attempt("insight_host", () => options.read({ countCopies: false })), undefined) },
      requests: {
        handle: async (r, context) => {
          if (r.type === "grant") return JSON.parse(JSON.stringify(await context.grants.grant(WF, r.spec as unknown as GrantSpec, { expectedRevision: 0 })));
          await attempt("request", () => ctx.mail.read(target.ref!, { actions: context.actions }));
          return null;
        },
      },
    };
  };
  const c = w.startBackground({ uiHost, modules: [factory] });
  const spec: GrantSpec = { folders: [folder("acct", "/Archive")], destination: modelSignature(w.defaultGenerative), tagKey: TAG };
  const granted = (await c.handleModuleMessage({ type: `tbas.module.${WF}.grant`, id: "g", spec: JSON.parse(JSON.stringify(spec)) }, true)) as GrantOutcome;
  if (!granted.ok) throw new Error(`no grant: ${granted.error}`);
  const [inbox, archive] = [(await refsOf(w, [w.uids.inbox[0]!]))[0]!, (await refsOf(w, [w.uids.archive[0]!]))[0]!];
  const entries: Record<string, () => Promise<unknown>> = {
    workflow: () => ctx.workflows.run(WF),
    job: async () => (await ctx.background.submitJob(WF, { id: `j${Math.random()}`, params: {} }), await settle(c)),
    new_mail: async () => (w.newMail.emit({ folder: { accountId: target.ref!.accountId, path: target.ref!.folderPath }, refs: [target.ref!] }), await settle(c), await new Promise((r) => setTimeout(r, 20))),
    lifecycle: () => Promise.all(c.modules.lifecycleHooks().map((h) => h.modelChanged?.({ signal: new AbortController().signal }))),
    insight: async () => (uiHost.displayed.set(1, [target.ref!]), await c.ui.handleInlineMessage(1)),
    request: () => c.handleModuleMessage({ type: `tbas.module.${WF}.read`, id: `r${Math.random()}` }, true),
  };
  return { c, seen, target, inbox, archive, entries };
}

describe("every background entry point of a module reads only inside its granted folders (composition)", () => {
  it.each(["workflow", "job", "new_mail", "lifecycle", "insight"])("%s: a message outside the grant is refused, one inside is read", async (entry) => {
    const t = await composed();
    t.target.ref = t.inbox;
    await t.entries[entry]!();
    t.target.ref = t.archive;
    await t.entries[entry]!();
    expect(t.seen[entry]).toEqual(["MailScopeError", "read"]);
  });

  it("a user-started page request reads outside the grant under its own interactive actions, and the inline panel's host-bound read reads the displayed message", async () => {
    const t = await composed();
    t.target.ref = t.inbox;
    await t.entries.request!();
    await t.entries.insight!();
    expect(t.seen.request).toEqual(["read"]);
    expect(t.seen.insight_host).toEqual(["read"]);
  });
});

describe("a grant replaced against a background read (composition, the real WorkflowGrants)", () => {
  /** Holds the next mail read at the mail API until `release`; `reached` resolves once it is there. */
  const hold = (t: Awaited<ReturnType<typeof composed>>) => {
    const host = t.c.context.mail;
    const read = host.read.bind(host);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const atRead = new Promise<void>((r) => (reached = r));
    host.read = async (...a) => (reached(), await held, read(...a));
    return { atRead, release };
  };
  const spec = (path: string): GrantSpec => ({ folders: [folder("acct", path)], destination: modelSignature(world().defaultGenerative), tagKey: TAG });

  it.each([["the same folder", "/Archive"], ["another folder", "/Inbox"]])("revoked and granted again for %s while the read is at the mail API: nothing read is handed over", async (_name, path) => {
    const t = await composed();
    t.target.ref = t.archive;
    const { atRead, release } = hold(t);
    const running = t.entries.workflow!();
    await atRead;
    const grants = t.c.workflowGrants;
    expect(await grants.revoke(WF, { expectedRevision: (await grants.status(WF)).revision })).toMatchObject({ ok: true });
    const again = await grants.grant(WF, { ...spec(path), destination: (await grants.read(WF))!.destination }, { expectedRevision: (await grants.status(WF)).revision, tagKeys: [TAG] });
    expect(again).toMatchObject({ ok: true });
    release();
    await running;
    expect(t.seen.workflow).toEqual(["MailScopeError"]);
  });

  it("replaced by a new grant without a revoke while the read is at the mail API: nothing read is handed over", async () => {
    const t = await composed();
    t.target.ref = t.archive;
    const { atRead, release } = hold(t);
    const running = t.entries.workflow!();
    await atRead;
    const grants = t.c.workflowGrants;
    const again = await grants.grant(WF, { ...spec("/Archive"), destination: (await grants.read(WF))!.destination }, { expectedRevision: (await grants.status(WF)).revision, tagKeys: [TAG] });
    expect(again).toMatchObject({ ok: true });
    release();
    await running;
    expect(t.seen.workflow).toEqual(["MailScopeError"]);
  });

  it("an unchanged grant hands the read over; a revoke alone still refuses", async () => {
    const t = await composed();
    t.target.ref = t.archive;
    const first = hold(t);
    let running = t.entries.workflow!();
    await first.atRead;
    first.release();
    await running;
    const second = hold(t);
    running = t.entries.workflow!();
    await second.atRead;
    const grants = t.c.workflowGrants;
    await grants.revoke(WF, { expectedRevision: (await grants.status(WF)).revision });
    second.release();
    await running;
    expect(t.seen.workflow).toEqual(["read", "MailScopeError"]);
  });
});

describe("Clear all against a background read (AC-CONS-18 column, composition)", () => {
  it("Clear all begun while a background read is at the mail API: nothing read is handed over", async () => {
    const t = await composed();
    t.target.ref = t.archive;
    const host = t.c.context.mail;
    const read = host.read.bind(host);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const atRead = new Promise<void>((r) => (reached = r));
    host.read = async (...a) => (reached(), await held, read(...a));
    const running = t.entries.workflow!();
    await atRead;
    const clearing = t.c.cleaner.run();
    release();
    await running.catch(() => undefined);
    expect(await clearing).toMatchObject({ status: "cleared" });
    expect(t.seen.workflow).toEqual(["MailScopeError"]);
  });
});
