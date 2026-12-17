// The classifier's settings section: a vanilla-DOM render function. It holds no writable store and no model (E3'): it reads the status from the
// background and asks the background to enable or disable. Enable requests the tag permissions FIRST, synchronously in the click (AC-PERM-4,
// through `ProjectionService.enable`, i.e. `PermissionGate`); a denial leaves the classifier off and says so, and nothing is sent.
import type { BackgroundAccess, ProjectionService } from "../../application";
import type { MailFolderRef } from "../../domain";
import type { ClassifierAnswer, ClassifierStatus } from "./requests";
import { CLASSIFIER_MAX_FOLDERS } from "./settings";

interface ClassifierViewDeps {
  folderDraft?: Map<string, boolean>;
  openTagged?: () => Promise<boolean>;
  background: Pick<BackgroundAccess, "request">;
  projection: Pick<ProjectionService, "enable">;
  /** Requests the mail-read permissions (`ModuleContext.requestReadAccess`): synchronously, inside the click. */
  requestReadAccess: () => Promise<{ granted: boolean; message: string }>;
}

/** Shown before Enable: tags are stored with the message, so on an IMAP account the server and every other mail program see the classifier's tag. */
const TAG_SYNC_TEXT =
  "Tags are stored with the message. On an IMAP account Thunderbird syncs them to the server as keywords, so the tag “tbas_attention” becomes visible to every other mail program on that account and stays there until it is removed.";

export const PERMISSION_DENIED_TEXT = "The tag permissions were not granted, so automatic classification stays off.";

const ERROR_TEXT: Record<string, string> = {
  invalid_request: "Choose at least one folder.",
  too_many_folders: `Choose at most ${CLASSIFIER_MAX_FOLDERS} folders.`,
  stale: "The settings changed in another tab. They are shown again; check them and try once more.",
  changed: "The model changed since this page was shown. Check where mail will be sent and enable again.",
  not_configured: "Configure a model first: classification sends each new message in the chosen folders to it.",
  permission_denied: PERMISSION_DENIED_TEXT,
  endpoint_permission_denied: "The extension may not reach the model's endpoint (its permission was removed). Save the model again in the settings to grant it, then enable.",
  unknown_folder: "A chosen folder no longer exists. Choose the folders again.",
  clearing: "Local data is being cleared. Try again when it is done.",
};
const errorText = (code: string): string => ERROR_TEXT[code] ?? "The classifier settings could not be saved. Try again.";

const REASON_TEXT: Record<string, string> = {
  permission_removed: "It was switched off because a permission it needs was removed (the tag permissions or the model's endpoint).",
  model_changed: "It was switched off because the model changed. Check where mail will be sent and enable it again.",
};

const folderKey = (f: { accountId: string; path: string }) => JSON.stringify([f.accountId, f.path]);

export function renderClassifierSettings(target: Element, deps: ClassifierViewDeps): () => void {
  const doc = target.ownerDocument;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const root = el("div");
  root.className = "classifier-settings";
  const intro = el("p", "When this is on, each new message in the chosen folders is sent to the configured model, which decides whether it requires your attention. Those messages get the tag “tbas_attention”. Nothing else is changed. Off by default. Turning it off keeps the tags it applied; “Clear all local data” removes them.");
  // AC-HARD-7, as the prompt filter's notice before its first tag (AC-TAG-2): the tag leaves this computer on an IMAP account.
  const tagSync = el("p", TAG_SYNC_TEXT);
  const state = el("p");
  state.setAttribute("role", "status");
  const destination = el("p");
  const fieldset = el("fieldset");
  fieldset.append(el("legend", `Folders to classify (at most ${CLASSIFIER_MAX_FOLDERS})`));
  // Listing the folders needs the optional mail-read permission: without it there is nothing to choose, so the section asks for it (in the click).
  const allowButton = el("button", "Allow reading mail folders");
  allowButton.type = "button";
  allowButton.hidden = true;
  fieldset.append(allowButton);
  const enableButton = el("button", "Enable classification");
  enableButton.type = "button";
  const disableButton = el("button", "Turn off");
  disableButton.type = "button";
  const notice = el("p");
  notice.setAttribute("role", "alert");
  const modelLink = el("a", "Configure a model");
  modelLink.href = "#models";
  modelLink.hidden = true;
  const actions = el("div");
  actions.className = "row";
  enableButton.className = "primary";
  state.className = "classification-state";
  tagSync.className = "hint warn";
  const draftNotice = el("p", "Unsaved folder edits. Check the destination and selected folders before approving.");
  draftNotice.hidden = true;
  const draft = deps.folderDraft ?? new Map<string, boolean>();
  let preserve = false;
  const retain = () => { preserve = true; };
  target.addEventListener("settingsrefresh", retain);
  actions.append(enableButton, disableButton);
  root.append(state, intro, destination, modelLink, fieldset, draftNotice, tagSync, actions, notice);
  target.append(root);

  let shown: ClassifierStatus | undefined;
  let generation = 0;
  let busy = false;
  let unmounted = false;
  const boxes = new Map<string, { box: HTMLInputElement; folder: MailFolderRef }>();

  const open = deps.openTagged;
  if (open) {
    const review = el("button", "View tagged messages");
    review.type = "button";
    review.addEventListener("click", async () => {
      if (unmounted) return;
      review.disabled = true;
      const opened = await open().catch(() => false);
      if (unmounted) return;
      review.disabled = false;
      notice.textContent = opened ? "" : "The tag folder could not be opened. Check whether any messages have been tagged.";
    });
    actions.append(review);
  }
  const controls = () => {
    const on = shown?.settings.enabled === true;
    enableButton.disabled = busy || shown === undefined || shown.destination === null;
    enableButton.textContent = on ? "Save folders" : "Enable classification";
    disableButton.disabled = busy || !on;
    disableButton.hidden = !on;
    modelLink.hidden = shown?.destination !== null;
    for (const { box } of boxes.values()) box.disabled = busy;
    allowButton.hidden = shown === undefined || shown.folders.length > 0;
    allowButton.disabled = busy;
  };
  const draw = (status: ClassifierStatus) => {
    shown = status;
    const s = status.settings;
    state.classList.toggle("ok", s.enabled);
    state.textContent = s.enabled ? `Automatic classification is on for ${s.folders.length} folder${s.folders.length === 1 ? "" : "s"}.` : `Automatic classification is off.${s.disabledReason ? ` ${REASON_TEXT[s.disabledReason] ?? ""}` : ""}`;
    destination.textContent = status.destination === null ? "No model is configured, so classification cannot be enabled." : `New mail in the chosen folders is sent to: ${status.destination.text}.`;
    for (const { box } of boxes.values()) box.parentElement?.remove();
    boxes.clear();
    const chosen = new Set(s.folders.map(folderKey));
    // Restore only explicit edits to folders still offered. The grant, revision
    // and destination always come from the newly fetched status.
    const available = new Set(status.folders.map(folderKey));
    for (const key of draft.keys()) if (!available.has(key) || draft.get(key) === chosen.has(key)) draft.delete(key);
    draftNotice.hidden = !draft.size;
    for (const f of status.folders) {
      const label = el("label");
      const box = el("input");
      box.type = "checkbox";
      const key = folderKey(f);
      box.checked = draft.get(key) ?? chosen.has(key);
      box.addEventListener("change", () => {
        if (unmounted || boxes.get(key)?.box !== box) return;
        if (box.checked === chosen.has(key)) draft.delete(key);
        else draft.set(key, box.checked);
        draftNotice.hidden = !draft.size;
      });
      label.append(box, doc.createTextNode(` ${f.accountName ?? f.accountId}: ${f.name} (${f.path})`));
      fieldset.append(label);
      boxes.set(folderKey(f), { box, folder: { accountId: f.accountId, path: f.path } });
    }
    controls();
  };
  const load = async () => {
    const mine = ++generation;
    try {
      const answer = (await deps.background.request("status")) as unknown as ClassifierAnswer;
      if (unmounted || mine !== generation) return;
      if (answer.ok && "folders" in answer && "destination" in answer) draw(answer);
      else notice.textContent = "The classifier settings could not be read.";
    } catch {
      if (!unmounted && mine === generation) notice.textContent = "The classifier settings could not be read.";
    }
  };
  const act = async (send: () => Promise<unknown>) => {
    busy = true;
    controls();
    try {
      const answer = (await send()) as ClassifierAnswer;
      if (unmounted) return;
      if (answer.ok) draft.clear();
      notice.textContent = answer.ok ? "Saved." : errorText(answer.error);
    } catch {
      if (!unmounted) notice.textContent = errorText("failed");
    } finally {
      busy = false;
      controls();
      if (!unmounted) await load();
    }
  };

  enableButton.addEventListener("click", () => {
    if (busy || shown === undefined || shown.destination === null) return;
    const status = shown;
    const folders = [...boxes.values()].filter((b) => b.box.checked).map((b) => b.folder);
    if (folders.length === 0) {
      notice.textContent = errorText("invalid_request");
      return;
    }
    // One approval covers at most this many folders (the background refuses more): said here, before any permission is asked for.
    if (folders.length > CLASSIFIER_MAX_FOLDERS) {
      notice.textContent = `Choose at most ${CLASSIFIER_MAX_FOLDERS} folders (${folders.length} are chosen).`;
      return;
    }
    // The permission request comes before any await, inside the user gesture (AC-PERM-4).
    const asked = deps.projection.enable();
    void act(async () => {
      const granted = await asked;
      if (!granted.enabled) return { ok: false, error: "permission_denied" };
      return deps.background.request("enable", { folders: folders.map((f) => ({ ...f })), destination: { ...status.destination!.signature }, revision: status.settings.revision });
    });
  });
  allowButton.addEventListener("click", () => {
    if (busy) return;
    // The permission request comes before any await, inside the user gesture.
    const asked = deps.requestReadAccess();
    busy = true;
    controls();
    void asked
      .then((answer) => {
        if (!unmounted && !answer.granted) notice.textContent = answer.message;
      }, () => {
        if (!unmounted) notice.textContent = "The mail permissions could not be requested.";
      })
      .finally(() => {
        busy = false;
        controls();
        if (!unmounted) void load();
      });
  });
  disableButton.addEventListener("click", () => {
    if (busy || shown === undefined) return;
    const revision = shown.settings.revision;
    void act(() => deps.background.request("disable", { revision }));
  });

  controls();
  void load();
  return () => {
    unmounted = true;
    target.removeEventListener("settingsrefresh", retain);
    if (!preserve) draft.clear();
    generation++;
  };
}
