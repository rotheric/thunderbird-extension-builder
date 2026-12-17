import { untilAborted } from "../domain";
import type { AgentHistoryMessage, AgentRun, AgentRuntime, Logger, ToolRegistry } from "../domain";
import type { ClearLatch } from "./clear-latch";
import type { ModelSignature } from "./endpoint-setup";
import { toolGate, type GuardedActions } from "./guarded-actions";

/** The supplied actions do not belong to an authorized, live dispatch. */
export class AgentRefusedError extends Error {
  readonly code = "no_authority";
  /** `context`: the actions are not an interactive dispatch's. `revoked`: they were an interactive dispatch's, whose authority has ended. */
  readonly reason: "context" | "revoked";
  constructor(readonly contextKind: string, reason: "context" | "revoked" = "context") {
    super(
      reason === "revoked"
        ? "no_authority: the dispatch that asked for this agent run has ended (its authority was revoked)"
        : `no_authority: agent runs require an authorized dispatch (this one is ${contextKind})`,
    );
    this.reason = reason;
    this.name = "AgentRefusedError";
  }
}

/** What a module hands over to start one agent run (a chat turn, a workflow-driven agent). */
export interface AgentStart {
  systemPrompt?: string;
  prompt: string;
  /** Earlier turns of the same conversation, oldest first (text only). */
  history?: AgentHistoryMessage[];
  /**
   * The authority of the caller's own dispatch. Every tool the model calls runs, and is gated, under these and nothing else:
   * there is no default and no interactive fallback. A background run needs the exact actions of its authorized workflow session.
   */
  actions: GuardedActions;
  /**
   * The caller's own cancellation of this start (a chat turn's Stop). Checked after the model binding resolves and before the
   * runtime is asked to run: a fired signal rejects with the signal's reason and nothing is sent to the model. Once the run
   * exists, cancelling it is `AgentRun.cancel()`.
   */
  signal?: AbortSignal;
  /**
   * The destination the requesting page displayed (AC-HARD-1). The binding compares it with the configured model before the runtime exists and
   * again before every model request of the run (retries included): another model is refused as `ModelError` `destination_changed`, nothing
   * sent. Before the run, `start` rejects with it; during the run, the run ends with that failure.
   */
  expectedSignature?: ModelSignature;
}

/**
 * Starts an agent run over the configured generative model with the registry's tools (seams `tool-registry`,
 * `guarded-actions`). A module never holds an `AgentRuntime` or the registry: it asks for a run and receives the
 * `AgentRun`. Unattended execution requires a workflow-bound instance.
 */
export interface AgentAccess {
  /**
   * Rejects before anything is sent when the run cannot be served: `AgentRefusedError` (`no_authority`: the actions are not authorized for this session), `ModelNotConfiguredError` (no generative model),
   * `ModelError` `destination_changed` (another model than `expectedSignature` is configured), `unsupported_capability` (tools offered to a model without tool calling) or `context_exceeded`, or with the
   * abort reason of `request.signal` when it fired before the model request was issued.
   */
  start(request: AgentStart): Promise<AgentRun>;
}

/** The runtime over the configured generative model, and that model's provider (the key of the registry's wire names). */
export interface AgentBinding {
  runtime: AgentRuntime;
  provider: string;
}

/**
 * `AgentAccess` over a runtime binding and the tool registry. The tools offered are the registry's, minus those the policy
 * denies for the caller's actions (the model is not offered what it cannot use); the gate re-checks every call, so a tool
 * the policy denies is blocked even when the model names it anyway. A tool the policy allows or confirms is offered: a
 * confirm-class tool's handler reaches its effect only through `GuardedActions`, which asks the user at that moment.
 */
export class AgentAccessImpl implements AgentAccess {
  readonly #accepts: (actions: GuardedActions) => boolean;
  readonly #bind: (expected?: ModelSignature) => Promise<AgentBinding>;
  readonly #registry: ToolRegistry;
  readonly #logger: Logger | undefined;
  readonly #latch: ClearLatch | undefined;

  constructor(options: { bind: (expected?: ModelSignature) => Promise<AgentBinding>; registry: ToolRegistry; logger?: Logger; latch?: ClearLatch; accepts?: (actions: GuardedActions) => boolean }) {
    this.#accepts = options.accepts ?? ((a) => a.context.kind === "interactive");
    this.#bind = options.bind;
    this.#registry = options.registry;
    this.#logger = options.logger;
    this.#latch = options.latch;
  }

  async start(request: AgentStart): Promise<AgentRun> {
    const { actions } = request;
    const clearSignal = this.#latch?.allSignal();
    // Checked before the model binding is read: a refused call touches nothing. Counts only in the log.
    if (!this.#accepts(actions)) {
      this.#logger?.warn("agent run refused", { context: actions.context.kind });
      throw new AgentRefusedError(actions.context.kind);
    }
    // The dispatch may already be over (a reference kept past it): no authority, so no model fetch, not even a binding.
    this.#requireLive(actions);
    request.signal?.throwIfAborted();
    clearSignal?.throwIfAborted();
    const { runtime, provider } = await untilAborted(this.#bind(request.expectedSignature), clearSignal);
    // Binding is asynchronous (settings, model resolution): the authority may have been revoked, or the caller may have
    // stopped, while it ran. Either way the model is never asked.
    this.#requireLive(actions);
    request.signal?.throwIfAborted();
    clearSignal?.throwIfAborted();
    const registry = this.#registry;
    const tools = registry.toAgentTools(provider, actions).filter((tool) => {
      const name = registry.resolveWireName(tool.name, provider);
      const spec = name === undefined ? undefined : registry.get(name);
      return spec !== undefined && actions.decide(spec.policyAction ?? spec.name) !== "deny";
    });
    clearSignal?.throwIfAborted();
    // Counts only: the prompt, the history and the answer are mail-derived text and never reach the log.
    this.#logger?.info("agent run started", { provider, tools: tools.length, historyMessages: request.history?.length ?? 0 });
    const run = runtime.run({
      ...(request.systemPrompt === undefined ? {} : { systemPrompt: request.systemPrompt }),
      ...(request.history === undefined ? {} : { history: request.history }),
      prompt: request.prompt,
      tools,
      gate: toolGate(actions, registry, provider),
    });
    // The run lives as long as the authority it was started under: revoking the dispatch cancels it (the gate alone would
    // only deny tool calls while the model kept streaming). Withdrawn when the run settles.
    const withdraw = actions.onRevoked(() => {
      this.#logger?.info("agent run cancelled: authority revoked", {});
      run.cancel();
    });
    const cancelOnClear = () => run.cancel();
    if (clearSignal?.aborted) cancelOnClear();
    else clearSignal?.addEventListener("abort", cancelOnClear, { once: true });
    const cleanup = () => {
      withdraw();
      clearSignal?.removeEventListener("abort", cancelOnClear);
    };
    run.result.then(cleanup, cleanup);
    return run;
  }

  #requireLive(actions: GuardedActions): void {
    if (actions.isLive()) return;
    this.#logger?.warn("agent run refused", { context: actions.context.kind, reason: "revoked" });
    throw new AgentRefusedError(actions.context.kind, "revoked");
  }
}
