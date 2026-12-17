import type { ToolGate, ToolRegistry, ToolResult } from "../domain";
import type { DeniedReason, Guarded, GuardedActions } from "./guarded-actions";

/**
 * The `ToolGate` for the agent loop. Decides by the tool's policy action: `deny` blocks the call;
 * `allow` and `confirm` let it run, because a confirm-class tool's handler reaches its effect only
 * through `GuardedActions`, which asks at that point with the real details (tag and count, MCP
 * server and arguments) and exactly once. A wire name that maps to no registered tool is denied.
 */
export function toolGate(actions: GuardedActions, registry: ToolRegistry, provider: string): ToolGate {
  return async ({ name }) => {
    const registryName = registry.resolveWireName(name, provider);
    const spec = registryName === undefined ? undefined : registry.get(registryName);
    if (!spec) return { allow: false, reason: `unknown tool: ${name}` };
    const action = spec.policyAction ?? spec.name;
    return actions.decide(action) === "deny" ? { allow: false, reason: `not permitted by policy: ${action}` } : { allow: true };
  };
}

/**
 * The result a tool handler returns for a denied guarded call, so the model and the user are told why nothing happened.
 * `denied (<reason>): ...`: the reason is one of `DeniedReason`, and a `missing` / `ambiguous` denial carries the
 * resolver's own explanation. Nothing was changed in any case.
 */
export function deniedToolResult(denial: Extract<Guarded<unknown>, { status: "denied" }>): ToolResult {
  const why: Record<DeniedReason, string> = {
    policy: `the execution policy does not allow ${denial.action} here`,
    declined: `the user declined ${denial.action}`,
    cancelled: `${denial.action} was cancelled before it ran`,
    revoked: `${denial.action} was refused because its authority had ended`,
    missing: denial.message ?? "the message could not be found any more",
    ambiguous: denial.message ?? "the message exists in more than one place",
    dedup_required: `${denial.action} from a workflow needs a deduplication key`,
    server_changed: `${denial.action} was refused because the server was changed after the call was approved`,
    unapproved: `${denial.action} from a workflow needs the user's approval of that server in the workflow's grant`,
  };
  return { text: `denied (${denial.reason}): ${why[denial.reason]}. Nothing was changed.`, isError: true };
}
