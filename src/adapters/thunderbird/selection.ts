import { untilAborted } from "../../domain/abortable";
import type { MailFolderRef, MailRef, MailSelection } from "../../domain";
import type { TbMailTab, ThunderbirdMailApi } from "./api";
import { appendAll, drain, isRealFolder, refOf } from "./mail-model";

/**
 * `MailSelection` over `mailTabs.getSelectedMessages` (`messagesRead`) and `mailTabs.getSelectedFolders` (`accountsRead`),
 * for the active tab of the current window. Looked up per call like the rest of the mail API: nothing here runs at start-up.
 * The no-mail-tab condition is detected up front and precisely:
 * `mailTabs.query({active: true, currentWindow: true})` returns the mail tabs among the window's active tabs, so `[]`
 * means the window shows no mail tab and the user has nothing selected. That is the only empty selection. Every other
 * failure propagates: a missing API namespace (`MailApiUnavailableError`, the permission is not granted), a failing
 * `continueList`, or an unexpected API error, so the caller never reports "nothing selected" for a selection it could not read.
 */
export function createMailSelection(api: ThunderbirdMailApi): MailSelection {
  /** The window's active mail tab, or `undefined` when there is none. */
  const activeMailTab = async (signal?: AbortSignal): Promise<TbMailTab | undefined> => (await untilAborted(api.mailTabs.query({ active: true, currentWindow: true }), signal))[0];
  return {
    async selectedRefs(options?: { signal?: AbortSignal }): Promise<MailRef[]> {
      const signal = options?.signal;
      signal?.throwIfAborted();
      const tab = await activeMailTab(signal);
      if (tab === undefined) return [];
      signal?.throwIfAborted();
      const headers = await drain(api, await untilAborted(api.mailTabs.getSelectedMessages(tab.id), signal), signal);
      const out: MailRef[] = [];
      for (const h of headers) {
        const r = refOf(h);
        if (r !== undefined) out.push(r);
      }
      return out;
    },
    async displayedFolders(): Promise<MailFolderRef[]> {
      const tab = await activeMailTab();
      if (tab === undefined) return [];
      const out: MailFolderRef[] = [];
      appendAll(out, (await api.mailTabs.getSelectedFolders(tab.id)).filter(isRealFolder).map((f) => ({ accountId: f.accountId!, path: f.path })));
      return out;
    },
  };
}
