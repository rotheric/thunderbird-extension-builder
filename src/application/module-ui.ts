import type { MailRef } from "../domain";
import type { ActionsScope, GuardedActions } from "./guarded-actions";

// The UI entry points a module contributes beside its views (S14), and the binders that append fresh interactive actions per dispatch. Authority is
// bound at dispatch and ends with it (module-registration.ts, header): a menu click when it settles, a mounted view or message view when the
// function the host returned from `mount` runs.

/** What the shell hands a menu click: every message selected when the menu was clicked, across all pages of the host's message list. */
export interface MenuClick {
  refs: MailRef[];
  /** The name of the folder shown where the menu was clicked, when the host reports it. */
  folder?: string;
}

export interface MenuSpec {
  id: string;
  title: string;
  /** `browser.menus` contexts, e.g. `message_list`. */
  contexts: string[];
  /** One of the module's own view ids the shell opens after the click settles (the Space page at that view). */
  opensView?: string;
  onClick(click?: MenuClick): void | Promise<void>;
}

export interface MenuContribution {
  id: string;
  title: string;
  contexts: string[];
  opensView?: string;
  /** `actions` are interactive and revoked when the click handler (and the promise it returns) settles. `click` is the selection (empty when none). */
  onClick(click: MenuClick, actions: GuardedActions): void | Promise<void>;
}

/** The message the analysis popup shows: the one displayed in the active tab. */
export interface DisplayedMessage {
  ref: MailRef;
}

/** A per-message view the toolbar popup mounts for the displayed message. */
export interface MessageViewSpec {
  id: string;
  title: string;
  mount(target: Element, message: DisplayedMessage): () => void;
}

/** As a module registers it: `actions` are interactive and revoked when the popup unmounts the view (as for a view). */
export interface MessageViewContribution {
  id: string;
  title: string;
  mount(target: Element, message: DisplayedMessage, actions: GuardedActions): void | (() => void);
}

/** A callback taken off a contribution, bound to the contribution it was read from: a class instance's prototype method keeps its `this`. A non-function is passed through, for the host's own validation to reject. */
export const bound = <F>(fn: F, owner: object): F => (typeof fn === "function" ? (fn.bind(owner) as F) : fn);

export const isThenable = (value: unknown): value is PromiseLike<unknown> => typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";

/**
 * Calls `call` with the actions of a fresh scope and revokes the scope when what it returned has settled (at once when
 * it returned a plain value or threw). Used for dispatches whose lifetime is the call: a menu click, a tool call.
 */
export function dispatchSettling<R>(scope: () => ActionsScope, call: (actions: GuardedActions) => R): R {
  const s = scope();
  try {
    const result = call(s.actions);
    if (isThenable(result)) return Promise.resolve(result).finally(s.revoke) as R;
    s.revoke();
    return result;
  } catch (error) {
    s.revoke();
    throw error;
  }
}

/** A menu's `onClick`: the click (a copy, so the module never shares the shell's arrays), then the actions of a fresh scope (appended last, like every entry point), revoked when it settles. */
export const bindMenuClick = (fn: MenuContribution["onClick"], owner: object, scope: () => ActionsScope): MenuSpec["onClick"] =>
  (typeof fn === "function" ? (click?: MenuClick) => dispatchSettling(scope, (actions) => fn.call(owner, { refs: structuredClone(click?.refs ?? []), ...(typeof click?.folder === "string" ? { folder: click.folder } : {}) }, actions)) : fn) as MenuSpec["onClick"];

/**
 * A view's `mount`, with the interactive actions appended. They stay valid while the view is mounted: the function
 * returned here (always one, whether or not the module returned an unmount) runs the module's own unmount, once, and
 * revokes them. A `mount` that throws revokes them at once.
 */
export const bindMount = <F>(fn: F, owner: object, scope: () => ActionsScope): F =>
  (typeof fn === "function"
    ? (...args: unknown[]) => {
        const s = scope();
        let unmount: unknown;
        try {
          unmount = (fn as (...a: unknown[]) => unknown).call(owner, ...args, s.actions);
        } catch (error) {
          s.revoke();
          throw error;
        }
        let done = false;
        return () => {
          if (done) return;
          done = true;
          try {
            if (typeof unmount === "function") unmount.call(owner);
          } finally {
            s.revoke();
          }
        };
      }
    : fn) as F;
