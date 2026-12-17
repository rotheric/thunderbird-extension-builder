import { onAccountChange } from "../account-changes";
// The Space page (`spaces.create`) and the page a module menu opens (`space.html#<view>`). A page composition (E3'): its module views reach the
// model, the records and the projection only through their module's background requests; a confirm-class action inside one of them asks here.
import { compose } from "../../composition";
import { createDialogConfirmation } from "../confirm-dialog";
import { settingsLink } from "../../presentation/dom";
import { appearance } from "../appearance";
import { renderSpace } from "../space-shell";

const app = compose({ role: "page", confirmation: createDialogConfirmation(document) });
// The background asks this page to confirm an action of one of this page's own requests; any other message is not ours (undefined, synchronously).
browser.runtime.onMessage.addListener((message: unknown) => app.answerConfirmation(message));
if (appearance.showSettings) document.querySelector(".masthead")?.append(settingsLink(document, "general", "Settings"));
const viewOf = () => {
  try { return decodeURIComponent(window.location.hash.slice(1)) || undefined; }
  catch { return undefined; }
};
const shell = renderSpace(document, document.getElementById("space")!, app.modules.views(), viewOf());
window.addEventListener("hashchange", () => shell.show(viewOf()));
window.addEventListener("pagehide", () => shell.unmount());
window.addEventListener("pageshow", event => { if (event.persisted) shell.show(viewOf()); });

onAccountChange(() => { shell.unmount(); shell.show(viewOf()); });
