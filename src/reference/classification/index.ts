import type { ModuleContext, ModuleRegistration } from "../../application";
import { classificationArrivals } from "./arrivals";
import { classificationJob, classifierInflight, clearClassifierTags } from "./classifier";
import { pruneVerdictCache } from "./maintenance";
import { MESSAGE_REQUEST_TYPES, MESSAGE_VIEW_TITLE, classificationInsights, messageRequests } from "./message-requests";
import { renderClassificationMessageView } from "./message-view";
import { classificationRequests } from "./requests";
import { CLASSIFIER_TAG_KEY } from "./prompts";
import { CLASSIFIER_ALLOWED_ACTIONS, CLASSIFIER_WORKFLOW_ID } from "./settings";
import { renderClassifierSettings } from "./view";

export { CLASSIFIER_JSON_SCHEMA, CLASSIFIER_PROMPT_VERSION, CLASSIFIER_TAG_KEY, classifierSchema } from "./prompts";
export { CLASSIFIER_ALLOWED_ACTIONS, CLASSIFIER_MAX_FOLDERS, CLASSIFIER_WORKFLOW_ID } from "./settings";
export { CACHE_COLLECTION, TAGGED_COLLECTION, cacheKey } from "./classifier";
export { PERMISSION_DENIED_TEXT } from "./view";

/**
 * The example "requires attention" classifier (spec Decision 5; AC-CLS-*): off by default. When the user enables it for chosen folders (the tag
 * permissions are requested in that click), each new message there is made a durable job, classified once with a structured prompt under the
 * workflow authorization of the background (S21) and tagged `tbas_attention` when the validated answer says so. Its only policy action is
 * `mail_tag` (AC-CLS-4). Model egress happens only under that approval: no click, no folder choice, no call (spec 11.1). A change of the
 * generative model switches it off; "Clear all local data" removes the tags it applied.
 */
export function classificationModule(context: ModuleContext): ModuleRegistration {
  const { mail, records, projection, background, logger, clock } = context;
  const deps = { inflight: classifierInflight(), mail, records, projection, background, logger, clock };
  const folderDraft = new Map<string, boolean>();
  const settingsRequests = classificationRequests(deps);
  const perMessage = messageRequests({ mail, records, clock, logger, background, prompts: context.promptExecutor });
  return {
    id: "classification",
    features: ["generative", "automation"],
    workflows: [{
      id: CLASSIFIER_WORKFLOW_ID,
      allowedActions: [...CLASSIFIER_ALLOWED_ACTIONS],
      // Deliveries run as jobs (`jobs` below); there is nothing to run on demand or on a schedule.
      run: async () => {},
    }],
    jobs: [classificationJob(deps)],
    newMail: [classificationArrivals(deps)],
    // The settings section's requests, and the analysis popup's (`message-*`: one message, on the interactive path, never tagged).
    requests: { handle: (request, ctx) => (MESSAGE_REQUEST_TYPES.has(request.type) ? perMessage.handle(request, ctx) : settingsRequests.handle(request, ctx)) },
    messageViews: [{ id: "classification-message", title: MESSAGE_VIEW_TITLE, mount: (target, displayed) => renderClassificationMessageView(target, { background }, displayed) }],
    // The inline panel: the cached verdict for the model configured now, never computed for it.
    insights: classificationInsights({ mail, records, clock, logger, background }),
    lifecycle: {
      // The one tag it applies, and so the one tag its clear-all cleanup may remove.
      tagKeys: [CLASSIFIER_TAG_KEY],
      // AC-CONS-17: cached verdicts older than CACHE_MAX_AGE_MS are dropped (at most once a day), so the cache does not grow until Clear all; and
      // (AC-HARD-5) tag-ledger entries whose message no longer carries the tag, on a fresh read of it. A model change, a permission removal or a change
      // while the background was not running needs nothing here: the host's grant handles them.
      started: (options) => pruneVerdictCache(deps, options).then(() => undefined),
      // AC-SEC-5: the tags it applied are removed with "Clear all local data", from its own tag ledger.
      clearMailEffects: (actions, options) => clearClassifierTags(deps, actions, options),
    },
    settingsSections: [{ category: "automation", id: "classification", title: "Automatic classification", mount: (target, actions) => renderClassifierSettings(target, { folderDraft, background, projection, requestReadAccess: context.requestReadAccess, openTagged: async () => (await actions.mail.showTagFolder(CLASSIFIER_TAG_KEY)).status === "ok" }) }],
  };
}
