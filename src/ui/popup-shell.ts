// The message toolbar popup (AC-UI-2): the per-message views of every registered module, for the one message the active tab displays. Each view is
// mounted with interactive authority that ends when the popup unmounts it. The shell knows no module and shows no mail text of its own.
import type { MailRef } from "../domain";
import type { MessageViewSpec } from "../application";
import { settingsLink } from "../presentation/dom";
import { button, h, status } from "./dom";

export interface PopupDeps {
  views: readonly MessageViewSpec[];
  /** The messages the active tab displays (rejects when mail cannot be read, e.g. without `messagesRead`). */
  displayed: () => Promise<MailRef[]>;
  /** Asks for the mail read permissions; call first in the click. */
  requestReadAccess: () => Promise<{ granted: boolean; message: string }>;
  /** The inline panel's permissions (`scripting`, `messagesRead`): `request` must be the first call of the click. */
  display: { has: () => Promise<boolean>; request: () => Promise<boolean> };
}

export function renderPopup(doc: Document, root: HTMLElement, deps: PopupDeps): { unmount(): void; ready: Promise<void> } {
  const mounted: Array<() => void> = [];
  let generation = 0;
  const unmount = (): void => {
    for (const off of mounted.splice(0)) off();
  };
  const render = async (): Promise<void> => {
    const mine = ++generation;
    unmount();
    const line = status(doc);
    root.replaceChildren(line.el);
    let refs: MailRef[];
    try {
      refs = await deps.displayed();
    } catch {
      if (mine !== generation) return;
      line.show("The displayed message cannot be read: the extension may not read mail yet.", "error");
      root.append(h(doc, "div", { class: "row" }, button(doc, "Allow reading mail", () => {
        void deps.requestReadAccess().then((outcome) => (outcome.granted ? render() : line.show(outcome.message, "error")));
      })));
      return;
    }
    if (mine !== generation) return;
    if (refs.length === 0) return line.show("No message is displayed in this tab.");
    if (refs.length > 1) return line.show(`${refs.length} messages are displayed. Open one message to analyze it.`);
    if (deps.views.length === 0) return line.show("No module contributes a view of a message.");
    // A single prerequisite for all the model-backed views. Other contributions stay available.
    root.append(h(doc, "div", { class: "model-offer" },
      h(doc, "p", { text: "Connect a model to analyze messages." }),
      settingsLink(doc, "models", "Configure model"),
    ));
    const ref = refs[0]!;
    for (const view of deps.views) {
      const target = h(doc, "div");
      root.append(h(doc, "section", { class: "card", attrs: { "aria-label": view.title } }, h(doc, "h2", { text: view.title }), target));
      try {
        mounted.push(view.mount(target, { ref: structuredClone(ref) }));
      } catch {
        // One module's failing view is reported in its place; the others are still shown.
        target.replaceChildren(h(doc, "p", { text: "This view could not be shown." }));
      }
    }
    const offer = await inlinePanelOffer();
    if (mine === generation) root.append(offer);
  };
  /** Showing these results above every message is the inline panel: it needs two more permissions, asked in the click. */
  const inlinePanelOffer = async (): Promise<HTMLElement> => {
    const section = h(doc, "section", { class: "card", attrs: { "aria-label": "Results above messages" } });
    const line = status(doc);
    if (await deps.display.has().catch(() => false)) {
      line.show("Cached results are shown above each message you open.");
      section.append(line.el);
      return section;
    }
    const offer = button(doc, "Show cached results above messages", () => {
      void deps.display.request().then(
        (granted) => {
          line.show(granted ? "Done. Cached results are shown above the next message you open." : "Not allowed: the results stay in this popup.", granted ? "ok" : "error");
          if (granted) offer.remove();
        },
        () => line.show("The permission could not be requested.", "error"),
      );
    });
    section.append(h(doc, "p", { class: "hint", text: "Thunderbird asks to let the extension show a panel in displayed messages." }), h(doc, "div", { class: "row" }, offer), line.el);
    return section;
  };
  const ready = render();
  return { unmount: () => { generation++; unmount(); }, ready };
}
