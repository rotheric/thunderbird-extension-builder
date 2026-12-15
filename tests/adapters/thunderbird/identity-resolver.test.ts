import { describe, expect, it } from "vitest";
import { createIdentityResolver } from "../../../src/adapters/thunderbird";
import type { MailRef } from "../../../src/domain";
import { FakeMailbox, issueRefs, standardMailbox } from "../../doubles/mailbox";

const setup = async () => {
  const { mailbox, uids } = standardMailbox();
  const refs = await issueRefs(mailbox);
  return { mailbox, uids, refs, resolver: createIdentityResolver(mailbox), ref: (uid: number) => refs.get(uid)! };
};

describe("MailIdentityResolver outcome table (AC-MAIL-2)", () => {
  it("the ref's folder holds exactly one matching message: resolved in the same folder", async () => {
    const { resolver, ref, uids, mailbox } = await setup();
    const r = await resolver.resolve(ref(uids.hello));
    expect(r).toMatchObject({ status: "resolved", ref: { folderPath: "/Inbox", lastNumericId: mailbox.numericId(uids.hello) } });
    expect((r as { moved?: boolean }).moved).toBeUndefined();
  });

  it("folder miss, exactly one account-wide match: resolved, moved: true, with the updated ref", async () => {
    const { resolver, ref, uids, mailbox } = await setup();
    mailbox.moveUid(uids.hello, "acct", "/Archive");
    const r = await resolver.resolve(ref(uids.hello));
    expect(r).toMatchObject({ status: "resolved", moved: true, ref: { folderPath: "/Archive", messageId: "hello@example.test", lastNumericId: mailbox.numericId(uids.hello) } });
  });

  it("folder miss, more than one account-wide match: ambiguous", async () => {
    const { resolver, ref, uids, mailbox } = await setup();
    mailbox.addFolder("acct", "/Other");
    mailbox.moveUid(uids.hello, "acct", "/Archive");
    mailbox.copy(uids.hello, "acct", "/Other");
    const r = await resolver.resolve(ref(uids.hello));
    expect(r.status).toBe("ambiguous");
    expect((r as { candidates: MailRef[] }).candidates.map((c) => c.folderPath).sort()).toEqual(["/Archive", "/Other"]);
  });

  it("no match: missing", async () => {
    const { resolver, ref, uids, mailbox } = await setup();
    mailbox.delete(uids.hello);
    expect(await resolver.resolve(ref(uids.hello))).toEqual({ status: "missing" });
  });

  it("a different message with the same Message-ID but another fingerprint is no match", async () => {
    const { resolver, ref, uids, mailbox } = await setup();
    mailbox.delete(uids.hello);
    mailbox.add("acct", "/Inbox", { headerMessageId: "hello@example.test", date: Date.UTC(2026, 11, 1, 9), author: "Alice <alice@example.test>", subject: "Hello (edited)", size: 1200 });
    expect(await resolver.resolve(ref(uids.hello))).toEqual({ status: "missing" });
  });

  it("two matches in the ref's own folder: ambiguous", async () => {
    const { resolver, ref, uids, mailbox } = await setup();
    mailbox.copy(uids.hello, "acct", "/Inbox");
    expect((await resolver.resolve(ref(uids.hello))).status).toBe("ambiguous");
  });

  it("no Message-ID: in the ref's folder the fingerprint alone identifies the message; after a folder miss the answer is ambiguous (nothing outside the folder is read)", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
    const a = mailbox.add("acct", "/Inbox", { headerMessageId: "", date: 1_000, author: "x", subject: "no id", size: 10 });
    const b = mailbox.add("acct", "/Inbox", { headerMessageId: "", date: 2_000, author: "x", subject: "another no id", size: 10 });
    const refs = await issueRefs(mailbox);
    const resolver = createIdentityResolver(mailbox);
    expect(refs.get(a)!.messageId).toBeUndefined();
    expect(refs.get(a)!.copies).toBeUndefined();
    expect(await resolver.resolve(refs.get(a)!)).toMatchObject({ status: "resolved", ref: { lastNumericId: mailbox.numericId(a) } });
    mailbox.copy(a, "acct", "/Inbox");
    expect((await resolver.resolve(refs.get(a)!)).status).toBe("ambiguous"); // two in its own folder
    mailbox.delete(mailbox.uids().find((u) => u !== a && u !== b)!);
    mailbox.moveUid(a, "acct", "/Archive");
    // Moved out of its folder: a move cannot be told from a deletion without reading the account's folders, so it fails closed.
    expect(await resolver.resolve(refs.get(a)!)).toMatchObject({ status: "ambiguous", candidates: [] });
    mailbox.delete(b);
    expect(await resolver.resolve(refs.get(b)!)).toMatchObject({ status: "ambiguous" });
  });

  it("no Message-ID and the ref's own folder does not exist any more: missing", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Gone");
    const a = mailbox.add("acct", "/Gone", { headerMessageId: "", date: 1_000, author: "x", subject: "no id", size: 10 });
    const ref = (await issueRefs(mailbox)).get(a)!;
    mailbox.removeFolder("acct", "/Gone");
    expect(await createIdentityResolver(mailbox).resolve(ref)).toEqual({ status: "missing" });
  });

  it("no Message-ID, moved to another folder: messages.list is called on no folder other than the ref's own, and nothing is queried", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive").addFolder("acct", "/Other");
    const a = mailbox.add("acct", "/Inbox", { headerMessageId: "", date: 1_000, author: "x", subject: "no id", size: 10 });
    mailbox.add("acct", "/Other", { headerMessageId: "", date: 5_000, author: "y", subject: "bystander", size: 11 });
    const ref = (await issueRefs(mailbox)).get(a)!;
    mailbox.moveUid(a, "acct", "/Archive");
    const listed: string[] = [];
    const queried: unknown[] = [];
    const list = mailbox.messages.list.bind(mailbox.messages);
    const query = mailbox.messages.query.bind(mailbox.messages);
    mailbox.messages.list = async (folderId) => (listed.push(folderId), list(folderId));
    mailbox.messages.query = async (q) => (queried.push(q), query(q));
    expect((await createIdentityResolver(mailbox).resolve(ref)).status).toBe("ambiguous");
    expect(listed).toEqual(["fid:acct|/Inbox"]);
    expect(queried).toEqual([]);
  });

  it("the numeric id changed (simulated restart): resolved by Message-ID and fingerprint, never by the stale id", async () => {
    const { resolver, ref, uids, mailbox } = await setup();
    const stale = ref(uids.report).lastNumericId;
    mailbox.restart();
    // The stale id now names another message; the resolver must not follow it.
    expect(mailbox.uidOfNumeric(stale)).not.toBe(uids.report);
    const r = await resolver.resolve(ref(uids.report));
    expect(r).toMatchObject({ status: "resolved", ref: { lastNumericId: mailbox.numericId(uids.report), messageId: "report@example.test" } });
    expect((r as { ref: MailRef }).ref.lastNumericId).not.toBe(stale);
  });

  it("without a Message-ID the stale numeric id after a restart names another message and is still ignored", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
    const uids = [1, 2, 3].map((i) => mailbox.add("acct", "/Inbox", { headerMessageId: "", date: 1_000 * i, author: "x", subject: `s${i}`, size: i }));
    const refs = await issueRefs(mailbox);
    mailbox.restart();
    const resolver = createIdentityResolver(mailbox);
    for (const uid of uids) {
      expect(mailbox.uidOfNumeric(refs.get(uid)!.lastNumericId)).not.toBe(uid);
      expect(await resolver.resolve(refs.get(uid)!)).toMatchObject({ status: "resolved", ref: { lastNumericId: mailbox.numericId(uid) } });
    }
  });

  it("copy A deleted while copy B in another real folder remains: ambiguous, never resolved to B", async () => {
    const { resolver, ref, mailbox, uids } = await setup();
    const copy = mailbox.copy(uids.hello, "acct", "/Archive");
    const refs = await issueRefs(mailbox); // the extension sees both copies when it issues the ref
    const refA = [...refs.values()].find((r) => r.messageId === "hello@example.test" && r.folderPath === "/Inbox")!;
    expect(refA.copies).toBe(2);
    mailbox.delete(uids.hello);
    const r = await resolver.resolve(refA);
    expect(r.status).toBe("ambiguous");
    expect((r as { candidates: MailRef[] }).candidates.map((c) => c.lastNumericId)).toEqual([mailbox.numericId(copy)]);
    void ref;
  });

  it("a survivor that moved into the deleted copy's folder is not taken for the deleted copy", async () => {
    const { resolver, mailbox, uids } = await setup();
    const copy = mailbox.copy(uids.hello, "acct", "/Archive");
    const refA = [...(await issueRefs(mailbox)).values()].find((r) => r.messageId === "hello@example.test" && r.folderPath === "/Inbox")!;
    mailbox.delete(uids.hello);
    mailbox.moveUid(copy, "acct", "/Inbox"); // the survivor now sits where A was
    expect((await resolver.resolve(refA)).status).toBe("ambiguous");
  });

  it("a moved message whose ref was issued with a single copy still resolves (the single-copy move is not mistaken for a delete)", async () => {
    const { resolver, ref, uids, mailbox } = await setup();
    expect(ref(uids.old).copies).toBe(1);
    mailbox.moveUid(uids.old, "acct", "/Inbox");
    expect(await resolver.resolve(ref(uids.old))).toMatchObject({ status: "resolved", moved: true });
  });

  it("virtual-folder entries are not matches: a saved search showing the message never makes it ambiguous or resolves to it", async () => {
    const { resolver, ref, uids, mailbox } = await setup(); // /Starred shows `hello`
    mailbox.moveUid(uids.hello, "acct", "/Archive");
    expect(await resolver.resolve(ref(uids.hello))).toMatchObject({ status: "resolved", moved: true, ref: { folderPath: "/Archive" } });
    mailbox.delete(uids.hello);
    expect(await resolver.resolve(ref(uids.hello))).toEqual({ status: "missing" });
  });

  it("a list that spans several pages is searched to the end", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
    mailbox.pageSize = 2;
    const uids = Array.from({ length: 7 }, (_, i) => mailbox.add("acct", "/Inbox", { headerMessageId: "", date: 1_000 + i, author: "x", subject: `s${i}`, size: i }));
    const refs = await issueRefs(mailbox);
    const resolver = createIdentityResolver(mailbox);
    for (const uid of uids) expect(await resolver.resolve(refs.get(uid)!)).toMatchObject({ status: "resolved", ref: { lastNumericId: mailbox.numericId(uid) } });
  });
});

describe("fail closed on a missing or fingerprint-only copy count (AC-MAIL-2 row 7)", () => {
  const noId = { headerMessageId: "", date: Date.UTC(2026, 0, 1), author: "Bob <b@x.test>", subject: "No id", size: 10 };

  it("a Message-ID copy deleted after issue: ambiguous, never resolved to the surviving copy (a fingerprint-only ref carries no copy count and fails closed the same way)", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
    const a = mailbox.add("acct", "/Inbox", { ...noId, headerMessageId: "x@y.test" });
    const b = mailbox.copy(a, "acct", "/Archive");
    const refA = (await issueRefs(mailbox)).get(a)!;
    expect(refA.copies).toBe(2);
    mailbox.delete(a);
    const r = await createIdentityResolver(mailbox).resolve(refA);
    expect(r.status).toBe("ambiguous");
    expect((r as { candidates: MailRef[] }).candidates.map((c) => c.lastNumericId)).toEqual([mailbox.numericId(b)]);

    const c = mailbox.add("acct", "/Inbox", noId);
    mailbox.copy(c, "acct", "/Archive");
    const refC = (await issueRefs(mailbox)).get(c)!;
    expect(refC.copies).toBeUndefined();
    mailbox.delete(c);
    expect((await createIdentityResolver(mailbox).resolve(refC)).status).toBe("ambiguous");
  });

  it("a message with a Message-ID and a single copy still resolves after a move; one without a Message-ID does not", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
    const a = mailbox.add("acct", "/Inbox", { ...noId, headerMessageId: "x@y.test" });
    const refA = (await issueRefs(mailbox)).get(a)!;
    expect(refA.copies).toBe(1);
    mailbox.moveUid(a, "acct", "/Archive");
    expect(await createIdentityResolver(mailbox).resolve(refA)).toMatchObject({ status: "resolved", moved: true });
    const n = mailbox.add("acct", "/Inbox", { ...noId, subject: "other" });
    const refN = (await issueRefs(mailbox)).get(n)!;
    mailbox.moveUid(n, "acct", "/Archive");
    expect((await createIdentityResolver(mailbox).resolve(refN)).status).toBe("ambiguous");
  });

  for (const [label, withId] of [["a Message-ID", true], ["no Message-ID", false]] as const) {
    it(`a ref without \`copies\` (${label}) and a folder miss: ambiguous, never moved`, async () => {
      const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
      const a = mailbox.add("acct", "/Inbox", { ...noId, ...(withId ? { headerMessageId: "x@y.test" } : {}) });
      const issued = (await issueRefs(mailbox)).get(a)!;
      const { copies: _copies, ...stored } = issued; // a ref stored before `copies` existed, or issued with probeCopies: false
      void _copies;
      expect("copies" in stored).toBe(false);
      mailbox.moveUid(a, "acct", "/Archive");
      const resolver = createIdentityResolver(mailbox);
      const r = await resolver.resolve(stored);
      expect(r.status).toBe("ambiguous");
      expect((r as { moved?: boolean }).moved).toBeUndefined();
      // Where the message still is, a ref without `copies` resolves as before.
      mailbox.moveUid(a, "acct", "/Inbox");
      expect(await resolver.resolve(stored)).toMatchObject({ status: "resolved" });
    });
  }

  it("a ref without `copies` whose only copy was deleted is missing", async () => {
    const { resolver, ref, uids, mailbox } = await setup();
    const { copies: _copies, ...stored } = ref(uids.hello);
    void _copies;
    mailbox.delete(uids.hello);
    expect(await resolver.resolve(stored)).toEqual({ status: "missing" });
  });
});

