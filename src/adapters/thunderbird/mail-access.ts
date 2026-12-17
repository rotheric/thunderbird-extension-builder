import { untilAborted } from "../../domain/abortable";
import { MailUnresolvedError, type Clock, type Logger, type MailAccess, type MailAttachmentContent, type MailAttachmentInfo, type MailFolderInfo, type MailIdentityResolver, type MailMessage, type MailRef, type MailScope, type MailSummary, type MailUnresolvedReason } from "../../domain";
import type { TbHeader, TbPart, ThunderbirdMailApi } from "./api";
import { htmlToText } from "./html-text";
import { UNOBSERVED_COPIES, appendAll, folderInfo, listFolder, queryAll, realFolders, refOf } from "./mail-model";

interface MailAccessOptions {
  /** Used to find a message by ref; the same resolver the actions are guarded by. */
  resolver: MailIdentityResolver;
  clock?: Clock;
  logger?: Logger;
  /**
   * Count each returned message's real-folder copies when issuing its ref (`MailRef.copies`): one account-wide Message-ID
   * header lookup (`messages.query`, no folder is listed) per distinct returned message that HAS a Message-ID. A message
   * without one gets no count and lists nothing (spec Amendments, 2026-12-15). On by default: the resolver relies on it to
   * tell a move from a deleted copy, and a ref without it is never resolved as moved. Costs are bounded: see `COPY_PROBE_CONCURRENCY`.
   */
  probeCopies?: boolean;
}

/** Placeholder Thunderbird leaves for an attachment that was deleted from the message; it has no bytes. */
const DELETED_ATTACHMENT = "text/x-moz-deleted";

/** At most this many copy probes (Message-ID queries) are in flight at once. */
export const COPY_PROBE_CONCURRENCY = 4;

/**
 * Runs `jobs` with at most `limit` in flight. The first failure (a job's, or a fired `signal`) stops every worker from
 * dequeuing another job; the jobs already running settle, and only then does the call reject with that first failure.
 */
async function runBounded(jobs: Array<() => Promise<void>>, limit: number, signal?: AbortSignal): Promise<void> {
  let next = 0;
  let failure: { error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    while (next < jobs.length && failure === undefined) {
      try {
        signal?.throwIfAborted();
        await jobs[next++]!();
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
  if (failure !== undefined) throw failure.error;
}

const copyKey = (r: { accountId: string; messageId?: string | undefined; fingerprint: string }): string => `${r.accountId}\u0000${r.messageId ?? ""}\u0000${r.fingerprint}`;

const isoDate = (d: TbHeader["date"]): string => new Date(d).toISOString();

/**
 * Read-only `MailAccess` over the Thunderbird API. It has no mutating method (AC-MAIL-1) and enumerates real folders only:
 * virtual (saved-search), tag and unified folders are never sources (AC-MAIL-4). Lists follow `continueList` to the end.
 * Logging is structured counts only: never a subject, address, body or attachment name.
 */
export function createMailAccess(api: ThunderbirdMailApi, options: MailAccessOptions): MailAccess {
  const { resolver, logger } = options;
  const clock = options.clock ?? { now: () => Date.now() };
  const probeCopies = options.probeCopies ?? true;

  /** The header of the message `ref` designates now, or why it designates none. With `followMoves: false`, one that is now in another folder is `missing`. */
  const locate = async (ref: MailRef, signal?: AbortSignal, followMoves = true): Promise<{ header: TbHeader; ref: MailRef } | MailUnresolvedError> => {
    signal?.throwIfAborted();
    const outcome = await resolver.resolve(ref, signal ? { signal } : undefined);
    if (outcome.status !== "resolved") return new MailUnresolvedError(outcome.status);
    if (!followMoves && (outcome.ref.accountId !== ref.accountId || outcome.ref.folderPath !== ref.folderPath)) return new MailUnresolvedError("missing");
    // Stopped during the reconciliation: the fetch that follows it is not issued.
    signal?.throwIfAborted();
    return { header: await untilAborted(api.messages.get(outcome.ref.lastNumericId), signal), ref: outcome.ref };
  };

  /**
   * Number of distinct real-folder copies of each given message (keyed by its current numeric id), as the resolver would
   * count them (`accountMatches`): by Message-ID, with one account-wide header lookup per distinct message. A message with no
   * Message-ID is not counted: counting it would list every real folder of its account, which is enumeration outside the
   * user's chosen folders (AC-ONB-7); its ref carries no `copies` and a later move resolves `ambiguous`. Only the headers
   * given are probed, so callers pass the messages they return, after `limit`. Probes run `COPY_PROBE_CONCURRENCY` at a time.
   *
   * The same-session observation rule: a count is recorded for a message only when the probe saw THAT message,
   * its numeric id in its folder, among the copies; the numeric id is stable within the session the listing and the probe
   * share. If it was deleted or moved between the listing (or the resolution) and the probe, the probe describes other copies
   * only, and a count taken from them would vouch for a message it never saw: the stale ref would later resolve to an
   * identical survivor as if it were the original (in the ref's own folder, or as a "move"). Such a message is issued with
   * `copies: 0` (`UNOBSERVED_COPIES`): "probed, and the message itself was not there", which the resolver never resolves.
   * A sibling in the same folder is never evidence for it (it used to be: a folder match stood in for the id).
   */
  const copyCounts = async (headers: TbHeader[], signal?: AbortSignal): Promise<Map<number, number>> => {
    const counts = new Map<number, number>();
    if (!probeCopies) return counts;
    interface Group {
      ref: MailRef;
      members: Array<{ id: number; folderPath: string }>;
      found: Map<number, string>; // distinct copies the probe saw: numeric id -> folder path
    }
    const byId = new Map<string, Group>();
    for (const h of headers) {
      const ref = refOf(h);
      if (ref === undefined || ref.messageId === undefined) continue;
      const key = copyKey(ref);
      const g = byId.get(key) ?? byId.set(key, { ref, members: [], found: new Map() }).get(key)!;
      g.members.push({ id: h.id, folderPath: ref.folderPath });
    }
    const jobs: Array<() => Promise<void>> = [];
    for (const g of byId.values()) {
      jobs.push(async () => {
        for (const c of await queryAll(api, { accountId: g.ref.accountId, headerMessageId: g.ref.messageId! }, signal)) {
          const r = refOf(c);
          if (r !== undefined && r.accountId === g.ref.accountId && r.messageId === g.ref.messageId && r.fingerprint === g.ref.fingerprint) g.found.set(c.id, r.folderPath);
        }
        for (const m of g.members) counts.set(m.id, g.found.get(m.id) === m.folderPath ? g.found.size : UNOBSERVED_COPIES);
      });
    }
    await runBounded(jobs, COPY_PROBE_CONCURRENCY, signal);
    return counts;
  };

  const issue = (h: TbHeader, counts: Map<number, number>): MailRef | undefined => {
    const base = refOf(h);
    if (base === undefined) return undefined;
    const copies = counts.get(h.id);
    return copies === undefined ? base : { ...base, copies };
  };

  const summary = (h: TbHeader, ref: MailRef): MailSummary => ({ ref, subject: h.subject, from: h.author, date: isoDate(h.date), unread: h.read !== true, tags: [...(h.tags ?? [])] });

  /** Whether the part is an attachment, not body: it has a filename, or its `Content-Disposition` says `attachment` (named or not). */
  const isAttachment = (node: TbPart): boolean => {
    if (node.name !== undefined && node.name !== "") return true;
    // The host documents lower-case keys; a different case is tolerated rather than silently ignored.
    const key = Object.keys(node.headers ?? {}).find((k) => k.toLowerCase() === "content-disposition");
    const disposition = key === undefined ? undefined : node.headers?.[key]?.[0];
    return disposition !== undefined && /^\s*attachment\b/i.test(disposition);
  };

  /**
   * The body text of a part, in MIME order: attachment parts contribute nothing; a `multipart/alternative` group yields ONE
   * representation (its first non-empty plain-text rendering, else its first non-empty HTML rendering converted to text);
   * any other multipart (mixed, related, ...) concatenates its children, so a plain intro and a separate HTML body both appear.
   */
  const bodyText = (node: TbPart): { text: string; plain: boolean } => {
    if (isAttachment(node)) return { text: "", plain: true };
    const type = (node.contentType ?? "").toLowerCase();
    if (node.parts !== undefined && node.parts.length > 0) {
      const children = node.parts.map(bodyText).filter((c) => c.text.trim() !== "");
      if (type.startsWith("multipart/alternative")) return children.find((c) => c.plain) ?? children[0] ?? { text: "", plain: true };
      return { text: children.map((c) => c.text.trim()).join("\n"), plain: children.every((c) => c.plain) };
    }
    if (node.body !== undefined && type.startsWith("text/plain")) return { text: node.body, plain: true };
    if (node.body !== undefined && type.startsWith("text/html")) return { text: htmlToText(node.body), plain: false };
    return { text: "", plain: true };
  };

  // `listAttachments` is the host's own list (MessageAttachment); the docs only exclude inline text/* parts, so an unnamed
  // text/plain part with `Content-Disposition: attachment` is expected there. It is passed through unfiltered (bar deleted
  // placeholders): the body walk above excludes such a part independently of what the host lists.
  const attachmentsOf = async (messageId: number): Promise<MailAttachmentInfo[]> =>
    (await api.messages.listAttachments(messageId))
      .filter((a) => a.contentType !== DELETED_ATTACHMENT)
      .map((a) => ({ partName: a.partName, name: a.name, mimeType: a.contentType, size: a.size }));

  return {
    async listFolders(): Promise<MailFolderInfo[]> {
      return (await realFolders(api)).map(folderInfo);
    },

    async search(scope: MailScope, query?: string, limit?: number, searchOptions: { signal?: AbortSignal; countCopies?: boolean; onUnresolved?: (ref: MailRef, reason: MailUnresolvedReason) => void } = {}): Promise<MailSummary[]> {
      const { signal, onUnresolved } = searchOptions;
      signal?.throwIfAborted();
      const wantedFolder = scope.folderPaths === undefined ? undefined : new Set(scope.folderPaths);
      const wantedAccount = scope.accountIds === undefined ? undefined : new Set(scope.accountIds);
      const wantedPair = scope.folders === undefined ? undefined : new Set(scope.folders.map((f) => JSON.stringify([f.accountId, f.path])));
      const headers: TbHeader[] = [];
      if (scope.refs !== undefined) {
        for (const r of scope.refs) {
          signal?.throwIfAborted();
          const found = await locate(r, signal);
          if (found instanceof MailUnresolvedError) {
            onUnresolved?.(r, found.reason);
            continue;
          }
          // The account and folder filters apply to where the message is now: a ref that moved out of the scope is not returned.
          const now = refOf(found.header);
          if (wantedAccount && !wantedAccount.has(now?.accountId ?? "")) continue;
          if (wantedFolder && !wantedFolder.has(now?.folderPath ?? "")) continue;
          if (wantedPair && !wantedPair.has(JSON.stringify([now?.accountId ?? "", now?.folderPath ?? ""]))) continue;
          headers.push(found.header);
        }
      } else {
        for (const f of await realFolders(api, signal)) {
          if (wantedAccount && !wantedAccount.has(f.accountId)) continue;
          if (wantedFolder && !wantedFolder.has(f.path)) continue;
          if (wantedPair && !wantedPair.has(JSON.stringify([f.accountId, f.path]))) continue;
          appendAll(headers, await listFolder(api, f.id, signal));
        }
      }
      signal?.throwIfAborted();
      const needle = query?.trim().toLowerCase();
      const since = scope.lastDays === undefined ? undefined : clock.now() - scope.lastDays * 86_400_000;
      const kept = headers
        .filter((h) => refOf(h) !== undefined)
        .filter((h) => scope.unreadOnly !== true || h.read !== true)
        .filter((h) => since === undefined || new Date(h.date).getTime() >= since)
        .filter((h) => !needle || h.subject.toLowerCase().includes(needle) || h.author.toLowerCase().includes(needle))
        .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime() || a.id - b.id);
      const page = limit === undefined ? kept : kept.slice(0, Math.max(0, limit));
      const counts = searchOptions.countCopies === false ? new Map<number, number>() : await copyCounts(page, signal);
      logger?.debug("mail search", { scanned: headers.length, returned: page.length });
      return page.flatMap((h) => {
        const r = issue(h, counts);
        return r === undefined ? [] : [summary(h, r)];
      });
    },

    async read(ref: MailRef, readOptions: { countCopies?: boolean; signal?: AbortSignal; throwUnresolved?: boolean; followMoves?: boolean } = {}): Promise<MailMessage | null> {
      const { signal } = readOptions;
      signal?.throwIfAborted();
      const found = await locate(ref, signal, readOptions.followMoves);
      if (found instanceof MailUnresolvedError) {
        if (readOptions.throwUnresolved === true) throw found;
        return null;
      }
      signal?.throwIfAborted();
      const part = await untilAborted(api.messages.getFull(found.header.id, { decodeContent: true, decodeHeaders: true }), signal);
      const text = bodyText(part).text.trim();
      // The resolver's ref already is the current ref of this message (with the copy count the caller's ref carried):
      // probing again is only for a caller that wants a freshly counted ref.
      const issued = readOptions.countCopies === false ? found.ref : (issue(found.header, await copyCounts([found.header], signal)) ?? found.ref);
      return { ...summary(found.header, issued), text };
    },

    async listAttachments(ref: MailRef, attachmentOptions: { followMoves?: boolean } = {}): Promise<MailAttachmentInfo[]> {
      const found = await locate(ref, undefined, attachmentOptions.followMoves);
      if (found instanceof MailUnresolvedError) throw found;
      return attachmentsOf(found.header.id);
    },

    async getAttachment(ref: MailRef, partName: string, attachmentOptions: { followMoves?: boolean } = {}): Promise<MailAttachmentContent | null> {
      const found = await locate(ref, undefined, attachmentOptions.followMoves);
      if (found instanceof MailUnresolvedError) throw found;
      const info = (await attachmentsOf(found.header.id)).find((a) => a.partName === partName);
      if (info === undefined) return null;
      const file = await api.messages.getAttachmentFile(found.header.id, partName);
      return { info, bytes: new Uint8Array(await file.arrayBuffer()) };
    },
  };
}

