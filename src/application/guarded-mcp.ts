// The MCP call paths of `GuardedActions` (`createGuardedActions` builds one per scope). Interactively a call is confirmed by the user, once. In a
// background workflow's context the policy answers `confirm` for an allow-listed MCP action too, and the one who approves is the host
// (AC-HARD-2): only an active grant of that workflow that names the destination server with the binding fingerprint the call was prepared against
// (`WorkflowGrants.mcpApproval`) approves it; without one the call is refused at call time (`unapproved`) and nothing reaches the raw port.
import type { ActionContext, ConfirmationRequest, Logger, McpClient, McpServerBinding, McpToolResult, PolicyDecision, UserConfirmation } from "../domain";
import { McpError as McpErrorClass, mcpAction, untilAborted } from "../domain";
import type { ClearLatch } from "./clear-latch";
import type { Guarded, GuardedMcp, GuardedOnce } from "./guarded-actions";
import type { McpDedup, McpOutcome, McpPriorOutcome } from "./mcp-dedup";

/** What a `server_changed` denial tells the user. */
export const SERVER_CHANGED_TEXT = "The MCP server was changed or replaced after you approved the call, so the approval no longer applies. Nothing was sent.";

/** The host's approval of one workflow MCP call (`WorkflowGrants.mcpApproval`), with its synchronous liveness; `undefined`: not approved. */
export type WorkflowMcpApproval = (workflowId: string, server: string, fingerprint: string) => Promise<{ live(): boolean } | undefined>;

type Prepared<P> = { ok: true; value: P } | { ok: false; reason: "missing" | "ambiguous" | "server_changed" };

/** The guard of `createGuardedActions`: policy, preparation, confirmation (`asks`: who approves this one call; default the scope's) and effect. */
type Guard = <T, P = undefined>(
  action: string,
  ask: (prepared: P) => ConfirmationRequest,
  effect: (prepared: P) => Promise<T>,
  signal?: AbortSignal,
  prepare?: () => Promise<Prepared<P>>,
  asks?: UserConfirmation,
) => Promise<Guarded<T>>;

interface McpScope {
  context: ActionContext;
  deps: { mcp: McpClient; dedup?: McpDedup; latch?: ClearLatch; workflowApproval?: WorkflowMcpApproval };
  logger: Logger | undefined;
  isRevoked: () => boolean;
  decide: (action: string) => PolicyDecision;
  guard: Guard;
}

export function guardedMcp(scope: McpScope): GuardedMcp {
  const { context, deps, logger, isRevoked, decide, guard } = scope;
  const revokedDenial = <T>(action: string): Guarded<T> => ({ status: "denied", reason: "revoked", action });
  const snapshot = <T>(value: T): T => structuredClone(value);
  /**
   * Binds an MCP call to the server configuration it was first prepared against. The first `prepare` captures the server's
   * generation and signature (`null`: no such server yet); every later one refuses with `server_changed` unless both are
   * unchanged, so an approval is never applied to an edited server, or to one removed and created again under the same id.
   * The captured binding goes to the connector too, which checks it again when it picks the connection.
   */
  const mcpBinding = (server: string, signal?: AbortSignal) => {
    let first: McpServerBinding | null | undefined;
    const now = async (): Promise<McpServerBinding | null> => {
      try {
        return await untilAborted(deps.mcp.bind(server), signal);
      } catch (error) {
        if (signal?.aborted) return null;
        if (error instanceof McpErrorClass) return null; // unknown or unusable: the call itself reports it
        throw error;
      }
    };
    const prepare = async (): Promise<Prepared<McpServerBinding | null>> => {
      const current = await now();
      if (first === undefined) {
        first = current;
        return { ok: true, value: current };
      }
      const same = first === null ? current === null : current !== null && current.generation === first.generation && current.signature === first.signature;
      return same ? { ok: true, value: first } : { ok: false, reason: "server_changed" };
    };
    return prepare;
  };
  const serverChanged = (action: string): Extract<Guarded<never>, { status: "denied" }> => {
    logger?.info("mcp call refused: the server changed after the approval; nothing sent", { action });
    return { status: "denied", reason: "server_changed", action, message: SERVER_CHANGED_TEXT, stage: "post_confirm" };
  };
  const isServerChanged = (error: unknown): boolean => error instanceof McpErrorClass && error.code === "server_changed";
  const mcpRequest = (server: string, tool: string, args: Record<string, unknown>, binding: McpServerBinding | null) => ({ kind: "mcp" as const, server, tool, args, ...(binding ? { origin: binding.origin, ...(binding.address === undefined ? {} : { address: binding.address }), ...(binding.auth === undefined ? {} : { auth: binding.auth }), ...(binding.fingerprint === undefined ? {} : { fingerprint: binding.fingerprint }) } : {}) });


  return {
    callTool: async (server, tool, args, options) => {
      const a = snapshot(args);
      const clearSignal = deps.latch?.allSignal();
      const signal = clearSignal && options?.signal ? AbortSignal.any([clearSignal, options.signal]) : clearSignal ?? options?.signal;
      const action = mcpAction(server, tool);
      // A workflow's MCP call must persist a deduplication key first (AC-MCP-8): the plain call is not available to it.
      if (context.kind === "background" && !isRevoked() && decide(action) !== "deny") return { status: "denied", reason: "dedup_required", action };
      let changed = false;
      const guarded = await guard(
        action,
        (binding) => mcpRequest(server, tool, a, binding),
        async (binding) => {
          try {
            return await untilAborted(deps.mcp.callTool({ server, tool, args: a, ...(binding ? { expected: binding } : {}), ...(signal ? { signal } : {}) }), clearSignal);
          } catch (error) {
            if (clearSignal?.aborted) return { text: "" };
            // The connector refused a configuration other than the approved one: nothing was sent.
            if (!isServerChanged(error)) throw error;
            changed = true;
            return { text: "" };
          }
        },
        signal,
        mcpBinding(server, signal),
      );
      if (clearSignal?.aborted) return { status: "denied", reason: "cancelled", action };
      return guarded.status === "ok" && changed ? serverChanged(action) : guarded;
    },
    callToolOnce: async (server, tool, args, options): Promise<GuardedOnce> => {
      const a = snapshot(args);
      const clearSignal = deps.latch?.allSignal();
      const signal = clearSignal && options?.signal ? AbortSignal.any([clearSignal, options.signal]) : clearSignal ?? options?.signal;
      const key = String(options?.dedupKey ?? "");
      const action = mcpAction(server, tool);
      const dedup = deps.dedup;
      if (isRevoked()) return revokedDenial(action);
      if (key === "" || dedup === undefined) {
        logger?.info("policy decision", { action, decision: "deny", context: context.kind, reason: "no deduplication key or store" });
        return { status: "denied", reason: "dedup_required", action };
      }
      if (decide(action) === "deny") return { status: "denied", reason: "policy", action };
      if (signal?.aborted) return { status: "denied", reason: "cancelled", action };
      // A key that already blocks answers before anybody is asked: zero calls, the prior outcome.
      let known: McpPriorOutcome | undefined;
      try {
        known = await untilAborted(dedup.peek(key), signal);
      } catch (error) {
        if (signal?.aborted) return { status: "denied", reason: "cancelled", action };
        throw error;
      }
      if (signal?.aborted) return { status: "denied", reason: "cancelled", action };
      if (known !== undefined) {
        logger?.info("mcp call skipped: key already used", { action, outcome: known.outcome, interrupted: known.interrupted });
        return { status: "duplicate", action, prior: known };
      }
      // Set when another run took the key between `peek` and `begin`: this run then makes no call.
      const lost: { prior?: McpPriorOutcome } = {};
      // Set when the authority ended or the caller cancelled while `begin` was persisting the key, or the server changed
      // after the approval: nothing was sent.
      const stopped: { reason?: "revoked" | "cancelled" | "server_changed" } = {};
      // AC-HARD-2: a workflow's call is approved by the host, never by a person: only an active grant naming this server with the fingerprint of the
      // binding the guard prepared approves it (`workflowApproval`), and that approval's liveness is read again right before the raw call.
      let approval: { live(): boolean } | undefined;
      const hostApproval: UserConfirmation | undefined = context.kind !== "background" ? undefined : {
        confirm: async (request) => {
          if (request.kind !== "mcp" || request.server !== server || typeof request.fingerprint !== "string" || deps.workflowApproval === undefined) return false;
          approval = await untilAborted(deps.workflowApproval(context.workflowId, server, request.fingerprint), signal).catch(() => undefined);
          return approval?.live() === true;
        },
      };
      const unapproved = (): boolean => context.kind === "background" && approval?.live() !== true;
      const binder = mcpBinding(server, signal);
      const guarded = await guard(
        action,
        (binding) => mcpRequest(server, tool, a, binding),
        async (binding) => {
          // Persisted BEFORE the call: durable once `begin` resolves.
          let claim: Awaited<ReturnType<McpDedup["begin"]>>;
          try {
            const begin = () => dedup.begin(key, { server, tool }, clearSignal);
            claim = await (deps.latch ? deps.latch.write(begin) : begin());
          } catch (error) {
            if (!clearSignal?.aborted) throw error;
            stopped.reason = "cancelled";
            return undefined;
          }
          if (!claim.claimed) {
            lost.prior = claim.prior;
            return undefined;
          }
          const attempt = claim.attempt;
          const settle = async (outcome: McpOutcome, errorKind?: string) => {
            const finish = () => dedup.finish(key, attempt, outcome, errorKind, clearSignal);
            try {
              // Even an interrupted wipe must release a claim known never to have left the device.
              if (outcome === "not_sent") await finish();
              else if (!clearSignal?.aborted) await (deps.latch ? deps.latch.write(finish) : finish());
            } catch (error) {
              if (!clearSignal?.aborted) logger?.warn("mcp dedup outcome not recorded", { action, error });
            }
          };
          // `begin` may have taken a while: the approval is moot once the authority ended or the caller cancelled, and the
          // raw port must not be reached. Nothing left, so the claim is settled `not_sent` and the key is free again.
          // From the call below on this check is over: what happens after dispatch follows the outcome rules alone.
          if (isRevoked() || signal?.aborted || unapproved()) {
            stopped.reason = isRevoked() || unapproved() ? "revoked" : "cancelled";
            await settle("not_sent");
            return undefined;
          }
          // `begin` took time too: the server may have been edited, removed or replaced meanwhile. Checked against what the
          // user approved, right before the call; the connector checks it once more when it picks the connection.
          const still = await binder();
          if (isRevoked() || signal?.aborted || unapproved()) {
            stopped.reason = isRevoked() || unapproved() ? "revoked" : "cancelled";
            await settle("not_sent");
            return undefined;
          }
          if (!still.ok) {
            stopped.reason = "server_changed";
            await settle("not_sent");
            return undefined;
          }
          try {
            const result = await untilAborted(deps.mcp.callTool({ server, tool, args: a, ...(binding ? { expected: binding } : {}), ...(signal ? { signal } : {}) }), clearSignal);
            await settle("success");
            if (clearSignal?.aborted) {
              stopped.reason = "cancelled";
              return undefined;
            }
            return result;
          } catch (error) {
            if (clearSignal?.aborted) {
              stopped.reason = "cancelled";
              return undefined;
            }
            if (isServerChanged(error)) {
              stopped.reason = "server_changed";
              await settle("not_sent", error instanceof McpErrorClass ? error.kind : undefined);
              return undefined;
            }
            // Only a failure that provably sent nothing frees the key; everything else may have reached the server.
            if (error instanceof McpErrorClass) await settle(error.kind === "tool_error" ? "tool_error" : error.delivery === "no" ? "not_sent" : "unknown", error.kind);
            else await settle("unknown");
            throw error;
          }
        },
        signal,
        binder,
        hostApproval,
      ).catch((error: unknown) => {
        if (clearSignal?.aborted) return { status: "denied", reason: "cancelled", action } as const;
        throw error;
      });
      if (clearSignal?.aborted) return { status: "denied", reason: "cancelled", action };
      if (guarded.status === "denied" && guarded.reason === "declined" && hostApproval !== undefined) {
        logger?.info("mcp call refused: no host approval of this workflow for the server; nothing sent", { action });
        return { status: "denied", reason: "unapproved", action };
      }
      if (guarded.status === "ok") {
        if (lost.prior) return { status: "duplicate", action, prior: lost.prior };
        if (stopped.reason === "server_changed") return serverChanged(action);
        if (stopped.reason) return { status: "denied", reason: stopped.reason, action };
        return guarded as Guarded<McpToolResult>;
      }
      return guarded;
    },
  };
}
