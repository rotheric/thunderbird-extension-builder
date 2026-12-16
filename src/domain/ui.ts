import type { MailRef } from "./mail";

// The host's UI integration points (S14): the Space, the message-list context menu, the message display script and the extension's own tabs. The
// adapter (`src/adapters/thunderbird/ui-host.ts`) wraps `spaces`, `menus`, `messages.continueList`, `messageDisplay`, `scripting.messageDisplay` and
// `tabs`, looked up per call.

export interface SpaceEntry {
  name: string;
  /** The extension page the Space shows (relative to the extension root). */
  page: string;
  title: string;
}

export interface MenuEntry {
  id: string;
  title: string;
  contexts: readonly string[];
}

/** What a menu click reports: which entry, and the messages selected where it was clicked (the host's paged list) with the folder shown there. */
export interface MenuClickInfo {
  menuItemId: string;
  folder?: string;
}

export interface DisplayScript {
  id: string;
  /** The script file (relative to the extension root). It must be a classic script: a content script is not a module. */
  file: string;
}

export interface UiHost {
  /** Creates the Space once (a Space that exists already is left as it is). */
  ensureSpace(space: SpaceEntry): Promise<void>;
  /** Replaces every menu entry of this extension with `entries`. */
  setMenus(entries: readonly MenuEntry[]): Promise<void>;
  /** Every message of a click's selection, across all pages of the host's message list (`messages.continueList`). */
  clickedMessages(click: unknown, signal?: AbortSignal): Promise<MailRef[]>;
  /** The id and folder a raw click names; `undefined` for a click of no entry of ours. */
  clickOf(click: unknown): MenuClickInfo | undefined;
  /** The messages tab `tabId` displays (empty when none or when `messagesRead` is missing). */
  displayedIn(tabId: number, signal?: AbortSignal): Promise<MailRef[]>;
  /** Registers the message display script unless it is registered already. Rejects when `scripting` is missing. */
  registerDisplayScript(script: DisplayScript): Promise<void>;
  /** Opens one of the extension's own pages in a new tab. */
  openPage(path: string): Promise<void>;
}
