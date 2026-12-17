import type { ModuleContext, ModuleRegistration } from "../../application";
import { filterBackground } from "./requests";
import { renderFilterView } from "./view";

export { runFilter, DEFAULT_LIMIT, MAX_BODY_CHARS, renderItem, type FilterRequest, type FilterResult, type ScopeChoice } from "./filter";
export { TAG_SYNC_NOTICE, describeProjection, renderFilterView, type FilterViewDeps } from "./view";
export { FILTER_JSON_SCHEMA, filterInstructions, filterSchema, type FilterVerdict } from "./prompts";

/**
 * The prompt filter module (spec section 8; Decision 10): one view, its background requests and a message-list menu. A run asks the configured
 * model one question per message and lists the matches; tagging them natively and showing the tag folder is a second, explicit step. Both run in
 * the background (`requests.ts`) for a click in the view, which only sends requests (E3'): it works in the Space page as anywhere else. The menu
 * hands the selected messages to the background and opens the view, whose scope then offers them; the model is still asked only for the Run click.
 * No workflow, no event handler, no tool: nothing here ever calls the model unprompted.
 */
export function filterModule(context: ModuleContext): ModuleRegistration {
  const { mail, selection, projection, records, clock, logger, promptExecutor, background } = context;
  const filter = filterBackground({ mail, selection, projection, prompts: promptExecutor, records, clock, logger, background });
  return {
    id: "filter",
    features: ["generative"],
    views: [{ navigationLabel: "Filter", description: "Check messages against a condition. Review matches before tagging.", id: "filter", title: "Prompt filter", mount: (target) => renderFilterView(target, { background, hasReadAccess: context.hasReadAccess, requestReadAccess: context.requestReadAccess, enableProjection: () => projection.enable(), logger }) }],
    requests: filter.requests,
    menus: [{ id: "analyze", title: "Run the prompt filter on these messages", contexts: ["message_list"], opensView: "filter", onClick: (click) => filter.menuClick(click) }],
  };
}
