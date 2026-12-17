import { SummaryCache, type ModuleContext, type ModuleRegistration } from "../../application";
import { SUMMARY_COLLECTION } from "./briefing";
import { SUMMARY_PROMPT_VERSION } from "./prompts";
import { MESSAGE_REQUEST_TYPES, MESSAGE_VIEW_TITLE, briefingInsights, messageRequests } from "./message-requests";
import { renderBriefingMessageView } from "./message-view";
import { briefingRequests } from "./requests";
import { renderBriefingView } from "./view";

export { FULL_BODY_LIMIT, STATE_COLLECTION, SUMMARY_COLLECTION, WATERMARK_KEY } from "./briefing";
export { coverageText, renderBriefingView } from "./view";

/**
 * The inbox briefing (AC-BRF-*): a view where the user picks the unread or the recent scope and asks for a briefing. The newest B messages of the
 * inbox folders are summarized one by one (cached, seam result-cache) and synthesized into developments that cite the messages they come from;
 * a source opens its message through the resolver. Read-only: it changes nothing in the mailbox. User-started only: every model call is sent
 * for a click, under the trusted request's interactive authority; there is no workflow, schedule, job or new-mail subscriber, and so no grant.
 * The analysis popup shows the displayed message's cached summary (or summarizes it for a click) and the inline panel shows the cached one.
 */
export function briefingModule(context: ModuleContext): ModuleRegistration {
  const { mail, records, clock, logger, promptExecutor, background } = context;
  const summaries = new SummaryCache({ records, clock, collection: SUMMARY_COLLECTION, promptVersion: SUMMARY_PROMPT_VERSION });
  const briefing = briefingRequests({ mail, records, clock, logger, summaries, prompts: promptExecutor, background });
  const perMessage = messageRequests({ mail, logger, summaries, prompts: promptExecutor, background });
  return {
    id: "briefing",
    features: ["generative"],
    views: [{ navigationLabel: "Briefing", description: "Catch up on your inbox with links to the original messages.", id: "briefing", title: "Inbox briefing", mount: (target, actions) => renderBriefingView(target, { background, requestReadAccess: context.requestReadAccess, logger }, actions) }],
    requests: { handle: (request, ctx) => (MESSAGE_REQUEST_TYPES.has(request.type) ? perMessage.handle(request, ctx) : briefing.handle(request, ctx)) },
    // The analysis popup: the displayed message's summary from the same cache, or one message summarized for a click (`message-*`).
    messageViews: [{ id: "briefing-message", title: MESSAGE_VIEW_TITLE, mount: (target, displayed) => renderBriefingMessageView(target, { background }, displayed) }],
    // The inline panel: the cached summary for the model configured now, never computed for it.
    insights: briefingInsights({ summaries, background }),
    // Summaries older than 30 days are dropped (at most once a day), so the cache does not grow until Clear all.
    lifecycle: { started: (options) => summaries.prune(options).then(() => undefined) },
  };
}
