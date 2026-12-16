import { untilAborted } from "../../domain/abortable";
import type { DisplayScript, MailRef, MenuClickInfo, MenuEntry, SpaceEntry, UiHost } from "../../domain";
import type { TbHeader, TbMessageList, ThunderbirdMailApi } from "./api";
import { drain, refOf } from "./mail-model";

/** The host APIs of the UI integrations (S14), each optional: a missing namespace rejects the call that needs it, never the start-up. */
interface UiApis {
  spaces?: {
    create(name: string, tabUrl: string, buttonProperties?: { title?: string }): Promise<unknown>;
    query?(queryInfo: { name?: string }): Promise<unknown[]>;
  };
  menus?: {
    create(properties: { id: string; title: string; contexts: string[] }, callback?: () => void): unknown;
    removeAll(): Promise<void>;
  };
  scripting?: {
    messageDisplay?: {
      registerScripts(scripts: Array<{ id: string; js: string[] }>): Promise<void>;
      getRegisteredScripts(filter?: { ids?: string[] }): Promise<Array<{ id: string }>>;
    };
  };
  tabs?: { create(properties: { url: string; active?: boolean }): Promise<unknown> };
  runtime?: { getURL(path: string): string };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `UiHost` over `spaces`, `menus`, `messages.continueList`, `messageDisplay.getDisplayedMessages`, `scripting.messageDisplay` and `tabs`. Every namespace
 * is looked up per call (`apis` defaults to the `browser` global), so nothing is touched while the event page starts unless the background asks.
 */
export function createUiHost(mail: ThunderbirdMailApi, apis?: UiApis): UiHost {
  const host = (): UiApis => apis ?? ((globalThis as unknown as { browser?: UiApis }).browser ?? {});
  const need = <K extends keyof UiApis>(name: K): NonNullable<UiApis[K]> => {
    const api = host()[name];
    if (!api) throw new Error(`browser.${String(name)} is not available in this context`);
    return api as NonNullable<UiApis[K]>;
  };
  const refsOf = (headers: TbHeader[]): MailRef[] => headers.flatMap((h) => refOf(h) ?? []);
  return {
    async ensureSpace(space: SpaceEntry) {
      const spaces = need("spaces");
      if (spaces.query && (await spaces.query({ name: space.name })).length > 0) return;
      await spaces.create(space.name, need("runtime").getURL(space.page), { title: space.title });
    },
    async setMenus(entries: readonly MenuEntry[]) {
      const menus = need("menus");
      await menus.removeAll();
      for (const e of entries) {
        await new Promise<void>((resolve) => {
          menus.create({ id: e.id, title: e.title, contexts: [...e.contexts] }, () => resolve());
        });
      }
    },
    clickOf(click: unknown): MenuClickInfo | undefined {
      if (!isRecord(click) || typeof click.menuItemId !== "string") return undefined;
      const folder = isRecord(click.displayedFolder) && typeof click.displayedFolder.name === "string" ? click.displayedFolder.name : undefined;
      return { menuItemId: click.menuItemId, ...(folder === undefined ? {} : { folder }) };
    },
    async clickedMessages(click: unknown, signal?: AbortSignal) {
      const list = isRecord(click) ? click.selectedMessages : undefined;
      if (!isRecord(list) || !Array.isArray(list.messages)) return [];
      return refsOf(await drain(mail, list as unknown as TbMessageList, signal));
    },
    async displayedIn(tabId: number, signal?: AbortSignal) {
      const display = mail.messageDisplay;
      if (display.getDisplayedMessages === undefined) return [];
      const shown = await untilAborted(display.getDisplayedMessages(tabId), signal);
      return refsOf(Array.isArray(shown) ? shown : await drain(mail, shown, signal));
    },
    async registerDisplayScript(script: DisplayScript) {
      const display = need("scripting").messageDisplay;
      if (!display) throw new Error("browser.scripting.messageDisplay is not available in this context");
      if ((await display.getRegisteredScripts({ ids: [script.id] })).some((s) => s.id === script.id)) return;
      await display.registerScripts([{ id: script.id, js: [script.file] }]);
    },
    async openPage(path: string) {
      await need("tabs").create({ url: need("runtime").getURL(path), active: true });
    },
  };
}
