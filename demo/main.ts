// The demo: the real composition (background and page, as in the extension) over an in-memory mailbox and permission doubles, in a plain
// browser tab. Models are real: Ollama, reached through the dev server's /ollama proxy. Nothing here ships; see demo/README.md.
import type { AlarmInfo, AlarmsPort, Logger, NewMailEvent, NewMailSource, OriginPermissions, PageOpener, PermissionEvents, PermissionGate, PermissionRemoval } from "../src/domain";
import { MODEL_SETTINGS_KEYS } from "../src/application";
import { compose, type Composition, type PageComposition } from "../src/composition";
import { createDialogConfirmation } from "../src/ui/confirm-dialog";
import { mountWizard } from "../src/ui/onboarding-view";
import { createWizardActions } from "../src/ui/page-actions";
import { renderSpace } from "../src/ui/space-shell";
import { MemorySettingsStorage } from "../tests/doubles/settings-storage";
import { demoMailbox } from "./mail";
import "../src/ui/pages/pages.css";
import "./demo.css";

const OLLAMA = "http://localhost:11434";
const GENERATIVE = "qwen3:4b-instruct-2507-q4_K_M";

class Origins implements OriginPermissions {
  readonly granted = new Set<string>();
  async has(o: string) { return this.granted.has(o); }
  async request(o: string) { this.granted.add(o); return true; }
  async remove(o: string) { return this.granted.delete(o); }
  async grantedOrigins() { return [...this.granted]; }
}
class Permissions implements PermissionGate {
  readonly granted = new Set<string>();
  async has(p: string[]) { return p.every((x) => this.granted.has(x)); }
  async request(p: string[]) { for (const x of p) this.granted.add(x); return true; }
}
const permissionEvents: PermissionEvents = { onRemoved: (_l: (r: PermissionRemoval) => void) => {}, onAdded: (_l: (r: PermissionRemoval) => void) => {} };
const newMail: NewMailSource = { update: () => false, subscribe: <A>(_l: (e: NewMailEvent, a: A) => void) => true };
const opener: PageOpener = {
  openTab: async path => { if (path.includes("onboarding.html")) show("setup", path.endsWith("#search")); },
  openSettings: async () => show("setup", false),
};
const alarmStore = new Map<string, AlarmInfo>();
const alarms: AlarmsPort = {
  get: async (name) => alarmStore.get(name),
  create: async (name, info) => void alarmStore.set(name, { name, periodInMinutes: info.periodInMinutes, scheduledTime: Date.now() + info.periodInMinutes * 60_000 }),
  clear: async (name) => alarmStore.delete(name),
  onAlarm: () => {},
};
const logger: Logger = { debug: () => {}, info: () => {}, warn: (m, f) => console.warn(m, f), error: (m, f) => console.error(m, f) };
/** The models' requests go to the local Ollama through the dev server (same origin, so no CORS). */
const demoFetch: typeof fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return fetch(url.startsWith(OLLAMA) ? `${location.origin}/ollama${url.slice(OLLAMA.length)}` : url, init);
};

// Every load is a fresh demo: the mailbox is rebuilt, so the index and ledgers of an earlier load are dropped too.
for (const { name } of await indexedDB.databases()) if (name) await new Promise((done) => { const r = indexedDB.deleteDatabase(name); r.onsuccess = r.onerror = r.onblocked = done; });
const { mailbox, inbox } = demoMailbox();
const storage = new MemorySettingsStorage();
storage.data.set(MODEL_SETTINGS_KEYS.generative, { provider: "ollama", model: GENERATIVE });
const common = {
  clock: { now: () => Date.now() },
  indexedDB,
  keyRange: IDBKeyRange,
  mailApi: mailbox,
  settingsStorage: storage,
  fetch: demoFetch,
  permissions: new Permissions(),
  origins: new Origins(),
  logger,
};
const pages: PageComposition[] = [];
let background: Composition | undefined;
const startBackground = () =>
  (background ??= compose({
    ...common,
    role: "background",
    alarms,
    permissionEvents,
    newMail,
    opener,
    confirmation: createDialogConfirmation(document),
    // The background asks the page that made a request to confirm; the first page that answers wins, as in the host.
    send: async (message) => {
      for (const page of pages) {
        const answer = page.answerConfirmation(structuredClone(message));
        if (answer !== undefined) return answer;
      }
      return undefined;
    },
  }));
const startPage = () => {
  const page = compose({
    ...common,
    role: "page",
    confirmation: createDialogConfirmation(document),
    send: async (message) => {
      const b = startBackground();
      return (await b.handleJobMessage(message, true)) ?? (await b.handleSetupMessage(message, true)) ?? (await b.handleSearchMessage(message, true)) ?? (await b.handleModuleMessage(message, true));
    },
  });
  pages.push(page);
  return page;
};

const app = startPage();
let setupMounted = false;
function mountSetup(searchOnly: boolean) {
  const flow = app.createOnboarding();
  // Each setup gets its own container: an earlier wizard still drawing a step (awaiting the settings or the review) then replaces only its own
  // detached element, never the wizard on screen.
  const host = document.createElement("div");
  document.getElementById("wizard")!.replaceChildren(host);
  mountWizard(document, host, flow, createWizardActions(app, flow), {
    features: app.modules.features().filter(feature => feature !== "automation"),
    steps: [],
    settings: () => app.loadSettings(),
    searchOnly,
    finishWithoutIndexing: async () => {
      const result = await app.link.completeOnboarding({ keepIndexing: true });
      return result.status === "completed" ? { status: "completed", message: "Open Assistant to try it." }
        : { status: "failed", message: "Setup failed. Try again." };
    },
  });
  setupMounted = true;
}
// The presenter runs in a single tab. Keep synthetic mail and settings in this document.
document.addEventListener("click", event => {
  const link = event.target instanceof Element && event.target.closest("a.settings-link");
  if (!(link instanceof HTMLAnchorElement)) return;
  event.preventDefault();
  show("setup", link.hash === "#search");
});
let space: { show(id?: string): void } | undefined;

/** What Thunderbird's message list would show: the demo Inbox with the tags the assistant added. */
const TAG_NAMES: Record<string, string> = { tbas_result: "Agent result", tbas_attention: "Requires attention" };
const drawInbox = () => {
  const rows = inbox.map(({ uid, message }) => {
    const tr = document.createElement("tr");
    if (!message.read) tr.className = "unread";
    const tags = mailbox.tagsOf(uid).map((t) => `<span class="tag">${TAG_NAMES[t] ?? t}</span>`).join(" ");
    const date = new Date(message.date).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
    tr.innerHTML = `<td></td><td></td><td>${tags}</td><td>${date}</td>`;
    tr.cells[0]!.textContent = message.subject;
    tr.cells[1]!.textContent = message.author.replace(/\s*<.*>$/, "");
    return tr;
  });
  document.querySelector("#inbox tbody")!.replaceChildren(...rows);
};

/** The screens: the slides, the inbox, the first-run setup, the Space. */
const show = (screen: string, searchOnly?: boolean) => {
  if (screen === "inbox") drawInbox();
  if (screen === "setup" && (!setupMounted || searchOnly !== undefined)) mountSetup(searchOnly ?? false);
  for (const el of document.querySelectorAll<HTMLElement>("[data-screen]")) el.hidden = el.dataset.screen !== screen;
  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-go]")) b.toggleAttribute("aria-current", b.dataset.go === screen);
  if (screen === "space" && space === undefined) space = renderSpace(document, document.getElementById("space")!, app.modules.views());
};
for (const b of document.querySelectorAll<HTMLButtonElement>("[data-go]")) b.addEventListener("click", () => show(b.dataset.go!));

// Slides: arrow keys or the buttons; the last slide hands over to the setup.
const slides = [...document.querySelectorAll<HTMLElement>(".slide")];
let current = 0;
const slide = (i: number) => {
  current = Math.max(0, Math.min(slides.length - 1, i));
  slides.forEach((s, k) => (s.hidden = k !== current));
  document.getElementById("slide-no")!.textContent = `${current + 1} / ${slides.length}`;
};
document.getElementById("prev")!.addEventListener("click", () => slide(current - 1));
document.getElementById("next")!.addEventListener("click", () => slide(current + 1));
document.addEventListener("keydown", (e) => {
  if (document.querySelector<HTMLElement>("[data-screen=slides]")!.hidden) return;
  if (e.key === "ArrowRight" || e.key === " ") slide(current + 1);
  if (e.key === "ArrowLeft") slide(current - 1);
});
Object.assign(window, { demo: { show, slide, mailbox, storage } });
slide(0);
show("slides");
