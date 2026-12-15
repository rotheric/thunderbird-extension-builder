// AC-MAIL-3 (reconcile before every mutation and open, inside GuardedActions) and AC-INV-5 (identity reconciliation
// under arbitrary move / delete / restart sequences), over the real adapters and the fixture mailbox.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createIdentityResolver, createMailActions, createMailOpener } from "../../src/adapters/thunderbird";
import { DefaultExecutionPolicy, createGuardedActions } from "../../src/application";
import type { MailRef } from "../../src/domain";
import { RecordingMailActions, ScriptedConfirmation } from "../doubles/ports";
import { FakeMailbox, issueRefs, standardMailbox } from "../doubles/mailbox";

const policy = (extra: Record<string, "allow" | "confirm" | "deny"> = {}) =>
  new DefaultExecutionPolicy({ interactive: { mail_move: "allow", mail_create_folder: "allow", mail_open: "allow", mail_tag: "allow", mail_untag: "allow", ...extra } });

function wire(mailbox: FakeMailbox, options: { policy?: DefaultExecutionPolicy; confirmation?: ScriptedConfirmation; mail?: RecordingMailActions } = {}) {
  const confirmation = options.confirmation ?? new ScriptedConfirmation(true);
  const host = createGuardedActions({
    policy: options.policy ?? policy(),
    confirmation,
    mail: options.mail ?? createMailActions(mailbox),
    opener: createMailOpener(mailbox),
    resolver: createIdentityResolver(mailbox),
    mcp: { listTools: async () => [], callTool: async () => ({ text: "" }), bind: async (server) => ({ generation: 0, signature: server, origin: "https://mcp.example.test" }) },
  });
  return { host, confirmation };
}

describe("every mutating and every open action reconciles first (AC-MAIL-3)", () => {
  it("resolved: the action runs on the resolved ref (current numeric id), not on the caller's stale one", async () => {
    const { mailbox, uids } = standardMailbox();
    const ref = (await issueRefs(mailbox)).get(uids.hello)!;
    mailbox.moveUid(uids.hello, "acct", "/Archive");
    mailbox.restart(); // the ref's numeric id is stale and now names another message
    const stale = mailbox.uidOfNumeric(ref.lastNumericId);
    expect(stale).not.toBe(uids.hello);
    const { host } = wire(mailbox);
    expect(await host.interactive().mail.move(ref, { accountId: "acct", path: "/Inbox" })).toEqual({ status: "ok", value: undefined });
    expect(mailbox.calls.move.map((c) => mailbox.uidOfNumeric(c.ids[0]!))).toEqual([uids.hello]);
    expect(mailbox.folderOf(uids.hello)!.path).toBe("/Inbox");
    expect((await host.interactive().mail.open(ref)).status).toBe("ok");
    expect(mailbox.calls.open.map((c) => mailbox.uidOfNumeric(c.messageId))).toEqual([uids.hello]);
  });

  for (const method of ["move", "open", "addTag", "removeTag"] as const) {
    const act = (host: ReturnType<typeof wire>["host"], ref: MailRef) => {
      const mail = host.interactive().mail;
      if (method === "move") return mail.move(ref, { accountId: "acct", path: "/Archive" });
      if (method === "open") return mail.open(ref);
      if (method === "addTag") return mail.addTag([ref], "tbas_result");
      return mail.removeTag([ref], "tbas_result");
    };

    it(`${method}: a missing message makes zero calls and returns a user-visible error naming the reason`, async () => {
      const { mailbox, uids } = standardMailbox();
      const ref = (await issueRefs(mailbox)).get(uids.hello)!;
      mailbox.delete(uids.hello);
      const recorder = new RecordingMailActions();
      const { host, confirmation } = wire(mailbox, { mail: recorder, policy: policy({ mail_tag: "confirm" }) });
      const result = await act(host, ref);
      expect(result).toMatchObject({ status: "denied", reason: "missing", stage: "pre_confirm", message: expect.stringMatching(/could not be found/) });
      expect(recorder.calls).toEqual([]);
      expect(mailbox.effectCount).toBe(0);
      expect(confirmation.requests).toEqual([]); // nobody is asked to confirm an action on a message that is gone
    });

    it(`${method}: an ambiguous message makes zero calls and returns a user-visible error naming the reason`, async () => {
      const { mailbox, uids } = standardMailbox();
      mailbox.addFolder("acct", "/Other");
      const ref = (await issueRefs(mailbox)).get(uids.hello)!;
      mailbox.moveUid(uids.hello, "acct", "/Archive");
      mailbox.copy(uids.hello, "acct", "/Other");
      const recorder = new RecordingMailActions();
      const { host } = wire(mailbox, { mail: recorder });
      const result = await act(host, ref);
      expect(result).toMatchObject({ status: "denied", reason: "ambiguous", stage: "pre_confirm", message: expect.stringMatching(/more than one place/) });
      expect(recorder.calls).toEqual([]);
      expect(mailbox.effectCount).toBe(0);
    });
  }

  it("a tag call with several refs acts only when every ref resolves (all or nothing)", async () => {
    const { mailbox, uids } = standardMailbox();
    const refs = await issueRefs(mailbox);
    mailbox.delete(uids.old);
    const recorder = new RecordingMailActions();
    const { host } = wire(mailbox, { mail: recorder });
    const result = await host.interactive().mail.addTag([refs.get(uids.hello)!, refs.get(uids.old)!], "tbas_result");
    expect(result).toMatchObject({ status: "denied", reason: "missing" });
    expect(recorder.calls).toEqual([]);
    expect(await host.interactive().mail.addTag([refs.get(uids.hello)!, refs.get(uids.report)!], "tbas_result")).toMatchObject({ status: "ok" });
    expect(recorder.calls).toHaveLength(1);
    expect((recorder.calls[0]!.args[0] as MailRef[]).map((r) => r.lastNumericId)).toEqual([mailbox.numericId(uids.hello), mailbox.numericId(uids.report)]);
  });

  it("a message that vanishes while the user is deciding is reconciled again after the approval: zero calls", async () => {
    const { mailbox, uids } = standardMailbox();
    const ref = (await issueRefs(mailbox)).get(uids.hello)!;
    const confirmation = new ScriptedConfirmation(async () => {
      mailbox.delete(uids.hello);
      return true;
    });
    const { host } = wire(mailbox, { policy: policy({ mail_move: "confirm" }), confirmation });
    // The user HAD approved: the denial says so (`post_confirm`), so a caller never re-asks for the same user action.
    expect(await host.interactive().mail.move(ref, { accountId: "acct", path: "/Archive" })).toMatchObject({ status: "denied", reason: "missing", stage: "post_confirm" });
    expect(confirmation.requests).toHaveLength(1);
    expect(mailbox.effectCount).toBe(0);
  });

  it("a denying policy is decided before the mailbox is consulted (no resolver traffic for a denied action)", async () => {
    const { mailbox, uids } = standardMailbox();
    const ref = (await issueRefs(mailbox)).get(uids.hello)!;
    let resolves = 0;
    const host = createGuardedActions({
      policy: new DefaultExecutionPolicy(),
      confirmation: new ScriptedConfirmation(true),
      mail: createMailActions(mailbox),
      opener: createMailOpener(mailbox),
      resolver: { resolve: async (r) => (resolves++, createIdentityResolver(mailbox).resolve(r)) },
      mcp: { listTools: async () => [], callTool: async () => ({ text: "" }), bind: async (server) => ({ generation: 0, signature: server, origin: "https://mcp.example.test" }) },
    });
    expect(await host.interactive().mail.move(ref, { accountId: "acct", path: "/Archive" })).toMatchObject({ status: "denied", reason: "policy" });
    expect(resolves).toBe(0);
  });

  it("a resolver failure rejects the call and reaches no raw port", async () => {
    const { mailbox, uids } = standardMailbox();
    const ref = (await issueRefs(mailbox)).get(uids.hello)!;
    const recorder = new RecordingMailActions();
    const host = createGuardedActions({ policy: policy(), confirmation: new ScriptedConfirmation(true), mail: recorder, opener: createMailOpener(mailbox), resolver: { resolve: async () => { throw new Error("API down"); } }, mcp: { listTools: async () => [], callTool: async () => ({ text: "" }), bind: async (server) => ({ generation: 0, signature: server, origin: "https://mcp.example.test" }) } });
    await expect(host.interactive().mail.move(ref, { accountId: "acct", path: "/Archive" })).rejects.toThrow("API down");
    expect(recorder.calls).toEqual([]);
  });

  it("a background workflow with the action on its allow-list reconciles too", async () => {
    const { mailbox, uids } = standardMailbox();
    const ref = (await issueRefs(mailbox)).get(uids.hello)!;
    const p = new DefaultExecutionPolicy();
    p.allowWorkflow("wf", ["mail_move", "mail_open"]);
    const { host } = wire(mailbox, { policy: p });
    mailbox.delete(uids.hello);
    expect(await host.forWorkflow("wf").mail.move(ref, { accountId: "acct", path: "/Archive" })).toMatchObject({ status: "denied", reason: "missing" });
    expect(await host.forWorkflow("wf").mail.open(ref)).toMatchObject({ status: "denied", reason: "missing" });
    expect(mailbox.effectCount).toBe(0);
  });

  it("the user-visible message carries no mail content", async () => {
    const { mailbox, uids } = standardMailbox();
    const ref = (await issueRefs(mailbox)).get(uids.hello)!;
    mailbox.delete(uids.hello);
    const result = await wire(mailbox).host.interactive().mail.open(ref);
    expect(JSON.stringify(result)).not.toMatch(/Hello|alice|example\.test/);
  });

  it("createFolder names no message, so there is nothing to reconcile and it goes through the policy alone", async () => {
    const { mailbox } = standardMailbox();
    expect(await wire(mailbox).host.interactive().mail.createFolder({ accountId: "acct", path: "/Archive" }, "2027")).toEqual({ status: "ok", value: { accountId: "acct", path: "/Archive/2027" } });
  });
});

// AC-INV-5. Operations: move (of any message, including one with other copies), delete, copy (after the refs were issued),
// restart (numeric-id reassignment). Messages have a Message-ID or only a fingerprint, and some are content-identical copies
// made BEFORE the refs were issued (those are counted in `MailRef.copies`).
//
// The one exclusion: a copy made after a ref was issued, followed by the deletion of the original, is indistinguishable
// from a move and resolves to the identical copy. Accepted limitation, see spec.md "Amendments" (2026-12-14) and
// AC-MAIL-2 row 7. Everything else is generated.
//
// The property: an action touches a message of the ref's own class (same Message-ID and fingerprint, "never a different
// email"); when the class is a single message it touches exactly that one; and it never acts when the ref's message is gone.
describe("identity reconciliation property (AC-INV-5)", () => {
  type Op = { kind: "move"; msg: number; folder: number } | { kind: "delete"; msg: number } | { kind: "copy"; msg: number; folder: number } | { kind: "restart" };
  const folders = ["/F0", "/F1", "/F2"];
  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({ kind: fc.constant("move" as const), msg: fc.nat(11), folder: fc.nat(2) }),
    fc.record({ kind: fc.constant("delete" as const), msg: fc.nat(11) }),
    fc.record({ kind: fc.constant("copy" as const), msg: fc.nat(11), folder: fc.nat(2) }),
    fc.constant({ kind: "restart" as const }),
  );
  // Each message is placed in a folder; `dup` makes message i a content-identical copy of message dup[i] % i (made before
  // the refs are issued); `noId` makes a message identifiable by fingerprint only.
  const setupArb = fc.record({
    placement: fc.array(fc.nat(2), { minLength: 2, maxLength: 6 }),
    dup: fc.array(fc.option(fc.nat(5), { nil: undefined }), { minLength: 6, maxLength: 6 }),
    noId: fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
  });

  it("an action runs only on the message the ref was issued for, and never when the resolver says missing or ambiguous", async () => {
    await fc.assert(
      fc.asyncProperty(setupArb, fc.array(opArb, { maxLength: 14 }), async ({ placement, dup, noId }, ops) => {
        const mailbox = new FakeMailbox().addAccount("acct");
        for (const f of folders) mailbox.addFolder("acct", f);
        const uids: number[] = [];
        const classOf = new Map<number, number>(); // uid -> content class (same Message-ID and fingerprint)
        const members = new Map<number, number>(); // class -> messages ever in it
        const join = (uid: number, cls: number) => {
          classOf.set(uid, cls);
          members.set(cls, (members.get(cls) ?? 0) + 1);
        };
        placement.forEach((f, i) => {
          const source = dup[i];
          const original = source === undefined || i === 0 ? undefined : uids[source % i];
          if (original !== undefined && mailbox.folderOf(original)!.path !== folders[f]) {
            uids.push(mailbox.copy(original, "acct", folders[f]!));
            join(uids[i]!, classOf.get(original)!);
          } else {
            uids.push(mailbox.add("acct", folders[f]!, { headerMessageId: noId[i] ? "" : `m${i}@x`, date: 1_000 + i, author: "a", subject: `s${i}`, size: i }));
            join(uids[i]!, uids[i]!);
          }
        });
        const refs = await issueRefs(mailbox);
        const issued = new Set(refs.keys());
        const copiedAfterIssue = new Set<number>(); // classes that gained a copy after the refs were issued
        const lostOriginal = new Set<number>(); // classes of which an original (a message a ref was issued for) was deleted

        for (const op of ops) {
          if (op.kind === "restart") {
            mailbox.restart();
            continue;
          }
          const uid = uids[op.msg % uids.length]!;
          if (!mailbox.has(uid)) continue;
          if (op.kind === "delete") {
            // The excluded case, deleting an original of a class that gained a copy after issue (the copy op below skips the other order).
            if (issued.has(uid) && copiedAfterIssue.has(classOf.get(uid)!)) continue;
            if (issued.has(uid)) lostOriginal.add(classOf.get(uid)!);
            mailbox.delete(uid);
          } else if (op.kind === "move") mailbox.moveUid(uid, "acct", folders[op.folder]!);
          else {
            if (lostOriginal.has(classOf.get(uid)!)) continue; // the excluded case again: an original is gone, a copy now would stand in for it
            const copy = mailbox.copy(uid, "acct", folders[op.folder]!);
            uids.push(copy);
            join(copy, classOf.get(uid)!);
            copiedAfterIssue.add(classOf.get(uid)!);
          }
        }

        const { host } = wire(mailbox);
        for (const uid of issued) {
          const ref = refs.get(uid)!;
          const cls = classOf.get(uid)!;
          // The state an action sees: where each live message is, and how many live copies this class has.
          const snapshot = () => ({ folders: new Map(mailbox.uids().map((u) => [u, mailbox.folderOf(u)!.path] as const)), live: [...classOf].filter(([u, c]) => c === cls && mailbox.has(u)).length });
          const before = { moves: mailbox.calls.move.length, opens: mailbox.calls.open.length };
          // Move to where the message already is (a no-op for the mailbox): the checks must not change what later refs see.
          const atMove = snapshot();
          const moved = await host.interactive().mail.move(ref, { accountId: "acct", path: mailbox.folderOf(uid)?.path ?? folders[0]! });
          const atOpen = snapshot();
          const opened = await host.interactive().mail.open(ref);
          const movedIds = mailbox.calls.move.slice(before.moves).flatMap((c) => c.ids);
          const openedIds = mailbox.calls.open.slice(before.opens).map((c) => c.messageId);
          const checks = [...movedIds.map((id) => [id, atMove] as const), ...openedIds.map((id) => [id, atOpen] as const)];
          for (const [id, at] of checks) {
            const touched = mailbox.uidOfNumeric(id)!;
            // Never on a message with another identity; on exactly the ref's own message when it has no copy at all.
            expect(classOf.get(touched)).toBe(cls);
            if (members.get(cls) === 1) expect(touched).toBe(uid);
            // On another message of the class only as spec.md's 2026-12-14 amendment allows: identical copies that trade folders
            // are indistinguishable, so the copy now in the ref's folder, with the copy count the ref recorded, stands in for it.
            // A class that gained a copy after issue has, by that same amendment, no recorded count to compare with (the
            // copy count changed by definition), but the stand-in must still sit in the ref's folder.
            if (touched !== uid) {
              expect(at.folders.get(touched)).toBe(ref.folderPath);
              // A ref with no count (a message without a Message-ID: nothing outside its own folder is read to count, spec Amendments 2026-12-15)
              // has nothing to compare: the folder condition above is all the evidence there is.
              if (!copiedAfterIssue.has(cls) && ref.copies !== undefined) expect(at.live).toBe(ref.copies);
            }
          }
          // Never on a message that no longer exists (a surviving copy is not the deleted one), and never without a resolution.
          // The exception is the stand-in above: for a ref with no copy count an identical copy that sits in the ref's folder is acted on.
          if (!mailbox.has(uid) && ref.copies !== undefined) {
            expect(movedIds).toEqual([]);
            expect(openedIds).toEqual([]);
            expect(["missing", "ambiguous"]).toContain((moved as { reason?: string }).reason);
          }
          if (!mailbox.has(uid) && ref.copies === undefined && (movedIds.length > 0 || openedIds.length > 0)) expect(ref.messageId).toBeUndefined();
          expect(moved.status === "ok").toBe(movedIds.length === 1);
          expect(opened.status === "ok").toBe(openedIds.length === 1);
          // A message with no copy at issue or since, and alive now, is always found, wherever it went.
          if (mailbox.has(uid) && ref.copies === 1 && !copiedAfterIssue.has(cls)) expect(opened.status).toBe("ok");
        }
      }),
      { numRuns: 300 },
    );
  });

  it("the excluded case is real: a copy made after issue, then the original deleted, resolves to the identical copy", async () => {
    const { mailbox, uids } = standardMailbox();
    const ref = (await issueRefs(mailbox)).get(uids.hello)!;
    const copy = mailbox.copy(uids.hello, "acct", "/Archive");
    mailbox.delete(uids.hello);
    const r = await createIdentityResolver(mailbox).resolve(ref);
    expect(r).toMatchObject({ status: "resolved", moved: true, ref: { messageId: "hello@example.test", fingerprint: ref.fingerprint, lastNumericId: mailbox.numericId(copy) } });
  });
});
