/** Who is acting. Interactive = a user-initiated action; background = a workflow with a declared allow-list. */
/**
 * Who an action acts as: the user (`interactive`), a background workflow, or Clear all's per-module tag cleanup (`cleanup`: the user's click, narrowed
 * to removing that module's own tags; no model or agent path accepts it).
 */
export type ActionContext = { kind: "interactive" } | { kind: "background"; workflowId: string } | { kind: "cleanup" };

export type PolicyDecision = "allow" | "confirm" | "deny";

export interface PolicyRequest {
  /** Policy action name: a tool name such as `mail_tag`, or `mcpAction(server, tool)` for MCP calls. */
  action: string;
  context: ActionContext;
}

/** Prefix of every MCP policy action; policies treat all of them alike (spec Decision 5). */
const MCP_ACTION_PREFIX = "mcp:";
/**
 * `mcp:` + the JSON array `[server, tool]`. JSON string encoding is injective per component, so distinct
 * (server, tool) pairs never share an action id (a `/`-joined form would map ("a/b","c") and ("a","b/c") to one).
 */
export const mcpAction = (server: string, tool: string): string => `${MCP_ACTION_PREFIX}${JSON.stringify([server, tool])}`;
export const isMcpAction = (action: string): boolean => action.startsWith(MCP_ACTION_PREFIX);

/** Pure decision: no I/O, no prompt. `confirm` means "ask the user once, then act". */
export interface ExecutionPolicy {
  decide(request: PolicyRequest): PolicyDecision;
}

/** What the user is asked to approve. One request per user-initiated action. */
export type ConfirmationRequest =
  | { kind: "tag"; operation: "add" | "remove"; tagKey: string; messageCount: number }
  | { kind: "move"; accountId: string; folderPath: string; messageCount: number }
  | { kind: "createFolder"; accountId: string; parentPath: string; name: string }
  | { kind: "open"; messageCount: number }
  /** `origin`: the endpoint the server is configured with (absent when none is), so the user sees where the call goes. */
  | { kind: "mcp"; server: string; tool: string; args: Record<string, unknown>; origin?: string; /** The whole address the approval is bound to (port, path, query with credential-like values redacted), how the server authenticates, and a fingerprint of that configuration. */ address?: string; auth?: string; fingerprint?: string };

/** Presents a confirmation. Resolves true only on an explicit approval; any other outcome is a decline. */
export interface UserConfirmation {
  confirm(request: ConfirmationRequest, options?: { signal?: AbortSignal }): Promise<boolean>;
}

/**
 * The extension-owned tag namespace (acceptance-criteria.md "result tag"): lower-case, IMAP-safe ASCII,
 * beginning with the collision-resistant prefix `tbas_` (the default result tag is `tbas_result`). AC-TAG-1 fixes
 * tag keys to `^[a-z0-9_]+$`, so there is no `$` form: `$`-prefixed keys (`$label1`, `$cr_*`) are Thunderbird's own. Only keys in this namespace are the extension's to
 * remove or to add unattended; every other key (`$label1`, `$cr_*`, a user's own tags) is the user's.
 */
const EXTENSION_TAG_PREFIX = "tbas_";
export const DEFAULT_RESULT_TAG_KEY = "tbas_result";
const EXTENSION_TAG_KEY = new RegExp(`^${EXTENSION_TAG_PREFIX}[a-z0-9_]+$`);
export const isExtensionTagKey = (tagKey: string): boolean => EXTENSION_TAG_KEY.test(tagKey);
