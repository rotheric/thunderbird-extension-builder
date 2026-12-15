import type { MailIdentityResolver, MailRef, MailResolution } from "../../domain";
import type { TbHeader, ThunderbirdMailApi } from "./api";
import { UNOBSERVED_COPIES, listFolder, matchesIdentity, queryAll, realFolders, refOf } from "./mail-model";

/**
 * `MailIdentityResolver` over the Thunderbird API (AC-MAIL-2). Every call re-queries the mailbox; nothing is cached, and the
 * ref's numeric id is never used to find the message (it is not stable across restart or move).
 *
 * 1. The ref's own folder is searched for messages with the ref's Message-ID and fingerprint (fingerprint only when the ref
 *    has no Message-ID). Exactly one is `resolved` (for a ref issued with other copies, only while the account still holds
 *    that many); more than one is `ambiguous`; none goes on to 2.
 * 2. A ref WITH a Message-ID: the ref's account is searched by that Message-ID (a per-message header lookup, `messages.query`; no
 *    folder is listed). None is `missing`; more than one is `ambiguous`. Exactly one is `resolved` with `moved: true` and an
 *    updated ref, unless the ref was issued while the message had another copy (`ref.copies > 1`): the survivor may then be that
 *    other copy, with the referenced one deleted, so the answer is `ambiguous` and nothing acts on it. A ref with no `copies` at
 *    all (not probed, or stored before the field existed) is treated the same way: a folder miss is `ambiguous`, never `moved`. A
 *    copy created after the ref was issued is not knowable from state; see "Mail adapters" in docs/compatibility.md.
 * 3. A ref WITHOUT a Message-ID: nothing is listed or queried outside the ref's own folder (spec Amendments, 2026-12-15: an
 *    account-wide fingerprint scan would enumerate folders the user did not choose, AC-ONB-7). A message that is not in its folder
 *    any more cannot be told from one that was moved, so the answer is `ambiguous` (fail closed: nothing acts on it, an indexed
 *    vector stays), and `missing` only when the ref's own folder does not exist any more.
 * 4. A ref issued with `copies: 0` (`UNOBSERVED_COPIES`: its copy probe did not see the message itself, so it was gone when the ref was
 *    issued) is never `resolved`: whatever 1 to 3 find is another message, an identical survivor at best, so the answer is `ambiguous`
 *    (or `missing`). An ABSENT `copies` (a ref that was never probed, such as a listing ref) is not this case and resolves as above. Nothing here
 *    re-issues such a ref from a later lookup: one identical message seen now may be a surviving copy of a deleted original (AC-MAIL-2 row 7). A job
 *    rebuild issues the message's ref again from a new listing and probe (docs/compatibility.md "Mail adapters").
 */
export function createIdentityResolver(api: ThunderbirdMailApi): MailIdentityResolver {
  const matching = (headers: TbHeader[], ref: MailRef, inFolder: (path: string) => boolean): MailRef[] => {
    const seen = new Set<number>();
    const out: MailRef[] = [];
    for (const h of headers) {
      if (seen.has(h.id) || !matchesIdentity(h, ref)) continue;
      const r = refOf(h);
      if (r === undefined || r.accountId !== ref.accountId || !inFolder(r.folderPath)) continue;
      seen.add(h.id);
      out.push(r);
    }
    return out;
  };

  return {
    async resolve(ref: MailRef, options: { signal?: AbortSignal } = {}): Promise<MailResolution> {
      const outcome = await resolveRef(ref, options);
      // The message this ref was issued for was not there when it was issued (its probe did not see it): nothing found now is that message.
      if (ref.messageId !== undefined && ref.copies === UNOBSERVED_COPIES && outcome.status === "resolved") return { status: "ambiguous", candidates: [outcome.ref] };
      return outcome;
    },
  };

  async function resolveRef(ref: MailRef, options: { signal?: AbortSignal }): Promise<MailResolution> {
    {
      const { signal } = options;
      const folders = (await realFolders(api, signal)).filter((f) => f.accountId === ref.accountId);
      const own = folders.find((f) => f.path === ref.folderPath);

      if (own) {
        const headers = ref.messageId === undefined ? await listFolder(api, own.id, signal) : await queryAll(api, { folderId: own.id, headerMessageId: ref.messageId }, signal);
        const here = matching(headers, ref, (p) => p === own.path);
        if (here.length === 1) {
          // A ref issued for a message with other copies is trusted in its own folder only while the account still holds
          // exactly that many copies: after a copy was deleted, the one in this folder may be a survivor that moved here.
          if (ref.messageId !== undefined && (ref.copies ?? 1) > 1) {
            const all = await accountMatches(ref, signal);
            if (all.length !== ref.copies) return { status: "ambiguous", candidates: all.length > 0 ? all : here };
          }
          return { status: "resolved", ref: { ...here[0]!, ...(ref.copies === undefined ? {} : { copies: ref.copies }) } };
        }
        if (here.length > 1) return { status: "ambiguous", candidates: here };
      }

      // No Message-ID: nothing outside the ref's own folder is listed. The message is not in that folder, which is as far as the
      // evidence goes: it may have moved, been deleted or been replaced, and a fingerprint scan of the account to tell would read
      // folders the user never chose. Only a folder that does not exist any more is a definite answer.
      if (ref.messageId === undefined) return own === undefined ? { status: "missing" } : { status: "ambiguous", candidates: [] };

      const elsewhere = await accountMatches(ref, signal);
      if (elsewhere.length === 0) return { status: "missing" };
      if (elsewhere.length > 1) return { status: "ambiguous", candidates: elsewhere };
      // Fail closed: a ref without a copy count (issued with `probeCopies: false`, or stored before `copies` existed) cannot
      // tell a move from "a copy was deleted and another remains", exactly like a ref issued with other copies.
      if (ref.copies === undefined || ref.copies > 1) return { status: "ambiguous", candidates: elsewhere };
      return { status: "resolved", ref: { ...elsewhere[0]!, copies: 1 }, moved: true };
    }
  }

  /** The copies of a message that has a Message-ID, by a header lookup over the account (no folder is listed). */
  async function accountMatches(ref: MailRef, signal?: AbortSignal): Promise<MailRef[]> {
    const headers = await queryAll(api, { accountId: ref.accountId, headerMessageId: ref.messageId! }, signal);
    return matching(headers, ref, () => true);
  }
}
