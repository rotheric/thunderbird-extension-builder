import { untilAborted, isExtensionTagKey, type MailIdentityResolver, type MailRef, type ModelClient, type ModelConfig, type PromptExecutor, type ToolRegistry } from "../domain";
import { AgentAccessImpl, AgentRefusedError, type AgentAccess, type AgentBinding } from "./agent-access";
import type { ClearLatch } from "./clear-latch";
import { modelSignature, sameModelSignature } from "./endpoint-setup";
import type { GuardedActions, GuardedActionsHost } from "./guarded-actions";
import type { ModelCapacity } from "./model-capacity";
import { refInFuture } from "./onboarding-store";
import { PromptExecutorImpl } from "./prompt-executor";
import type { WorkflowGrant, WorkflowGrants } from "./workflow-grants";

export interface WorkflowRequest {
  /** One of the module's own workflows; its grant is the host's record (`WorkflowGrants`), read again before every send. */
  workflowId: string;
  /** The grant the delivery was accepted under (read at arrival): another grant, even for the same folders and model, is refused. */
  approvalId: string;
  refs: MailRef[];
  /** The owner aborts this on revocation, configuration change or job cancellation. */
  signal: AbortSignal;
}

/** What `run` lends the work of one approved delivery: actions restricted to the approved tag and messages, and the bound model paths. */
export interface WorkflowServices {
  actions: GuardedActions;
  promptExecutor: PromptExecutor;
  agent: AgentAccess;
}

interface Dependencies {
  guarded: GuardedActionsHost;
  registered: (id: string) => boolean;
  /** The host's grants: `status` reads the grant and, live, the model and every permission it depends on (AC-CONS-14). */
  grants: Pick<WorkflowGrants, "status" | "superseded" | "isRevoked">;
  latch: ClearLatch;
  resolver: MailIdentityResolver;
  accountSignal?: (ids: string[]) => AbortSignal;
  registry: ToolRegistry;
  capacity: ModelCapacity;
  config: () => Promise<ModelConfig | undefined>;
  client: (config: ModelConfig, check: () => Promise<void>) => ModelClient;
  agent: (config: ModelConfig, check: () => Promise<void>) => AgentBinding;
  /** How long an aborted `run` waits for its work to settle before it rejects (default `WORK_SETTLE_GRACE_MS`). */
  settleGraceMs?: number;
}

/**
 * An aborted run (a cancel, Clear all) revokes the work's actions at once, so nothing new starts; a mail write that already reached the mail API
 * cannot be called back, though. The run waits this long for the work to settle before it rejects, so a caller that awaits it (Clear all's job
 * cancellation, before its tag cleanup) finds that write landed and its ledger entry there to clean up.
 */
export const WORK_SETTLE_GRACE_MS = 5_000;

/** Resolves whether `work` settled before `ms` passed; never rejects. */
export async function settledWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([work.then(() => true, () => true), new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms)))]);
  clearTimeout(timer);
  return settled;
}

/** A trusted background handler lends a module access for one delivery. The authorization
 * is bound to the exact model and mail references, independently of the tool policy. */
export class WorkflowModels {
  constructor(private readonly deps: Dependencies) {}

  async run<T>(request: WorkflowRequest, work: (services: WorkflowServices) => Promise<T>): Promise<T> {
    const d = this.deps;
    const { workflowId, approvalId } = request;
    const refs = structuredClone(request.refs);
    const done = new AbortController();
    const accounts = d.accountSignal?.(refs.map(ref => ref.accountId));
    const signal = AbortSignal.any([d.latch.allSignal(), request.signal, done.signal, ...(accounts ? [accounts] : [])]);
    const refused = () => new AgentRefusedError("background");
    signal.throwIfAborted();
    // The grant as the host holds it now: active, this very grant (host-minted identity), its model, and live every permission it depends on.
    const granted = async (): Promise<WorkflowGrant | undefined> => {
      const status = await untilAborted(d.grants.status(workflowId), signal);
      return status.active && status.grant?.approvalId === approvalId ? status.grant : undefined;
    };
    const [approved, config] = await untilAborted(Promise.all([granted(), d.config()]), signal);
    if (!config || approved === undefined || typeof approvalId !== "string" || !d.registered(workflowId) || approved.workflowId !== workflowId || !isExtensionTagKey(approved.tagKey) ||
        !approved.destination.endpoint || !sameModelSignature(modelSignature(config), approved.destination) ||
        !refs.length || !refs.every((r) => refInFuture(approved, r))) throw refused();

    const active = async (): Promise<boolean> => {
      if (signal.aborted) return false;
      const [live, actual] = await untilAborted(Promise.all([granted(), d.config()]), signal);
      return !signal.aborted && live !== undefined && live.revision === approved.revision && live.tagKey === approved.tagKey && sameModelSignature(live.destination, approved.destination) &&
        live.folders.length === approved.folders.length && approved.folders.every((f) => live.folders.some((o) => o.accountId === f.accountId && o.path === f.path)) &&
        !!actual && sameModelSignature(modelSignature(actual), approved.destination) &&
        // After the last await: a revoke or replacing grant committed, or a removal delivered, while the configuration was read refuses the send.
        !d.grants.isRevoked(live) && d.grants.superseded(live) === undefined;
    };
    const current = async (): Promise<boolean> => {
      if (!(await active())) return false;
      for (const ref of refs) {
        signal.throwIfAborted();
        const found = await untilAborted(d.resolver.resolve(structuredClone(ref), { signal }), signal);
        if (found.status !== "resolved" || found.ref.accountId !== ref.accountId || found.ref.folderPath !== ref.folderPath) return false;
      }
      return active();
    };
    const check = async () => {
      if (!(await current()) || signal.aborted) throw refused();
    };
    await check();
    signal.throwIfAborted();
    // `live`: synchronous, read by the tag write after its last read of the message: a revoke, a replacing grant or a logged removal or model
    // change that landed during that read refuses the write (`current` above cannot see what lands after it answered).
    const live = (): boolean => !signal.aborted && !d.grants.isRevoked(approved) && d.grants.superseded(approved) === undefined;
    const tagKeys = approved.tagBindings?.filter(binding => refs.every(ref => ref.accountId === binding.accountId)).map(binding => binding.tagKey);
    const scope = d.guarded.workflowScope(workflowId, { tagKey: approved.tagKey, ...(tagKeys ? { tagKeys } : {}), refs, current, live });
    signal.addEventListener("abort", scope.revoke, { once: true });
    try {
      const client = d.client(config, check);
      const promptExecutor = new PromptExecutorImpl({ latch: d.latch, models: async (role, options) => {
        if (role !== "generative" || (options?.model !== undefined && options.model !== config.model)) throw refused();
        return {
          capabilities: () => client.capabilities(),
          complete: (input) => {
            const stop = input.signal ? AbortSignal.any([signal, input.signal]) : signal;
            return d.capacity.run(stop, () => client.complete({ ...input, signal: stop }));
          },
        };
      } });
      const agent = new AgentAccessImpl({ registry: d.registry, latch: d.latch, accepts: (a) => a === scope.actions,
        bind: async () => d.agent(config, check) });
      const running = work({ actions: scope.actions, promptExecutor, agent: {
        async start(input) {
          const stop = input.signal ? AbortSignal.any([signal, input.signal]) : signal;
          const release = await d.capacity.acquire(stop);
          try {
            const run = await agent.start({ ...input, signal: stop });
            run.result.then(release, release);
            return run;
          } catch (error) {
            release();
            throw error;
          }
        },
      } });
      try {
        return await untilAborted(running, signal);
      } catch (error) {
        if (signal.aborted) await settledWithin(running, d.settleGraceMs ?? WORK_SETTLE_GRACE_MS);
        throw error;
      }
    } finally {
      done.abort();
      scope.revoke();
    }
  }
}
