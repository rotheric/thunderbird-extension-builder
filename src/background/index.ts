// Event page. Listeners must be registered synchronously at top level so the event page can be
// woken by them: `compose()` registers the alarm listener before this module finishes evaluating.
// Feature listeners arrive with later stories. The S2 feasibility probe is not linked here: it lives
// in the smoke-only build (src/feasibility/entry.ts).
import { isExtensionPage, isJobMessage, type MessageSender } from "../application/job-messages";
import { isSearchMessage } from "../application/search-access";
import { isSetupMessage } from "../application/setup-messages";
import { INLINE_MESSAGE, isModuleMessage } from "../application";
import { compose, type Composition } from "../composition";

// Registered before `compose()` runs, so nothing in composition (a missing optional API, say) can stop it.
let app: Composition | undefined;
const log = (message: string) => (app?.logger ?? console).info(message);

// A first install opens the onboarding tab, once (AC-ONB-1); an update or a browser update opens nothing. The handler reads only
// this extension's own storage and calls `tabs.create` for its own page: no mail, identity or MCP API, and no permission request.
browser.runtime.onInstalled.addListener((details: { reason?: string }) => {
  log("thunderbird-agent-skeleton: installed");
  void app?.handleInstalled(details).catch((error: unknown) => app?.logger.warn("onInstalled handling failed", { error }));
});

// The jobs' status and control messages. Registered synchronously with the other listeners; answers only once `app` exists.
// A control message counts only from one of this extension's own pages: a message-display script runs in a mail message's
// page, so its `sender.url` is not under this extension's URL and it is never trusted.
// A message outside the `tbas.jobs.*` namespace is not ours: the listener returns `undefined` synchronously for it (a returned
// Promise, even one that resolves to undefined, would claim the reply and starve the other listeners).
browser.runtime.onMessage.addListener((message: unknown, sender: MessageSender) => {
  if (!app) return undefined;
  // `tbas.inline.insights`: the message display script asks for the cached results of the message ITS tab displays (S14). It is a content script in
  // a mail message's page, never trusted: it is answered from caches only, for the tab the runtime names as its sender (its payload is ignored).
  if (typeof message === "object" && message !== null && (message as { type?: unknown }).type === INLINE_MESSAGE) {
    if (sender?.id !== browser.runtime.id) return undefined;
    const tab = sender.tab as { id?: unknown } | undefined;
    return app.ui.handleInlineMessage(typeof tab?.id === "number" ? tab.id : undefined);
  }
  const job = isJobMessage(message);
  const search = !job && isSearchMessage(message);
  const module = !job && !search && isModuleMessage(message);
  if (!job && !search && !module && !isSetupMessage(message)) return undefined;
  const trusted = isExtensionPage(sender, browser.runtime.id, browser.runtime.getURL(""));
  // `tbas.search.*`: the search host behind a page module's `ModuleContext.search` (invariant S2; from a page only).
  if (search) return app.handleSearchMessage(message, trusted);
  // `tbas.module.<id>.*`: a module's own page requests, answered by its registered handler under the background module host (from a page only).
  if (module) return app.handleModuleMessage(message, trusted);
  // `tbas.setup.*`: clear the index, clear all local data, tell the background that MCP servers changed (from a page only).
  return job ? app.handleJobMessage(message, trusted) : app.handleSetupMessage(message, trusted);
});

// The module menus on the message list (S14): the click carries the selection, collected across all its pages before the module's handler runs.
browser.menus?.onClicked.addListener((info: unknown) => {
  void app?.ui.handleMenuClick(info);
});

app = compose();
log("thunderbird-agent-skeleton: background started");
// Registers the enabled MCP tools from the cached discovery. Storage only: no network and no identity API at start-up.
void app.mcp.restore().catch((error: unknown) => app?.logger.warn("mcp restore failed", { error }));
// Resumes `running` and `queued` index jobs, leaves `paused` ones paused, and clears the wake alarm when none is waiting.
// With no job this reads the jobs store and the alarm only: no mail API, model or network is touched.
void app.jobs.resumeAll().catch((error: unknown) => app?.logger.warn("job resume failed", { error }));
// The index scan (AC-EMB-5, invariant S4): attaches its periodic alarm and, when the last part is older than a period, scans one bounded part
// (headers only, under a fresh index-job scope). With no vector, no mail permission or during a clear it does nothing.
void app.indexScan.wake().catch((error: unknown) => app?.logger.warn("index scan wake failed", { error }));
// The runtime's start-up (not an event-page wake): the one moment stale job state is swept (keys-only, compare-and-delete). A
// wake alarm or a plain event-page start never sweeps. Registered synchronously with the other listeners.
// The same moment gives up the endpoint origins nothing uses (a grant whose grace-delayed release died with the previous background): `startupSweep`.
browser.runtime.onStartup.addListener(() => {
  void app?.startupSweep().catch((error: unknown) => app?.logger.warn("start-up sweep failed", { error }));
});
