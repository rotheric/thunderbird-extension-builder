// The onboarding tab (opened once by `runtime.onInstalled` with reason "install"). A page composition: it builds the services for
// its own use and registers no listener; starting indexing goes to the background over the job messages.
import { compose } from "../../composition";
import { createDialogConfirmation } from "../confirm-dialog";
import { mountWizard } from "../onboarding-view";
import { createWizardActions } from "../page-actions";

const app = compose({ role: "page", confirmation: createDialogConfirmation(document) });
const flow = app.createOnboarding();
mountWizard(document, document.getElementById("wizard")!, flow, createWizardActions(app, flow));
