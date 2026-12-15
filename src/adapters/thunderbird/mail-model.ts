// Shared helpers of the mail adapters: folder lookup, paging, fingerprints, refs. No `browser` access here.
import type { MailFolderInfo, MailRef } from "../../domain";
import { untilAborted } from "../../domain/abortable";
import type { TbAccount, TbFolder, TbHeader, TbMessageList, ThunderbirdMailApi, TbQuery } from "./api";

/** A real, enumerable folder: not virtual (saved search), not a tag folder, not unified (AC-MAIL-4). */
export const isRealFolder = (f: TbFolder | undefined): f is TbFolder => f !== undefined && f.isVirtual !== true && f.isTag !== true && f.isUnified !== true && f.accountId !== undefined;

export interface FolderEntry {
  id: string;
  accountId: string;
  accountName?: string;
  path: string;
  name: string;
}

/** Every real folder of every account, from a fresh `accounts.list(true)` (the mailbox is re-queried on every call). */
export async function realFolders(api: ThunderbirdMailApi, signal?: AbortSignal): Promise<FolderEntry[]> {
  signal?.throwIfAborted();
  const out: FolderEntry[] = [];
  const walk = (folder: TbFolder, account: TbAccount) => {
    if (!folder.isRoot && isRealFolder(folder)) out.push({ id: folder.id, accountId: folder.accountId ?? account.id, ...(account.name ? { accountName: account.name } : {}), path: folder.path, name: folder.name });
    // A virtual folder's children are virtual too; real folders are never nested below one, so it is not descended into.
    if (folder.isVirtual === true || folder.isTag === true || folder.isUnified === true) return;
    for (const child of folder.subFolders ?? []) walk(child, account);
  };
  // Every host promise below is awaited through `untilAborted`: a Thunderbird call that never settles must not outlive the caller's signal (class vi).
  for (const account of await untilAborted(api.accounts.list(true), signal)) if (account.rootFolder) walk(account.rootFolder, account);
  return out;
}

const MAX_PAGES = 100_000;

/** Reads `first` and every following page (`continueList`) until the list reports no more (AC-MAIL-4). */
export async function drain(api: ThunderbirdMailApi, first: TbMessageList, signal?: AbortSignal): Promise<TbHeader[]> {
  const out: TbHeader[] = [];
  appendAll(out, first.messages);
  let id = first.id;
  for (let pages = 1; id !== null && id !== undefined; pages++) {
    if (pages > MAX_PAGES) throw new Error("message list did not end");
    signal?.throwIfAborted(); // between pages: a stopped caller issues no further page call
    const next = await untilAborted(api.messages.continueList(id), signal);
    appendAll(out, next.messages);
    id = next.id;
  }
  return out;
}

/**
 * Appends one item at a time. `into.push(...items)` passes every item as a call argument, and a folder of a few hundred
 * thousand messages overflows the engine's argument limit (RangeError); nothing here may spread an unbounded array.
 */
export function appendAll<T>(into: T[], items: readonly T[]): void {
  for (const item of items) into.push(item);
}

/** Every header of every listed folder, appended iteratively. */
export async function listAll(api: ThunderbirdMailApi, folders: readonly FolderEntry[], signal?: AbortSignal): Promise<TbHeader[]> {
  const out: TbHeader[] = [];
  for (const f of folders) appendAll(out, await listFolder(api, f.id, signal));
  return out;
}

export const listFolder = async (api: ThunderbirdMailApi, folderId: string, signal?: AbortSignal): Promise<TbHeader[]> => {
  signal?.throwIfAborted();
  return drain(api, await untilAborted(api.messages.list(folderId), signal), signal);
};
export const queryAll = async (api: ThunderbirdMailApi, query: TbQuery, signal?: AbortSignal): Promise<TbHeader[]> => {
  signal?.throwIfAborted();
  return drain(api, await untilAborted(api.messages.query(query), signal), signal);
};

export const stripAngles = (id: string): string => id.replace(/^<|>$/g, "");

const toMillis = (date: TbHeader["date"]): number => (date instanceof Date ? date.getTime() : typeof date === "number" ? date : Date.parse(date));

/** 53-bit cyrb53 hash as 14 hex digits. Not cryptographic: a collision can only make a ref ambiguous, never match it to a message with another Message-ID. */
function hash53(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0");
}

/** Fingerprint of date, from, subject and size (spec "Mail identity"); identical for every copy of one message. */
export const fingerprintOf = (h: Pick<TbHeader, "date" | "author" | "subject" | "size">): string => hash53(JSON.stringify([toMillis(h.date), h.author, h.subject, h.size]));

/**
 * The `copies` of a ref whose copy probe did not see the message itself (deleted or moved between the listing and the probe): no count, and evidence
 * that the message was gone. Unlike an absent `copies` (never probed: a listing ref), the resolver never resolves it (`ambiguous` or `missing`).
 */
export const UNOBSERVED_COPIES = 0;

/** The ref of a header, or undefined for a message that is not in a real folder (virtual, external, unattributable). */
export function refOf(h: TbHeader, copies?: number): MailRef | undefined {
  const folder = h.folder;
  if (!isRealFolder(folder)) return undefined;
  const messageId = h.headerMessageId ? stripAngles(h.headerMessageId) : "";
  return {
    accountId: folder.accountId!,
    folderPath: folder.path,
    ...(messageId === "" ? {} : { messageId }),
    fingerprint: fingerprintOf(h),
    lastNumericId: h.id,
    ...(copies === undefined ? {} : { copies }),
  };
}

/**
 * Does `h` carry the identity of `ref`: Message-ID and fingerprint. The numeric id is never consulted. The Message-ID
 * evidence is symmetric: a ref WITH a Message-ID matches only a header with that same Message-ID, and a ref WITHOUT one
 * matches only a header that has none either (as `refOf` reads it: absent, empty or `<>`). The fingerprint is not a
 * substitute for a Message-ID that disagrees on either side (spec Amendments, 2026-12-14 and 2026-12-15).
 */
export const matchesIdentity = (h: TbHeader, ref: MailRef): boolean => {
  const headerId = h.headerMessageId ? stripAngles(h.headerMessageId) : "";
  if (headerId !== (ref.messageId ?? "")) return false;
  return fingerprintOf(h) === ref.fingerprint;
};

export const folderInfo = (f: FolderEntry): MailFolderInfo => ({ accountId: f.accountId, ...(f.accountName ? { accountName: f.accountName } : {}), path: f.path, name: f.name });
