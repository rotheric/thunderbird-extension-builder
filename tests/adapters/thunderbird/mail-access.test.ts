import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { COPY_PROBE_CONCURRENCY, UNOBSERVED_COPIES, createIdentityResolver, createMailAccess } from "../../../src/adapters/thunderbird";
import type { TbAttachment, TbFolder, TbHeader, TbPart, ThunderbirdMailApi } from "../../../src/adapters/thunderbird";
import { MailUnresolvedError } from "../../../src/domain";
import { FakeMailbox, issueRefs, standardMailbox } from "../../doubles/mailbox";

const access = (mailbox: FakeMailbox, extra: { clock?: { now(): number }; logger?: Parameters<typeof createMailAccess>[1]["logger"] } = {}) =>
  createMailAccess(mailbox, { resolver: createIdentityResolver(mailbox), ...extra });

describe("MailAccess listing (AC-MAIL-4)", () => {
  it("follows continueList until exhausted: a double serving 3 pages yields every message", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
    mailbox.pageSize = 4;
    for (let i = 0; i < 10; i++) mailbox.add("acct", "/Inbox", { headerMessageId: `m${i}@x`, date: 1_000 + i, author: "a", subject: `s${i}`, size: i });
    const found = await access(mailbox).search({});
    expect(found.map((s) => s.subject).sort()).toEqual(Array.from({ length: 10 }, (_, i) => `s${i}`).sort());
    expect(mailbox.calls.continueList).toBeGreaterThanOrEqual(2); // 3 pages = list + 2 continueList (per listing)
  });

  it("property: for any page size and any folder split, every message is returned exactly once", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 9 }), fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 0, maxLength: 25 }), async (pageSize, folderOf) => {
        const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/A").addFolder("acct", "/B").addFolder("acct", "/C");
        mailbox.pageSize = pageSize;
        const paths = ["/A", "/B", "/C"];
        folderOf.forEach((f, i) => mailbox.add("acct", paths[f]!, { headerMessageId: `m${i}@x`, date: 1_000 + i, author: "a", subject: `s${i}`, size: i }));
        const found = await access(mailbox, { }).search({});
        expect(found.map((s) => s.subject).sort()).toEqual(folderOf.map((_, i) => `s${i}`).sort());
      }),
      { numRuns: 60 },
    );
  });

  it("virtual-folder entries are never enumerated as sources: not listed as folders, not searched, not counted twice", async () => {
    const { mailbox } = standardMailbox(); // /Starred is a saved search showing `hello`
    const a = access(mailbox);
    expect((await a.listFolders()).map((f) => f.path).sort()).toEqual(["/Archive", "/Inbox"]);
    const all = await a.search({});
    expect(all.map((s) => s.subject).sort()).toEqual(["Hello", "Old", "Report"]);
    expect(all.every((s) => s.ref.folderPath !== "/Starred")).toBe(true);
    expect(await a.search({ folderPaths: ["/Starred"] })).toEqual([]);
  });

  it("scope filters: account, folder, unread only, last days, query, limit (newest first)", async () => {
    const { mailbox } = standardMailbox();
    mailbox.add("acct", "/Inbox", { headerMessageId: "seen@x", date: Date.UTC(2026, 11, 3), author: "Bob", subject: "Seen", size: 5, read: true });
    const now = Date.UTC(2026, 11, 4);
    const a = access(mailbox, { clock: { now: () => now } });
    expect((await a.search({ folderPaths: ["/Archive"] })).map((s) => s.subject)).toEqual(["Old"]);
    expect((await a.search({ accountIds: ["nope"] }))).toEqual([]);
    expect((await a.search({ unreadOnly: true })).map((s) => s.subject)).not.toContain("Seen");
    expect((await a.search({ lastDays: 3 })).map((s) => s.subject)).toEqual(["Seen", "Report", "Hello"]);
    expect((await a.search({}, "report")).map((s) => s.subject)).toEqual(["Report"]);
    expect((await a.search({}, "bob")).map((s) => s.subject)).toEqual(["Seen"]);
    expect((await a.search({}, undefined, 2)).map((s) => s.subject)).toEqual(["Seen", "Report"]);
  });

  it("summaries carry the ref, sender, ISO date, unread flag and tags", async () => {
    const { mailbox, uids } = standardMailbox();
    const [hello] = (await access(mailbox).search({}, "hello"));
    expect(hello).toMatchObject({ subject: "Hello", from: "Alice <alice@example.test>", date: "2026-12-01T09:00:00.000Z", unread: true, tags: [], ref: { accountId: "acct", folderPath: "/Inbox", messageId: "hello@example.test", lastNumericId: mailbox.numericId(uids.hello) } });
  });

  it("refs record how many copies the message had when issued", async () => {
    const { mailbox, uids } = standardMailbox();
    mailbox.copy(uids.hello, "acct", "/Archive");
    const refs = [...(await issueRefs(mailbox)).values()];
    expect(refs.filter((r) => r.messageId === "hello@example.test").map((r) => r.copies)).toEqual([2, 2]);
    expect(refs.find((r) => r.messageId === "old@example.test")!.copies).toBe(1);
  });

  it("refs of messages without a Message-ID carry no copy count, and no folder is listed or queried to get one (AC-ONB-7)", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive").addFolder("acct", "/Starred", { virtual: true });
    const noId = { headerMessageId: "", author: "Bob", size: 10 };
    const a = mailbox.add("acct", "/Inbox", { ...noId, date: 1_000, subject: "dup" });
    mailbox.copy(a, "acct", "/Archive");
    mailbox.show("acct", "/Starred", a);
    const lone = mailbox.add("acct", "/Inbox", { ...noId, date: 2_000, subject: "lone" });
    const listed: string[] = [];
    const queried: unknown[] = [];
    const list = mailbox.messages.list.bind(mailbox.messages);
    const query = mailbox.messages.query.bind(mailbox.messages);
    mailbox.messages.list = async (folderId) => (listed.push(folderId), list(folderId));
    mailbox.messages.query = async (q) => (queried.push(q), query(q));
    const refs = await issueRefs(mailbox, { folderPaths: ["/Inbox"] });
    expect(refs.get(a)!.copies).toBeUndefined();
    expect(refs.get(lone)!.copies).toBeUndefined();
    expect(listed).toEqual(["fid:acct|/Inbox"]); // the search's own listing of the chosen folder, nothing else
    expect(queried).toEqual([]);
  });

  it("can skip the copy probe (no per-message query); the ref then carries no `copies`", async () => {
    const { mailbox } = standardMailbox();
    const a = createMailAccess(mailbox, { resolver: createIdentityResolver(mailbox), probeCopies: false });
    expect((await a.search({}))[0]!.ref.copies).toBeUndefined();
  });
});

describe("MailAccess read and attachments (AC-MAIL-5)", () => {
  it("lists attachment metadata (name, MIME type, size) and returns the bytes", async () => {
    const { mailbox, uids } = standardMailbox();
    const a = access(mailbox);
    const ref = (await issueRefs(mailbox)).get(uids.report)!;
    expect(await a.listAttachments(ref)).toEqual([{ partName: "1.3", name: "report.pdf", mimeType: "application/pdf", size: 6 }]);
    const content = await a.getAttachment(ref, "1.3");
    expect(content!.info).toEqual({ partName: "1.3", name: "report.pdf", mimeType: "application/pdf", size: 6 });
    expect([...content!.bytes]).toEqual([37, 80, 68, 70, 45, 255]);
    expect(await a.getAttachment(ref, "9.9")).toBeNull();
  });

  it("a message without attachments lists none; a deleted-attachment placeholder is not an attachment", async () => {
    const { mailbox, uids } = standardMailbox();
    const refs = await issueRefs(mailbox);
    expect(await access(mailbox).listAttachments(refs.get(uids.hello)!)).toEqual([]);
    const withGone = mailbox.add("acct", "/Inbox", { headerMessageId: "gone@x", date: 5, author: "a", subject: "gone", size: 1, attachments: [{ partName: "1.2", name: "x", contentType: "text/x-moz-deleted", bytes: new Uint8Array() }] });
    const r = (await issueRefs(mailbox)).get(withGone)!;
    expect(await access(mailbox).listAttachments(r)).toEqual([]);
  });

  it("reads by ref follow the message after a move and after a restart", async () => {
    const { mailbox, uids } = standardMailbox();
    const ref = (await issueRefs(mailbox)).get(uids.report)!;
    mailbox.moveUid(uids.report, "acct", "/Archive");
    mailbox.restart();
    const a = access(mailbox);
    expect((await a.listAttachments(ref)).map((x) => x.name)).toEqual(["report.pdf"]);
    expect((await a.read(ref))!.ref.folderPath).toBe("/Archive");
  });

  it("an unresolvable ref: read returns null, attachment reads throw MailUnresolvedError naming the reason", async () => {
    const { mailbox, uids } = standardMailbox();
    const ref = (await issueRefs(mailbox)).get(uids.report)!;
    const a = access(mailbox);
    mailbox.delete(uids.report);
    expect(await a.read(ref)).toBeNull();
    await expect(a.listAttachments(ref)).rejects.toMatchObject({ name: "MailUnresolvedError", reason: "missing" });
    await expect(a.getAttachment(ref, "1.3")).rejects.toBeInstanceOf(MailUnresolvedError);
  });

  it("body text: plain text as is; HTML-only mail is converted (scripts dropped, entities decoded)", async () => {
    const { mailbox, uids } = standardMailbox();
    const refs = await issueRefs(mailbox);
    const a = access(mailbox);
    expect((await a.read(refs.get(uids.hello)!))!.text).toBe("Plain body.");
    expect((await a.read(refs.get(uids.report)!))!.text).toBe("Quarterly & yearly");
  });
});

describe("MailAccess body selection over the MIME tree", () => {
  const plain = (body: string, partName = "1.1"): TbPart => ({ contentType: "text/plain", partName, body });
  const html = (body: string, partName = "1.2"): TbPart => ({ contentType: "text/html", partName, body });
  const withStructure = async (structure: TbPart, listedAttachments?: TbAttachment[]) => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
    const uid = mailbox.add("acct", "/Inbox", { headerMessageId: "mime@x", date: 1_000, author: "a", subject: "s", size: 1, structure, ...(listedAttachments === undefined ? {} : { listedAttachments }) });
    const refs = await issueRefs(mailbox);
    return { a: access(mailbox), ref: refs.get(uid)!, mailbox };
  };

  it("an unnamed text/plain part whose Content-Disposition is attachment is not body text, yet listAttachments still reports it", async () => {
    const listed: TbAttachment = { contentType: "text/plain", name: "", partName: "1.2", size: 17 };
    const { a, ref } = await withStructure(
      { contentType: "multipart/mixed", partName: "1", parts: [plain("Visible body."), { ...plain("ATTACHED-SECRET", "1.2"), headers: { "content-disposition": ["attachment"] } }] },
      [listed],
    );
    expect((await a.read(ref))!.text).toBe("Visible body.");
    expect(await a.listAttachments(ref)).toEqual([{ partName: "1.2", name: "", mimeType: "text/plain", size: 17 }]);
  });

  it("the disposition check is case-insensitive and tolerates parameters; an inline part stays body", async () => {
    const { a, ref } = await withStructure({
      contentType: "multipart/mixed",
      parts: [
        { ...plain("Gone", "1.1"), headers: { "content-disposition": ['Attachment; filename=""'] } },
        { ...plain("Kept inline", "1.2"), headers: { "content-disposition": ["inline"] } },
      ],
    });
    expect((await a.read(ref))!.text).toBe("Kept inline");
  });

  it("asks the host for decoded headers, which carry the disposition", async () => {
    const { mailbox, ref } = await withStructure(plain("x"));
    const seen: unknown[] = [];
    const getFull = mailbox.messages.getFull;
    mailbox.messages.getFull = async (id, options) => (seen.push(options), getFull(id, options));
    await access(mailbox).read(ref);
    expect(seen).toEqual([{ decodeContent: true, decodeHeaders: true }]);
  });

  it("multipart/mixed: a plain intro and an independent HTML body both appear, in MIME order", async () => {
    const { a, ref } = await withStructure({ contentType: "multipart/mixed", parts: [plain("Intro line."), html("<p>HTML <b>body</b></p>")] });
    expect((await a.read(ref))!.text).toBe("Intro line.\nHTML body");
  });

  it("multipart/alternative with plain and HTML yields the plain text once, whatever the order", async () => {
    for (const parts of [[plain("Same text.", "1.1.1"), html("<p>Same text.</p>", "1.1.2")], [html("<p>Same text.</p>", "1.1.1"), plain("Same text.", "1.1.2")]]) {
      const { a, ref } = await withStructure({ contentType: "multipart/mixed", parts: [{ contentType: "multipart/alternative", parts }] });
      expect((await a.read(ref))!.text).toBe("Same text.");
    }
  });

  it("an alternative group inside mixed: its plain text, then the next independent part; HTML-only alternative is converted", async () => {
    const { a, ref } = await withStructure({
      contentType: "multipart/mixed",
      parts: [
        { contentType: "multipart/alternative", parts: [plain("First."), html("<p>First.</p>")] },
        { contentType: "multipart/related", parts: [html("<p>Second.</p>"), { contentType: "image/png", name: "logo.png", partName: "1.4" }] },
      ],
    });
    expect((await a.read(ref))!.text).toBe("First.\nSecond.");
  });
});

describe("MailAccess is read-only (AC-MAIL-1)", () => {
  it("exposes exactly the read methods and calls no mutating API", async () => {
    const { mailbox } = standardMailbox();
    const a = access(mailbox);
    expect(Object.keys(a).sort()).toEqual(["getAttachment", "listAttachments", "listFolders", "read", "search"]);
    await a.search({});
    expect(mailbox.effectCount).toBe(0);
  });
});

describe("MailAccess logging", () => {
  it("logs structured counts only: no subject, address or attachment name", async () => {
    const { mailbox, uids } = standardMailbox();
    const lines: string[] = [];
    const sink = (level: string) => (message: string, fields?: Record<string, unknown>) => void lines.push(JSON.stringify([level, message, fields]));
    const logger = { debug: sink("debug"), info: sink("info"), warn: sink("warn"), error: sink("error") };
    const a = access(mailbox, { logger });
    const ref = (await a.search({}))[0]!.ref;
    await a.read(ref);
    await a.listAttachments((await issueRefs(mailbox)).get(uids.report)!);
    const text = lines.join("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const secret of ["Hello", "Report", "alice@example.test", "report.pdf", "Plain body"]) expect(text).not.toContain(secret);
  });
});

describe("MailAccess copy probe races a deletion between the listing and the probe", () => {
  /** The mailbox with `hook` run before the n-th call (1-based) of `messages.query` / `messages.list`. */
  const hooked = (mailbox: FakeMailbox, on: "query" | "list", n: number, hook: () => void): ThunderbirdMailApi => {
    let calls = 0;
    const call = mailbox.messages[on];
    return {
      accounts: mailbox.accounts,
      folders: mailbox.folders,
      messageDisplay: mailbox.messageDisplay,
      mailTabs: mailbox.mailTabs,
      messages: {
        ...mailbox.messages,
        [on]: async (arg: never) => {
          if (++calls === n) hook();
          return (call as (a: never) => Promise<unknown>)(arg);
        },
      },
    };
  };

  it("by Message-ID: the original deleted after the listing and before the probe: its ref carries no count (copies 0: not observed), and resolves to neither the copy nor a move", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
    const a = mailbox.add("acct", "/Inbox", { headerMessageId: "dup@x", date: 1_000, author: "a", subject: "dup", size: 5 });
    mailbox.copy(a, "acct", "/Archive");
    const api = hooked(mailbox, "query", 1, () => mailbox.delete(a));
    const resolver = createIdentityResolver(api);
    const [found, ...rest] = await createMailAccess(api, { resolver }).search({ folderPaths: ["/Inbox"] });
    expect(rest).toEqual([]);
    expect(found!.ref.folderPath).toBe("/Inbox");
    expect(found!.ref.copies).toBe(UNOBSERVED_COPIES);
    const outcome = await resolver.resolve(found!.ref);
    expect(["ambiguous", "missing"]).toContain(outcome.status);
  });

  it("by fingerprint (no Message-ID): no copies are counted, and the message deleted afterwards is not resolved", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
    const a = mailbox.add("acct", "/Inbox", { headerMessageId: "", date: 1_000, author: "a", subject: "dup", size: 5 });
    mailbox.copy(a, "acct", "/Archive");
    const api = hooked(mailbox, "list", 2, () => mailbox.delete(a)); // list 1 is the search's own listing of /Inbox
    const resolver = createIdentityResolver(api);
    const [found, ...rest] = await createMailAccess(api, { resolver }).search({ folderPaths: ["/Inbox"] });
    expect(rest).toEqual([]);
    expect("copies" in found!.ref).toBe(false);
    expect(["ambiguous", "missing"]).toContain((await resolver.resolve(found!.ref)).status);
  });

  it("only the deleted message loses its count: a sibling ref listed in the same search keeps its own", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
    const a = mailbox.add("acct", "/Inbox", { headerMessageId: "dup@x", date: 1_000, author: "a", subject: "dup", size: 5 });
    const b = mailbox.copy(a, "acct", "/Archive");
    const api = hooked(mailbox, "query", 1, () => mailbox.delete(a));
    const found = await createMailAccess(api, { resolver: createIdentityResolver(api) }).search({});
    // A was listed before it vanished, so it is still returned (a ref to a message that is gone), without a count (`copies: 0`, not observed); B has 1.
    const byFolder = new Map(found.map((s) => [s.ref.folderPath, s.ref.copies]));
    expect(byFolder.get("/Inbox")).toBe(UNOBSERVED_COPIES);
    expect(byFolder.get("/Archive")).toBe(1);
    expect(mailbox.has(b)).toBe(true);
  });
});

describe("MailAccess copy probes are lazy and bounded", () => {
  /** The mailbox with every `messages.query` counted and its overlap measured. */
  const metered = (mailbox: FakeMailbox, delayMs = 0) => {
    const stats = { queries: 0, inFlight: 0, maxInFlight: 0 };
    const api: ThunderbirdMailApi = {
      accounts: mailbox.accounts,
      folders: mailbox.folders,
      messageDisplay: mailbox.messageDisplay,
      mailTabs: mailbox.mailTabs,
      messages: {
        ...mailbox.messages,
        query: async (q) => {
          stats.queries++;
          stats.maxInFlight = Math.max(stats.maxInFlight, ++stats.inFlight);
          try {
            if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
            return await mailbox.messages.query(q);
          } finally {
            stats.inFlight--;
          }
        },
      },
    };
    return { api, stats };
  };
  const folderOf = (n: number) => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
    for (let i = 0; i < n; i++) mailbox.add("acct", "/Inbox", { headerMessageId: `m${i}@x`, date: 1_000 + i, author: "a", subject: `s${i}`, size: i });
    return mailbox;
  };

  it("read with countCopies:false issues no account-wide copy probe; the default read issues one", async () => {
    const mailbox = folderOf(3);
    const { api, stats } = metered(mailbox);
    const a = createMailAccess(api, { resolver: createIdentityResolver(api) });
    const [first] = await a.search({}, undefined, 1);
    const ref = first!.ref;
    const accountWide = () => stats.queries;
    const before = accountWide();
    const quiet = await a.read(ref, { countCopies: false });
    const quietQueries = accountWide() - before; // the resolver's own folder-scoped lookup only
    expect(quiet?.text).toBeDefined();
    expect(quiet?.ref.copies).toBe(ref.copies); // the resolver's ref keeps the count the caller's ref carried
    const mid = accountWide();
    await a.read(ref);
    expect(accountWide() - mid).toBe(quietQueries + 1); // exactly the one probe more
  });

  it("limit 1 over a 50-message folder probes the one message returned: at most 1 copy query", async () => {
    const mailbox = folderOf(50);
    const { api, stats } = metered(mailbox);
    const found = await createMailAccess(api, { resolver: createIdentityResolver(api) }).search({}, undefined, 1);
    expect(found).toHaveLength(1);
    expect(found[0]!.ref.copies).toBe(1);
    expect(stats.queries).toBeLessThanOrEqual(1);
  });

  it("an unbounded search over 50 messages runs the probes concurrently, but never more than 4 at once", async () => {
    const { api, stats } = metered(folderOf(50), 2);
    const found = await createMailAccess(api, { resolver: createIdentityResolver(api) }).search({});
    expect(found).toHaveLength(50);
    expect(found.every((s) => s.ref.copies === 1)).toBe(true);
    expect(stats.queries).toBe(50);
    expect(stats.maxInFlight).toBeGreaterThan(1);
    expect(stats.maxInFlight).toBeLessThanOrEqual(4);
  });

  it("messages without a Message-ID get no copy count and no probe at all, however many are returned: no per-message query and no extra folder listing", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
    for (let i = 0; i < 20; i++) mailbox.add("acct", "/Inbox", { headerMessageId: "", date: 1_000 + i, author: "a", subject: `s${i}`, size: i });
    let lists = 0;
    const list = mailbox.messages.list.bind(mailbox.messages);
    mailbox.messages.list = async (folderId) => (lists++, list(folderId));
    const { api, stats } = metered(mailbox);
    const found = await createMailAccess(api, { resolver: createIdentityResolver(api) }).search({});
    expect(found).toHaveLength(20);
    expect(found.every((s) => s.ref.copies === undefined)).toBe(true);
    expect(stats.queries).toBe(0);
    expect(lists).toBe(2); // the search's own listing of the account's two folders
  });
});

describe("MailAccess.search with refs applies the account and folder filters to where the message is now", () => {
  it("a ref that moved outside the selected folder is not returned; one inside it is", async () => {
    const { mailbox, uids } = standardMailbox();
    const refs = await issueRefs(mailbox);
    const a = access(mailbox);
    const scoped = (folderPaths?: string[], accountIds?: string[]) => a.search({ refs: [refs.get(uids.hello)!, refs.get(uids.report)!], ...(folderPaths ? { folderPaths } : {}), ...(accountIds ? { accountIds } : {}) });
    expect((await scoped(["/Inbox"])).map((s) => s.subject).sort()).toEqual(["Hello", "Report"]);
    mailbox.moveUid(uids.hello, "acct", "/Archive"); // hello moved out of /Inbox
    expect((await scoped(["/Inbox"])).map((s) => s.subject)).toEqual(["Report"]);
    expect((await scoped(["/Archive"])).map((s) => s.subject)).toEqual(["Hello"]);
    expect((await scoped()).map((s) => s.subject).sort()).toEqual(["Hello", "Report"]);
    expect(await scoped(undefined, ["other-account"])).toEqual([]);
    expect((await scoped(["/Inbox"], ["acct"])).map((s) => s.subject)).toEqual(["Report"]);
  });
});

describe("MailAccess and the resolver cope with a very large folder (no argument-limit RangeError)", () => {
  const COUNT = 200_000;
  const folder: TbFolder = { id: "fid:/Big", accountId: "acct", path: "/Big", name: "Big" };
  const other: TbFolder = { id: "fid:/Other", accountId: "acct", path: "/Other", name: "Other" };
  /** A mailbox API whose `/Big` folder lists 200k headers in one page, built lazily (cheap objects, no fixture storage). */
  const bigApi = (): ThunderbirdMailApi => {
    const headers: TbHeader[] = [];
    for (let i = 0; i < COUNT; i++) headers.push({ id: i + 1, headerMessageId: i % 2 === 0 ? `m${i}@x` : "", folder, date: 1_000 + i, author: "a", subject: `s${i}`, size: i });
    const root: TbFolder = { id: "root", accountId: "acct", path: "/", name: "acct", isRoot: true, subFolders: [folder, other] };
    const unused = async (): Promise<never> => {
      throw new Error("not used");
    };
    return {
      accounts: { list: async () => [{ id: "acct", name: "acct", rootFolder: root }] },
      folders: { create: unused, getTagFolder: unused },
      messageDisplay: { open: unused },
      mailTabs: { query: unused, getSelectedMessages: unused, getSelectedFolders: unused, update: unused, create: unused },
      messages: {
        list: async (id) => ({ id: null, messages: id === folder.id ? headers : [] }),
        continueList: unused,
        query: async (q) => ({ id: null, messages: q.headerMessageId === undefined ? [] : headers.filter((h) => h.headerMessageId === q.headerMessageId) }),
        get: unused,
        getFull: unused,
        listAttachments: unused,
        getAttachmentFile: unused,
        move: unused,
        update: unused,
        tags: { list: unused, create: unused },
      },
    };
  };

  it("search over a 200k-message folder returns the newest messages", async () => {
    const api = bigApi();
    const found = await createMailAccess(api, { resolver: createIdentityResolver(api) }).search({}, undefined, 3);
    expect(found.map((s) => s.subject)).toEqual([`s${COUNT - 1}`, `s${COUNT - 2}`, `s${COUNT - 3}`]);
  }, 60_000);

  it("the resolver reads a 200k-message folder for a fingerprint-only ref in its own folder, and finds a Message-ID ref that moved by a header lookup", async () => {
    const api = bigApi();
    const resolver = createIdentityResolver(api);
    const odd = COUNT - 1; // no Message-ID
    const even = COUNT - 2; // has one
    const noId = (await createMailAccess(api, { resolver }).search({}, "s" + odd, 1))[0]!.ref;
    expect(noId.messageId).toBeUndefined();
    expect(noId.copies).toBeUndefined();
    expect(await resolver.resolve(noId)).toMatchObject({ status: "resolved", ref: { folderPath: "/Big" } });
    const withId = (await createMailAccess(api, { resolver }).search({}, "s" + even, 1))[0]!.ref;
    expect(withId.copies).toBe(1);
    // Its folder does not exist any more: the account is searched by the Message-ID (one query), not listed.
    expect(await resolver.resolve({ ...withId, folderPath: "/Gone" })).toMatchObject({ status: "resolved", moved: true, ref: { folderPath: "/Big" } });
    // A message without a Message-ID whose folder is gone is missing, and nothing is read to say so.
    expect(await resolver.resolve({ ...noId, folderPath: "/Gone" })).toEqual({ status: "missing" });
  }, 60_000);
});

describe("MailAccess body selection over the real Thunderbird message shape", () => {
  const plain = (body: string, partName = "1.1"): TbPart => ({ contentType: "text/plain", partName, body });
  const read = async (structure: TbPart) => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
    const uid = mailbox.add("acct", "/Inbox", { headerMessageId: "shape@x", date: 1_000, author: "a", subject: "s", size: 1, structure });
    const refs = await issueRefs(mailbox);
    return (await access(mailbox).read(refs.get(uid)!))!.text;
  };

  it("a message/rfc822 root with message headers and one text/plain child yields the body", async () => {
    const text = await read({
      contentType: "message/rfc822",
      partName: "",
      headers: { from: ["a@example.test"], subject: ["Hello"], "content-type": ["message/rfc822"] },
      parts: [{ ...plain("The real body.", "1"), headers: { "content-type": ["text/plain; charset=utf-8"] } }],
    });
    expect(text).toBe("The real body.");
  });

  it("multipart/mixed with an inline message/rfc822 part without a name: its text appears", async () => {
    const text = await read({
      contentType: "multipart/mixed",
      partName: "",
      parts: [
        plain("Please see below.", "1"),
        { contentType: "message/rfc822", partName: "2", headers: { "content-disposition": ["inline"] }, parts: [plain("FORWARDED-TEXT", "2.1")] },
      ],
    });
    expect(text).toContain("Please see below.");
    expect(text).toContain("FORWARDED-TEXT");
  });

  it('the same message/rfc822 part named "fwd.eml" is an attachment: its text does not appear', async () => {
    const text = await read({
      contentType: "multipart/mixed",
      partName: "",
      parts: [
        plain("Please see below.", "1"),
        { contentType: "message/rfc822", partName: "2", name: "fwd.eml", headers: { "content-disposition": ["inline"] }, parts: [plain("FORWARDED-TEXT", "2.1")] },
      ],
    });
    expect(text).toBe("Please see below.");
  });

  it("header keys are read case-insensitively: a mixed-case Content-Disposition: attachment excludes the part", async () => {
    const text = await read({
      contentType: "multipart/mixed",
      parts: [plain("Visible.", "1"), { ...plain("HIDDEN-ATTACHED", "2"), headers: { "Content-Disposition": ["attachment"] } }],
    });
    expect(text).toBe("Visible.");
  });
});

describe("MailAccess cancellation: a fired signal issues no further host call", () => {
  /** A mailbox of `perFolder` messages in each of `folders` folders, pages of 4; `onCall` runs before the matching host call. */
  function paged(folders: number, perFolder: number) {
    const mailbox = new FakeMailbox().addAccount("acct");
    for (let f = 0; f < folders; f++) {
      mailbox.addFolder("acct", `/F${f}`);
      for (let i = 0; i < perFolder; i++) mailbox.add("acct", `/F${f}`, { headerMessageId: `m${f}-${i}@x`, date: 1_000 + f * 100 + i, author: "a", subject: `s${f}-${i}`, size: i });
    }
    mailbox.pageSize = 4;
    return mailbox;
  }
  /** Counts host calls and fires `controller` on the `n`th call to `name` (before it is served). */
  function watch(mailbox: FakeMailbox, controller: AbortController, name: "list" | "continueList" | "query" | "getFull", n: number) {
    const counts = { list: 0, continueList: 0, query: 0, getFull: 0 };
    const messages = mailbox.messages as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const key of Object.keys(counts) as Array<keyof typeof counts>) {
      const original = messages[key]!.bind(mailbox.messages);
      messages[key] = async (...args) => {
        counts[key]++;
        if (key === name && counts[key] === n) controller.abort();
        return original(...args);
      };
    }
    return counts;
  }

  it("stop during a multi-page listing: no further page call, and the search rejects with the abort error", async () => {
    const mailbox = paged(1, 12); // 3 pages
    const controller = new AbortController();
    const counts = watch(mailbox, controller, "list", 1);
    await expect(access(mailbox).search({}, undefined, undefined, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(counts.continueList).toBe(0);
  });

  it("stop after the first continuation: the second continuation is never issued", async () => {
    const mailbox = paged(1, 12);
    const controller = new AbortController();
    const counts = watch(mailbox, controller, "continueList", 1);
    await expect(access(mailbox).search({}, undefined, undefined, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(counts.continueList).toBe(1);
  });

  it("stop while listing a folder: the next folder is not listed", async () => {
    const mailbox = paged(3, 2);
    const controller = new AbortController();
    const counts = watch(mailbox, controller, "list", 1);
    await expect(access(mailbox).search({}, undefined, undefined, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(counts.list).toBe(1);
  });

  it("stop during the copy probes: no further probe job starts (a bound of 4 would otherwise start four)", async () => {
    const mailbox = paged(1, 8);
    const controller = new AbortController();
    const counts = watch(mailbox, controller, "query", 1);
    await expect(access(mailbox).search({}, undefined, 8, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(counts.query).toBe(1);
  });

  it("stop between the probes' pages of one job: the job's next page is not requested", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Copy");
    for (let i = 0; i < 6; i++) mailbox.add("acct", i % 2 === 0 ? "/Inbox" : "/Copy", { headerMessageId: "same@x", date: 1_000, author: "a", subject: "same", size: 1 });
    mailbox.pageSize = 2;
    const controller = new AbortController();
    const counts = watch(mailbox, controller, "query", 1);
    await expect(access(mailbox).search({}, undefined, 1, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(counts.continueList).toBe(2); // the two folders' listings (one continuation each); the probe's 3 pages would add 2 more
  });

  it("a signal that never fires changes nothing, and a signal fired before the call issues no host call at all", async () => {
    const mailbox = paged(2, 5);
    const quiet = await access(mailbox).search({}, undefined, undefined, { signal: new AbortController().signal });
    expect(quiet).toHaveLength(10);
    const controller = new AbortController();
    controller.abort();
    const counts = watch(mailbox, controller, "list", 99);
    await expect(access(mailbox).search({}, undefined, undefined, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    const [one] = quiet;
    await expect(access(mailbox).read(one!.ref, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(counts).toEqual({ list: 0, continueList: 0, query: 0, getFull: 0 });
  });

  it("read: a stop before the body is fetched fetches nothing", async () => {
    const { mailbox } = standardMailbox();
    const [first] = await access(mailbox).search({}, "Hello");
    const controller = new AbortController();
    const counts = watch(mailbox, controller, "getFull", 99);
    const a = access(mailbox);
    const read = a.read(first!.ref, { countCopies: false, signal: controller.signal });
    controller.abort();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
    expect(counts.getFull).toBe(0);
  });
  describe("identity reconciliation of a fingerprint-only ref is stopped by the caller's signal", () => {
    /** `n` messages with no Message-ID in /Inbox, pages of 2; the ref comes from a search made before any watching starts. */
    async function noMessageId(n: number) {
      const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
      mailbox.pageSize = 2;
      for (let i = 0; i < n; i++) mailbox.add("acct", "/Inbox", { headerMessageId: "", date: 1_000 + i, author: "a", subject: `s${i}`, size: i });
      const [target] = await access(mailbox).search({}, "s0", 1);
      expect(target!.ref.messageId).toBeUndefined();
      return { mailbox, ref: target!.ref };
    }
    /** Counts every host message call from now on and fires `controller` on the first `name` call. */
    function spy(mailbox: FakeMailbox, controller: AbortController, name: "list" | "continueList") {
      const counts: Record<string, number> = {};
      const messages = mailbox.messages as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      for (const key of ["list", "continueList", "query", "get", "getFull"]) {
        const original = messages[key]!.bind(mailbox.messages);
        counts[key] = 0;
        messages[key] = async (...args) => {
          if (++counts[key]! === 1 && key === name) controller.abort();
          return original(...args);
        };
      }
      return counts;
    }

    it("read: aborted while the resolver lists the ref's folder, no further page and no messages.get follow", async () => {
      const { mailbox, ref } = await noMessageId(8);
      const controller = new AbortController();
      const counts = spy(mailbox, controller, "list");
      await expect(access(mailbox).read(ref, { countCopies: false, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
      expect(counts).toEqual({ list: 1, continueList: 0, query: 0, get: 0, getFull: 0 });
    });

    it("read: aborted while the resolver's last page is served, the fetch that follows the resolution is not issued", async () => {
      const { mailbox, ref } = await noMessageId(2); // one page: the abort lands on the resolver's last call
      const controller = new AbortController();
      const counts = spy(mailbox, controller, "list");
      await expect(access(mailbox).read(ref, { countCopies: false, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
      expect(counts).toEqual({ list: 1, continueList: 0, query: 0, get: 0, getFull: 0 });
    });

    it("search by refs: aborted during the first ref's reconciliation, nothing is paged or fetched after it", async () => {
      const { mailbox, ref } = await noMessageId(8);
      const controller = new AbortController();
      const counts = spy(mailbox, controller, "list");
      await expect(access(mailbox).search({ refs: [ref, ref] }, undefined, undefined, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
      expect(counts).toEqual({ list: 1, continueList: 0, query: 0, get: 0, getFull: 0 });
    });

    it("a ref whose folder is gone resolves missing with no host message call at all: there is no account-wide scan to stop", async () => {
      const { mailbox, ref } = await noMessageId(8);
      const counts = spy(mailbox, new AbortController(), "list");
      expect(await createIdentityResolver(mailbox).resolve({ ...ref, folderPath: "/Gone" })).toEqual({ status: "missing" });
      expect(counts).toEqual({ list: 0, continueList: 0, query: 0, get: 0, getFull: 0 });
    });

    it("without a signal the same read goes through", async () => {
      const { mailbox, ref } = await noMessageId(8);
      expect(await access(mailbox).read(ref, { countCopies: false })).toMatchObject({ subject: "s0" });
    });
  });
});

describe("copy probes: the first failure stops the pool", () => {
  /** `count` distinct messages; `query` fails on its first call, the other probes finish later (after `lateMs`). */
  function failing(count: number, lateMs = 15) {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
    for (let i = 0; i < count; i++) mailbox.add("acct", "/Inbox", { headerMessageId: `m${i}@x`, date: 1_000 + i, author: "a", subject: `s${i}`, size: i });
    const messages = mailbox.messages as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const original = messages.query!.bind(mailbox.messages);
    const seen = { started: 0, finished: 0 };
    messages.query = async (...args) => {
      const n = ++seen.started;
      if (n === 1) throw new Error("probe failed");
      await new Promise((r) => setTimeout(r, lateMs));
      const result = await original(...args);
      seen.finished++;
      return result;
    };
    return { mailbox, seen };
  }

  it("no job is dequeued after the first failure: only the probes already running (the bound) were started", async () => {
    const { mailbox, seen } = failing(10);
    await expect(access(mailbox).search({})).rejects.toThrow("probe failed");
    await new Promise((r) => setTimeout(r, 60)); // anything that would still start has started by now
    expect(seen.started).toBe(COPY_PROBE_CONCURRENCY);
  });

  it("the call rejects only after the probes already running have settled", async () => {
    const { mailbox, seen } = failing(10);
    await expect(access(mailbox).search({})).rejects.toThrow("probe failed");
    expect(seen.finished).toBe(COPY_PROBE_CONCURRENCY - 1); // not abandoned in flight
  });
});

describe("unresolved refs are reported, not skipped, when the caller asks", () => {
  /** Two identical copies in one folder (their refs are ambiguous), one plain message, and a message that is deleted after its ref was issued. */
  async function world() {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
    const copy = { headerMessageId: "twin@x", date: 2_000, author: "a", subject: "twin", size: 7 };
    mailbox.add("acct", "/Inbox", copy);
    mailbox.add("acct", "/Inbox", copy);
    const solo = mailbox.add("acct", "/Inbox", { headerMessageId: "solo@x", date: 1_000, author: "a", subject: "solo", size: 8 });
    const issued = await access(mailbox).search({});
    return { mailbox, solo, issued, twins: issued.filter((s) => s.subject === "twin"), soloSummary: issued.find((s) => s.subject === "solo")! };
  }

  it("search by refs calls onUnresolved with the ref and the reason; the returned list is the same with or without it", async () => {
    const { mailbox, twins, soloSummary } = await world();
    const refs = [twins[0]!.ref, soloSummary.ref];
    const reported: Array<[unknown, string]> = [];
    const withCallback = await access(mailbox).search({ refs }, undefined, undefined, { onUnresolved: (ref, reason) => reported.push([ref, reason]) });
    const without = await access(mailbox).search({ refs });
    expect(withCallback.map((s) => s.subject)).toEqual(["solo"]);
    expect(without).toEqual(withCallback);
    expect(reported).toEqual([[twins[0]!.ref, "ambiguous"]]);
  });

  it("a ref whose message is gone is reported as missing", async () => {
    const { mailbox, soloSummary, solo } = await world();
    mailbox.delete(solo);
    const reported: string[] = [];
    expect(await access(mailbox).search({ refs: [soloSummary.ref] }, undefined, undefined, { onUnresolved: (_ref, reason) => reported.push(reason) })).toEqual([]);
    expect(reported).toEqual(["missing"]);
  });

  it("read returns null by default and throws MailUnresolvedError with the reason when asked to", async () => {
    const { mailbox, twins, soloSummary, solo } = await world();
    const a = access(mailbox);
    expect(await a.read(twins[0]!.ref)).toBeNull();
    await expect(a.read(twins[0]!.ref, { throwUnresolved: true })).rejects.toMatchObject({ name: "MailUnresolvedError", reason: "ambiguous" });
    mailbox.delete(solo);
    expect(await a.read(soloSummary.ref)).toBeNull();
    await expect(a.read(soloSummary.ref, { throwUnresolved: true })).rejects.toMatchObject({ name: "MailUnresolvedError", reason: "missing" });
  });
});

describe("MailAccess.search countCopies (S9: enumeration without copy probes)", () => {
  it("countCopies: false returns the same messages with refs that carry no copy count and issues no probe query; the default counts them", async () => {
    const { mailbox } = standardMailbox();
    const a = access(mailbox);
    const counted = await a.search({});
    expect(counted.every((s) => s.ref.copies === 1)).toBe(true);
    let queries = 0;
    const query = mailbox.messages.query;
    mailbox.messages.query = async (q) => (queries++, query(q));
    const plain = await a.search({}, undefined, undefined, { countCopies: false });
    expect(plain.map((s) => s.subject)).toEqual(counted.map((s) => s.subject));
    expect(plain.every((s) => s.ref.copies === undefined)).toBe(true);
    expect(queries).toBe(0);
    await a.search({});
    expect(queries).toBeGreaterThan(0); // the probe is what the default does, so the zero above means something
    // A message read on its own gets its copies counted then (the default of `read`).
    expect((await a.read(plain[0]!.ref))!.ref.copies).toBe(1);
  });
});

// Same-session observation rule (class xxiii): a copy count vouches for the message it was counted for only when the probe saw THAT message (its
// numeric id in its folder). A sibling in the same folder is not that message: two identical copies in one folder, one deleted between the listing
// and the probe, used to give the deleted one the survivor's count, and its ref then resolved to the survivor as if it were the original.
describe("copy probes count a message only when they observe it", () => {
  const withHook = (mailbox: FakeMailbox, on: "query" | "getFull", n: number, hook: () => void): ThunderbirdMailApi => {
    let calls = 0;
    const call = mailbox.messages[on] as (...a: never[]) => Promise<unknown>;
    return {
      accounts: mailbox.accounts,
      folders: mailbox.folders,
      messageDisplay: mailbox.messageDisplay,
      mailTabs: mailbox.mailTabs,
      messages: {
        ...mailbox.messages,
        [on]: async (...args: never[]) => {
          const out = await call(...args);
          if (++calls === n) hook();
          return out;
        },
      },
    } as ThunderbirdMailApi;
  };
  const beforeProbe = (mailbox: FakeMailbox, hook: () => void): ThunderbirdMailApi => {
    // The first `messages.query` of a listing search is its first copy probe: run `hook` just before it.
    let calls = 0;
    const query = mailbox.messages.query;
    return { ...withHook(mailbox, "getFull", Number.POSITIVE_INFINITY, () => {}), messages: { ...mailbox.messages, query: async (q: never) => (++calls === 1 && hook(), query(q)) } } as ThunderbirdMailApi;
  };

  it("two identical copies in ONE folder, one deleted between the listing and the probe: the deleted one gets no count, and its ref never resolves to the survivor", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
    const a = mailbox.add("acct", "/Inbox", { headerMessageId: "dup@x", date: 1_000, author: "a", subject: "dup", size: 5 });
    const b = mailbox.copy(a, "acct", "/Inbox");
    const idOfA = mailbox.numericId(a);
    const api = beforeProbe(mailbox, () => mailbox.delete(a));
    const resolver = createIdentityResolver(api);
    const found = await createMailAccess(api, { resolver }).search({});
    const refA = found.find((s) => s.ref.lastNumericId === idOfA)!.ref;
    const refB = found.find((s) => s.ref.lastNumericId === mailbox.numericId(b))!.ref;
    expect(refA.copies).toBe(UNOBSERVED_COPIES);
    expect(refB.copies).toBe(1);
    const outcome = await resolver.resolve(refA);
    expect(outcome.status).not.toBe("resolved");
    // The survivor's own ref still resolves to it.
    expect(await resolver.resolve(refB)).toMatchObject({ status: "resolved", ref: { lastNumericId: mailbox.numericId(b) } });
  });

  it("read: the message deleted between its resolution and the probe is returned with no count, and its ref does not resolve to the identical survivor", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
    const a = mailbox.add("acct", "/Inbox", { headerMessageId: "dup@x", date: 1_000, author: "a", subject: "dup", size: 5, text: "body" });
    const [listed] = await createMailAccess(mailbox, { resolver: createIdentityResolver(mailbox) }).search({}, undefined, undefined, { countCopies: false });
    expect(listed!.ref.copies).toBeUndefined(); // a listing ref: never probed
    // After the read resolved and fetched a, and before its probe: an identical copy appears in the same folder and a is deleted.
    const api = withHook(mailbox, "getFull", 1, () => {
      mailbox.copy(a, "acct", "/Inbox");
      mailbox.delete(a);
    });
    const resolver = createIdentityResolver(api);
    const message = await createMailAccess(api, { resolver }).read(listed!.ref);
    expect(message?.text).toBe("body");
    expect(message!.ref.copies).toBe(UNOBSERVED_COPIES);
    expect((await resolver.resolve(message!.ref)).status).not.toBe("resolved");
  });

  it("property: whichever identical copies are deleted between the listing and the probe, a deleted one is never counted nor resolved, a surviving one is counted exactly", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.nat(2), { minLength: 1, maxLength: 5 }), fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }), async (placement, gone) => {
        const folders = ["/F0", "/F1", "/F2"];
        const mailbox = new FakeMailbox().addAccount("acct");
        for (const f of folders) mailbox.addFolder("acct", f);
        const uids: number[] = [];
        placement.forEach((f, i) => uids.push(i === 0 ? mailbox.add("acct", folders[f]!, { headerMessageId: "dup@x", date: 1_000, author: "a", subject: "dup", size: 5 }) : mailbox.copy(uids[0]!, "acct", folders[f]!)));
        const ids = new Map(uids.map((u) => [mailbox.numericId(u), u] as const));
        const deleted = uids.filter((_, i) => gone[i]);
        const api = beforeProbe(mailbox, () => deleted.forEach((u) => mailbox.delete(u)));
        const resolver = createIdentityResolver(api);
        const found = await createMailAccess(api, { resolver }).search({});
        expect(found).toHaveLength(uids.length);
        const live = uids.length - deleted.length;
        for (const s of found) {
          const uid = ids.get(s.ref.lastNumericId)!;
          if (deleted.includes(uid)) {
            expect(s.ref.copies).toBe(UNOBSERVED_COPIES);
            expect((await resolver.resolve(s.ref)).status).not.toBe("resolved");
          } else expect(s.ref.copies).toBe(live);
        }
      }),
      { numRuns: 200 },
    );
  });
});
