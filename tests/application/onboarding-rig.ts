// The S10 world: the composition root over fixture doubles for everything the wizard and the settings touch: the mailbox, the
// model endpoints (a counting fetch), the permission APIs (tag/mail permissions, host origins and their removal events), the
// new-mail event and the tab opener. A background composition and a page composition can share one world, the page reaching
// the background by the same runtime messages the extension uses.
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { MODEL_SETTINGS_KEYS, READ_PERMISSIONS, type GuardedActions, type OnboardingFlow } from "../../src/application";
import { compose, type Composition, type CompositionOverrides, type PageComposition } from "../../src/composition";
import type { MailFolderRef, MailRef, ModelConfig, NewMailEvent, NewMailSource, OriginPermissions, PageOpener, PermissionEvents, PermissionGate, PermissionRemoval } from "../../src/domain";
import { countingFetch, type CountingFetch } from "../adapters/models/fetch-double";
import { PROVIDERS } from "../adapters/models/providers";
import { FakeAlarms, FakeClock, ScriptedConfirmation } from "../doubles/ports";
import { FakeMailbox, issueRefs } from "../doubles/mailbox";
import { capturingLogger } from "../doubles/projection";
import { MemorySettingsStorage } from "../doubles/settings-storage";
import { BODY_SENTINEL, fakeVector } from "./index-rig";

/** `browser.permissions` for hosts. `gestureLive` is what the page's click double sets while the click event is being dispatched. */
export class FakeOrigins implements OriginPermissions {
  readonly granted = new Set<string>();
  readonly requests: Array<{ origin: string; inGesture: boolean }> = [];
  readonly removed: string[] = [];
  allow = true;
  gestureLive: () => boolean = () => true;
  async has(origin: string) {
    return this.granted.has(origin);
  }
  request(origin: string): Promise<boolean> {
    this.requests.push({ origin, inGesture: this.gestureLive() });
    if (this.allow) this.granted.add(origin);
    return Promise.resolve(this.allow);
  }
  async remove(origin: string) {
    this.removed.push(origin);
    return this.granted.delete(origin);
  }
  async grantedOrigins() {
    return [...this.granted];
  }
}

/** `browser.permissions` for named permissions, with the removal events a real browser would fire. */
export class FakeMailPermissions implements PermissionGate {
  readonly granted = new Set<string>();
  readonly requests: string[][] = [];
  allow = true;
  async has(p: string[]) {
    return p.every((x) => this.granted.has(x));
  }
  request(p: string[]): Promise<boolean> {
    this.requests.push([...p]);
    if (this.allow) for (const x of p) this.granted.add(x);
    return Promise.resolve(this.allow);
  }
  grantRead() {
    for (const p of READ_PERMISSIONS) this.granted.add(p);
    return this;
  }
}

export class FakePermissionEvents implements PermissionEvents {
  readonly removedListeners: Array<(r: PermissionRemoval) => void> = [];
  readonly addedListeners: Array<(r: PermissionRemoval) => void> = [];
  onRemoved(l: (r: PermissionRemoval) => void) {
    this.removedListeners.push(l);
  }
  onAdded(l: (r: PermissionRemoval) => void) {
    this.addedListeners.push(l);
  }
  /** Delivers a removal as the browser does (after the permission is already gone). */
  removed(r: Partial<PermissionRemoval>) {
    for (const l of this.removedListeners) l({ permissions: r.permissions ?? [], origins: r.origins ?? [] });
  }
  added(r: Partial<PermissionRemoval>) {
    for (const l of this.addedListeners) l({ permissions: r.permissions ?? [], origins: r.origins ?? [] });
  }
}

export class FakeNewMail implements NewMailSource {
  readonly subscriptions: Array<{ listener: (e: NewMailEvent, arrival: unknown) => void; arrival?: () => unknown; monitorAllFolders: boolean }> = [];
  available = true;
  /** Every `monitorAllFolders` the subscription was registered with, in order (`update` re-registers it). */
  readonly registrations: boolean[] = [];
  update(options: { monitorAllFolders: boolean }) {
    const current = this.subscriptions.at(-1);
    if (!current) return false;
    current.monitorAllFolders = options.monitorAllFolders;
    this.registrations.push(options.monitorAllFolders);
    return true;
  }
  subscribe<A = undefined>(listener: (e: NewMailEvent, arrival: A) => void, options: { monitorAllFolders?: boolean; arrival?: () => A } = {}) {
    if (!this.available) return false;
    this.registrations.push(options.monitorAllFolders === true);
    this.subscriptions.push({ listener: listener as (e: NewMailEvent, arrival: unknown) => void, ...(options.arrival ? { arrival: options.arrival } : {}), monitorAllFolders: options.monitorAllFolders === true });
    return true;
  }
  /** The host fires the event: the arrival snapshot is taken synchronously, then the (already assembled) event is delivered. */
  emit(event: NewMailEvent) {
    for (const s of this.subscriptions) s.listener(event, s.arrival?.());
  }
}

export class FakeOpener implements PageOpener {
  readonly tabs: string[] = [];
  settings = 0;
  fail = false;
  async openTab(path: string) {
    if (this.fail) throw new Error("no tabs");
    this.tabs.push(path);
  }
  async openSettings() {
    this.settings++;
  }
}

export const GEN_KEY = "sk-test-SENTINEL-generative-0001";
export const EMB_KEY = "sk-test-SENTINEL-embedding-0002";
export const EMB_URL = "https://emb.example.test/v1";
export const GEN_URL = "https://gen.example.test/v1";

const embedReply = (request: { body: any }) =>
  new Response(JSON.stringify({ object: "list", data: (request.body.input as string[]).map((t, i) => ({ object: "embedding", index: i, embedding: fakeVector(t) })) }), { status: 200, headers: { "content-type": "application/json" } });
const chatReply = () => PROVIDERS.find((p) => p.name === "openai-compatible")!.chat();

export interface WorldOptions {
  /** Messages in `/Inbox`, `/Archive` (default 6 and 3). */
  inbox?: number;
  archive?: number;
  fetchRoutes?: Record<string, Parameters<typeof countingFetch>[0][string]>;
}

/** Everything shared between a background and a page composition over the same profile (storage, IndexedDB, mailbox). */
export function world(options: WorldOptions = {}) {
  const mailbox = new FakeMailbox().addAccount("acct").addAccount("other").addFolder("acct", "/Inbox").addFolder("acct", "/Archive").addFolder("other", "/Inbox").addFolder("acct", "/Virtual", { virtual: true });
  const uids = { inbox: [] as number[], archive: [] as number[], other: [] as number[] };
  const msg = (i: number, label: string) => ({ headerMessageId: `${label}${i}@x.test`, date: Date.UTC(2026, 10, i), author: "A <a@x.test>", subject: `${label} ${i}`, size: 100 + i, text: `Body ${label} ${i} ${BODY_SENTINEL}` });
  for (let i = 1; i <= (options.inbox ?? 6); i++) uids.inbox.push(mailbox.add("acct", "/Inbox", msg(i, "inbox")));
  for (let i = 1; i <= (options.archive ?? 3); i++) uids.archive.push(mailbox.add("acct", "/Archive", msg(i, "archive")));
  uids.other.push(mailbox.add("other", "/Inbox", msg(1, "other")));
  for (const u of [...uids.inbox.slice(0, 2)]) mailbox.show("acct", "/Virtual", u);

  const storage = new MemorySettingsStorage(["acct", "other"]);
  const indexedDB = new IDBFactory();
  const clock = new FakeClock();
  const log = capturingLogger();
  const fetchDouble: CountingFetch = countingFetch({ "https://gen.example.test": chatReply, "https://emb.example.test": embedReply, ...(options.fetchRoutes ?? {}) });
  const origins = new FakeOrigins();
  const mailPermissions = new FakeMailPermissions();
  const events = new FakePermissionEvents();
  const newMail = new FakeNewMail();
  const opener = new FakeOpener();
  const alarmStore = new Map<string, import("../../src/domain").AlarmInfo>();
  let background: Composition | undefined;
  /** The open pages, in start order: the background's runtime messages (a confirmation or progress of a module request, S14) reach each of them. */
  const pages: PageComposition[] = [];
  /** `runtime.sendMessage` from the background: every page's listener sees it; the first that answers (not `undefined`) wins, as in the host. */
  const toPages = async (message: unknown): Promise<unknown> => {
    for (const page of [...pages]) {
      const answer = page.answerConfirmation(structuredClone(message));
      if (answer !== undefined) return answer;
    }
    return undefined;
  };
  const common = () => ({ clock, indexedDB, keyRange: IDBKeyRange, mailApi: mailbox, settingsStorage: storage, releaseGraceMs: 0, fetch: fetchDouble.fetch, permissions: mailPermissions, origins, logger: log.logger, sleep: async () => {}, confirmation: new ScriptedConfirmation(true) });
  /** `extra` overrides what the world gives the composition (a mail API wrapper, an MCP `fetch`, a web-auth double, a batch size). */
  const startBackground = (extra: CompositionOverrides = {}): Composition => {
    background = compose({ ...common(), alarms: new FakeAlarms(alarmStore, clock), permissionEvents: events, newMail, opener, send: toPages, ...extra, role: "background" });
    return background;
  };
  /** A page composition: no listeners, no endpoint I/O, no storage writes (E3'); it reaches the background by runtime messages, starting one lazily when none was started. */
  const startPage = (extra: CompositionOverrides = {}): PageComposition => {
    const page = compose({
      ...common(),
      send: async (message) => {
        // The page reaches a background the way the extension does: one exists once the page sends its first message (the event page wakes for it).
        const target = background ?? startBackground();
        return (await target.handleJobMessage(message, true)) ?? (await target.handleSetupMessage(message, true)) ?? (await target.handleModuleMessage(message, true));
      },
      ...extra,
      role: "page",
    });
    pages.push(page);
    return page;
  };
  const configure = (generative?: ModelConfig, embedding?: ModelConfig) => {
    if (generative) storage.data.set(MODEL_SETTINGS_KEYS.generative, generative);
    if (embedding) storage.data.set(MODEL_SETTINGS_KEYS.embedding, embedding);
  };
  const defaultEmbedding: ModelConfig = { provider: "openai-compatible", baseUrl: EMB_URL, model: "emb-1", apiKey: EMB_KEY, dimensions: 4 };
  const defaultGenerative: ModelConfig = { provider: "openai-compatible", baseUrl: GEN_URL, model: "gen-1", apiKey: GEN_KEY };
  return { mailbox, uids, storage, indexedDB, clock, log, fetchDouble, origins, mailPermissions, events, newMail, opener, startBackground, startPage, configure, defaultEmbedding, defaultGenerative, background: () => background, pages: () => [...pages] };
}
export type World = ReturnType<typeof world>;

export const folder = (accountId: string, path: string): MailFolderRef => ({ accountId, path });
export async function refsOf(w: World, uids: number[]): Promise<MailRef[]> {
  const all = await issueRefs(w.mailbox);
  return uids.map((u) => all.get(u)!);
}
export const settle = async (c: Composition) => {
  await c.jobs.idle();
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};

/** Confirms as the page does: with the snapshot of the review that is on screen now (so nothing changed in between). */
export async function confirmFlow(flow: OnboardingFlow, actions: GuardedActions) {
  const review = await flow.review();
  return flow.confirm(actions, review.snapshot);
}

/** The number of records in every object store of every IndexedDB database of `indexedDB`. */
export async function storeCounts(indexedDB: IDBFactory): Promise<Array<{ store: string; count: number }>> {
  const out: Array<{ store: string; count: number }> = [];
  for (const { name } of await indexedDB.databases()) {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const open = indexedDB.open(name!);
      open.onsuccess = () => res(open.result);
      open.onerror = () => rej(open.error);
    });
    for (const store of Array.from(db.objectStoreNames)) {
      const count = await new Promise<number>((res, rej) => {
        const r = db.transaction(store).objectStore(store).count();
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      out.push({ store: `${name}/${store}`, count });
    }
    db.close();
  }
  return out;
}
