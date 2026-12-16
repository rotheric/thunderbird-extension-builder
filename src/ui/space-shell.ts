// The Space (spec section 10): one page that hosts the views of every registered module, one at a time. A view is mounted with interactive
// authority (the host's `mount`), which ends when the shell unmounts it: switching views, a hash change to another view, or the page going away.
// The shell renders only what is registered (Decision 10); it knows no module.
import type { ViewSpec } from "../application";
import { h } from "./dom";

interface SpaceShell {
  /** Shows the view with this id (the first one for an unknown id). */
  show(viewId: string | undefined): void;
  /** Unmounts the shown view (its authority ends). */
  unmount(): void;
}

export function renderSpace(doc: Document, root: HTMLElement, views: readonly ViewSpec[], initial?: string): SpaceShell {
  const nav = h(doc, "nav", { class: "views", attrs: { "aria-label": "Views" } });
  const region = h(doc, "section", { class: "view", attrs: { "aria-live": "polite" } });
  root.replaceChildren(nav, region);
  const buttons = new Map<string, HTMLButtonElement>();
  let shown: { id: string; unmount: () => void } | undefined;

  const unmount = (): void => {
    const current = shown;
    shown = undefined;
    current?.unmount();
    region.replaceChildren();
  };
  const show = (viewId: string | undefined): void => {
    const view = views.find((v) => v.id === viewId) ?? views[0];
    if (view === undefined) {
      unmount();
      region.append(h(doc, "p", { text: "No module contributes a view." }));
      return;
    }
    if (shown?.id === view.id) return;
    unmount();
    for (const [id, b] of buttons) {
      if (id === view.id) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    }
    const target = h(doc, "div", { attrs: { "aria-label": view.title, role: "region" } });
    region.append(h(doc, "h2", { text: view.title }), target);
    // A view that fails to mount is reported in its place (its authority was revoked by the host); the shell and the other views stay usable.
    let off: void | (() => void) = undefined;
    try {
      off = view.mount(target);
    } catch {
      target.replaceChildren(h(doc, "p", { text: "This view could not be shown." }));
    }
    shown = { id: view.id, unmount: typeof off === "function" ? off : () => {} };
  };
  for (const view of views) {
    const b = h(doc, "button", { text: view.title, attrs: { type: "button", "data-view": view.id }, on: { click: () => show(view.id) } });
    buttons.set(view.id, b);
    nav.append(b);
  }
  show(initial);
  return { show, unmount };
}
