// Only the current mount holds interactive authority. A draft is a few opt-in form
// values in this page, never a mounted node, result, selection token or capability.
import type { ViewSpec } from "../application";
import { h } from "./dom";
import { appearance } from "./appearance";

interface SpaceShell {
  show(viewId: string | undefined): void;
  unmount(): void;
}

const draftFields = (region: HTMLElement) => region.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
  "textarea[data-draft][id], select[data-draft][id], input[data-draft][id]:is([type=text],[type=search],[type=number])",
);

export function renderSpace(doc: Document, root: HTMLElement, views: readonly ViewSpec[], initial?: string): SpaceShell {
  const nav = h(doc, "nav", { class: "views", attrs: { "aria-label": "Views" } });
  const region = h(doc, "section", { class: "view" });
  const layout = appearance.navigation === "auto" ? (views.length > 4 ? "vertical" : "horizontal") : appearance.navigation;
  root.dataset.navigation = views.length > 1 ? layout : "single";
  root.replaceChildren(...(views.length > 1 ? [nav, region] : [region]));
  const buttons = new Map<string, HTMLButtonElement>();
  const drafts = new Map<string, Map<string, string>>();
  const history = root.id === "space" ? doc.defaultView?.history : undefined;
  let position = Number.isSafeInteger(history?.state?.spaceIndex) ? Number(history?.state.spaceIndex) : 0;
  history?.replaceState({ spaceIndex: position }, "");
  let shown: { id: string; unmount: () => void } | undefined;

  const release = (): void => {
    const current = shown;
    shown = undefined;
    try {
      current?.unmount();
    } finally {
      region.replaceChildren();
    }
  };
  const show = (viewId: string | undefined, clicked = false): void => {
    const view = views.find(v => v.id === (viewId ?? appearance.defaultView)) ?? views[0];
    if (!view) {
      release();
      region.append(h(doc, "p", { text: "No module contributes a view." }));
      return;
    }
    const win = doc.defaultView;
    const index = history?.state?.spaceIndex;
    const destination = Number.isSafeInteger(index) ? Number(index) : position + 1;
    if (shown?.id === view.id) return;
    if (shown) {
      if (region.querySelector('[data-running="true"]') && win && !win.confirm("Switch views and cancel the current operation?")) {
        if (!clicked && history && position !== destination) history.go(position - destination);
        return;
      }
      drafts.set(shown.id, new Map(Array.from(draftFields(region), field => [field.id, field.value])));
    }
    if (clicked) history?.pushState({ spaceIndex: ++position }, "", "#" + encodeURIComponent(view.id));
    else if (shown && history) {
      position = destination;
      if (!Number.isSafeInteger(index)) history.replaceState({ spaceIndex: position }, "");
    }
    const switching = !!shown;
    release();
    for (const [id, b] of buttons) {
      if (id === view.id) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    }
    const target = h(doc, "div", { attrs: { "aria-label": view.title, role: "region" } });
    const heading = h(doc, "h2", { text: view.title, attrs: { tabindex: "-1" } });
    region.dataset.layout = view.layout ?? "standard";
    region.append(heading);
    if (view.description) region.append(h(doc, "p", { class: "view-description", text: view.description }));
    region.append(target);
    let off: void | (() => void) = undefined;
    try {
      off = view.mount(target);
      const draft = drafts.get(view.id);
      if (draft && win) for (const field of draftFields(region)) {
        const value = draft.get(field.id);
        if (value === undefined || value === field.value) continue;
        if (field instanceof win.HTMLSelectElement && !Array.from(field.options).some(o => o.value === value)) continue;
        field.value = value;
        field.dispatchEvent(new win.Event("draftrestore"));
      }
      drafts.delete(view.id);
    } catch {
      target.replaceChildren(h(doc, "p", { text: "This view could not be shown." }));
    }
    shown = { id: view.id, unmount: typeof off === "function" ? off : () => {} };
    if (switching) heading.focus();
  };
  const groups = new Map<string, HTMLElement>();
  for (const view of views) {
    const b = h(doc, "button", { text: view.navigationLabel ?? view.title, attrs: { type: "button", "data-view": view.id }, on: { click: () => show(view.id, true) } });
    if (view.icon) b.prepend(h(doc, "span", { text: view.icon + " ", attrs: { "aria-hidden": "true" } }));
    buttons.set(view.id, b);
    if (view.category && layout === "vertical") {
      let group = groups.get(view.category);
      if (!group) {
        group = h(doc, "div", {}, h(doc, "strong", { text: view.category }));
        groups.set(view.category, group);
        nav.append(group);
      }
      group.append(b);
    } else nav.append(b);
  }
  show(initial);
  return { show, unmount() { drafts.clear(); release(); } };
}
