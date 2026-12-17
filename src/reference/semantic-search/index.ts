import type { ModuleContext, ModuleRegistration } from "../../application";
import { renderSearchView } from "./view";

export { coverageNotice, noIndexText, offersSetup, outcomeText, renderSearchView, setupLabel, UNRESOLVED_RESULT_TEXT, type SearchViewDeps } from "./view";

/**
 * The semantic search module (AC-SRCH-1..3): one view over `ModuleContext.search`. The query is embedded in the active space, the
 * vectors are searched and each hit is reconciled by the background (invariants S1, S2), so the view holds no store and no provider in any
 * page. Opening a result is the user's click through the mount's interactive actions (`GuardedMail.open`). No workflow, handler, menu or tool:
 * nothing here sends anything unless the user searches.
 */
export function semanticSearchModule(context: ModuleContext): ModuleRegistration {
  const { search, logger } = context;
  return {
    id: "semantic-search",
    features: ["search"],
    views: [{ navigationLabel: "Search", description: "Find indexed messages by meaning.", id: "semantic-search", title: "Semantic search", mount: (target, actions) => renderSearchView(target, { search, logger }, actions) }],
  };
}
