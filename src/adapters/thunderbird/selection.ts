import { untilAborted } from "../../domain/abortable";
import type { MailFolderRef, MailRef, MailSelection, SelectionSource } from "../../domain";
import { MailApiUnavailableError, type TbHeader, type TbMailTab, type ThunderbirdMailApi } from "./api";
import { appendAll, drain, isRealFolder, refOf } from "./mail-model";

/**
 * `MailSelection` over `mailTabs.getSelectedMessages` (`messagesRead`) and `mailTabs.getSelectedFolders` (`accountsRead`). Looked up per call like
 * the rest of the mail API: nothing here runs at start-up.
 *
 * Which mail tab (S14): the window's active tab when it is a mail tab. When the active tab is not one (the Space, the filter opened from a menu, an
 * extension page: views that are themselves tabs), the window's most recently used mail tab (by `lastAccessed`, where the host reports it), or its
 * first; `source()` says which, so a view can tell the user where its scope came from. `[]` from `mailTabs.query` means the window has no mail tab
 * at all: that is the only empty selection. Every other failure propagates: a missing API namespace (`MailApiUnavailableError`, the permission is
 * not granted), a failing `continueList`, or an unexpected API error, so the caller never reports "nothing selected" for a selection it could not read.
 * The same holds for `displayedMessages`: without `messagesRead` the host has no `messageDisplay.getDisplayedMessages`, which rejects.
 */
export function createMailSelection(api: ThunderbirdMailApi, isActive?: (accountId: string) => Promise<boolean>): MailSelection {
  const mailTab = async (signal?: AbortSignal): Promise<{ tab: TbMailTab & { id: number }; active: boolean } | undefined> => {
    const hasId = (t: TbMailTab | undefined): t is TbMailTab & { id: number } => typeof t?.id === "number";
    signal?.throwIfAborted();
    const active = (await untilAborted(api.mailTabs.query({ active: true, currentWindow: true }), signal))[0];
    if (hasId(active)) return { tab: active, active: true };
    signal?.throwIfAborted();
    const tabs = (await untilAborted(api.mailTabs.query({ currentWindow: true }), signal)).filter(hasId);
    const recent = tabs.reduce<(typeof tabs)[number] | undefined>((best, t) => (best === undefined || (t.lastAccessed ?? -Infinity) > (best.lastAccessed ?? -Infinity) ? t : best), undefined);
    return recent === undefined ? undefined : { tab: recent, active: false };
  };
  const refsOf = (headers: TbHeader[]): MailRef[] => {
    const out: MailRef[] = [];
    for (const h of headers) {
      const r = refOf(h);
      if (r !== undefined) out.push(r);
    }
    return out;
  };
  return {
    async selectedRefs(options?: { signal?: AbortSignal }): Promise<MailRef[]> {
      const signal = options?.signal;
      signal?.throwIfAborted();
      const found = await mailTab(signal);
      if (found === undefined) return [];
      signal?.throwIfAborted();
      return refsOf(await drain(api, await untilAborted(api.mailTabs.getSelectedMessages(found.tab.id), signal), signal));
    },
    async displayedFolders(): Promise<MailFolderRef[]> {
      const found = await mailTab();
      if (found === undefined) return [];
      const out: MailFolderRef[] = [];
      appendAll(out, (await api.mailTabs.getSelectedFolders(found.tab.id)).filter(isRealFolder).map((f) => ({ accountId: f.accountId!, path: f.path })));
      return out;
    },
    async source(options?: { signal?: AbortSignal }): Promise<SelectionSource | undefined> {
      const found = await mailTab(options?.signal);
      if (found === undefined) return undefined;
      const displayed = found.tab.displayedFolder;
      const folder = !isActive || (displayed?.accountId && await isActive(displayed.accountId)) ? displayed?.name : undefined;
      return { tabId: found.tab.id, active: found.active, ...(typeof folder === "string" && folder !== "" ? { folder } : {}) };
    },
    async displayedMessages(options?: { signal?: AbortSignal }): Promise<MailRef[]> {
      const signal = options?.signal;
      signal?.throwIfAborted();
      // Without `messagesRead` the host offers no `getDisplayedMessages`: that is "cannot read", never "nothing displayed" (the popup then offers access).
      const { tabs, messageDisplay } = api;
      if (tabs === undefined) throw new MailApiUnavailableError("tabs");
      if (messageDisplay.getDisplayedMessages === undefined) throw new MailApiUnavailableError("messageDisplay.getDisplayedMessages");
      const tab = (await untilAborted(tabs.query({ active: true, currentWindow: true }), signal))[0];
      if (typeof tab?.id !== "number") return [];
      signal?.throwIfAborted();
      const shown = await untilAborted(messageDisplay.getDisplayedMessages(tab.id), signal);
      return refsOf(Array.isArray(shown) ? shown : await drain(api, shown, signal));
    },
  };
}
