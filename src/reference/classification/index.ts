import { MODULE_REQUEST_MAX_MS, type ModuleContext, type ModuleRegistration } from "../../application";
import { classificationArrivals } from "./arrivals";
import { classificationJob, classifierInflight, clearClassifierTags } from "./classifier";
import { pruneVerdictCache } from "./maintenance";
import { MESSAGE_REQUEST_TYPES, MESSAGE_VIEW_TITLE, classificationInsights, messageRequests } from "./message-requests";
import { renderClassificationMessageView } from "./message-view";
import { classificationRequests } from "./requests";
import { CLASSIFIER_TAG_KEY } from "./prompts";
import { type ClassifierAccount, CLASSIFIER_ALLOWED_ACTIONS, CLASSIFIER_WORKFLOW_ID } from "./settings";
import { renderClassifierSettings } from "./view";

export { CLASSIFIER_JSON_SCHEMA, CLASSIFIER_PROMPT_VERSION, CLASSIFIER_TAG_KEY, classifierSchema } from "./prompts";
export { CLASSIFIER_ALLOWED_ACTIONS, CLASSIFIER_MAX_FOLDERS, CLASSIFIER_WORKFLOW_ID } from "./settings";
export { CACHE_COLLECTION, TAGGED_COLLECTION, cacheKey } from "./classifier";

/** Configured rules run under one versioned approval. Popup decisions are dry runs. */
export function classificationModule(context: ModuleContext): ModuleRegistration {
  const { mail, records, projection, background, logger, clock } = context;
  const deps = { inflight: classifierInflight(), mail, records, projection, background, logger, clock };
  const accountDraft = new Map<string, ClassifierAccount>();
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
    // `message-classify` makes one model call per enabled rule that has no cached verdict, one after the other: several rules exceed the 30 s default.
    requests: { handle: (request, ctx) => (MESSAGE_REQUEST_TYPES.has(request.type) ? perMessage.handle(request, ctx) : settingsRequests.handle(request, ctx)), deadlines: { "message-classify": MODULE_REQUEST_MAX_MS } },
    messageViews: [{ id: "classification-message", title: MESSAGE_VIEW_TITLE, mount: (target, displayed) => renderClassificationMessageView(target, { background }, displayed) }],
    // The inline panel: the cached verdict for the model configured now, never computed for it.
    insights: classificationInsights({ mail, records, clock, logger, background }),
    lifecycle: {
      // The legacy tag and the namespace reserved for configurable tags.
      tagKeys: [CLASSIFIER_TAG_KEY, "tbas_class_*"],
      // AC-CONS-17: cached verdicts older than CACHE_MAX_AGE_MS are dropped (at most once a day), so the cache does not grow until Clear all; and
      // (AC-HARD-5) tag-ledger entries whose message no longer carries the tag, on a fresh read of it. A model change, a permission removal or a change
      // while the background was not running needs nothing here: the host's grant handles them.
      started: (options) => pruneVerdictCache(deps, options).then(() => undefined),
      // AC-SEC-5: the tags it applied are removed with "Clear all local data", from its own tag ledger.
      clearMailEffects: (actions, options) => clearClassifierTags(deps, actions, options),
    },
    settingsSections: [{ category: "automation", id: "classification", title: "Automatic classification", mount: (target, actions) => renderClassifierSettings(target, { accountDraft, background, projection, ...(context.hasReadAccess ? { hasReadAccess: context.hasReadAccess } : {}), requestReadAccess: context.requestReadAccess, openTagged: async (tagKey: string) => (await actions.mail.showTagFolder(tagKey)).status === "ok" }) }],
  };
}
