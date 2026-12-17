import { onAccountChange } from "../account-changes";
import { organizeSettings } from "../settings-navigation";
// The settings page (`options_ui`, opened in a tab). A page composition, like the onboarding tab.
import { compose } from "../../composition";
import { createDialogConfirmation } from "../confirm-dialog";
import { createSettingsActions } from "../page-actions";
import { createIndexingPoller, createSettingsRenderer, mountModuleSections, redrawSettings, refreshSections } from "../settings-view";

const app = compose({ role: "page", confirmation: createDialogConfirmation(document) });
browser.runtime.onMessage.addListener((message: unknown) => app.answerConfirmation(message));
const root = document.getElementById("settings")!;

let navigate: ((hash: string) => void) | undefined;
window.addEventListener("hashchange", () => {
  navigate?.(location.hash);
  window.scrollTo(0, 0);
});
window.addEventListener("pagehide", () => unmountModules?.());
window.addEventListener("pageshow", event => { if (event.persisted) void draw([]); });
let unmountModules: ((preserveDrafts?: boolean) => void) | undefined;
/** Moves with every full redraw: a poll that was reading while one happened is dropped. */
let drawEpoch = 0;

/**
 * `affected`: the sections whose stored state changed (drawn from scratch); the others keep what the user typed. Omitted: everything is drawn from scratch.
 * Only the newest request draws (a slow model read never overwrites a newer state); what a superseded request wanted drawn is folded into the newer one.
 */
const draw = createSettingsRenderer(
  () => app.loadSettings(),
  (model, affected, notice) => {
    drawEpoch++;
    // A clear (including a partial clear) invalidates all drafts. Ordinary refreshes
    // let each module carry its own non-secret edits into the replacement mount.
    unmountModules?.(affected !== undefined && !affected.includes("section-onboarding"));
    const page = redrawSettings(document, root, model, actions, affected, notice);
    // Sections that modules contribute come last; each is mounted with interactive authority that lives until the next redraw.
    const specs = app.modules.settingsSections();
    unmountModules = mountModuleSections(document, page, specs);
    navigate = organizeSettings(page, model, app.modules.features(), specs, app.modules.wizardSteps().length > 0);
    navigate(location.hash);
    poller.update(model);
  },
);

// While a job is queued or running the indexing section (only it) is read again about every two seconds; it stops when nothing is active or the page is hidden.
const poller = createIndexingPoller({
  load: () => app.loadSettings(),
  apply: (model) => {
    refreshSections(document, root, model, actions, ["section-indexing"]);
  },
  hidden: () => document.hidden,
  epoch: () => drawEpoch,
});
document.addEventListener("visibilitychange", () => poller.visibilityChanged());

// createSettingsRenderer coalesces overlapping reads. Start immediately so stale
// approval buttons never sit waiting on a presentation timer after a model save.
const actions = { ...createSettingsActions(app, {
  openOnboarding: async () => {
    window.location.assign("./onboarding.html");
  },
  refresh: (affected, notice) => { void draw(affected, notice); },
}), setAccountActive: app.setAccountActive, requestAccountAccess: async () => (await app.requestReadAccess()).granted };

void draw();

onAccountChange(() => { void draw(["section-accounts"]); });
