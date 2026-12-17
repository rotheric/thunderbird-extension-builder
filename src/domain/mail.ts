/** Identity of one message: stable across restart and move as far as Thunderbird allows (spec Decision 16). */
export interface MailRef {
  accountId: string;
  folderPath: string;
  /** RFC Message-ID without angle brackets, when the message has one. */
  messageId?: string;
  /** Fingerprint of date, from, subject and size. */
  fingerprint: string;
  /** Last seen numeric id; not stable across restart or move. The resolver never matches by it. */
  lastNumericId: number;
  /**
   * How many real-folder copies of this message (same Message-ID and fingerprint) the account held when the adapter
   * issued the ref; absent when it was not probed, and always for a message WITHOUT a Message-ID (counting it would list
   * folders outside the user's choice; spec Amendments, 2026-12-15). Identity cannot tell "moved" from "a copy was deleted and another
   * copy remains" by state alone, so the resolver reads this number: after a folder miss, a single survivor is accepted
   * as a move only when the ref was issued for a message that had no other copy (spec Decision 16, AC-MAIL-2).
   * `0` is not a count: the probe ran and did not see the message itself (it was deleted or moved between the listing and the
   * probe; the same-session observation rule), so the ref is evidence that its message was gone, and the resolver never resolves it.
   */
  copies?: number;
}

/** Which messages an operation covers. */
export interface MailScope {
  accountIds?: string[];
  folderPaths?: string[];
  /**
   * Exact (account, folder) pairs. `accountIds` and `folderPaths` filter independently (a message is in scope when it passes
   * both), so they cannot say "/Inbox of account A and /Archive of account B"; this can. When present, a message is in scope
   * only when its folder is one of these pairs (and it passes the other filters too).
   */
  folders?: MailFolderRef[];
  unreadOnly?: boolean;
  /** Only messages newer than this many days. */
  lastDays?: number;
  refs?: MailRef[];
}

export interface MailSummary {
  ref: MailRef;
  subject: string;
  from: string;
  date: string;
  unread: boolean;
  tags: string[];
}

export interface MailMessage extends MailSummary {
  /** Plain text; derived from HTML for HTML-only mail. */
  text: string;
}

export interface MailAttachmentInfo {
  partName: string;
  name: string;
  mimeType: string;
  size: number;
}

/** An attachment's metadata and its decoded bytes. */
export interface MailAttachmentContent {
  info: MailAttachmentInfo;
  bytes: Uint8Array;
}

export interface MailFolderInfo {
  accountId: string;
  /** The account's display name, when the host reports one. */
  accountName?: string;
  path: string;
  name: string;
}

/** Why a ref no longer designates exactly one message. */
export type MailUnresolvedReason = "missing" | "ambiguous";

/** Thrown by a read for a ref the resolver cannot pin to one message. Carries no mail content. */
export class MailUnresolvedError extends Error {
  constructor(readonly reason: MailUnresolvedReason) {
    super(`mail reference is ${reason}`);
    this.name = "MailUnresolvedError";
  }
}

/**
 * Read-only access. No method here mutates mail. Reads by ref reconcile first: `read` returns null for a message that is
 * gone; `listAttachments` and `getAttachment` throw `MailUnresolvedError` for a ref that is missing or ambiguous (a read
 * never guesses between copies). `getAttachment` returns null when the message has no such part.
 *
 * `followMoves: false` (on `read`, `listAttachments` and `getAttachment`) reads only in the ref's own folder: a message that moved
 * elsewhere is treated as missing there and nothing of it is fetched. A caller that judged the ref's location (a scope check) passes it.
 */
export interface MailAccess {
  isAccountActive?(accountId: string): Promise<boolean>;
  /** Real folders only: virtual (saved-search), tag and unified folders are never sources. */
  listFolders(): Promise<MailFolderInfo[]>;
  /**
   * Newest first. Every returned summary carries a ref with `copies` counted. Cost: listing reads every message of every
   * folder in scope; counting then probes only the summaries returned (after `limit`): one account-wide Message-ID header
   * lookup per distinct message that has a Message-ID. A message without one gets no count (and lists nothing): its ref
   * carries no `copies`, so a later move resolves `ambiguous`. Probes run with a small bound (4) in flight, so a small `limit`
   * over a large mailbox stays cheap. With `scope.refs`, each ref is reconciled and the account and folder filters apply to where the message is now.
   *
   * `options.signal` cancels the call: it is checked before every folder, every page of a folder's listing, every ref and
   * every copy-probe job, and a fired signal rejects with the signal's abort error (no further host call is issued).
   *
   * `options.countCopies: false` skips the copy probes (the refs then carry no `copies`): for a caller that only enumerates
   * a large scope and counts copies itself, per message, when it reads (`read`).
   *
   * `options.onUnresolved` is called, for a `scope.refs` search, with each ref that designates no single message (and why:
   * `missing` or `ambiguous`) in place of dropping it silently; the returned list is the same with or without it.
   */
  search(scope: MailScope, query?: string, limit?: number, options?: { signal?: AbortSignal; countCopies?: boolean; onUnresolved?: (ref: MailRef, reason: MailUnresolvedReason) => void }): Promise<MailSummary[]>;
  /**
   * The message's text and attachments' names, or null when the ref no longer designates exactly one message. The
   * returned ref carries a copy count unless `options.countCopies` is false: that count costs one account-wide Message-ID header lookup per
   * message that has a Message-ID (none for one without), which a caller that already holds a counted ref (the filter) and only wants the text should not pay.
   * `options.signal` cancels the call as for `search`: checked before each host call, a fired signal rejects with its abort error.
   * `options.throwUnresolved` makes a ref that designates no single message throw `MailUnresolvedError` (its `reason` tells
   * `missing` from `ambiguous`) instead of returning null.
   */
  read(ref: MailRef, options?: { countCopies?: boolean; signal?: AbortSignal; throwUnresolved?: boolean; followMoves?: boolean }): Promise<MailMessage | null>;
  listAttachments(ref: MailRef, options?: { followMoves?: boolean }): Promise<MailAttachmentInfo[]>;
  getAttachment(ref: MailRef, partName: string, options?: { followMoves?: boolean }): Promise<MailAttachmentContent | null>;
}

export interface MailFolderRef {
  accountId: string;
  path: string;
}

/**
 * The only mutations the product supports: tagging, move and folder creation (Decisions 5, 13).
 * There is deliberately NO operation that deletes, sends, forwards or uploads mail, and none may be
 * added (tests/domain/mail-actions.test.ts enumerates the method names). Modules never hold this
 * port: they receive `GuardedActions`, which puts every call behind the execution policy.
 */
/** A restricted tag write stopped because its approval or message identity no longer applies. */
export class TagAuthorizationError extends Error {
  constructor() { super("tag authorization no longer applies"); this.name = "TagAuthorizationError"; }
}

export interface MailActions {
  addTag(refs: MailRef[], tagKey: string, restriction?: { live: () => boolean; current: () => Promise<boolean> }): Promise<void>;
  removeTag(refs: MailRef[], tagKey: string): Promise<void>;
  move(ref: MailRef, folder: MailFolderRef): Promise<void>;
  createFolder(parent: MailFolderRef, name: string): Promise<MailFolderRef>;
}

/** `moved: true` when the message was found outside the ref's folder; `ref` is then the updated ref. */
export type MailResolution = { status: "resolved"; ref: MailRef; moved?: boolean } | { status: "missing" } | { status: "ambiguous"; candidates: MailRef[] };

/**
 * Re-queries the mailbox; only `resolved` permits an action. A fired `options.signal` stops the reconciliation: no further
 * paging or account-scan call is issued and the promise rejects with the signal's reason.
 */
export interface MailIdentityResolver {
  resolve(ref: MailRef, options?: { signal?: AbortSignal }): Promise<MailResolution>;
}

/**
 * Shows one message to the user (`messageDisplay.open`). Like `MailActions` it is held only by `GuardedActions`, which
 * reconciles the ref first (AC-MAIL-3); the ref it receives is the resolved one, so its numeric id is current.
 */
export interface MailOpener {
  open(ref: MailRef): Promise<void>;
  /**
   * Shows the native tag folder of `tagKey` in the current mail tab (`folders.getTagFolder` + `mailTabs.update` with
   * `displayedFolderId`). It changes no mail: the folder is a virtual search folder Thunderbird builds itself.
   */
  showTagFolder(tagKey: string): Promise<void>;
}

/**
 * What the user is looking at in the mail tab, for a feature whose scope is "the selected messages" or "the current
 * folder". Read-only like `MailAccess`; the refs it returns are plain (no copy count), so a consumer passes them to
 * `MailAccess.search({refs})` to get refs the resolver can act on with a copy count.
 */
export interface MailSelection {
  /**
   * The messages selected in the mail tab `source()` names (needs `messagesRead`); empty when there is no mail tab. A `signal` that
   * aborts ends the read: it rejects with the abort error and issues no further page call.
   */
  selectedRefs(options?: { signal?: AbortSignal }): Promise<MailRef[]>;
  /** The real folders the active mail tab shows (needs `accountsRead`); virtual, tag and unified folders are left out. */
  displayedFolders(): Promise<MailFolderRef[]>;
  /**
   * The mail tab the two reads above use, for a view to say where its scope came from (S14). It is the window's active tab when that is a mail
   * tab (`active: true`); when the active tab is something else (the Space, an extension page) it is the window's most recently used mail tab, or
   * its first (`active: false`). `undefined`: the window has no mail tab. `folder`: the name of the folder it shows, when known.
   */
  source(options?: { signal?: AbortSignal }): Promise<SelectionSource | undefined>;
  /**
   * The messages displayed in the window's active tab (a mail tab's message pane, a message tab or window); empty when none. Needs `messagesRead`:
   * without it this rejects (`MailApiUnavailableError`), so a caller can offer to allow reading mail instead of reporting "no message".
   */
  displayedMessages(options?: { signal?: AbortSignal }): Promise<MailRef[]>;
}

export interface SelectionSource {
  tabId: number;
  active: boolean;
  folder?: string;
}

/**
 * A batch of newly received messages in one folder (`messages.onNewMailReceived`): the refs only, never text. The adapter
 * issues the refs from the headers the event carries (no copy count: a reader counts them when it reads the message).
 */
export interface NewMailEvent {
  folder: MailFolderRef;
  refs: MailRef[];
}

/**
 * Where new-mail events come from. `subscribe` registers the listener now and synchronously (an event page is woken only by
 * listeners it registered while it started) and returns whether the host offered the event (it needs `accountsRead`, an
 * optional permission). `monitorAllFolders` widens the event from the inboxes to every folder.
 *
 * `arrival` is the arrival seam (E2'): the source calls it SYNCHRONOUSLY, inside the host's raw event listener, the moment Thunderbird
 * fires the event for a real folder, i.e. before any page of a paged delivery is fetched, and hands its result to `listener` as the
 * second argument. A delivery is judged against the consent it arrived under, and a paged delivery arrives once: the pages read
 * later belong to the same arrival. A false or failed `beforePage` drops the delivery before the next continuation.
 *
 * `update` re-registers the one subscription with another `monitorAllFolders` (the same listener, removed and added again): the
 * folder union of the subscribers changed (AC-CLS-5). It is failure-safe (AC-CONS-16): true = registered with the new option; false = not
 * changed, the previous registration still stands (also when there is no subscription to change, or the host refused the new registration
 * and the previous one was restored); throws = no registration exists any more, so the caller must treat itself as unsubscribed and
 * subscribe again.
 */
export interface NewMailSource {
  subscribe<A = undefined>(listener: (event: NewMailEvent, arrival: A) => void, options?: { monitorAllFolders?: boolean; arrival?: () => A; beforePage?: (folder: MailFolderRef, arrival: A) => Promise<boolean> }): boolean;
  update?(options: { monitorAllFolders: boolean }): boolean;
}

/**
 * Whether `folder` is an inbox for `messages.onNewMailReceived` without `monitorAllFolders`: its path is `/INBOX` in any case (IMAP's `INBOX`, Local
 * Folders' `Inbox`). Every other folder counts as needing all folders, the safe direction: a folder this misses is still delivered, only more widely.
 */
export const isInboxFolder = (folder: Pick<MailFolderRef, "path">): boolean => folder.path.toLowerCase() === "/inbox";
