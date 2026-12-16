import { describe, expect, it } from "vitest";
import { createMailActions, createMailOpener } from "../../../src/adapters/thunderbird";
import { issueRefs, standardMailbox } from "../../doubles/mailbox";

describe("MailActions adapter: move and createFolder (AC-MAIL-6, spec Decision 13)", () => {
  it("move sends the ref's numeric id and the target folder's id, and the message lands there", async () => {
    const { mailbox, uids } = standardMailbox();
    const ref = (await issueRefs(mailbox)).get(uids.hello)!;
    await createMailActions(mailbox).move(ref, { accountId: "acct", path: "/Archive" });
    expect(mailbox.calls.move).toEqual([{ ids: [mailbox.numericId(uids.hello)], folderId: "fid:acct|/Archive" }]);
    expect(mailbox.folderOf(uids.hello)).toEqual({ accountId: "acct", path: "/Archive" });
  });

  it("move refuses a virtual or unknown target folder, with no API call", async () => {
    const { mailbox, uids } = standardMailbox();
    const ref = (await issueRefs(mailbox)).get(uids.hello)!;
    const actions = createMailActions(mailbox);
    await expect(actions.move(ref, { accountId: "acct", path: "/Starred" })).rejects.toThrow(/folder not found/);
    await expect(actions.move(ref, { accountId: "acct", path: "/Nowhere" })).rejects.toThrow(/folder not found/);
    expect(mailbox.calls.move).toEqual([]);
  });

  it("createFolder creates a subfolder of the parent and returns its account and path", async () => {
    const { mailbox } = standardMailbox();
    const created = await createMailActions(mailbox).createFolder({ accountId: "acct", path: "/Archive" }, "2026");
    expect(created).toEqual({ accountId: "acct", path: "/Archive/2026" });
    expect(mailbox.calls.create).toEqual([{ parent: "fid:acct|/Archive", name: "2026" }]);
    // The new folder is a real folder: it can be a move target.
    const ref = (await issueRefs(mailbox)).values().next().value!;
    await createMailActions(mailbox).move(ref, created);
    expect(mailbox.calls.move).toHaveLength(1);
  });

  it("createFolder accepts an account's root as the parent, and refuses a parent that is neither a real folder nor the root", async () => {
    const { mailbox } = standardMailbox();
    const actions = createMailActions(mailbox);
    const created = await actions.createFolder({ accountId: "acct", path: "/" }, "Projects");
    expect(created).toEqual({ accountId: "acct", path: "/Projects" });
    expect(mailbox.calls.create).toEqual([{ parent: "root:acct", name: "Projects" }]);
    // The new top-level folder is a real folder: a move target and a parent in turn.
    expect(await actions.createFolder(created, "2026")).toEqual({ accountId: "acct", path: "/Projects/2026" });
    // The root of an account that does not exist, and a root path under another account's id, are refused before any call.
    await expect(actions.createFolder({ accountId: "nobody", path: "/" }, "x")).rejects.toThrow(/folder not found/);
    await expect(actions.createFolder({ accountId: "acct", path: "" }, "x")).rejects.toThrow(/folder not found/);
    expect(mailbox.calls.create).toHaveLength(2);
  });

  it("createFolder validates the name and the parent before any API call", async () => {
    const { mailbox } = standardMailbox();
    const actions = createMailActions(mailbox);
    for (const bad of ["", "  ", "a/b", "a\\b"]) await expect(actions.createFolder({ accountId: "acct", path: "/Archive" }, bad)).rejects.toThrow(/folder name/);
    await expect(actions.createFolder({ accountId: "acct", path: "/Starred" }, "x")).rejects.toThrow(/folder not found/);
    expect(mailbox.calls.create).toEqual([]);
  });

  it("addTag defines the tag when the host does not know it, then adds the key and keeps every other tag (AC-TAG-1)", async () => {
    const { mailbox, uids } = standardMailbox();
    mailbox.setTags(uids.hello, ["$label1"]);
    const refs = await issueRefs(mailbox);
    const actions = createMailActions(mailbox);
    await actions.addTag([refs.get(uids.hello)!, refs.get(uids.report)!], "tbas_result");
    expect(mailbox.calls.tagCreate).toEqual([{ key: "tbas_result", tag: "Agent result" }]);
    expect(mailbox.tagsOf(uids.hello)).toEqual(["$label1", "tbas_result"]);
    expect(mailbox.tagsOf(uids.report)).toEqual(["tbas_result"]);
    expect(mailbox.tagsOf(uids.old)).toEqual([]);
    // Defined once: a second call neither re-creates the tag nor rewrites a message that already carries it.
    const writes = mailbox.calls.update.length;
    await actions.addTag([refs.get(uids.hello)!], "tbas_result");
    expect(mailbox.calls.tagCreate).toHaveLength(1);
    expect(mailbox.calls.update).toHaveLength(writes);
  });

  it("removeTag removes only the key, writes only messages that carry it, and never defines or deletes a tag (AC-TAG-1)", async () => {
    const { mailbox, uids } = standardMailbox();
    mailbox.setTags(uids.hello, ["$label2", "tbas_result"]);
    const refs = await issueRefs(mailbox);
    await createMailActions(mailbox).removeTag([refs.get(uids.hello)!, refs.get(uids.old)!], "tbas_result");
    expect(mailbox.tagsOf(uids.hello)).toEqual(["$label2"]);
    expect(mailbox.calls.update).toHaveLength(1);
    expect(mailbox.calls.tagCreate).toEqual([]);
  });

  it("the double rejects a key outside [a-z0-9_] (a leading $ included), so a malformed result tag cannot pass unnoticed (AC-TAG-1)", async () => {
    const { mailbox, uids } = standardMailbox();
    const ref = (await issueRefs(mailbox)).get(uids.hello)!;
    for (const bad of ["Tbas_Result", "tbas result", "tbas-result", "tbas/result", "", "tbas_resu(lt)", "$tbas_result"]) {
      await expect(createMailActions(mailbox).addTag([ref], bad), bad).rejects.toThrow(/invalid tag key/);
    }
    expect(mailbox.tagsOf(uids.hello)).toEqual([]);
  });

  it("checks fresh header identity and folder after its reads before a restricted update", async () => {
    for (const change of ["folder", "identity"] as const) {
      const { mailbox, uids } = standardMailbox();
      const ref = (await issueRefs(mailbox)).get(uids.hello)!;
      const get = mailbox.messages.get.bind(mailbox.messages);
      let reads = 0;
      mailbox.messages.get = async (id) => {
        const header = await get(id);
        if (++reads === 2) return change === "folder" ? { ...header, folder: { ...header.folder!, path: "/Archive" } } : { ...header, subject: "different" };
        return header;
      };
      await expect(createMailActions(mailbox).addTag([ref], "tbas_result", { live: () => true, current: async () => true })).rejects.toThrow("tag authorization");
      expect(mailbox.calls.update).toEqual([]);
    }
  });

  it("rechecks approval before every restricted update, including after earlier writes", async () => {
    const { mailbox, uids } = standardMailbox();
    const refs = await issueRefs(mailbox);
    let live = true;
    mailbox.beforeUpdate = () => { live = false; };
    await expect(createMailActions(mailbox).addTag([refs.get(uids.hello)!, refs.get(uids.report)!], "tbas_result", { live: () => live, current: async () => live })).rejects.toThrow("tag authorization");
    expect(mailbox.calls.update).toHaveLength(1);
    expect(mailbox.tagsOf(uids.report)).toEqual([]);
  });

  describe("a tag the user sets between the adapter's read and its write (messages.update replaces the whole list)", () => {
    /** `onGet(n, uid)` runs after the n-th (1-based) `messages.get` returned: the moment the adapter holds a list that is about to be stale. */
    const racing = (mailbox: ReturnType<typeof standardMailbox>["mailbox"], onGet: (n: number) => void) => {
      const get = mailbox.messages.get.bind(mailbox.messages);
      let n = 0;
      mailbox.messages.get = async (id) => {
        const header = await get(id);
        onGet(++n);
        return header;
      };
    };

    it("addTag re-reads right before the write and retries once: the concurrent tag survives", async () => {
      const { mailbox, uids } = standardMailbox();
      mailbox.setTags(uids.hello, ["$label1"]);
      const ref = (await issueRefs(mailbox)).get(uids.hello)!;
      racing(mailbox, (n) => {
        if (n === 1) mailbox.setTags(uids.hello, ["$label1", "work"]); // the user tags the message right after our first read
      });
      await createMailActions(mailbox).addTag([ref], "tbas_result");
      expect(mailbox.tagsOf(uids.hello)).toEqual(["$label1", "work", "tbas_result"]);
      expect(mailbox.calls.update).toHaveLength(1);
    });

    it("removeTag does the same: a tag added meanwhile is not erased by the stale list", async () => {
      const { mailbox, uids } = standardMailbox();
      mailbox.setTags(uids.hello, ["tbas_result"]);
      const ref = (await issueRefs(mailbox)).get(uids.hello)!;
      racing(mailbox, (n) => {
        if (n === 1) mailbox.setTags(uids.hello, ["tbas_result", "work"]);
      });
      await createMailActions(mailbox).removeTag([ref], "tbas_result");
      expect(mailbox.tagsOf(uids.hello)).toEqual(["work"]);
    });

    it("a tag list that changes again on the retry fails the call and leaves the message untouched", async () => {
      const { mailbox, uids } = standardMailbox();
      const ref = (await issueRefs(mailbox)).get(uids.hello)!;
      racing(mailbox, (n) => {
        if (n <= 3) mailbox.setTags(uids.hello, [`w${n}`]);
      });
      await expect(createMailActions(mailbox).addTag([ref], "tbas_result")).rejects.toThrow(/kept changing/);
      expect(mailbox.calls.update).toEqual([]);
      expect(mailbox.tagsOf(uids.hello)).not.toContain("tbas_result");
    });

    it("a message that already carries the key is read once and not written (no stale write at all)", async () => {
      const { mailbox, uids } = standardMailbox();
      mailbox.setTags(uids.hello, ["tbas_result"]);
      const ref = (await issueRefs(mailbox)).get(uids.hello)!;
      await createMailActions(mailbox).addTag([ref], "tbas_result");
      expect(mailbox.calls.update).toEqual([]);
    });
  });

  it("an empty list of refs touches nothing; a failure part-way leaves the earlier messages changed", async () => {
    const { mailbox, uids } = standardMailbox();
    const refs = await issueRefs(mailbox);
    const actions = createMailActions(mailbox);
    await actions.addTag([], "tbas_result");
    expect(mailbox.calls.tagCreate).toEqual([]);
    mailbox.beforeUpdate = (_id, index) => {
      if (index === 1) throw new Error("crash");
    };
    await expect(actions.addTag([refs.get(uids.hello)!, refs.get(uids.report)!, refs.get(uids.old)!], "tbas_result")).rejects.toThrow("crash");
    expect(mailbox.tagFolderMembers("tbas_result")).toEqual([uids.hello]);
  });

  it("showTagFolder asks for the tag folder and displays it with displayedFolderId, never displayedFolder (AC-TAG-5)", async () => {
    const { mailbox, uids } = standardMailbox();
    const ref = (await issueRefs(mailbox)).get(uids.hello)!;
    await createMailActions(mailbox).addTag([ref], "tbas_result");
    await createMailOpener(mailbox).showTagFolder("tbas_result");
    expect(mailbox.calls.getTagFolder).toEqual(["tbas_result"]);
    expect(mailbox.calls.mailTabsUpdate).toEqual([{ displayedFolderId: "tagfolder:tbas_result" }]);
    expect(mailbox.shownFolderId).toBe("tagfolder:tbas_result");
    // With no mail tab in the window a mail tab is created for the folder.
    mailbox.hasMailTab = false;
    await createMailOpener(mailbox).showTagFolder("tbas_result");
    expect(mailbox.calls.mailTabsCreate).toEqual([{ displayedFolderId: "tagfolder:tbas_result" }]);
  });

  it("showTagFolder for a tag the host does not know rejects before any tab call", async () => {
    const { mailbox } = standardMailbox();
    await expect(createMailOpener(mailbox).showTagFolder("tbas_unknown")).rejects.toThrow(/unknown tag/);
    expect(mailbox.calls.mailTabsUpdate).toEqual([]);
  });

  it("the opener opens by the ref's numeric id", async () => {
    const { mailbox, uids } = standardMailbox();
    const ref = (await issueRefs(mailbox)).get(uids.report)!;
    await createMailOpener(mailbox).open(ref);
    expect(mailbox.calls.open).toEqual([{ messageId: mailbox.numericId(uids.report) }]);
    await expect(createMailOpener(mailbox).open({ ...ref, lastNumericId: Number.NaN })).rejects.toThrow(/numeric id/);
  });
});

it("preserves user tags added while workflow authorization is being checked", async () => {
  const { mailbox, uids } = standardMailbox();
  const ref = (await issueRefs(mailbox)).get(uids.hello)!;
  await mailbox.messages.tags.create("tbas_result", "Result", "#ffffff");
  await createMailActions(mailbox).addTag([ref], "tbas_result", {
    live: () => true,
    current: async () => {
      mailbox.setTags(uids.hello, ["important"]);
      return true;
    },
  });
  expect(mailbox.tagsOf(uids.hello)).toEqual(["important", "tbas_result"]);
});

describe("MailActions adapter: the first use of a tag key", () => {
  const withTags = (mailbox: ReturnType<typeof standardMailbox>["mailbox"], tags: Partial<typeof mailbox.messages.tags>) =>
    new Proxy(mailbox, { get: (t, k, r) => (k === "messages" ? { ...t.messages, tags: { ...t.messages.tags, ...tags } } : Reflect.get(t, k, r)) });

  it("two concurrent first writes of a new key both tag their message, and the key is defined once", async () => {
    const { mailbox, uids } = standardMailbox();
    const refs = await issueRefs(mailbox);
    const [a, b] = Object.values(uids).slice(0, 2) as [number, number];
    const actions = createMailActions(mailbox);
    await Promise.all([actions.addTag([refs.get(a)!], "tbas_new"), actions.addTag([refs.get(b)!], "tbas_new")]);
    expect(mailbox.calls.tagCreate.map((c) => c.key)).toEqual(["tbas_new"]);
    expect(mailbox.tagsOf(a)).toContain("tbas_new");
    expect(mailbox.tagsOf(b)).toContain("tbas_new");
  });

  it("a refused definition with the key still absent propagates that refusal, and nothing is tagged", async () => {
    const { mailbox, uids } = standardMailbox();
    const refs = await issueRefs(mailbox);
    const refused = new Error("tags are read-only");
    const api = withTags(mailbox, { create: async () => Promise.reject(refused) });
    const uid = Object.values(uids)[0] as number;
    await expect(createMailActions(api).addTag([refs.get(uid)!], "tbas_new")).rejects.toBe(refused);
    expect(mailbox.tagsOf(uid)).not.toContain("tbas_new");
  });

  it("when the key cannot be looked up again either, the refusal is kept as the cause", async () => {
    const { mailbox, uids } = standardMailbox();
    const refs = await issueRefs(mailbox);
    const refused = new Error("tags are read-only");
    let lists = 0;
    const api = withTags(mailbox, { create: async () => Promise.reject(refused), list: async () => (lists++ === 0 ? mailbox.messages.tags.list() : Promise.reject(new Error("list failed"))) });
    const uid = Object.values(uids)[0] as number;
    const error = await createMailActions(api).addTag([refs.get(uid)!], "tbas_new").then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).cause).toBe(refused);
  });
});
