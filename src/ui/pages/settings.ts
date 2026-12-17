import { organizeSettings } from "../settings-navigation";
// The settings page (`options_ui`, opened in a tab). A page composition, like the onboarding tab.
import { compose } from "../../composition";
import { createDialogConfirmation } from "../confirm-dialog";
import { createSettingsActions } from "../page-actions";
import { createIndexingPoller, createSettingsRenderer, mountModuleSections, foldNotices, redrawSettings, refreshSections, type RefreshNotices } from "../settings-view";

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
let unmountModules: (() => void) | undefined;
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
    unmountModules?.();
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

// Redraws requested close together are one redraw: the union of what each one changed (`undefined` = everything).
let pending: Set<string> | "all" | undefined;
let pendingNotice: RefreshNotices | undefined;
const actions = createSettingsActions(app, {
  openOnboarding: async () => {
    window.location.assign("./onboarding.html");
  },
  // Re-rendering replaces the sections it names, and with them their status lines; the outcome is shown by the next render's content, or
  // carried over as `notice` when it says something the fresh content does not (a connection that failed after the save committed).
  refresh: (affected, notice) => {
    const first = pending === undefined;
    pending = affected === undefined || pending === "all" ? "all" : new Set([...(pending ?? []), ...affected]);
    if (notice !== undefined) pendingNotice = foldNotices(pendingNotice, notice);
    if (!first) return;
    window.setTimeout(() => {
      const now = pending;
      const carried = pendingNotice;
      pending = undefined;
      pendingNotice = undefined;
      void draw(now === "all" || now === undefined ? undefined : [...now], carried);
    }, 1500);
  },
});

void draw();
