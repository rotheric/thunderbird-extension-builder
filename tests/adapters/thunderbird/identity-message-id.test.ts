import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createIdentityResolver } from "../../../src/adapters/thunderbird";
import { fingerprintOf, matchesIdentity } from "../../../src/adapters/thunderbird/mail-model";
import type { MailRef } from "../../../src/domain";
import { FakeMailbox, issueRefs } from "../../doubles/mailbox";

const BASE = { date: 1_000, author: "x", subject: "same evidence", size: 10 };

describe("identity match: the Message-ID evidence is symmetric (AC-MAIL-2, amendments 2026-12-14 / 2026-12-15, AC-INV-*)", () => {
  it("a ref WITHOUT a Message-ID never matches a header that has one, even with an identical fingerprint", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
    const bare = mailbox.add("acct", "/Inbox", { ...BASE, headerMessageId: "" });
    const ref = (await issueRefs(mailbox)).get(bare)!;
    expect(ref.messageId).toBeUndefined();
    mailbox.delete(bare);
    // A different message that merely shares date, author, subject and size, and does carry a Message-ID.
    mailbox.add("acct", "/Inbox", { ...BASE, headerMessageId: "other@example.test" });
    expect(await createIdentityResolver(mailbox).resolve(ref)).toMatchObject({ status: "ambiguous", candidates: [] });
  });

  it("a ref WITH a Message-ID never matches a header whose Message-ID differs or is absent", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
    const a = mailbox.add("acct", "/Inbox", { ...BASE, headerMessageId: "a@example.test" });
    const ref = (await issueRefs(mailbox)).get(a)!;
    mailbox.delete(a);
    mailbox.add("acct", "/Inbox", { ...BASE, headerMessageId: "" });
    mailbox.add("acct", "/Inbox", { ...BASE, headerMessageId: "b@example.test" });
    expect(await createIdentityResolver(mailbox).resolve(ref)).toEqual({ status: "missing" });
  });

  it("property: resolution never returns a message whose Message-ID presence or value disagrees with the ref's", async () => {
    const id = fc.option(fc.constantFrom("a@x", "b@x", "c@x"), { nil: undefined });
    await fc.assert(
      fc.asyncProperty(id, fc.array(id, { minLength: 0, maxLength: 4 }), fc.boolean(), fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined }), async (refId, headerIds, sameFolder, copies) => {
        const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Other");
        for (const h of headerIds) mailbox.add("acct", sameFolder ? "/Inbox" : "/Other", { ...BASE, headerMessageId: h === undefined ? "" : `<${h}>` });
        const ref: MailRef = { accountId: "acct", folderPath: "/Inbox", ...(refId === undefined ? {} : { messageId: refId }), fingerprint: fingerprintOf({ date: BASE.date, author: BASE.author, subject: BASE.subject, size: BASE.size }), lastNumericId: 1, ...(copies === undefined ? {} : { copies }) };
        const out = await createIdentityResolver(mailbox).resolve(ref);
        const returned = out.status === "resolved" ? [out.ref] : out.status === "ambiguous" ? out.candidates : [];
        for (const r of returned) expect(r.messageId).toBe(ref.messageId);
      }),
      { numRuns: 150 },
    );
  });

  it("property: matchesIdentity requires equal Message-ID presence and value", () => {
    const id = fc.option(fc.constantFrom("a@x", "b@x", ""), { nil: undefined });
    fc.assert(
      fc.property(id, id, fc.boolean(), (refId, headerId, wrapped) => {
        const header = { id: 1, date: BASE.date, author: BASE.author, subject: BASE.subject, size: BASE.size, headerMessageId: headerId === undefined ? undefined : wrapped && headerId !== "" ? `<${headerId}>` : headerId } as never;
        const ref: MailRef = { accountId: "a", folderPath: "/f", ...(refId === undefined || refId === "" ? {} : { messageId: refId }), fingerprint: fingerprintOf(BASE), lastNumericId: 1 };
        const headerHas = headerId !== undefined && headerId !== "";
        expect(matchesIdentity(header, ref)).toBe((ref.messageId ?? "") === (headerHas ? headerId : ""));
      }),
    );
  });
});
