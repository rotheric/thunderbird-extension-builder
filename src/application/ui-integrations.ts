import type { Logger, MailAccess, MailMessage, MailRef, PermissionGate, UiHost } from "../domain";
import { untilAborted } from "../domain";
import type { ClearGate } from "./clear-latch";
import type { Insight, InsightContribution } from "./module-background";
import type { MenuSpec } from "./module-ui";

// The background side of the standard-API UI integrations (S14, spec section 10). It owns no data and starts no model call:
// - the Space hosts the views of every registered module (`SPACE_PAGE`, a page composition: E3');
// - one `message_list` menu entry per module menu; a click collects every selected message across the pages of the host's list and hands them to
//   the module's `onClick` (interactive authority until it settles), then opens the view the menu names;
// - the message display script is registered once `scripting` and `messagesRead` are granted (at start, or when they are added);
// - the inline panel's question is answered from caches only, for the message the asking tab displays: the sender is a content script in a mail
//   message's page, so it is not trusted, it names nothing (its payload is ignored) and it gets no authority, no model call and no mail text.

export const SPACE_PAGE = "ui/pages/space.html";
export const DISPLAY_SCRIPT = { id: "tbas-inline-panel", file: "ui/message-display/panel.js" } as const;
/** What a message display script asks (`runtime.sendMessage`). */
export const INLINE_MESSAGE = "tbas.inline.insights";
/** The permissions the display script needs (docs/compatibility.md: `scripting` + `messagesRead`). */
export const DISPLAY_PERMISSIONS = ["scripting", "messagesRead"] as const;

/** How long a menu click may take to collect its selection, and an inline answer to look up its caches. */
const CLICK_COLLECT_MS = 20_000;
const INLINE_MS = 10_000;

type InlineAnswer = { ok: true; insights: Insight[] } | { ok: false; error: "no_message" | "clearing" };

interface Options {
  host: UiHost;
  menus: () => ReadonlyArray<{ moduleId: string; menu: MenuSpec }>;
  insights: () => readonly InsightContribution[];
  permissions: Pick<PermissionGate, "has">;
  /** The host's own mail (unscoped): an insight reads exactly the displayed message through it (`InsightContribution.cached`'s `read`). */
  mail?: Pick<MailAccess, "read" | "isAccountActive">;
  latch?: ClearGate;
  logger: Pick<Logger, "info" | "warn">;
  space?: { name: string; title: string } | false;
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : "error");
const menuEntryId = (moduleId: string, menuId: string) => `${moduleId}.${menuId}`;

export class UiIntegrations {
  readonly #o: Options;

  constructor(options: Options) {
    this.#o = options;
  }

  /**
   * Every background build: the Space and the menu entries (no permission or mail read). The display script is not registered here: reading a
   * permission at every wake is a data call the event page must not make while it starts; `permissionsChanged` runs at the runtime's start-up, on
   * install and update, and when a permission is added. Each part logs its own failure and never stops another.
   */
  async start(): Promise<void> {
    const { host, logger } = this.#o;
    const space = this.#o.space ?? { name: "tbas", title: "Agent" };
    const steps: Array<[string, () => Promise<void>]> = [
      ["the Space could not be created", () => space === false ? Promise.resolve() : host.ensureSpace({ name: space.name, title: space.title, page: SPACE_PAGE })],
      ["the menu entries could not be created", () => host.setMenus(this.#o.menus().map(({ moduleId, menu }) => ({ id: menuEntryId(moduleId, menu.id), title: menu.title, contexts: menu.contexts })))],
    ];
    for (const [what, step] of steps) await step().catch((error: unknown) => logger.warn(what, { errorName: errorName(error) }));
  }

  /** Registers the display script once both of its permissions are granted (a registration outlives event-page suspension); a missing one leaves it unregistered. */
  async permissionsChanged(): Promise<void> {
    if (!(await this.#o.permissions.has([...DISPLAY_PERMISSIONS]).catch(() => false))) return;
    await this.#o.host.registerDisplayScript(DISPLAY_SCRIPT);
  }

  /**
   * `menus.onClicked`: the module's click handler receives every selected message (all pages, `messages.continueList`), bounded by a deadline; the
   * view the menu names is opened after it settled. A click of no entry of ours is ignored. A failure is logged: a click never rejects.
   */
  async handleMenuClick(click: unknown): Promise<void> {
    const { host, logger } = this.#o;
    const info = host.clickOf(click);
    const entry = info === undefined ? undefined : this.#o.menus().find(({ moduleId, menu }) => menuEntryId(moduleId, menu.id) === info.menuItemId);
    if (entry === undefined) return;
    try {
      const deadline = AbortSignal.timeout(CLICK_COLLECT_MS);
      const refs: MailRef[] = await untilAborted(host.clickedMessages(click, deadline), deadline);
      const active = this.#o.mail?.isAccountActive;
      const allowed = await Promise.all(refs.map(ref => active?.(ref.accountId) ?? true));
      const folder = info?.folder;
      const visibleFolder = active === undefined || (refs.length > 0 && allowed.every(Boolean)) ? folder : undefined;
      await entry.menu.onClick({ refs: refs.filter((_, index) => allowed[index]), ...(visibleFolder === undefined ? {} : { folder: visibleFolder }) });
      if (entry.menu.opensView !== undefined) await host.openPage(`${SPACE_PAGE}#${encodeURIComponent(entry.menu.opensView)}`);
    } catch (error) {
      logger.warn("a menu click could not be handled", { errorName: errorName(error) });
    }
  }

  /**
   * A message display script's question. Answered only for the message the sender's tab displays (exactly one), from each module's cache; never
   * during a clear. `tabId` comes from the runtime's `sender.tab`, never from the message.
   */
  async handleInlineMessage(tabId: number | undefined): Promise<InlineAnswer> {
    const { host, latch, logger } = this.#o;
    if (latch?.held()) return { ok: false, error: "clearing" };
    if (typeof tabId !== "number") return { ok: false, error: "no_message" };
    const signal = AbortSignal.timeout(INLINE_MS);
    const shown = await host.displayedIn(tabId, signal).catch(() => [] as MailRef[]);
    if (shown.length !== 1) return { ok: false, error: "no_message" };
    const ref = shown[0]!;
    const active = this.#o.mail?.isAccountActive;
    if (active && !(await active(ref.accountId).catch(() => false))) return { ok: false, error: "no_message" };
    const insights: Insight[] = [];
    // The displayed message, read for one lookup only: refused once that lookup settled (a contribution cannot keep a reader of the host's mail).
    const readerFor = () => {
      let open = true;
      const read = async (options: { countCopies?: boolean } = {}): Promise<MailMessage | null> => {
        if (!open || this.#o.mail === undefined) throw new Error("the displayed message can be read only while its lookup runs");
        return this.#o.mail.read(structuredClone(ref), { countCopies: options.countCopies === true, signal });
      };
      return { read, close: () => void (open = false) };
    };
    for (const contribution of this.#o.insights()) {
      const reader = readerFor();
      try {
        const found = await untilAborted(contribution.cached(structuredClone(ref), { signal, read: reader.read }), signal);
        if (found !== undefined && typeof found.title === "string" && typeof found.text === "string") insights.push({ title: found.title, text: found.text });
      } catch (error) {
        logger.info("a cached result for the inline panel could not be read", { errorName: errorName(error) });
      } finally {
        // Also when `cached` threw before returning its promise.
        reader.close();
      }
    }
    if (latch?.held()) return { ok: false, error: "clearing" };
    if (active && !(await active(ref.accountId).catch(() => false))) return { ok: false, error: "no_message" };
    return { ok: true, insights };
  }
}
