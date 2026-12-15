// E2': indexing lists only the folders the user chose. A per-message header lookup by Message-ID (`messages.query` with `headerMessageId`) returns the
// copies of a message the user already chose and lists no folder: it is not enumeration (AC-ONB-7, spec Amendments 2026-12-15). For a message without a
// Message-ID nothing outside its own folder is read at all; a message is embedded where it IS when it is embedded, never after it left the chosen folders.
import { describe, expect, it } from "vitest";
import { scopeContainsLocation } from "../../src/application";
import { FakeMailbox } from "../doubles/mailbox";
import { rig } from "./index-rig";

const waitDone = async (r: ReturnType<typeof rig>) => {
  await r.jobs.idle();
  await r.flush();
};

/** Records every folder the host was asked to list and every query it was asked to answer. */
function spy(mailbox: FakeMailbox) {
  const listed: string[] = [];
  const queries: Array<{ folderId?: string; accountId?: string; headerMessageId?: string }> = [];
  const list = mailbox.messages.list.bind(mailbox.messages);
  const query = mailbox.messages.query.bind(mailbox.messages);
  mailbox.messages.list = async (folderId) => {
    listed.push(folderId);
    return list(folderId);
  };
  mailbox.messages.query = async (q) => {
    queries.push({ ...(q.folderId === undefined ? {} : { folderId: q.folderId }), ...(q.accountId === undefined ? {} : { accountId: q.accountId }), ...(q.headerMessageId === undefined ? {} : { headerMessageId: q.headerMessageId }) });
    return query(q);
  };
  return { listed, queries };
}

const noId = (n: number) => ({ headerMessageId: "", date: Date.UTC(2026, 10, n), author: "a@x.test", subject: `no id ${n}`, size: 10 + n, text: `body ${n}` });

describe("indexing never lists an unselected folder to count copies", () => {
  it("a message without a Message-ID in the chosen folder A whose twin sits in the unchosen folder B: B is neither listed nor queried", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
    const uid = mailbox.add("acct", "/Inbox", noId(1));
    mailbox.copy(uid, "acct", "/Archive");
    mailbox.add("acct", "/Inbox", noId(2));
    const r = rig({ mailbox });
    const seen = spy(mailbox);

    const started = await r.indexing.start({ scope: { folders: [{ accountId: "acct", path: "/Inbox" }] } }, r.interactive());
    expect(started.status).toBe("started");
    await waitDone(r);

    expect(await r.vectors.count()).toBe(2);
    expect(seen.listed.length).toBeGreaterThan(0);
    expect(seen.listed.every((id) => id === "fid:acct|/Inbox")).toBe(true);
    expect(seen.listed.some((id) => id.includes("/Archive"))).toBe(false);
  });

  it("messages with a Message-ID: copies are counted by a header lookup per message (no folder is listed), and the copy evidence is recorded", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
    const r = rig({ mailbox });
    const uids = r.addMessages(5);
    mailbox.copy(uids[0]!, "acct", "/Archive");
    const seen = spy(mailbox);

    await r.indexing.start({ scope: { folders: [{ accountId: "acct", path: "/Inbox" }] } }, r.interactive());
    await waitDone(r);

    expect(await r.vectors.count()).toBe(5);
    expect(seen.queries.length).toBeGreaterThan(0);
    // Every query is either the resolver's own-folder read or a header lookup for one chosen message; none enumerates.
    expect(seen.queries.every((q) => q.headerMessageId !== undefined && (q.folderId === "fid:acct|/Inbox" || q.accountId === "acct"))).toBe(true);
    expect(seen.listed.some((id) => id.includes("/Archive"))).toBe(false);
    const copies = (await r.vectors.list()).map((v) => (v.metadata.ref as { copies?: number }).copies).sort();
    expect(copies).toEqual([1, 1, 1, 1, 2]);
  });

  it("the folder reads do not grow with the number of messages: no per-message pass over the mailbox", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
    for (let n = 1; n <= 12; n++) mailbox.add("acct", "/Inbox", noId(n));
    const r = rig({ mailbox });
    const seen = spy(mailbox);
    await r.indexing.start({ scope: { folders: [{ accountId: "acct", path: "/Inbox" }] } }, r.interactive());
    await waitDone(r);
    expect(await r.vectors.count()).toBe(12);
    // Listing the chosen folder to select, and the resolver's own-folder read per message (twice: read and revalidation): bounded by messages, never by messages x folders of the account.
    expect(seen.listed.filter((id) => id.includes("/Archive"))).toEqual([]);
    // Two own-folder reads per message: the read, and the re-resolution right before the send (E2').
    expect(seen.listed.length).toBeLessThanOrEqual(1 + 2 * 12);
  });
});

describe("scopeContainsLocation: a message is judged where it is now", () => {
  const ref = (accountId: string, folderPath: string) => ({ accountId, folderPath });
  it("applies every constraint the scope names, and names none for a scope of refs only", () => {
    expect(scopeContainsLocation(undefined, ref("a", "/x"))).toBe(true);
    expect(scopeContainsLocation({ folders: [{ accountId: "a", path: "/Inbox" }] }, ref("a", "/Inbox"))).toBe(true);
    expect(scopeContainsLocation({ folders: [{ accountId: "a", path: "/Inbox" }] }, ref("a", "/Archive"))).toBe(false);
    expect(scopeContainsLocation({ folders: [{ accountId: "a", path: "/Inbox" }] }, ref("b", "/Inbox"))).toBe(false);
    expect(scopeContainsLocation({ accountIds: ["a"], folderPaths: ["/Inbox"] }, ref("a", "/Inbox"))).toBe(true);
    expect(scopeContainsLocation({ accountIds: ["a"], folderPaths: ["/Inbox"] }, ref("a", "/Archive"))).toBe(false);
    expect(scopeContainsLocation({ refs: [] }, ref("a", "/anywhere"))).toBe(true);
  });
});

describe("a message that leaves the chosen folders while the batch reads another is not sent (E2')", () => {
  it("message 1 is moved out of scope while message 2 is being read: its text is absent from the embed request and it is counted as skipped", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
    const r = rig({ mailbox, batchSize: 2 });
    const [first] = r.addMessages(2);
    // The read of the second message is the moment the first one is moved to a folder the user did not choose.
    const getFull = mailbox.messages.getFull.bind(mailbox.messages);
    let reads = 0;
    mailbox.messages.getFull = async (id) => {
      reads++;
      if (reads === 2) mailbox.moveUid(first!, "acct", "/Archive");
      return getFull(id);
    };
    const started = await r.indexing.start({ scope: { folders: [{ accountId: "acct", path: "/Inbox" }] } }, r.interactive());
    expect(started.status).toBe("started");
    await waitDone(r);
    expect(reads).toBe(2);
    expect(r.embedder.inputs).toHaveLength(1);
    expect(r.embedder.inputs.join("\n")).not.toContain("Body of message 1");
    expect(r.embedder.inputs.join("\n")).toContain("Body of message 2");
    const job = (await r.jobs.list())[0]!;
    expect(job.status).toBe("done");
    expect(job.counts.skipped).toBe(1);
    expect(job.counts.embedded).toBe(1);
    expect(await r.vectors.count()).toBe(1);
  });
});
