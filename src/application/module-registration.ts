import { overlap } from "./tag-ownership";
import type { ClearLatch } from "./clear-latch";
import type { Clock, ExecutionLog, Logger, MailAccess, MailIdentityResolver, MailSelection, PromptExecutor, PromptRunRequest, BatchRun, ItemResult, RecordStore, Scheduler, ToolCallContext, ToolRegistry, ToolResult, ToolSpec } from "../domain";
import { cloneJson } from "../domain";
import type { AgentAccess } from "./agent-access";
import type { ModelSignature } from "./endpoint-setup";
import type { JobHandler } from "./job-runner";
import { NO_REQUEST_GRANTS, bindBackground, checkBackground, requestGrants, type RequestGrants, moduleJobHandler, snapshotBackground, type BackgroundAccess, type BackgroundContributions, type BackgroundServices, type InsightContribution, type JobContribution, type LifecycleContribution, type NewMailContribution, type RequestContribution } from "./module-background";
import { bindMenuClick, bindMount, bound, dispatchSettling, isThenable, type MenuContribution, type MenuSpec, type MessageViewContribution, type MessageViewSpec } from "./module-ui";
import type { ActionsScope, GuardedActions, GuardedActionsHost } from "./guarded-actions";
import type { ProjectionService } from "./projection-service";
import type { SearchAccess } from "./search-access";
import { unscopedModuleMail, type ModuleMail } from "./module-mail";

// Authority is bound at dispatch, never fetched, and it ends with the dispatch. A module is never handed something that
// can choose who the actions act as: its user-initiated entry points (a view or step it mounts, a menu click) receive
// interactive `GuardedActions`, and its workflows receive `GuardedActions` bound to the workflow's own registered id.
// Event handlers receive none. Every dispatch gets its own actions, revoked when it ends: a menu click when its promise
// settles, a workflow when `run` settles, a view when the function its `mount` returned (the host always returns one) is
// called, i.e. a view stays live while it is mounted. A reference saved past that point is denied ("revoked") with no
// policy lookup, no prompt and no raw call.
//
// A tool call is never given authority of its own and has no interactive default. The registry call carries the actions
// of the dispatch it belongs to (`ToolRegistry.invoke` requires them; absent is `no_authority`, nothing runs), and the
// handler receives a revocable CHILD of those: same context and authority, revoked when the handler settles, while the
// caller's own actions (a running workflow's) stay live; revoking the caller's actions revokes the child too.
//
// Residual risk, accepted for the MVP: a view's interactive authority lasts for its mount, so a mounted view (or code it
// leaks the actions to) can act as the user for as long as it stays mounted, not only during one click. That is
// acceptable because every confirm-class action still prompts the user at the moment it acts, and what runs without a
// prompt is limited to extension-owned tag removal (the key rule in `GuardedMail`). See architecture.md, seam
// `module-registration`. The `*Spec` types below are what the shell and
// the router see (no actions argument: the host supplies them); the `*Contribution` types are what a module registers.

/** A screen the Space shell renders. `mount` returns an optional unmount function. */
interface Presentation {
  navigationLabel?: string;
  description?: string;
  order?: number;
  category?: string;
  layout?: "standard" | "wide";
  icon?: string;
}
type Feature = "generative" | "search" | "automation" | "tools";

export interface ViewSpec extends Presentation {
  id: string;
  title: string;
  mount(target: Element): void | (() => void);
}

export interface SettingsSectionSpec extends Presentation {
  id: string;
  title: string;
  mount(target: Element): void | (() => void);
}

export interface WizardStepSpec {
  id: string;
  title: string;
  mount(target: Element): void | (() => void);
}

/**
 * `actions` are interactive: the user started this. They are revoked when the unmount function the host returns from
 * `mount` runs (a view stays live while mounted; it must not use them after it has been unmounted).
 */
export interface ViewContribution extends Presentation {
  id: string;
  title: string;
  mount(target: Element, actions: GuardedActions): void | (() => void);
}

export type SettingsSectionContribution = ViewContribution;
export type WizardStepContribution = ViewContribution;

/**
 * A tool as a module registers it: the handler additionally receives `actions`, a revocable child of the actions the
 * dispatching caller passed to `ToolRegistry.invoke` / `toAgentTools(provider, actions)` (interactive for a chat turn,
 * bound to the workflow for a workflow-driven agent), revoked when the handler's promise settles. There is no default:
 * a call without actions is refused (`no_authority`) before the handler runs. Pass `context.signal` to the guarded
 * mutations so a cancelled call never reaches a raw port.
 */
export interface ToolContribution extends Omit<ToolSpec, "handler"> {
  handler(args: Record<string, unknown>, context: ToolCallContext & { actions: GuardedActions }): Promise<ToolResult>;
}

export interface EventHandlerSpec {
  /** Event name the background router dispatches, e.g. `new-mail`. */
  event: string;
  handle(payload: unknown): void | Promise<void>;
}

/** A background workflow and its explicit allow-list of policy actions as the shell sees it (anything else is denied). */
export interface WorkflowInfo {
  id: string;
  allowedActions: readonly string[];
}

/**
 * A workflow as a module registers it. `run` receives `GuardedActions` bound to this workflow's own id, and no other,
 * revoked when `run` settles, and the JSON `input` the caller passed to `WorkflowRunner.run` (`undefined` when none).
 */
export interface WorkflowSpec extends WorkflowInfo {
  run(actions: GuardedActions, input?: unknown): void | Promise<void>;
}

/**
 * Everything a reference module contributes (Decision 10). The Space shell renders only what is
 * registered; removing a module removes its registration, nothing else changes.
 */
export interface ModuleRegistration {
  /** Matches the module directory `src/reference/<id>/`. */
  id: string;
  features?: readonly Feature[];
  views?: ViewContribution[];
  tools?: ToolContribution[];
  handlers?: EventHandlerSpec[];
  menus?: MenuContribution[];
  settingsSections?: SettingsSectionContribution[];
  wizardSteps?: WizardStepContribution[];
  workflows?: WorkflowSpec[];
  /** New-mail subscribers (background only): each judges and persists its own deliveries (`NewMailContribution`). */
  newMail?: NewMailContribution[];
  /** Durable job kinds, each run under its own workflow's authority; `workflowId` must be one of `workflows`. */
  jobs?: JobContribution[];
  /** The background side of this module's page requests (`tbas.module.<id>.*`, `BackgroundAccess.request`). */
  requests?: RequestContribution;
  /**
   * Background lifecycle hooks for the module's own state (maintenance at start, a model change, a removed permission) and "Clear all local data"
   * for what it put on messages. Consent never lives here: the host switches off the grants a change affects (`WorkflowGrants`).
   */
  lifecycle?: LifecycleContribution;
  /** Views of one displayed message, mounted by the message toolbar popup (S14). */
  messageViews?: MessageViewContribution[];
  /** Cached results of one message for the inline message panel (background only; S14). */
  insights?: InsightContribution;
}

/** A registered module as the shell sees it: frozen, with the host's authority already bound into every entry point. */
export interface RegisteredModule {
  id: string;
  features?: readonly Feature[];
  views?: readonly ViewSpec[];
  tools?: readonly ToolSpec[];
  handlers?: readonly EventHandlerSpec[];
  menus?: readonly MenuSpec[];
  settingsSections?: readonly SettingsSectionSpec[];
  wizardSteps?: readonly WizardStepSpec[];
  workflows?: readonly WorkflowInfo[];
  messageViews?: readonly MessageViewSpec[];
}

/**
 * Runs and schedules a module's OWN workflows, nothing else. There is one per module instance; it resolves a workflow
 * id only among the workflows that module registered, so a module cannot act under another module's workflow id, and the
 * `GuardedActions` a workflow receives are always bound to the id it was dispatched under (background, never interactive).
 */
export interface WorkflowRunner {
  /**
   * Runs the workflow now. Rejects for an id this module did not register, or before the module is registered, and for an
   * `input` that is not JSON (see `assertJson`). The workflow receives a structured clone of `input`, never the caller's object.
   */
  run(workflowId: string, input?: unknown): Promise<void>;
  /** Runs the workflow every `everyMinutes` (one alarm per workflow; the schedule survives event-page suspension). */
  schedule(workflowId: string, everyMinutes: number): Promise<void>;
  cancel(workflowId: string): Promise<void>;
}

/** Prompts consume the current dispatch authority. They never issue it. `expectedSignature`: the destination the page displayed, compared before every send (AC-HARD-1). */
type Dispatch = { actions: GuardedActions; expectedSignature?: ModelSignature };
interface InteractivePrompts {
  run<I, O>(request: PromptRunRequest<I, O> & Dispatch): BatchRun<O>;
  runOne<O>(request: Omit<PromptRunRequest<string, O>, "items" | "render"> & { input: string } & Dispatch): Promise<ItemResult<O>>;
}

/**
 * What a module factory receives. Mail is read-only (`MailAccess`); there is no field of type `MailActions` or
 * `McpClient` (AC-POL-5) and none that yields `GuardedActions` for an id of the caller's choosing: mutations and MCP calls
 * go through the `actions` argument of an entry point (interactive) or of a workflow's `run` (bound to that workflow), both
 * supplied by the host at dispatch and revoked when it ends. There is no raw `Scheduler`: periodic work is
 * `workflows.schedule`, which can only ever touch the module's own workflows' alarms. Later stories add fields (prompt
 * executor, indexing, ...) here. A module must not import another module.
 */
export interface ModuleContext {
  /**
   * Read-only mail. In the background a read is limited to the folders of the module's own workflows' active grants (AC-HARD-2), unless it names
   * live interactive authority of the caller's own dispatch (`{ actions }`: a page request's, a view's, a tool call's); see `ModuleMail`.
   */
  mail: ModuleMail;
  resolver: MailIdentityResolver;
  workflows: WorkflowRunner;
  records: RecordStore;
  clock: Clock;
  logger: Logger;
  /** Typed model execution over the configured generative model (AC-PROMPT-*): a module never holds a `ModelClient` or an API key. */
  promptExecutor: InteractivePrompts;
  /** Read-only: what is selected and displayed in the active mail tab (scope "selected messages" / "current folder"). */
  selection: MailSelection;
  /**
   * Starts an agent run over the configured generative model with the registry's tools, executed and gated under the
   * actions of the caller's own dispatch (`start({ actions, ... })`). A module never holds a runtime or the registry. Model
   * egress is not gated by `GuardedActions`: start a run only on an explicit user action.
   */
  agent: AgentAccess;
  /**
   * Tags a feature's results natively and cleans them up again (seam `projection-service`). Its mail effects take the
   * `GuardedActions` of the caller's dispatch; the service itself holds no authority.
   */
  projection: ProjectionService;
  /** Whether `READ_PERMISSIONS` are already granted; asks for nothing. Optional: without it a page keeps its grant control visible. */
  hasReadAccess?: () => Promise<boolean>;
  /**
   * Asks the user for the permissions reading mail needs (`READ_PERMISSIONS` only: a module cannot request anything
   * else). Call it first in a click handler, before any `await`, so the user gesture is still live (AC-PERM-3).
   */
  requestReadAccess: () => Promise<{ granted: boolean; message: string }>;
  /**
   * Semantic search over the active embedding space (seam S1, docs/architecture.md "Semantic search and the index scan"): answered by the
   * background, which embeds the query, searches the vectors and reconciles every hit. A module never holds the vector store or a provider.
   */
  search: SearchAccess;
  /**
   * The background as this module may use it: its own page requests, jobs of its own workflow kinds, unattended model access for an approval
   * of its own workflow (S21), the generative destination and its new-mail requirement. In a page everything but `request` rejects (E3').
   */
  background: BackgroundAccess;
}

/** What the composition root supplies; `ModuleHost.instantiate` adds the per-module `workflows` runner and binds `background` to the module. */
export type ModuleServices = Omit<ModuleContext, "workflows" | "promptExecutor" | "background" | "mail"> & { mail: MailAccess; promptExecutor: PromptExecutor; background: BackgroundServices };

/** Builds a module's `ModuleContext.mail` over the host's `base` mail; `ownWorkflows` lists the module's workflow ids (none before it registered). */
type ScopeModuleMail = (base: MailAccess, ownWorkflows: () => readonly string[]) => ModuleMail;

export type ModuleFactory = (context: ModuleContext) => ModuleRegistration;

const MODULE_ID = /^[a-z][a-z0-9-]*$/;

/** Declares workflow allow-lists; `DefaultExecutionPolicy` implements it. */
export interface WorkflowDeclarations {
  allowWorkflow(workflowId: string, actions: readonly string[]): void;
  hasWorkflow(workflowId: string): boolean;
}

/** Freezes a list of contributions, each reduced to the fields `pick` reads (once, by name: getters and prototype members count, nothing else is carried over). */
const frozenList = <T extends object, U extends object>(items: readonly T[] | undefined, pick: (item: T) => U): readonly U[] | undefined =>
  items === undefined ? undefined : Object.freeze(items.map((item) => Object.freeze(pick(item))));

type WorkflowRun = (actions: GuardedActions, input?: unknown) => void | Promise<void>;

/**
 * A frozen private copy of what a module handed over, taken once at `register`: validation and commit read it, and
 * `modules()` and the contribution lists return it. Mutating the caller's registration afterwards, or what the host
 * returns, changes nothing the host or the policy acts on (allow-lists included). Every contribution is copied field by
 * field by name (not by spread), so a class instance whose fields or methods live on the prototype is captured as well as
 * a plain object. The callbacks (`mount`, `handle`, `onClick`, a tool's `handler`, a workflow's `run`) are code, not
 * data: they are kept by reference, bound to the contribution they were read from so a method still sees its own `this`.
 * The entry points the shell dispatches (`mount`, `onClick`, a tool `handler`) have fresh interactive actions appended
 * per dispatch, revoked when it ends (see the header), so the registered module holds no way to obtain or keep them; each
 * workflow's `run` is returned separately, for the host to call with actions bound to that workflow's id. Each workflow
 * property (`id`, `allowedActions`, `run`) is read exactly once: the run map and the frozen record carry the same values.
 */
function snapshotRegistration(registration: ModuleRegistration, interactive: () => ActionsScope, delegate: (actions: GuardedActions) => ActionsScope): { module: RegisteredModule; runs: ReadonlyMap<string, WorkflowRun>; background: BackgroundContributions } {
  const { id, features, views, tools, handlers, menus, settingsSections, wizardSteps, workflows, messageViews } = registration;
  const background = snapshotBackground(registration);
  const defined = <T>(key: string, value: T | undefined): Record<string, T> => (value === undefined ? {} : { [key]: value });
  const mountable = (v: ViewContribution): ViewSpec => ({
    id: v.id, title: v.title, navigationLabel: v.navigationLabel, description: v.description,
    order: v.order, category: v.category, layout: v.layout, icon: v.icon,
    mount: bindMount(v.mount, v, interactive) as unknown as ViewSpec["mount"] });
  const runs = new Map<string, WorkflowRun>();
  const module = Object.freeze({
    id,
    ...defined("features", features && Object.freeze([...features])),
    ...defined("views", frozenList(views, mountable)),
    ...defined(
      "tools",
      frozenList(tools, (t): ToolSpec => {
        const policyAction = t.policyAction;
        const handler = t.handler;
        return {
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          ...(policyAction === undefined ? {} : { policyAction }),
          // The handler runs under a revocable child of the actions the dispatching caller supplied, ended when it settles
          // (the caller's own actions stay live). No actions, no run: there is no interactive fallback (fail closed).
          handler: (typeof handler === "function"
            ? async (args, context) => {
                const given = (context as Partial<ToolCallContext> | undefined)?.actions;
                if (given === undefined || given === null) throw new Error(`${t.name}: no_authority: a tool call carries the actions of its dispatch`);
                return dispatchSettling(() => delegate(given as GuardedActions), (actions) => handler.call(t, args, { ...context, actions }));
              }
            : handler) as ToolSpec["handler"],
        };
      }),
    ),
    ...defined("handlers", frozenList(handlers, (h) => ({ event: h.event, handle: bound(h.handle, h) }))),
    ...defined("menus", frozenList(menus, (m): MenuSpec => {
      const opensView = m.opensView;
      return { id: m.id, title: m.title, contexts: Object.freeze([...m.contexts]) as string[], ...(opensView === undefined ? {} : { opensView }), onClick: bindMenuClick(m.onClick, m, interactive) };
    })),
    ...defined("messageViews", frozenList(messageViews, (v): MessageViewSpec => ({ id: v.id, title: v.title, mount: bindMount(v.mount, v, interactive) as unknown as MessageViewSpec["mount"] }))),
    ...defined("settingsSections", frozenList(settingsSections, mountable)),
    ...defined("wizardSteps", frozenList(wizardSteps, mountable)),
    ...defined(
      "workflows",
      frozenList(workflows, (w): WorkflowInfo => {
        const { id: workflowId, allowedActions, run } = w;
        if (!runs.has(workflowId)) runs.set(workflowId, bound(run, w));
        return { id: workflowId, allowedActions: Object.freeze(Array.isArray(allowedActions) ? [...allowedActions] : allowedActions) as readonly string[] };
      }),
    ),
  }) as RegisteredModule;
  return { module, runs, background };
}

/** Alarm id of a scheduled workflow (the scheduler adds its own prefix). Workflow ids are unique across modules, so are these. */
export const WORKFLOW_SCHEDULE_PREFIX = "workflow:";

export class ModuleHost {
  readonly #registry: ToolRegistry;
  readonly #workflows: WorkflowDeclarations;
  readonly #guarded: GuardedActionsHost;
  readonly #scheduler: Scheduler;
  readonly #logger: Logger | undefined;
  readonly #promptFor: ((actions: GuardedActions, expectedSignature?: ModelSignature) => PromptExecutor) | undefined;
  readonly #latch: ClearLatch | undefined;
  readonly #executionLog: ExecutionLog | undefined;
  readonly #modules = new Map<string, RegisteredModule>();
  readonly #contexts = new Map<string, ModuleContext>();
  readonly #newMail: NewMailContribution[] = [];
  readonly #jobs = new Map<string, JobHandler>();
  readonly #requests = new Map<string, RequestContribution>();
  readonly #lifecycle: LifecycleContribution[] = [];
  readonly #insights: InsightContribution[] = [];
  readonly #grantors = new Map<string, (actions: GuardedActions, signal: AbortSignal) => RequestGrants>();
  readonly #scopeMail: ScopeModuleMail | undefined;
  /** Job kinds the host's own services use (`index`): no module may register a kind of that name. */
  readonly #reservedJobKinds: readonly string[];

  /** `guarded` is the privileged host: it stays in here and is never handed to a module. */
  constructor(options: { registry: ToolRegistry; workflows: WorkflowDeclarations; guarded: GuardedActionsHost; scheduler: Scheduler; logger?: Logger; executionLog?: ExecutionLog; latch?: ClearLatch; promptFor?: (actions: GuardedActions, expectedSignature?: ModelSignature) => PromptExecutor; reservedJobKinds?: readonly string[]; scopeMail?: ScopeModuleMail }) {
    this.#scopeMail = options.scopeMail;
    this.#reservedJobKinds = Object.freeze([...(options.reservedJobKinds ?? [])]);
    this.#promptFor = options.promptFor;
    this.#executionLog = options.executionLog;
    this.#latch = options.latch;
    this.#registry = options.registry;
    this.#workflows = options.workflows;
    this.#guarded = options.guarded;
    this.#scheduler = options.scheduler;
    this.#logger = options.logger;
  }

  /** Records a workflow's finish, or its failure by the error's name only (never its message). A failing log never fails the workflow. */
  async #logWorkflow(started: Promise<void> | undefined, workflowId: string, signal: AbortSignal | undefined, error?: unknown): Promise<void> {
    if (!this.#executionLog) return;
    await started;
    if (signal?.aborted) return;
    if (error === undefined) await this.#executionLog.append({ source: "workflow", event: "finish", id: workflowId });
    else await this.#executionLog.append({ source: "workflow", event: "failure", id: workflowId, failure: { kind: error instanceof Error ? error.name : "error" } });
  }

  /**
   * Builds one module: gives `factory` a context whose `workflows` runner is private to this instance, then registers
   * what it returns and binds the runner to that registration. The module can run or schedule only the workflows it
   * registered, and each runs with `GuardedActions` bound to its own id.
   */
  instantiate(factory: ModuleFactory, services: ModuleServices): void {
    let runs: ReadonlyMap<string, WorkflowRun> | undefined;
    const own = (workflowId: string): WorkflowRun => {
      if (runs === undefined) throw new Error("workflows can be run or scheduled only once the module is registered");
      const run = runs.get(workflowId);
      if (run === undefined) throw new Error(`workflow was not registered by this module: ${String(workflowId)}`);
      return run;
    };
    const runner: WorkflowRunner = Object.freeze({
      run: async (workflowId: string, input?: unknown) => {
        const run = own(workflowId);
        // The workflow gets its own validated JSON copy: later mutation by the caller reaches nothing that runs.
        const given = input === undefined ? undefined : cloneJson(input);
        const signal = this.#latch?.allSignal();
        signal?.throwIfAborted();
        const scope = this.#guarded.workflowScope(workflowId);
        signal?.addEventListener("abort", scope.revoke, { once: true });
        const end = () => {
          signal?.removeEventListener("abort", scope.revoke);
          scope.revoke();
        };
        // The start is logged without delaying the run (it must begin in this very turn, with its authority); the entries keep their order.
        const started = this.#executionLog?.append({ source: "workflow", event: "start", id: workflowId });
        // As `dispatchSettling`: a workflow that returns synchronously (or throws) loses its authority before this async
        // function yields, not a microtask later; one that returns a thenable keeps it until that settles.
        // Everything that touches what `run` returned (the `then` lookup, the settlement wiring) stays inside the guard: a
        // getter that throws there must not leave the scope live.
        let settled: Promise<unknown> | undefined;
        try {
          const outcome = run(scope.actions, given);
          if (isThenable(outcome)) settled = Promise.resolve(outcome).finally(end);
        } catch (error) {
          end();
          await this.#logWorkflow(started, workflowId, signal, error);
          throw error;
        }
        try {
          if (settled) await settled;
          else end();
        } catch (error) {
          await this.#logWorkflow(started, workflowId, signal, error);
          throw error;
        }
        await this.#logWorkflow(started, workflowId, signal);
      },
      schedule: async (workflowId: string, everyMinutes: number) => {
        own(workflowId);
        await this.#scheduler.schedule(WORKFLOW_SCHEDULE_PREFIX + workflowId, everyMinutes, () => runner.run(workflowId));
      },
      cancel: async (workflowId: string) => {
        own(workflowId);
        await this.#scheduler.cancel(WORKFLOW_SCHEDULE_PREFIX + workflowId);
      },
    });
    // Field by field, not a spread: a services object that carries more than `ModuleServices` names (a raw scheduler, say)
    // must not leak that extra authority into the context a module receives.
    const executor = (request: Dispatch) => this.#promptFor ? this.#promptFor(request.actions, request.expectedSignature) : services.promptExecutor;
    const promptExecutor: ModuleContext["promptExecutor"] = {
      run: (request) => executor(request).run(request),
      runOne: async (request) => executor(request).runOne(request),
    };
    // Bound to this module: its id is known once it registered, and only the workflows it registered may own jobs or model approvals.
    let moduleId: string | undefined;
    // The tags the module declared (`lifecycle.tagKeys`): the only ones a grant of its workflows (from a page request) may name.
    let tagKeys: readonly string[] = [];
    const background = bindBackground(services.background, () => {
      if (moduleId === undefined) throw new Error("background requests can be made only once the module is registered");
      return moduleId;
    }, (workflowId) => runs?.has(workflowId) === true);
    // AC-HARD-2: one mail view per module, scoped (background composition) to its own workflows' grants; known once it registered, none before.
    const mail = this.#scopeMail ? this.#scopeMail(services.mail, () => (runs === undefined ? [] : [...runs.keys()])) : unscopedModuleMail(services.mail);
    const context: ModuleContext = Object.freeze({ mail, resolver: services.resolver, records: services.records, clock: services.clock, logger: services.logger, promptExecutor, selection: services.selection, agent: services.agent, projection: services.projection, ...(services.hasReadAccess ? { hasReadAccess: services.hasReadAccess } : {}), requestReadAccess: services.requestReadAccess, search: services.search, background, workflows: runner });
    const registration = factory(context);
    const registered = this.#register(registration);
    runs = registered.runs;
    tagKeys = registered.tagKeys;
    moduleId = registered.id;
    this.#contexts.set(registered.id, context);
    this.#grantors.set(registered.id, (actions, signal) => requestGrants({ grants: services.background.grants, owns: (workflowId) => runs?.has(workflowId) === true, tagKeys: () => tagKeys,
      authorized: (given) => this.#guarded.owns(given, "interactive") && given.isLive() }, actions, signal));
  }

  /** The grant capability of one trusted page request to `moduleId`, bound to that request's actions (`ModuleRequests` mints it per request). */
  requestGrants(moduleId: string, actions: GuardedActions, signal: AbortSignal): RequestGrants {
    return this.#grantors.get(moduleId)?.(actions, signal) ?? NO_REQUEST_GRANTS;
  }

  /**
   * Validates the whole registration, then contributes its tools and workflow allow-lists. Atomic: every check
   * (id, duplicates, workflow shapes, tool specs, schema compilation, wire-name collisions) runs before anything is committed, and
   * nothing is registered when it throws, so a corrected registration can be retried.
   */
  register(given: ModuleRegistration): void {
    this.#register(given);
  }

  #register(given: ModuleRegistration): { id: string; runs: ReadonlyMap<string, WorkflowRun>; tagKeys: readonly string[] } {
    // The registration is read once, here: every check and the stored record below use the id of this snapshot, so an `id`
    // that answers differently on a second read (a getter) cannot pass validation as one module and be stored as another.
    const { module: registration, runs, background } = snapshotRegistration(given, () => this.#guarded.interactiveScope(), (actions) => this.#guarded.delegate(actions));
    const { id } = registration;
    if (typeof id !== "string" || !MODULE_ID.test(id)) throw new Error(`invalid module id: ${JSON.stringify(id)}`);
    if (this.#modules.has(id)) throw new Error(`module already registered: ${id}`);
    const tools = registration.tools ?? [];
    const workflows = registration.workflows ?? [];
    const toolNames = tools.map((t) => t.name);
    for (const [i, name] of toolNames.entries()) if (this.#registry.get(name) || toolNames.indexOf(name) !== i) throw new Error(`module ${id}: duplicate tool name: ${name}`);
    const workflowIds = workflows.map((w) => w.id);
    for (const [i, wid] of workflowIds.entries()) {
      if (typeof wid !== "string" || wid === "") throw new Error(`module ${id}: workflow id must not be empty`);
      if (this.#workflows.hasWorkflow(wid) || workflowIds.indexOf(wid) !== i) throw new Error(`module ${id}: duplicate workflow id: ${wid}`);
    }
    for (const wf of workflows) if (!Array.isArray(wf.allowedActions)) throw new Error(`module ${id}: workflow ${wf.id}: allowedActions must be an array`);
    for (const wid of workflowIds) if (typeof runs.get(wid) !== "function") throw new Error(`module ${id}: workflow ${wid}: run must be a function`);
    // A job kind is one of the module's own workflows (its runs get that workflow's authority), and a kind exists once.
    checkBackground(id, background, workflowIds, (kind) => this.#jobs.has(kind) || this.#reservedJobKinds.includes(kind), (key) => this.#lifecycle.some((l) => l.tagKeys?.some(other => overlap(key, other)) === true));
    // The only step that can still fail for a tool-level reason (spec shape, wire-name collision) is atomic itself;
    // the workflow declarations below cannot fail after the checks above.
    try {
      this.#registry.registerAll(tools);
    } catch (error) {
      throw new Error(`module ${id}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    for (const wf of workflows) this.#workflows.allowWorkflow(wf.id, wf.allowedActions);
    for (const job of background.jobs) this.#jobs.set(job.workflowId, moduleJobHandler(job));
    this.#newMail.push(...background.newMail);
    if (background.requests !== undefined) this.#requests.set(id, background.requests);
    if (background.lifecycle !== undefined) this.#lifecycle.push(background.lifecycle);
    if (background.insights !== undefined) this.#insights.push(background.insights);
    // The registry keeps its own frozen copies of the tools; the module record exposes those, not the caller's objects.
    const stored: RegisteredModule = registration.tools === undefined ? registration : Object.freeze({ ...registration, tools: Object.freeze(tools.map((t) => this.#registry.get(t.name) ?? t)) as readonly ToolSpec[] }) as RegisteredModule;
    this.#modules.set(id, stored);
    this.#logger?.info("module registered", { id });
    return { id, runs, tagKeys: background.lifecycle?.tagKeys ?? [] };
  }

  /**
   * The context each registered module's factory received, by module id: for the composition root and tests (AC-MAIL-1
   * iterates it so every module story inherits the read-only-mail check). Never handed to a module.
   */
  contexts(): ReadonlyMap<string, ModuleContext> {
    return new Map(this.#contexts);
  }

  modules(): RegisteredModule[] {
    return [...this.#modules.values()];
  }

  /** UI requirements only. This never grants access to a service. */
  features(): readonly Feature[] {
    return [...new Set(this.modules().flatMap(m => m.features ?? []))];
  }

  views(): ViewSpec[] {
    return this.modules().flatMap((m) => m.views ?? []).sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  }

  menus(): MenuSpec[] {
    return this.modules().flatMap((m) => m.menus ?? []);
  }

  /** The menus with the id of the module that registered each (the shell opens `opensView` of that module). */
  moduleMenus(): Array<{ moduleId: string; menu: MenuSpec }> {
    return this.modules().flatMap((m) => (m.menus ?? []).map((menu) => ({ moduleId: m.id, menu })));
  }

  messageViews(): MessageViewSpec[] {
    return this.modules().flatMap((m) => m.messageViews ?? []);
  }

  /** The inline panel's cached-result lookups modules registered (background composition only). */
  insights(): InsightContribution[] {
    return [...this.#insights];
  }

  settingsSections(): SettingsSectionSpec[] {
    return this.modules().flatMap((m) => m.settingsSections ?? []).sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  }

  wizardSteps(): WizardStepSpec[] {
    return this.modules().flatMap((m) => m.wizardSteps ?? []);
  }

  /** The new-mail subscribers modules registered, for the background composition to add to its dispatcher before it subscribes. */
  newMailSubscribers(): NewMailContribution[] {
    return [...this.#newMail];
  }

  /** The job kinds modules registered (kind = the owning workflow id), for the background composition's runner. */
  jobHandlers(): JobHandler[] {
    return [...this.#jobs.values()];
  }

  /** Whether `kind` is a module job kind: its runs get a fresh scope of the workflow of the same id. */
  ownsJobKind(kind: string): boolean {
    return this.#jobs.has(kind);
  }

  /** The lifecycle hooks modules registered, for the background composition (`moduleLifecycle`). */
  lifecycleHooks(): LifecycleContribution[] {
    return [...this.#lifecycle];
  }

  /** The request handler of a module (`tbas.module.<id>.*`), for the background router only. */
  requestHandler(moduleId: string): RequestContribution | undefined {
    return this.#requests.get(moduleId);
  }

  handlers(event: string): EventHandlerSpec[] {
    return this.modules().flatMap((m) => (m.handlers ?? []).filter((h) => h.event === event));
  }
}
