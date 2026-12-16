import type { MailFolderRef, MailRef, NewMailEvent, NewMailSource } from "../../domain";
import type { TbFolder, TbMessageList } from "./api";
import { isRealFolder, refOf } from "./mail-model";

interface NewMailApi {
  messages?: {
    onNewMailReceived?: { addListener(listener: (folder: TbFolder, messages: TbMessageList) => void, monitorAllFolders?: boolean): void; removeListener?(listener: (folder: TbFolder, messages: TbMessageList) => void): void };
    /** The next page of a paged message list. Looked up when a delivery has more than one page. */
    continueList?(messageListId: string): Promise<TbMessageList>;
  };
}

const MAX_PAGES = 100_000;

interface NewMailSourceOptions {
  /** Told about a page that could not be read: the refs of the pages before it are still delivered. */
  onError?: (error: unknown) => void;
}

/**
 * `messages.onNewMailReceived` (needs `accountsRead` and `messagesRead`, both optional permissions; TB 121 for the folder-id form). The listener is
 * registered the moment `subscribe` is called, which the composition root does while the event page starts: an event page is
 * woken only by listeners registered then. The API is looked up here, not at import; a host without the event (the permission
 * is not granted yet) makes `subscribe` return false and register nothing, and the composition root subscribes again when the
 * permission is added. Only the refs of messages in real folders are passed on, never text.
 *
 * The event delivers a MessageList, which is paged like every other: a delivery of more messages than one page holds carries a list
 * `id`, and the rest is read with `messages.continueList` (as the mail adapters read every other list, AC-MAIL-4) before the
 * listener is called ONCE for the whole delivery, with the `arrival` token `subscription.arrival` returned when the event fired (before the first
 * `continueList`: the consent a delivery is judged against is the one that held when Thunderbird delivered it). A page that cannot be read ends the read: what was read before it is delivered and
 * `onError` is told.
 */
export function createBrowserNewMailSource(api: NewMailApi | undefined = (globalThis as unknown as { browser?: NewMailApi }).browser, options: NewMailSourceOptions = {}): NewMailSource {
  /**
   * The one registered host listener and the folder option it is registered with, so `update` can register the same function again with another
   * option, or restore the previous one. `undefined` once no registration exists.
   */
  let registered: { event: NonNullable<NonNullable<NewMailApi["messages"]>["onNewMailReceived"]>; listener: (folder: TbFolder, list: TbMessageList) => void; monitorAllFolders: boolean } | undefined;
  return {
    // AC-CONS-16: true = registered with the new option; false = nothing changed (also when `removeListener` throws, or `addListener` throws and the
    // previous option is restored); throws = the restore failed too, no registration exists and `subscribe` may register again.
    update({ monitorAllFolders }) {
      const current = registered;
      if (current === undefined || typeof current.event.removeListener !== "function") return false;
      const wanted = monitorAllFolders === true;
      try {
        current.event.removeListener(current.listener);
      } catch {
        return false;
      }
      try {
        current.event.addListener(current.listener, wanted);
      } catch (error) {
        try {
          current.event.addListener(current.listener, current.monitorAllFolders);
        } catch {
          registered = undefined;
          throw error;
        }
        return false;
      }
      current.monitorAllFolders = wanted;
      return true;
    },
    subscribe<A>(listener: (event: NewMailEvent, arrival: A) => void, subscription: { monitorAllFolders?: boolean; arrival?: () => A; beforePage?: (folder: MailFolderRef, arrival: A) => Promise<boolean> } = {}) {
      const resolved = () => api ?? (globalThis as unknown as { browser?: NewMailApi }).browser;
      const event = resolved()?.messages?.onNewMailReceived;
      if (!event) return false;
      const deliver = async (folder: TbFolder, first: TbMessageList, arrival: A): Promise<void> => {
        const where: MailFolderRef = { accountId: folder.accountId!, path: folder.path };
        const refs: MailRef[] = [];
        const take = (list: TbMessageList | undefined) => {
          for (const header of list?.messages ?? []) {
            const ref = refOf(header);
            if (ref !== undefined) refs.push(ref);
          }
        };
        take(first);
        try {
          let id = first?.id;
          for (let pages = 1; id !== null && id !== undefined; pages++) {
            if (pages > MAX_PAGES) throw new Error("message list did not end");
            if (subscription.beforePage) {
              try {
                if (!(await subscription.beforePage(where, arrival))) return;
              } catch (error) {
                options.onError?.(error);
                return;
              }
            }
            const next = await resolved()!.messages!.continueList!(id);
            take(next);
            id = next.id;
          }
        } catch (error) {
          options.onError?.(error);
        }
        if (refs.length === 0) return;
        const delivered: NewMailEvent = { folder: where, refs };
        listener(delivered, arrival);
      };
      const raw = (folder: TbFolder, list: TbMessageList) => {
        if (!isRealFolder(folder)) return;
        // The arrival seam: taken here, synchronously, when Thunderbird fires the event; the pages read below (`continueList`) belong to this arrival.
        let arrival: A;
        try {
          arrival = subscription.arrival?.() as A;
        } catch (error) {
          options.onError?.(error);
          return;
        }
        void deliver(folder, list, arrival).catch((error: unknown) => options.onError?.(error));
      };
      const monitorAllFolders = subscription.monitorAllFolders === true;
      event.addListener(raw, monitorAllFolders);
      registered = { event, listener: raw, monitorAllFolders };
      return true;
    },
  };
}
