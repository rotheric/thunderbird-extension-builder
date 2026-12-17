import { onAccountChange } from "../account-changes";
// The message toolbar action's popup (`message_display_action`): the per-message views of the registered modules for the displayed message. A page
// composition (E3'): each view asks its module's background; a confirm-class action inside one of those requests asks here.
import { DISPLAY_PERMISSIONS } from "../../application";
import { compose } from "../../composition";
import { createDialogConfirmation } from "../confirm-dialog";
import { renderPopup } from "../popup-shell";

const app = compose({ role: "page", confirmation: createDialogConfirmation(document) });
browser.runtime.onMessage.addListener((message: unknown) => app.answerConfirmation(message));
const drawPopup = () => renderPopup(document, document.getElementById("popup")!, {
  views: app.modules.messageViews(),
  displayed: () => app.selection.displayedMessages(),
  requestReadAccess: () => app.requestReadAccess(),
  display: { has: () => app.permissions.has([...DISPLAY_PERMISSIONS]), request: () => app.permissions.request([...DISPLAY_PERMISSIONS]) },
});
let popup = drawPopup();
onAccountChange(() => { popup.unmount(); popup = drawPopup(); });
window.addEventListener("pagehide", () => popup.unmount());
