// The onboarding tab (opened once by `runtime.onInstalled` with reason "install"). A page composition: it builds the services for
// its own use and answers confirmations for its own requests; starting indexing goes to the background over the job messages.
import { compose } from "../../composition";
import { createDialogConfirmation } from "../confirm-dialog";
import { mountWizard } from "../onboarding-view";
import { createWizardActions } from "../page-actions";

const app = compose({ role: "page", confirmation: createDialogConfirmation(document) });
browser.runtime.onMessage.addListener((message: unknown) => app.answerConfirmation(message));
const flow = app.createOnboarding();
mountWizard(document, document.getElementById("wizard")!, flow, createWizardActions(app, flow), {
  features: app.modules.features(),
  steps: app.modules.wizardSteps(),
  searchOnly: window.location.hash === "#search",
  settings: () => app.loadSettings(),
  finishWithoutIndexing: async () => {
    const result = await app.link.completeOnboarding({ keepIndexing: true });
    return result.status === "completed"
      ? { status: "completed", message: "Setup is complete. You can close this tab." }
      : { status: "failed", message: "Could not finish setup. Try again." };
  },
});
