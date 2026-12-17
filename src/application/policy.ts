import type { ExecutionPolicy, PolicyDecision, PolicyRequest } from "../domain";
import { isMcpAction } from "../domain";

/** Policy action names of the tools later stories register. The policy knows them by name; handlers arrive later. */
export const MAIL_SEARCH = "mail_search";
export const MAIL_READ = "mail_read";
export const SEARCH_SEMANTIC = "search_semantic";
/** The messages selected in the active mail tab (their refs and subjects). Read-only, and available to a user-started chat turn only. */
export const MAIL_SELECTED = "mail_selected";
export const MAIL_TAG = "mail_tag";
export const MAIL_UNTAG = "mail_untag";
/** Showing a message to the user: reconciled first like a mutation (AC-MAIL-3), but it changes no mail. */
export const MAIL_OPEN = "mail_open";
/** Showing an extension-owned tag folder (`mailTabs.update`): a display effect like `mail_open`, not a mail mutation. */
export const MAIL_SHOW_TAG_FOLDER = "mail_show_tag_folder";
/**
 * Sending mail-derived text to the configured embedding endpoint from a background job (indexing). No interactive entry and
 * no default: a workflow is denied it unless its allow-list names it, so background embedding egress is declared, not
 * implied (spec 11.1: background indexing needs explicit activation and a defined scope). The job runner checks it before
 * every provider call; it is not a tool and no model can request it.
 */
export const INDEX_EMBED = "index_embed";

/**
 * Default policy for interactive contexts (spec Decision 5, demo configuration):
 * - read-only mail and search tools (`mail_search`, `mail_read`, `mail_selected`, `search_semantic`) are allowed;
 * - every MCP tool needs one confirmation;
 * - removing a tag is allowed without a prompt ONLY for extension-owned tag keys (`isExtensionTagKey`:
 *   the projection cleanup of what the extension itself tagged, "one user-initiated action, one
 *   confirmation"); removing any other key, a user's `$label1` included, is denied in every context.
 *   GuardedActions enforces the key rule structurally, so a policy table cannot widen it. No tool exposes it;
 * - adding a tag always needs a prompt interactively, whatever the key (the user confirms what is tagged); a
 *   background workflow may add only extension-owned keys, and adding any other key there is denied;
 * - `mail_open` (display one message) and `mail_show_tag_folder` (display the folder of an extension-owned tag) are
 *   allowed interactively; a workflow needs them on its allow-list;
 * - anything else, `mail_move` and `mail_create_folder` included, has no entry and is denied.
 */
export const INTERACTIVE_DECISIONS: Readonly<Record<string, PolicyDecision>> = Object.freeze({
  [MAIL_SEARCH]: "allow",
  [MAIL_READ]: "allow",
  [SEARCH_SEMANTIC]: "allow",
  [MAIL_SELECTED]: "allow",
  [MAIL_TAG]: "confirm",
  [MAIL_UNTAG]: "allow",
  [MAIL_OPEN]: "allow",
  [MAIL_SHOW_TAG_FOLDER]: "allow",
});

/**
 * Background workflows never prompt a person: each declares an explicit allow-list (its `ModuleRegistration` `workflows`), an action on it is
 * allowed and everything else is denied, as is an undeclared workflow. An allow-listed MCP action is `confirm` (AC-HARD-2): the host approves it,
 * from a grant of that workflow naming the destination server (`GuardedActions` asks `WorkflowGrants.mcpApproval`), never the allow-list alone.
 */
export class DefaultExecutionPolicy implements ExecutionPolicy {
  readonly #workflows = new Map<string, ReadonlySet<string>>();
  readonly #interactive: Readonly<Record<string, PolicyDecision>>;

  constructor(options: { interactive?: Readonly<Record<string, PolicyDecision>> } = {}) {
    this.#interactive = options.interactive ?? INTERACTIVE_DECISIONS;
  }

  /** Declares a background workflow's allow-list. Throws when the id is already declared. */
  allowWorkflow(workflowId: string, actions: readonly string[]): void {
    if (!workflowId) throw new Error("workflow id must not be empty");
    if (this.#workflows.has(workflowId)) throw new Error(`workflow already declared: ${workflowId}`);
    this.#workflows.set(workflowId, new Set(actions));
  }

  hasWorkflow(workflowId: string): boolean {
    return this.#workflows.has(workflowId);
  }

  decide({ action, context }: PolicyRequest): PolicyDecision {
    if (context.kind === "background") return this.#workflows.get(context.workflowId)?.has(action) ? (isMcpAction(action) ? "confirm" : "allow") : "deny";
    // Clear all's tag cleanup: removing the module's own tags (the key check is the guard's) and nothing else.
    if (context.kind === "cleanup") return action === MAIL_UNTAG ? "allow" : "deny";
    if (isMcpAction(action)) return "confirm";
    return Object.hasOwn(this.#interactive, action) ? this.#interactive[action]! : "deny";
  }
}
