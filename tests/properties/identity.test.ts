// AC-INV-5 (whole flow): identity reconciliation before every mutation and open. The real background composition: refs issued by its
// MailAccess, the identity resolver, MailActions and the opener behind GuardedActions (the user's interactive actions, confirmations approved),
// over the fixture mail API. Generated: a mailbox of messages with a Message-ID or a fingerprint only, some content-identical copies made before
// the refs were issued, then any sequence of move, delete, copy and restart (numeric-id reassignment, and a fresh background), then every ref is
// acted on (open, add and remove a tag as the user; move under a workflow whose allow-list has mail_move). Asserted per action: nothing is invoked when the resolver answers missing or ambiguous, and
// what is invoked is the message the ref was issued for, except as the 2026-12-14 / 2026-12-15 amendments allow (an identical copy that now sits
// in the ref's folder, with an unchanged copy count unless the class gained a copy after issue; for a ref without a copy count the folder alone).
// Excluded, as the amendment says: a copy made after issue together with the deletion of an original.
// Relocation (generated per ref): after the actions, the workflow moves the resolved message to another folder, and the same issued ref is acted
// on again. The documented contract (AC-MAIL-3): the action follows the moved message (exactly that message, now in its new folder) or it is
// refused (nothing invoked); it never lands on another message.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Composition } from "../../src/composition";
import type { MailRef } from "../../src/domain";
import { world } from "../application/onboarding-rig";
import { settings } from "./rig";

type Op = { kind: "move"; msg: number; folder: number } | { kind: "delete"; msg: number } | { kind: "copy"; msg: number; folder: number } | { kind: "restart" };
const FOLDERS = ["/F0", "/F1", "/F2"];
const ACTION_TAG = "tbas_inv5";
const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("move" as const), msg: fc.nat(11), folder: fc.nat(2) }),
  fc.record({ kind: fc.constant("delete" as const), msg: fc.nat(11) }),
  fc.record({ kind: fc.constant("copy" as const), msg: fc.nat(11), folder: fc.nat(2) }),
  fc.constant({ kind: "restart" as const }),
);
// Message i is placed in folder placement[i]; dup[i] makes it a content-identical copy (made before issue) of an earlier message; noId[i] leaves it
// without a Message-ID (identified by its fingerprint only).
const setupArb = fc.record({
  placement: fc.array(fc.nat(2), { minLength: 2, maxLength: 6 }),
  dup: fc.array(fc.option(fc.nat(5), { nil: undefined }), { minLength: 6, maxLength: 6 }),
  noId: fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
});

/** A workflow whose allow-list has `mail_move` (policy configuration: the demo's interactive policy denies a move, a workflow may be allowed one). */
const MOVER = "inv5-mover";

/**
 * Every acting entry point on one ref: open, add and remove a tag under the user's interactive actions, then a move under the workflow's actions
 * to `here` (the folder the resolver placed the message in: a no-op for the message acted on, so the state the assertions read stays as it was).
 * Each returns whether it succeeded.
 */
async function actOn(c: Composition, ref: MailRef, here: string) {
  const mail = c.guarded.interactive().mail;
  const done = {
    open: (await mail.open(ref)).status === "ok",
    tag: (await mail.addTag([ref], ACTION_TAG)).status === "ok",
    untag: (await mail.removeTag([ref], ACTION_TAG)).status === "ok",
  };
  return { ...done, move: (await c.guarded.workflowScope(MOVER).actions.mail.move(ref, { accountId: ref.accountId, path: here })).status === "ok" };
}

describe("AC-INV-5: identity reconciliation before mutation or open (whole flow)", () => {
  it("an action is invoked only on the message the ref was issued for (or the amendments' identical stand-in), never on missing or ambiguous", async () => {
    const seen = { refused: 0, standIns: 0, acted: 0, moves: 0, followed: 0, refusedAfterMove: 0 };
    await fc.assert(
      fc.asyncProperty(setupArb, fc.array(opArb, { maxLength: 14 }), fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }), async ({ placement, dup, noId }, ops, relocate) => {
        const w = world({ inbox: 0, archive: 0 });
        for (const f of FOLDERS) w.mailbox.addFolder("acct", f);
        const uids: number[] = [];
        const classOf = new Map<number, number>(); // uid -> content class (same Message-ID and fingerprint)
        const members = new Map<number, number>(); // class -> messages ever in it
        const join = (uid: number, cls: number) => {
          classOf.set(uid, cls);
          members.set(cls, (members.get(cls) ?? 0) + 1);
        };
        for (const u of w.uids.other) join(u, u);
        placement.forEach((f, i) => {
          const source = dup[i];
          const original = source === undefined || i === 0 ? undefined : uids[source % i];
          if (original !== undefined && w.mailbox.folderOf(original)!.path !== FOLDERS[f]) {
            uids.push(w.mailbox.copy(original, "acct", FOLDERS[f]!));
            join(uids[i]!, classOf.get(original)!);
          } else {
            uids.push(w.mailbox.add("acct", FOLDERS[f]!, { headerMessageId: noId[i] ? "" : `m${i}@x.test`, date: 1_000 + i, author: "a", subject: `s${i}`, size: i }));
            join(uids[i]!, uids[i]!);
          }
        });
        // The refs, as the composition's MailAccess issues them (with the copy count it records).
        const first = w.startBackground();
        const refs = new Map<number, MailRef>();
        for (const s of await first.context.mail.search({})) refs.set(w.mailbox.uidOfNumeric(s.ref.lastNumericId)!, s.ref);
        await first.jobs.dispose();
        const issued = new Set(refs.keys());
        const copiedAfterIssue = new Set<number>();
        const lostOriginal = new Set<number>();

        for (const op of ops) {
          if (op.kind === "restart") {
            w.mailbox.restart();
            continue;
          }
          const uid = uids[op.msg % uids.length]!;
          if (!w.mailbox.has(uid)) continue;
          if (op.kind === "delete") {
            if (issued.has(uid) && copiedAfterIssue.has(classOf.get(uid)!)) continue; // the excluded case (copy after issue, then the original deleted)
            if (issued.has(uid)) lostOriginal.add(classOf.get(uid)!);
            w.mailbox.delete(uid);
          } else if (op.kind === "move") w.mailbox.moveUid(uid, "acct", FOLDERS[op.folder]!);
          else {
            if (lostOriginal.has(classOf.get(uid)!)) continue; // the excluded case in the other order
            const copy = w.mailbox.copy(uid, "acct", FOLDERS[op.folder]!);
            uids.push(copy);
            join(copy, classOf.get(uid)!);
            copiedAfterIssue.add(classOf.get(uid)!);
          }
        }

        // A fresh background acts (a restart of the extension, too): nothing of the issuing one is remembered.
        const c = w.startBackground();
        c.policy.allowWorkflow(MOVER, ["mail_move"]);
        let refIndex = -1;
        for (const uid of issued) {
          refIndex++;
          const ref = refs.get(uid)!;
          const cls = classOf.get(uid)!;
          const verdict = await c.context.resolver.resolve(structuredClone(ref));
          const at = { folders: new Map(w.mailbox.uids().map((u) => [u, w.mailbox.folderOf(u)!.path] as const)), live: [...classOf].filter(([u, k]) => k === cls && w.mailbox.has(u)).length };
          const before = { move: w.mailbox.calls.move.length, open: w.mailbox.calls.open.length, update: w.mailbox.calls.update.length };
          const ok = await actOn(c, ref, verdict.status === "resolved" ? verdict.ref.folderPath : ref.folderPath);
          const touched = [
            ...w.mailbox.calls.move.slice(before.move).flatMap((x) => x.ids),
            ...w.mailbox.calls.open.slice(before.open).map((x) => x.messageId),
            ...w.mailbox.calls.update.slice(before.update).map((x) => x.messageId),
          ].map((id) => w.mailbox.uidOfNumeric(id)!);

          // Never invoked when the resolver answers missing or ambiguous.
          if (verdict.status !== "resolved") {
            seen.refused++;
            expect(touched, `acted on a ${verdict.status} ref`).toEqual([]);
            expect(ok).toEqual({ move: false, open: false, tag: false, untag: false });
            continue;
          }
          if (w.mailbox.calls.move.length > before.move) seen.moves++;
          for (const t of touched) {
            seen.acted++;
            // Never on a message of another identity; exactly the ref's own message when its class never had a copy.
            expect(classOf.get(t), "acted on a different email").toBe(cls);
            if (members.get(cls) === 1) expect(t).toBe(uid);
            if (t !== uid) {
              seen.standIns++;
              // The amendments' stand-in: an identical copy that sits in the ref's folder now, with the copy count the ref recorded unless
              // the class gained a copy after issue; a ref without a count (no Message-ID) has the folder condition only.
              expect(at.folders.get(t)).toBe(ref.folderPath);
              if (!copiedAfterIssue.has(cls) && ref.copies !== undefined) expect(at.live).toBe(ref.copies);
              if (!w.mailbox.has(uid) && ref.copies !== undefined) expect.fail("acted on a stand-in for a deleted original whose copy count was recorded");
            }
          }
          // A resolved action runs, and on one message each.
          expect(ok).toEqual({ move: true, open: true, tag: true, untag: true });
          expect(new Set(touched).size).toBe(1);

          // Relocation: the workflow moves the message just acted on to another of the generated folders (the other account's message stays);
          // the same ref is acted on again.
          const target = touched[0]!;
          const from = FOLDERS.indexOf(w.mailbox.folderOf(target)!.path);
          if (!relocate[refIndex % relocate.length] || from < 0) continue;
          const elsewhere = FOLDERS[(from + 1) % FOLDERS.length]!;
          const moved = await c.guarded.workflowScope(MOVER).actions.mail.move(verdict.ref, { accountId: ref.accountId, path: elsewhere });
          expect(moved.status).toBe("ok");
          expect(w.mailbox.folderOf(target)!.path).toBe(elsewhere);
          const again = await c.context.resolver.resolve(structuredClone(ref));
          const mark = { move: w.mailbox.calls.move.length, open: w.mailbox.calls.open.length, update: w.mailbox.calls.update.length };
          const okAgain = await actOn(c, ref, again.status === "resolved" ? again.ref.folderPath : ref.folderPath);
          const touchedAgain = [
            ...w.mailbox.calls.move.slice(mark.move).flatMap((x) => x.ids),
            ...w.mailbox.calls.open.slice(mark.open).map((x) => x.messageId),
            ...w.mailbox.calls.update.slice(mark.update).map((x) => x.messageId),
          ].map((id) => w.mailbox.uidOfNumeric(id)!);
          if (touchedAgain.length === 0) {
            seen.refusedAfterMove++;
            expect(okAgain, "a refused ref reported success").toEqual({ move: false, open: false, tag: false, untag: false });
          } else {
            seen.followed++;
            for (const t of touchedAgain) {
              expect(classOf.get(t), "after a move, acted on a different email").toBe(cls);
              // It follows the moved message, unless the amendments' stand-in rule allows an identical copy that sits in the ref's folder.
              if (t !== target) expect(w.mailbox.folderOf(t)!.path, "after a move, acted on a copy outside the ref's folder").toBe(ref.folderPath);
            }
            expect(new Set(touchedAgain).size).toBe(1);
            expect(okAgain).toEqual({ move: true, open: true, tag: true, untag: true });
          }
        }
        await c.jobs.dispose();
      }),
      settings(150),
    );
    expect(seen.refused).toBeGreaterThan(20);
    expect(seen.standIns).toBeGreaterThan(5);
    expect(seen.moves).toBeGreaterThan(100); // the move reaches MailActions (a move to the message's own folder is still a call)
    expect(seen.followed).toBeGreaterThan(20); // a relocated message is followed ...
    expect(seen.refusedAfterMove).toBeGreaterThan(0); // ... or, without a Message-ID to follow it by, refused
  }, 240_000);
});
