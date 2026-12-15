import type { ModuleContext, ModuleRegistration } from "../../application";
import { renderFilterView } from "./view";

export { runFilter, DEFAULT_LIMIT, MAX_BODY_CHARS, renderItem, type FilterRequest, type FilterResult, type ScopeChoice } from "./filter";
export { TAG_SYNC_NOTICE, describeProjection, renderFilterView, type FilterViewDeps } from "./view";
export { FILTER_JSON_SCHEMA, filterInstructions, filterSchema, type FilterVerdict } from "./prompts";

/**
 * The prompt filter module (spec section 8; Decision 10): one view. A run asks the configured model one question per
 * message and lists the matches; tagging them natively and showing the tag folder is a second, explicit step.
 * It has no workflow, no event handler and no tool, so nothing here ever calls the model unprompted (model egress is not
 * gated by `GuardedActions`; the filter is safe because only a user's click starts it).
 */
export function filterModule(context: ModuleContext): ModuleRegistration {
  const { promptExecutor, mail, selection, projection, requestReadAccess, logger } = context;
  return {
    id: "filter",
    views: [{ id: "filter", title: "Prompt filter", mount: (target, actions) => renderFilterView(target, { executor: { run: (request) => promptExecutor.run({ ...request, actions }), runOne: (request) => promptExecutor.runOne({ ...request, actions }) }, mail, selection, projection, requestReadAccess, logger }, actions) }],
  };
}
