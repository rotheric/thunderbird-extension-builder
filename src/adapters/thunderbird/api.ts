// The slice of the Thunderbird MailExtension API the mail adapters use, declared structurally (as `alarms.ts` does):
// @types/thunderbird-webext-browser predates the MV3 `folderId` signatures, and a structural type is what the fixture
// mailbox double implements. Verified against webextension-api.thunderbird.net (Thunderbird 162 / ESR 153); see
// "Mail adapters" in docs/compatibility.md for the page, the version each call arrived in and its permissions.

export interface TbFolder {
  /** Opaque `MailFolderId` (TB 121). Never derived from a path: the docs say "never guess a folder's path". */
  id: string;
  /** Absent for unified and tag folders. */
  accountId?: string;
  path: string;
  name: string;
  isVirtual?: boolean;
  isTag?: boolean;
  isUnified?: boolean;
  isRoot?: boolean;
  subFolders?: TbFolder[];
}

export interface TbAccount {
  id: string;
  name: string;
  rootFolder?: TbFolder;
}

export interface TbHeader {
  /** `MessageId`: a session-local number, not stable across restart or move. */
  id: number;
  /** The Message-ID header (angle brackets are tolerated and stripped). */
  headerMessageId: string;
  /** Needs `accountsRead`; absent for external or attached messages. */
  folder?: TbFolder;
  date: Date | number | string;
  author: string;
  subject: string;
  size: number;
  read?: boolean;
  tags?: string[];
}

/** `id` is null on the last page. */
export interface TbMessageList {
  id: string | null;
  messages: TbHeader[];
}

export interface TbPart {
  contentType?: string;
  body?: string;
  name?: string;
  partName?: string;
  /**
   * RFC 2047-decoded part headers, lower-case name -> values; present only when `getFull` was asked for `decodeHeaders`.
   * `MessagePart` has no disposition field (only `MessageAttachment.contentDisposition`, TB 135): `content-disposition` here
   * is the way to tell an attachment from the body on every supported host.
   */
  headers?: Record<string, string[]>;
  parts?: TbPart[];
}

export interface TbAttachment {
  contentType: string;
  name: string;
  size: number;
  partName: string;
}

/** `MessageTag` (`messages.tags.list`). */
export interface TbTag {
  key: string;
  tag: string;
  color: string;
}

export interface TbMailTab {
  id?: number;
  active?: boolean;
  /** When the tab was last active (ms), where the host reports it. */
  lastAccessed?: number;
  displayedFolder?: TbFolder;
}

export interface TbQuery {
  folderId?: string;
  accountId?: string;
  headerMessageId?: string;
  messagesPerPage?: number;
}

export interface ThunderbirdMailApi {
  accounts: { list(includeSubFolders?: boolean): Promise<TbAccount[]> };
  folders: {
    create(parentFolderId: string, childName: string): Promise<TbFolder>;
    /** The virtual folder of tag `key` (TB 127; `accountsRead`); throws when the tag does not exist. */
    getTagFolder(key: string): Promise<TbFolder>;
  };
  messages: {
    list(folderId: string): Promise<TbMessageList>;
    continueList(messageListId: string): Promise<TbMessageList>;
    query(queryInfo: TbQuery): Promise<TbMessageList>;
    get(messageId: number): Promise<TbHeader>;
    getFull(messageId: number, options?: { decodeContent?: boolean; decodeHeaders?: boolean }): Promise<TbPart>;
    listAttachments(messageId: number): Promise<TbAttachment[]>;
    getAttachmentFile(messageId: number, partName: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> }>;
    move(messageIds: number[], folderId: string): Promise<void>;
    /** `tags` replaces the message's tag keys (`messagesUpdate`). */
    update(messageId: number, newProperties: { tags?: string[] }): Promise<void>;
    tags: {
      list(): Promise<TbTag[]>;
      /** The key is lower-cased and must be IMAP-keyword safe; throws when it is in use (`messagesTags`). */
      create(key: string, tag: string, color: string): Promise<string>;
    };
  };
  messageDisplay: {
    open(openProperties: { messageId: number; location?: "tab" | "window"; active?: boolean }): Promise<unknown>;
    /** The messages tab `tabId` displays (`messagesRead`): a list in MV3 (older hosts answered an array). */
    getDisplayedMessages?(tabId: number): Promise<TbMessageList | TbHeader[]>;
  };
  /** `tabs.query` (no permission for the fields used here): the active tab of the current window, whatever its kind. */
  tabs?: { query(queryInfo: { active?: boolean; currentWindow?: boolean }): Promise<Array<{ id?: number }>> };
  mailTabs: {
    /** The mail tabs matching `queryInfo`: a window whose active tab is not a mail tab (or that has none) yields `[]`. */
    query(queryInfo: { active?: boolean; currentWindow?: boolean }): Promise<TbMailTab[]>;
    /** `tabId` defaults to the active tab of the current window. */
    getSelectedMessages(tabId?: number): Promise<TbMessageList>;
    getSelectedFolders(tabId?: number): Promise<TbFolder[]>;
    /** `displayedFolderId` needs `accountsRead`; `displayedFolder` is not a property of `updateProperties`. */
    update(updateProperties: { displayedFolderId?: string }): Promise<TbMailTab>;
    create(createProperties: { displayedFolderId?: string }): Promise<TbMailTab>;
  };
}

/** A namespace the adapters need is absent: almost always a permission the user has not granted (all are optional, see the Permission table). */
export class MailApiUnavailableError extends Error {
  constructor(namespace: string) {
    super(`browser.${namespace} is not available (the permissions it needs may not be granted yet)`);
    this.name = "MailApiUnavailableError";
  }
}

/**
 * The real API, looked up per call: nothing reads `browser` while the event page starts (the S3 incident was a start-up
 * touch of an API whose permission was missing), and a permission granted later takes effect without a restart.
 */
export function createBrowserMailApi(): ThunderbirdMailApi {
  const ns = <K extends keyof ThunderbirdMailApi>(name: K): ThunderbirdMailApi[K] => {
    const api = (globalThis as unknown as { browser?: Partial<ThunderbirdMailApi> }).browser?.[name];
    if (!api) throw new MailApiUnavailableError(name);
    return api as ThunderbirdMailApi[K];
  };
  return {
    get accounts() {
      return ns("accounts");
    },
    get folders() {
      return ns("folders");
    },
    get messages() {
      return ns("messages");
    },
    get messageDisplay() {
      return ns("messageDisplay");
    },
    get mailTabs() {
      return ns("mailTabs");
    },
    get tabs() {
      return ns("tabs");
    },
  };
}
