// The fixture mailbox: an in-memory Thunderbird mail API (`ThunderbirdMailApi`) with accounts, real and virtual
// folders, paged lists, session-local numeric ids that a simulated restart reassigns, copies, moves and deletes.
// Every call that could change or show mail is recorded, so a test can assert "zero calls".
import type { TbAccount, TbAttachment, TbFolder, TbHeader, TbMessageList, TbPart, TbQuery, TbTag, ThunderbirdMailApi } from "../../src/adapters/thunderbird";

export interface FixtureAttachment {
  partName: string;
  name: string;
  contentType: string;
  bytes: Uint8Array;
}

export interface FixtureMessage {
  headerMessageId: string;
  date: number;
  author: string;
  subject: string;
  size: number;
  read?: boolean;
  tags?: string[];
  text?: string;
  html?: string;
  attachments?: FixtureAttachment[];
  /** A MIME tree `getFull` returns as is (instead of the one built from text/html/attachments). */
  structure?: TbPart;
  /** Parts `listAttachments` reports when `structure` is set (the host's own list). */
  listedAttachments?: TbAttachment[];
}

interface Stored extends FixtureMessage {
  uid: number;
  folder: string; // "accountId|path"
}

const key = (accountId: string, path: string) => `${accountId}|${path}`;

/**
 * A tab of the fixture window (S6.1). A `mail` tab is what `mailTabs.query` lists; every tab (the Space and other extension pages are `content`,
 * a message opened in its own tab is `message`) is what `tabs.query` lists. `selected` are numeric message ids, `folder` the folder it shows.
 */
export interface FixtureTab {
  id: number;
  kind: "mail" | "content" | "message";
  active?: boolean;
  lastAccessed?: number;
  folder?: { accountId: string; path: string };
  selected?: number[];
}

/**
 * What the double's `messages.tags.create` accepts: lower-case ASCII `[a-z0-9_]` (AC-TAG-1's rule `^[a-z0-9_]+$`; the host's
 * own rule is "an ASCII string that is safe to use as an IMAP keyword", lower-cased, of which this is the strict core).
 * Anything else is rejected, a leading `$` and upper case included: the adapter must never send it. The built-in
 * `$label1..5` keys are not created through this rule: a fresh profile already has them (`BUILT_IN_TAGS`).
 */
export const imapSafeTagKey = (raw: string): string => {
  if (!/^[a-z0-9_]+$/.test(raw)) throw new Error(`invalid tag key: ${JSON.stringify(raw)}`);
  return raw;
};

/** The built-in tags of a fresh profile: preexisting, and not creatable through `messages.tags.create` (their `$` form is Thunderbird's own). */
const BUILT_IN_TAGS: TbTag[] = [1, 2, 3, 4, 5].map((n) => ({ key: `$label${n}`, tag: `Label ${n}`, color: "#ff0000" }));

export class FakeMailbox implements ThunderbirdMailApi {
  /** Page size of every list and query. */
  pageSize = 100;
  readonly calls = {
    move: [] as Array<{ ids: number[]; folderId: string }>,
    create: [] as Array<{ parent: string; name: string }>,
    open: [] as Array<{ messageId: number }>,
    continueList: 0,
    /** `messages.update` calls (a tag write is one per message). */
    update: [] as Array<{ messageId: number; tags: string[] }>,
    tagCreate: [] as Array<{ key: string; tag: string }>,
    getTagFolder: [] as string[],
    /** The exact `updateProperties` / `createProperties` objects `mailTabs` received. */
    mailTabsUpdate: [] as unknown[],
    mailTabsCreate: [] as unknown[],
  };
  /** Selection and current folder reported by `mailTabs` (set by a test). */
  selected: number[] = [];
  displayed: Array<{ accountId: string; path: string }> = [];
  /** When set, called before every `messages.update`; throwing models a crash at that point. */
  beforeUpdate: ((messageId: number, callIndex: number) => void) | undefined;
  /** Whether a mail tab exists (`mailTabs.update` rejects without one). */
  hasMailTab = true;
  /** The folder the (single) mail tab shows. */
  shownFolderId: string | undefined;
  /**
   * The window's tabs (S6.1). Unset (the default): one active mail tab, id 1 (none when `hasMailTab` is false), whose selection and folders are
   * `selected` and `displayed`. Set: `mailTabs.query`, `tabs.query`, `getSelectedMessages` and `getSelectedFolders` follow these tabs.
   */
  windowTabs: FixtureTab[] | undefined;
  /** What `messageDisplay.getDisplayedMessages(tabId)` reports: numeric message ids per tab (none by default). */
  readonly shownMessages = new Map<number, number[]>();
  /** Whether `getDisplayedMessages` answers a plain array (older hosts) instead of a paged list. */
  displayedAsArray = false;
  readonly #tags = new Map<string, TbTag>(BUILT_IN_TAGS.map((t) => [t.key, t]));

  readonly #accounts: string[] = [];
  readonly #folders = new Map<string, { accountId: string; path: string; virtual: boolean }>();
  readonly #messages = new Map<number, Stored>();
  /** Virtual folder -> uids it shows (its entries). */
  readonly #entries = new Map<string, number[]>();
  readonly #ids = new Map<number, number>(); // uid -> numeric id
  readonly #lists = new Map<string, TbHeader[]>();
  #uid = 1;
  #numeric = 100;
  #listSeq = 0;

  addAccount(id: string): this {
    this.#accounts.push(id);
    return this;
  }

  addFolder(accountId: string, path: string, options: { virtual?: boolean } = {}): this {
    this.#folders.set(key(accountId, path), { accountId, path, virtual: options.virtual === true });
    return this;
  }

  /** Removes a folder and the messages it holds (the folder is gone from `accounts.list`). */
  removeFolder(accountId: string, path: string): this {
    const k = key(accountId, path);
    this.#folders.delete(k);
    for (const [uid, m] of [...this.#messages]) if (m.folder === k) this.delete(uid);
    return this;
  }

  /** Adds a message to a real folder; returns its uid (the identity a test tracks, independent of any numeric id). */
  add(accountId: string, path: string, message: FixtureMessage): number {
    if (this.#folders.get(key(accountId, path))?.virtual !== false) throw new Error("add: not a real folder");
    const uid = this.#uid++;
    this.#messages.set(uid, { ...message, uid, folder: key(accountId, path) });
    this.#know(message.tags ?? []);
    this.#ids.set(uid, this.#numeric++);
    return uid;
  }

  /** The virtual folder shows `uid` (an entry with its own numeric id; the real message is untouched). */
  show(accountId: string, path: string, uid: number): void {
    const k = key(accountId, path);
    this.#entries.set(k, [...(this.#entries.get(k) ?? []), uid]);
  }

  copy(uid: number, accountId: string, path: string): number {
    const m = this.#messages.get(uid)!;
    return this.add(accountId, path, { ...m });
  }

  /** Replaces the body text of a message (its fingerprint, which does not cover the body, is unchanged). */
  setText(uid: number, text: string): void {
    this.#messages.get(uid)!.text = text;
  }

  moveUid(uid: number, accountId: string, path: string): void {
    this.#messages.get(uid)!.folder = key(accountId, path);
  }

  delete(uid: number): void {
    this.#messages.delete(uid);
    this.#ids.delete(uid);
    for (const [k, list] of this.#entries) this.#entries.set(k, list.filter((u) => u !== uid));
  }

  /** A restart: every numeric id is reassigned, so an old id now names another message (or none). */
  restart(): void {
    const uids = [...this.#messages.keys()];
    const old = uids.map((u) => this.#ids.get(u)!);
    uids.forEach((u, i) => this.#ids.set(u, old[(i + 1) % old.length]!));
    this.#lists.clear();
  }

  has(uid: number): boolean {
    return this.#messages.has(uid);
  }

  folderOf(uid: number): { accountId: string; path: string } | undefined {
    const f = this.#messages.get(uid)?.folder;
    return f === undefined ? undefined : { accountId: this.#folders.get(f)!.accountId, path: this.#folders.get(f)!.path };
  }

  numericId(uid: number): number {
    return this.#ids.get(uid)!;
  }

  uidOfNumeric(id: number): number | undefined {
    for (const [uid, n] of this.#ids) if (n === id) return uid;
    return undefined;
  }

  uids(): number[] {
    return [...this.#messages.keys()];
  }

  /** The tag keys of a message, in the order they were set. */
  tagsOf(uid: number): string[] {
    return [...(this.#messages.get(uid)?.tags ?? [])];
  }

  setTags(uid: number, tags: string[]): void {
    this.#know(tags);
    this.#messages.get(uid)!.tags = [...tags];
  }

  /** A tag a message carries is a tag the host knows (it was defined when it was set); the fixture defines it implicitly. */
  #know(keys: readonly string[]): void {
    for (const k of keys) if (!this.#tags.has(k)) this.#tags.set(k, { key: k, tag: k, color: "#888888" });
  }

  /** The uids a tag folder shows: every message (of every account) that carries the key. */
  tagFolderMembers(tagKey: string): number[] {
    return [...this.#messages.values()].filter((m) => (m.tags ?? []).includes(tagKey)).map((m) => m.uid);
  }

  hasTag(tagKey: string): boolean {
    return this.#tags.has(tagKey);
  }

  // ---- the API ----

  #folderObject(k: string): TbFolder {
    const f = this.#folders.get(k)!;
    return { id: `fid:${k}`, accountId: f.accountId, path: f.path, name: f.path.split("/").at(-1)!, isVirtual: f.virtual, isRoot: false };
  }

  #header(m: Stored, id: number, folder: TbFolder): TbHeader {
    return { id, headerMessageId: m.headerMessageId, folder, date: new Date(m.date), author: m.author, subject: m.subject, size: m.size, read: m.read ?? false, tags: [...(m.tags ?? [])] };
  }

  #realHeader(uid: number): TbHeader {
    const m = this.#messages.get(uid)!;
    return this.#header(m, this.#ids.get(uid)!, this.#folderObject(m.folder));
  }

  #virtualHeaders(folderKey: string): TbHeader[] {
    const folder = this.#folderObject(folderKey);
    return (this.#entries.get(folderKey) ?? []).filter((u) => this.#messages.has(u)).map((u) => this.#header(this.#messages.get(u)!, 1_000_000 + this.#ids.get(u)!, folder));
  }

  #page(headers: TbHeader[]): TbMessageList {
    if (headers.length <= this.pageSize) return { id: null, messages: headers };
    const id = `list${this.#listSeq++}`;
    this.#lists.set(id, headers.slice(this.pageSize));
    return { id, messages: headers.slice(0, this.pageSize) };
  }

  readonly accounts: ThunderbirdMailApi["accounts"] = {
    list: async (includeSubFolders) => {
      return this.#accounts.map((id): TbAccount => {
        const subs = [...this.#folders.entries()].filter(([, f]) => f.accountId === id).map(([k]) => this.#folderObject(k));
        return { id, name: id, rootFolder: { id: `root:${id}`, accountId: id, path: "/", name: id, isRoot: true, subFolders: includeSubFolders ? subs : [] } };
      });
    },
  };

  readonly folders: ThunderbirdMailApi["folders"] = {
    getTagFolder: async (tagKey) => {
      this.calls.getTagFolder.push(tagKey);
      if (!this.#tags.has(tagKey)) throw new Error("unknown tag");
      return { id: `tagfolder:${tagKey}`, path: `/${tagKey}`, name: this.#tags.get(tagKey)!.tag, isVirtual: true, isTag: true };
    },
    create: async (parentFolderId, childName) => {
      this.calls.create.push({ parent: parentFolderId, name: childName });
      // An account's root (`root:<account>`, path "/") is a valid parent: its children are the top-level folders.
      const rootOf = this.#accounts.find((id) => `root:${id}` === parentFolderId);
      const parent = [...this.#folders.keys()].find((k) => `fid:${k}` === parentFolderId);
      if (parent === undefined && rootOf === undefined) throw new Error("unknown parent folder");
      const p = parent === undefined ? { accountId: rootOf!, path: "" } : this.#folders.get(parent)!;
      const path = `${p.path}/${childName}`;
      this.addFolder(p.accountId, path);
      return this.#folderObject(key(p.accountId, path));
    },
  };

  readonly messages: ThunderbirdMailApi["messages"] = {
    list: async (folderId) => {
      const k = [...this.#folders.keys()].find((x) => `fid:${x}` === folderId);
      if (k === undefined) throw new Error("unknown folder");
      if (this.#folders.get(k)!.virtual) return this.#page(this.#virtualHeaders(k));
      return this.#page([...this.#messages.values()].filter((m) => m.folder === k).map((m) => this.#realHeader(m.uid)));
    },
    continueList: async (id) => {
      this.calls.continueList++;
      const rest = this.#lists.get(id);
      if (rest === undefined) throw new Error("unknown message list");
      this.#lists.delete(id);
      return this.#page(rest);
    },
    query: async (q: TbQuery) => {
      const out: TbHeader[] = [];
      for (const m of this.#messages.values()) {
        const f = this.#folders.get(m.folder)!;
        if (q.folderId !== undefined && `fid:${m.folder}` !== q.folderId) continue;
        if (q.accountId !== undefined && f.accountId !== q.accountId) continue;
        if (q.headerMessageId !== undefined && m.headerMessageId !== q.headerMessageId) continue;
        out.push(this.#realHeader(m.uid));
      }
      // An account-wide query also reports saved-search entries, as a real one may.
      if (q.folderId === undefined) {
        for (const [k, f] of this.#folders) if (f.virtual && (q.accountId === undefined || f.accountId === q.accountId)) out.push(...this.#virtualHeaders(k).filter((h) => q.headerMessageId === undefined || h.headerMessageId === q.headerMessageId));
      }
      return this.#page(out);
    },
    get: async (id) => {
      const uid = this.#uidOfAny(id);
      if (uid === undefined) throw new Error("unknown message id");
      return id >= 1_000_000 ? this.#virtualHeaders([...this.#folders.keys()].find((k) => this.#entries.get(k)?.includes(uid))!).find((h) => h.id === id)! : this.#realHeader(uid);
    },
    getFull: async (id) => {
      const uid = this.#uidOfAny(id);
      if (uid === undefined) throw new Error("unknown message id");
      const m = this.#messages.get(uid)!;
      if (m.structure !== undefined) return m.structure;
      const parts: TbPart[] = [];
      if (m.text !== undefined && m.html !== undefined) parts.push({ contentType: "multipart/alternative", partName: "1.1", parts: [{ contentType: "text/plain", partName: "1.1.1", body: m.text }, { contentType: "text/html", partName: "1.1.2", body: m.html }] });
      else if (m.text !== undefined) parts.push({ contentType: "text/plain", partName: "1.1", body: m.text });
      else if (m.html !== undefined) parts.push({ contentType: "text/html", partName: "1.2", body: m.html });
      for (const a of m.attachments ?? []) parts.push({ contentType: a.contentType, name: a.name, partName: a.partName });
      return { contentType: "multipart/mixed", partName: "1", parts };
    },
    listAttachments: async (id) => {
      const uid = this.#uidOfAny(id);
      if (uid === undefined) throw new Error("unknown message id");
      if (this.#messages.get(uid)!.listedAttachments !== undefined) return this.#messages.get(uid)!.listedAttachments!;
      return (this.#messages.get(uid)!.attachments ?? []).map((a): TbAttachment => ({ contentType: a.contentType, name: a.name, size: a.bytes.length, partName: a.partName }));
    },
    getAttachmentFile: async (id, partName) => {
      const uid = this.#uidOfAny(id);
      const a = uid === undefined ? undefined : this.#messages.get(uid)!.attachments?.find((x) => x.partName === partName);
      if (a === undefined) throw new Error("unknown attachment");
      return { arrayBuffer: async () => a.bytes.slice().buffer as ArrayBuffer };
    },
    move: async (ids, folderId) => {
      this.calls.move.push({ ids: [...ids], folderId });
      const target = [...this.#folders.keys()].find((k) => `fid:${k}` === folderId);
      if (target === undefined || this.#folders.get(target)!.virtual) throw new Error("unknown target folder");
      for (const id of ids) {
        const uid = this.uidOfNumeric(id);
        if (uid === undefined) throw new Error("unknown message id");
        this.#messages.get(uid)!.folder = target;
      }
    },
    update: async (id, props) => {
      const index = this.calls.update.length;
      this.beforeUpdate?.(id, index);
      const uid = this.#uidOfAny(id);
      if (uid === undefined) throw new Error("unknown message id");
      if (props.tags !== undefined) {
        // The host's behaviour for a key `tags.list` does not know is undocumented; the double refuses it so an adapter
        // that skips defining the tag is caught.
        for (const k of props.tags) if (!this.#tags.has(k)) throw new Error(`unknown tag key: ${JSON.stringify(k)}`);
        this.calls.update.push({ messageId: id, tags: [...props.tags] });
        this.#messages.get(uid)!.tags = [...props.tags];
      }
    },
    tags: {
      list: async () => [...this.#tags.values()].map((t) => ({ ...t })),
      create: async (rawKey, tag, color) => {
        const k = imapSafeTagKey(rawKey);
        if (this.#tags.has(k)) throw new Error(`tag key already in use: ${k}`);
        if (!/^#[0-9a-fA-F]{6}$/.test(color)) throw new Error("invalid colour");
        this.calls.tagCreate.push({ key: k, tag });
        this.#tags.set(k, { key: k, tag, color: color.toUpperCase() });
        return k;
      },
    },
  };

  readonly messageDisplay: Required<ThunderbirdMailApi["messageDisplay"]> = {
    open: async ({ messageId }) => {
      this.calls.open.push({ messageId });
      if (this.#uidOfAny(messageId) === undefined) throw new Error("unknown message id");
      return {};
    },
    getDisplayedMessages: async (tabId) => {
      const headers = this.#headersOf(this.shownMessages.get(tabId) ?? []);
      return this.displayedAsArray ? headers : this.#page(headers);
    },
  };

  readonly tabs: NonNullable<ThunderbirdMailApi["tabs"]> = {
    query: async (q = {}) => {
      if (this.windowTabs === undefined) return this.hasMailTab ? [{ id: 1 }] : [];
      return this.windowTabs.filter((t) => q.active === undefined || (t.active === true) === q.active).map((t) => ({ id: t.id }));
    },
  };

  readonly mailTabs: ThunderbirdMailApi["mailTabs"] = {
    /** One mail tab (id 1), or none when `hasMailTab` is false; the mail tabs of `windowTabs` when it is set. */
    query: async (q = {}) => {
      if (this.windowTabs === undefined) return this.hasMailTab ? [{ id: 1 }] : [];
      return this.windowTabs
        .filter((t) => t.kind === "mail" && (q.active === undefined || (t.active === true) === q.active))
        .map((t) => ({ id: t.id, active: t.active === true, ...(t.lastAccessed === undefined ? {} : { lastAccessed: t.lastAccessed }), ...(t.folder === undefined ? {} : { displayedFolder: this.#folderObject(key(t.folder.accountId, t.folder.path)) }) }));
    },
    getSelectedMessages: async (tabId) => this.#page(this.#headersOf(this.windowTabs === undefined ? this.selected : (this.#tab(tabId).selected ?? []))),
    getSelectedFolders: async (tabId) => {
      if (this.windowTabs === undefined) return this.displayed.map((f) => this.#folderObject(key(f.accountId, f.path)));
      const folder = this.#tab(tabId).folder;
      return folder === undefined ? [] : [this.#folderObject(key(folder.accountId, folder.path))];
    },
    update: async (props) => {
      this.calls.mailTabsUpdate.push(structuredClone(props));
      // `displayedFolder` is not an update property (only `displayedFolderId` is); the real API rejects unknown properties.
      for (const k of Object.keys(props)) if (k !== "displayedFolderId") throw new Error(`unexpected property ${JSON.stringify(k)}`);
      if (!this.hasMailTab) throw new Error("no mail tab");
      return this.#show(props.displayedFolderId);
    },
    create: async (props) => {
      this.calls.mailTabsCreate.push(structuredClone(props));
      for (const k of Object.keys(props)) if (k !== "displayedFolderId") throw new Error(`unexpected property ${JSON.stringify(k)}`);
      this.hasMailTab = true;
      return this.#show(props.displayedFolderId);
    },
  };

  /** The `windowTabs` mail tab `tabId` (a tab that is not one rejects, as the host does). */
  #tab(tabId: number | undefined): FixtureTab {
    const tab = this.windowTabs?.find((t) => t.id === tabId && t.kind === "mail");
    if (tab === undefined) throw new Error(`no mail tab ${String(tabId)}`);
    return tab;
  }

  /** Real headers of the numeric ids that name a message (a stale id is left out). */
  #headersOf(ids: readonly number[]): TbHeader[] {
    return ids.filter((n) => this.uidOfNumeric(n) !== undefined).map((n) => this.#realHeader(this.uidOfNumeric(n)!));
  }

  #show(folderId: string | undefined): { id: number } {
    if (folderId !== undefined && !folderId.startsWith("tagfolder:") && ![...this.#folders.keys()].some((k) => `fid:${k}` === folderId)) throw new Error("unknown folder id");
    this.shownFolderId = folderId;
    return { id: 1 };
  }

  #uidOfAny(id: number): number | undefined {
    if (id >= 1_000_000) return this.uidOfNumeric(id - 1_000_000);
    return this.uidOfNumeric(id);
  }

  /** Total mutating or opening calls made through the API (a tag write counts; showing a tag folder is not a mail effect). */
  get effectCount(): number {
    return this.calls.move.length + this.calls.create.length + this.calls.open.length + this.calls.update.length + this.calls.tagCreate.length;
  }
}

/** The usual fixture: one account, Inbox and Archive, a saved search ("Starred") over the Inbox. */
export function standardMailbox(): { mailbox: FakeMailbox; uids: { hello: number; report: number; old: number } } {
  const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive").addFolder("acct", "/Starred", { virtual: true });
  const base = { author: "Alice <alice@example.test>", size: 1200 };
  const uids = {
    hello: mailbox.add("acct", "/Inbox", { ...base, headerMessageId: "hello@example.test", date: Date.UTC(2026, 11, 1, 9), subject: "Hello", text: "Plain body." }),
    report: mailbox.add("acct", "/Inbox", {
      ...base,
      headerMessageId: "report@example.test",
      date: Date.UTC(2026, 11, 2, 9),
      subject: "Report",
      html: "<p>Quarterly &amp; yearly</p><script>x()</script>",
      attachments: [{ partName: "1.3", name: "report.pdf", contentType: "application/pdf", bytes: new Uint8Array([37, 80, 68, 70, 45, 255]) }],
    }),
    old: mailbox.add("acct", "/Archive", { ...base, headerMessageId: "old@example.test", date: Date.UTC(2026, 10, 1, 9), subject: "Old", text: "Archived." }),
  };
  mailbox.show("acct", "/Starred", uids.hello);
  return { mailbox, uids };
}

import { createIdentityResolver, createMailAccess } from "../../src/adapters/thunderbird";
import type { MailRef } from "../../src/domain";

/** Refs as the adapter issues them (through `MailAccess.search`), by the uid they were issued for. */
export async function issueRefs(mailbox: FakeMailbox, scope: import("../../src/domain").MailScope = {}): Promise<Map<number, MailRef>> {
  const access = createMailAccess(mailbox, { resolver: createIdentityResolver(mailbox) });
  const out = new Map<number, MailRef>();
  for (const summary of await access.search(scope)) {
    const uid = mailbox.uidOfNumeric(summary.ref.lastNumericId);
    if (uid !== undefined) out.set(uid, summary.ref);
  }
  return out;
}
