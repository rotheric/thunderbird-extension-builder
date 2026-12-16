import { TagAuthorizationError, DEFAULT_RESULT_TAG_KEY, type Logger, type MailActions, type MailFolderRef, type MailOpener, type MailRef } from "../../domain";
import type { ThunderbirdMailApi } from "./api";
import { matchesIdentity, refOf, realFolders } from "./mail-model";

/** Display name and colour of the result tag when the adapter has to create it (`messages.tags.create`). */
const TAG_COLOR = "#2b6cb0";
const tagLabel = (tagKey: string): string => (tagKey === DEFAULT_RESULT_TAG_KEY ? "Agent result" : tagKey);

const sameTags = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((k, i) => k === b[i]);

const assertNumericId = (ref: MailRef): number => {
  if (!Number.isInteger(ref.lastNumericId)) throw new Error("mail reference has no usable numeric id");
  return ref.lastNumericId;
};

/**
 * `MailActions` over the Thunderbird API: `move` and `createFolder` (spec Decision 13). There is no delete, send, forward
 * or upload operation, and none may be added (AC-POL-3). The adapter acts on the ref it is given: reconciling that ref
 * with the mailbox first is `GuardedActions`' job (AC-MAIL-3), the only holder of this port, so what arrives here is the
 * resolver's current ref. Needs `messagesMove` (+ `accountsRead`, `messagesRead`) and `accountsFolders` (+ `accountsRead`),
 * all optional permissions.
 *
 * Tags (`messagesUpdate`, `messagesRead`; `messagesTags` + `messagesTagsList` to define the tag): `addTag` defines the tag
 * when `messages.tags.list` does not know the key (a key `messages.update` has never been told about is undocumented
 * territory), then sets each message's tags to its current tags plus the key; `removeTag` sets them to its current tags
 * minus the key. Both read the message's CURRENT tags first and write only when they change, so every other tag survives
 * (AC-TAG-1) and a message that never had the key is not written at all. They go message by message: a failure stops there
 * and leaves the earlier messages changed, which is why a projection persists its ledger before the first call (AC-TAG-3).
 *
 * Note (API behaviour): when Thunderbird cannot remove a message from its source folder, `messages.move` copies it instead,
 * so a move out of a read-only folder leaves the original in place.
 */
export function createMailActions(api: ThunderbirdMailApi, options: { logger?: Logger } = {}): MailActions {
  /**
   * Rewrites one message's tags: `next` maps its current tags to the tags to write, or `undefined` for "no change".
   *
   * `messages.update` REPLACES the tag list and the API has no compare-and-set, so the read-modify-write below has a race: a
   * tag the user (or another add-on) sets between our `get` and our `update` would be overwritten by the stale list. The
   * window cannot be closed, only narrowed: the tags are read again immediately before the write, and when they changed
   * since the first read the new list is computed from the fresh tags and the write is retried once. If they changed again
   * the message is left untouched and the call fails (a projection keeps its ledger, so cleanup and a retry stay possible).
   * What remains is the few microseconds between that last read and the write itself.
   */
  const rewriteTags = async (id: number, next: (current: string[]) => string[] | undefined, restriction?: { ref: MailRef; live: () => boolean; current: () => Promise<boolean> }): Promise<boolean> => {
    let seen = (await api.messages.get(id)).tags ?? [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const target = next(seen);
      if (target === undefined) return false;
      if (restriction && !(await restriction.current().catch(() => false))) throw new TagAuthorizationError();
      const header = await api.messages.get(id);
      const fresh = header.tags ?? [];
      if (sameTags(fresh, seen)) {
        if (restriction) {
          const actual = refOf(header);
          if (!actual || actual.accountId !== restriction.ref.accountId || actual.folderPath !== restriction.ref.folderPath || !matchesIdentity(header, restriction.ref)) throw new TagAuthorizationError();
          if (!restriction.live()) throw new TagAuthorizationError();
        }
        await api.messages.update(id, { tags: target });
        return true;
      }
      seen = fresh; // changed under us: compute again from what is there now
    }
    throw new Error("the message's tags kept changing; left untouched");
  };
  const folderId = async (folder: MailFolderRef): Promise<string> => {
    const found = (await realFolders(api)).find((f) => f.accountId === folder.accountId && f.path === folder.path);
    if (found === undefined) throw new Error("folder not found (or not a real folder)");
    return found.id;
  };
  /**
   * A folder parent: a real folder, or the account's root folder (its path, "/" in Thunderbird, names the account itself).
   * `realFolders` leaves roots out because no message lives there and nothing may be moved there; a top-level folder is
   * created under the root, so only this lookup accepts one. Anything else (virtual, tag, unknown) is still refused.
   */
  const parentFolderId = async (parent: MailFolderRef): Promise<string> => {
    const real = (await realFolders(api)).find((f) => f.accountId === parent.accountId && f.path === parent.path);
    if (real !== undefined) return real.id;
    const root = (await api.accounts.list(false)).find((a) => a.id === parent.accountId)?.rootFolder;
    if (root === undefined || root.isRoot !== true || root.path !== parent.path) throw new Error("folder not found (or not a real folder)");
    return root.id;
  };
  return {
    async addTag(refs, tagKey, restriction) {
      if (refs.length === 0) return;
      const known = await api.messages.tags.list();
      if (!known.some((t) => t.key === tagKey)) {
        if (restriction && !(await restriction.current().catch(() => false))) throw new TagAuthorizationError();
        // Two first tag writes at once (a batch tags several messages concurrently) both find the key unknown; the second `create` is refused
        // because the first defined it meanwhile. That refusal is fine exactly when the key is defined now.
        await api.messages.tags.create(tagKey, tagLabel(tagKey), TAG_COLOR).catch(async (refused: unknown) => {
          const defined = await api.messages.tags.list().then(
            (tags) => tags.some((t) => t.key === tagKey),
            () => {
              throw new Error(`the tag ${tagKey} could not be defined, and the tags could not be listed again`, { cause: refused });
            },
          );
          if (!defined) throw refused;
        });
      }
      let changed = 0;
      for (const ref of refs) {
        const id = assertNumericId(ref);
        if (await rewriteTags(id, (current) => (current.includes(tagKey) ? undefined : [...current, tagKey]), restriction ? { ref, ...restriction } : undefined)) changed++;
      }
      options.logger?.info("tag added", { messageCount: refs.length, changed });
    },
    async removeTag(refs, tagKey) {
      let changed = 0;
      for (const ref of refs) {
        const id = assertNumericId(ref);
        if (await rewriteTags(id, (current) => (current.includes(tagKey) ? current.filter((k) => k !== tagKey) : undefined))) changed++;
      }
      options.logger?.info("tag removed", { messageCount: refs.length, changed });
    },
    async move(ref, folder) {
      const id = assertNumericId(ref);
      await api.messages.move([id], await folderId(folder));
      options.logger?.info("message moved", { messageCount: 1 });
    },
    async createFolder(parent, name) {
      if (typeof name !== "string" || name.trim() === "" || /[/\\]/.test(name)) throw new Error("folder name must be non-empty and contain no path separator");
      const created = await api.folders.create(await parentFolderId(parent), name);
      if (created.accountId === undefined) throw new Error("created folder carries no account id");
      options.logger?.info("folder created", {});
      return { accountId: created.accountId, path: created.path };
    },
  };
}

/** `MailOpener` over `messageDisplay.open` (permission `messagesRead`); opens by numeric id, never by Message-ID, which could pick another copy. */
export function createMailOpener(api: ThunderbirdMailApi): MailOpener {
  return {
    async open(ref) {
      await api.messageDisplay.open({ messageId: assertNumericId(ref) });
    },
    /**
     * `folders.getTagFolder(key)` (TB 127, `accountsRead`) is the native virtual folder of the tag; `mailTabs.update` shows
     * it with `displayedFolderId` (never `displayedFolder`, which is not an update property). When the current window has
     * no mail tab the update fails and a mail tab is created for the folder instead.
     */
    async showTagFolder(tagKey) {
      const folder = await api.folders.getTagFolder(tagKey);
      try {
        await api.mailTabs.update({ displayedFolderId: folder.id });
      } catch {
        await api.mailTabs.create({ displayedFolderId: folder.id });
      }
    },
  };
}
