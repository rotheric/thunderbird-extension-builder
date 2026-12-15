import { untilAborted, isExtensionTagKey, type MailFolderRef, type MailIdentityResolver, type MailRef, type ModelClient, type ModelConfig, type PermissionGate, type PromptExecutor, type ToolRegistry } from "../domain";
import { AgentAccessImpl, AgentRefusedError, type AgentAccess, type AgentBinding } from "./agent-access";
import type { ClearLatch } from "./clear-latch";
import { modelSignature, sameModelSignature, type ModelSignature } from "./endpoint-setup";
import type { GuardedActions, GuardedActionsHost } from "./guarded-actions";
import type { ModelCapacity } from "./model-capacity";
import { refInFuture } from "./onboarding-store";
import { READ_PERMISSIONS } from "./permission-requests";
import { PromptExecutorImpl } from "./prompt-executor";

/** Captured by the background at activation. Never accept this object from a page or a model. */
export interface WorkflowApproval {
  workflowId: string;
  enabled: boolean;
  revision: number;
  destination: ModelSignature;
  folders: MailFolderRef[];
  tagKey: string;
}

export interface WorkflowRequest {
  approved: WorkflowApproval;
  refs: MailRef[];
  /** Read the persisted opt-in again, including after a retry delay. */
  current: () => Promise<WorkflowApproval | undefined>;
  /** The owner aborts this on revocation, configuration change or job cancellation. */
  signal: AbortSignal;
}

interface WorkflowServices {
  actions: GuardedActions;
  promptExecutor: PromptExecutor;
  agent: AgentAccess;
}

interface Dependencies {
  guarded: GuardedActionsHost;
  registered: (id: string) => boolean;
  permissions: PermissionGate;
  latch: ClearLatch;
  resolver: MailIdentityResolver;
  registry: ToolRegistry;
  capacity: ModelCapacity;
  config: () => Promise<ModelConfig | undefined>;
  client: (config: ModelConfig, check: () => Promise<void>) => ModelClient;
  agent: (config: ModelConfig, check: () => Promise<void>) => AgentBinding;
}

/** A trusted background handler lends a module access for one delivery. The authorization
 * is bound to the exact model and mail references, independently of the tool policy. */
export class WorkflowModels {
  constructor(private readonly deps: Dependencies) {}

  async run<T>(request: WorkflowRequest, work: (services: WorkflowServices) => Promise<T>): Promise<T> {
    const d = this.deps;
    const { approved, refs } = structuredClone({ approved: request.approved, refs: request.refs });
    const read = request.current;
    const done = new AbortController();
    const signal = AbortSignal.any([d.latch.allSignal(), request.signal, done.signal]);
    const refused = () => new AgentRefusedError("background");
    signal.throwIfAborted();
    const config = await untilAborted(d.config(), signal);
    if (!config || !approved.enabled || !d.registered(approved.workflowId) || !isExtensionTagKey(approved.tagKey) || !Number.isSafeInteger(approved.revision) ||
        !approved.destination.endpoint || !sameModelSignature(modelSignature(config), approved.destination) ||
        !refs.length || !refs.every((r) => refInFuture(approved, r))) throw refused();

    const active = async (): Promise<boolean> => {
      if (signal.aborted) return false;
      const [live, actual, permitted] = await untilAborted(Promise.all([read(), d.config(), d.permissions.has([...READ_PERMISSIONS])]), signal);
      return !signal.aborted && permitted && !!actual && sameModelSignature(modelSignature(actual), approved.destination) &&
        live?.enabled === true && live.workflowId === approved.workflowId && live.revision === approved.revision &&
        live.tagKey === approved.tagKey && sameModelSignature(live.destination, approved.destination) &&
        live.folders.length === approved.folders.length && approved.folders.every((f) =>
          live.folders.some((other) => other.accountId === f.accountId && other.path === f.path));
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
    const scope = d.guarded.workflowScope(approved.workflowId, { tagKey: approved.tagKey, refs, current });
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
      return await untilAborted(work({ actions: scope.actions, promptExecutor, agent: {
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
      } }), signal);
    } finally {
      done.abort();
      scope.revoke();
    }
  }
}
