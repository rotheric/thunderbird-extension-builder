import { overlap } from "./tag-ownership";
import type { JsonValue, Logger, MailFolderRef, MailMessage, MailRef, NewMailEvent, UserConfirmation } from "../domain";
import { DEFAULT_RESULT_TAG_KEY, cloneJson, isExtensionTagKey, untilAborted } from "../domain";
import { BackgroundModuleHost, BackgroundRequests } from "./background-module-host";
import type { ClearGate } from "./clear-latch";
import type { ModelSignature } from "./endpoint-setup";
import type { ActionsScope, GuardedActions } from "./guarded-actions";
import type { JobBatchContext, JobBatchResult, JobHandler, JobView } from "./job-runner";
import { BatchCappedError } from "./job-contracts";
import { WORK_SETTLE_GRACE_MS, settledWithin } from "./workflow-models";
import type { GrantOutcome, GrantSpec, GrantStatus, RevokeOutcome } from "./workflow-grants";
import type { WorkflowRequest, WorkflowServices } from "./workflow-models";

// Background work a reference module registers (docs/architecture.md, "Primitives and rules for module authors"). A module never sees the
// dispatcher, the job runner, `WorkflowModels` or the request router: it CONTRIBUTES a new-mail subscriber, a durable job kind and a request
// handler, and it uses `ModuleContext.background`, which the host binds to the module's own id and workflow ids. Composition wires the
// contributions generically (Decision 10: a module is named only in its own block).

/** A new-mail subscriber (seam `new-mail-dispatch`, S18d): its own arrival snapshot, eligibility per page and delivery, and its folder requirement. */
export interface NewMailContribution<A = unknown> {
  /** Whether this subscriber needs `monitorAllFolders` now (AC-CLS-5). Re-read on `BackgroundAccess.newMailChanged()`. A rejection counts as `true`. */
  monitorAllFolders(): Promise<boolean>;
  /** Called synchronously at the raw event, before pagination: start reading this subscriber's approval here. */
  arrive(): A;
  eligible(folder: MailFolderRef, arrival: A): Promise<boolean>;
  /** Make the delivery durable (a job) before any model work; never call a model inline. */
  handle(event: NewMailEvent, arrival: A): Promise<unknown>;
}

/** A durable job kind (S18a): its runs execute under a fresh scope of the module's own workflow `workflowId`, which is also the job kind. */
export interface JobContribution {
  workflowId: string;
  handler: Omit<JobHandler, "kind">;
}

/** What a request handler receives: fresh interactive authority for this request only, and a signal that fires on cancel, timeout and Clear all. */
export interface ModuleRequestContext {
  actions: GuardedActions;
  signal: AbortSignal;
  /** When the request times out (`Date.now()` time, ms): a handler bounds a wait after its last effect by what is left, so a committed change is answered. */
  deadline: number;
  /**
   * The only way to grant consent (S25): minted for this trusted page request. It grants only while this request's actions (host-minted,
   * interactive) are live, so it refuses once the request ended; background code (a job, an arrival, a lifecycle hook) has no grant path.
   */
  grants: RequestGrants;
  /**
   * Sends an interim result to the page that is waiting for this request (S14: a chat turn's deltas): best effort, in order, never after the request
   * settled. The page receives it through the `onProgress` it passed to `BackgroundAccess.request`; the request's answer stays the authoritative result.
   */
  progress(data: JsonValue): void;
}

/** A page request's grant capability: the host mints the identity, writes the grant pending and activates it only if its final checks pass. */
export interface RequestGrants {
  grant(workflowId: string, spec: GrantSpec, options: { expectedRevision: number }): Promise<GrantOutcome>;
}

/**
 * Mints a request's grant capability. `authorized(actions)` must hold at each call: the host minted the actions, of kind interactive, and they are
 * live. Otherwise it rejects (`no_authority`) and writes nothing. Workflows must be the module's own; the tag one of its declared `tagKeys`.
 */
export function requestGrants(deps: { grants: Pick<BackgroundServices["grants"], "grant">; owns: (workflowId: string) => boolean; tagKeys: () => readonly string[]; authorized: (actions: GuardedActions) => boolean }, actions: GuardedActions, signal: AbortSignal): RequestGrants {
  return Object.freeze({
    grant: async (workflowId: string, spec: GrantSpec, options: { expectedRevision: number }) => {
      if (signal.aborted || !deps.authorized(actions)) throw new Error("no_authority: a grant needs the live interactive authority of a trusted page request");
      if (typeof workflowId !== "string" || !deps.owns(workflowId)) throw new Error(`workflow was not registered by this module: ${String(workflowId)}`);
      // The same authority is checked again inside the final atomic step: a grant left un-awaited cannot activate after its request settled.
      const live = () => !signal.aborted && deps.authorized(actions);
      return deps.grants.grant(workflowId, cloneJson(spec as never) as unknown as GrantSpec, { expectedRevision: Number(options?.expectedRevision), tagKeys: deps.tagKeys(), signal, live });
    },
  });
}

/** Outside a request (or a module without one): no grant. */
export const NO_REQUEST_GRANTS: RequestGrants = Object.freeze({ grant: async () => Promise.reject(new Error("no_authority: a grant needs a trusted page request")) });

/** A module's background request handler for `tbas.module.<id>.*` from the extension's own pages. Validate the payload; answer JSON. */
export interface RequestContribution {
  handle(request: { type: string } & Record<string, unknown>, context: ModuleRequestContext): Promise<JsonValue>;
  /**
   * Deadlines of request types that may take longer than the default 30 s (a chat turn, a batch of model calls), in ms, each clamped to
   * `MODULE_REQUEST_MAX_MS`. Such a request keeps the event page alive while it runs (`keepAliveWhile`).
   */
  deadlines?: Readonly<Record<string, number>>;
}

/** The longest deadline a module request may declare. */
export const MODULE_REQUEST_MAX_MS = 5 * 60_000;
/** The deadline of a module request type that declares none. */
export const MODULE_REQUEST_DEFAULT_MS = 30_000;

/** What a message display panel may show of a message (S14): cached results only, never computed for the panel, never a model call. */
export interface Insight {
  title: string;
  text: string;
}

/**
 * A module's cached result for one message, for the inline panel. Background only; it is given no authority. `read` is the host's read of exactly
 * the displayed message (the ref the host resolved for the asking tab, not limited to a grant's folders: AC-HARD-2), refused once the lookup settled;
 * the module's own `mail` reads under the background scope.
 */
export interface InsightContribution {
  cached(ref: MailRef, options: { signal: AbortSignal; read: (options?: { countCopies?: boolean }) => Promise<MailMessage | null> }): Promise<Insight | undefined>;
}

/**
 * Background lifecycle hooks of a module (background only). Each is called by the background composition, never by a page, and a failure of one
 * is logged and changes nothing else.
 */
export interface LifecycleContribution {
  /**
   * The background started (each time its composition is built, an event-page wake included): the module's own maintenance. Consent needs nothing
   * here: the host re-checks its grants (`background.grants`) at start, and a module keeps no consent record of its own (S25).
   */
  started?(options: { signal: AbortSignal }): Promise<void>;
  /** The extension-owned tag keys (`tbas_...`) this module applies: the only keys `clearMailEffects` may remove. Required with `clearMailEffects`. */
  tagKeys?: readonly string[];
  /**
   * The generative model configuration was saved or removed (committed), after the host switched off every grant bound to another model. For a
   * module's own state that follows the model (a cache, a view); never for consent. `signal` fires at the deadline.
   */
  modelChanged?(options: { signal: AbortSignal }): Promise<void>;
  /**
   * A permission was removed (`permissions.onRemoved`, AC-PERM-2), after the host refused, and switched off for good, every grant that needed it
   * (`WorkflowGrants`). For a module's own state that follows the permission; never for consent.
   */
  permissionsRemoved?(removed: ModulePermissionRemoval, options: { signal: AbortSignal }): Promise<void>;
  /**
   * "Clear all local data", right after the projection cleanup: remove what this module itself put on messages, from its own ledger. `actions` are
   * minted for this call alone, allow nothing but `mail_untag` of `tagKeys`, and are revoked when it settles or at the deadline (`signal`).
   * Work through the ledger in `cleanupChunks`, check `signal` before each removal and each ledger delete, delete an entry once its tag is removed
   * and leave every unfinished one in place, so every attempt makes durable progress. Resolves how many it could not remove; those are kept on the
   * messages and counted as left, and the clear stops before deleting anything unless it is forced, exactly as for the projection's result tags; a
   * hook that rejects counts as one tag left. A hook still running at the clear's 30 s deadline makes the clear `cleanup_cut_off`: nothing is
   * deleted, and the user can retry or run a freshly ticked `leaveTags` clear, which skips this hook.
   */
  clearMailEffects?(actions: GuardedActions, options: { signal: AbortSignal }): Promise<{ removed: number; remaining: number }>;
}

/** What a module learns of a permission removal: the removed API permissions and origins, and whether they cover the generative endpoint now configured. */
export interface ModulePermissionRemoval {
  permissions: readonly string[];
  origins: readonly string[];
  generativeOriginRemoved: boolean;
}

/** How long one lifecycle hook may take; at the deadline its signal fires, its actions are revoked and the caller goes on without it. */
const LIFECYCLE_HOOK_TIMEOUT_MS = 30_000;

/** Thrown by `BackgroundAccess.request` in the background: a module's request handler answers its pages only, never the module's own background code. */
export class BackgroundSelfRequestError extends Error {
  override readonly name = "BackgroundSelfRequestError";
  constructor() {
    super("a module's background requests come from its pages only: background code calls its own functions, under its own (workflow) authority");
  }
}

/**
 * The generative destination as a page may show it: the signature an approval binds and one display line without credentials. `permitted`: the
 * extension holds the host permission of its endpoint now (read live, not from the configuration), so a send to it could be made.
 */
interface ModelDestination {
  signature: ModelSignature;
  text: string;
  permitted: boolean;
}

/** What a module uses of the background (`ModuleContext.background`), bound by the host to the module's own id and workflow ids. */
export interface BackgroundAccess {
  /**
   * Asks the module's own request handler, from one of the extension's pages: a trusted runtime message, answered in the background under fresh
   * interactive authority for that request. Resolves with its JSON answer. In the background it rejects `BackgroundSelfRequestError` and the handler
   * is not called: interactive authority stands for a user gesture on a page, so a job, a new-mail handler or any other background code must never
   * obtain it this way (that would be model egress nobody asked for). `signal`: aborting it rejects at once and asks the background to cancel the
   * request (`cancel` is reserved). A page passes it so Cancel and unmount stop work already sent.
   */
  request(type: string, payload?: Record<string, JsonValue>, options?: { signal?: AbortSignal; onProgress?: (data: JsonValue) => void }): Promise<JsonValue>;
  /** Persists a job of the module's own kind (`workflowId`) before any model work; the same id again is the same job. */
  listJobs?(kind: string): Promise<JobView[]>;
  cancelJob?(kind: string, id: string): Promise<JobView | undefined>;
  submitJob(workflowId: string, spec: { id: string; params: JsonValue }): Promise<JobView>;
  /** Lends unattended model access for one delivery under the active grant `approvalId` of one of the module's own workflows (S21, `WorkflowModels.run`). */
  runModels<T>(request: WorkflowRequest, work: (services: WorkflowServices) => Promise<T>): Promise<T>;
  /** The configured generative destination with no request to it; `undefined` when none is configured. */
  modelDestination(): Promise<ModelDestination | undefined>;
  /** The module's new-mail requirement may have changed: recompute the shared listener's folder union. */
  newMailChanged(): Promise<void>;
  /**
   * The host's consent records for the module's own workflows (`WorkflowGrants`, S25). No `grant` here: only a trusted page request can grant
   * (`ModuleRequestContext.grants`). `revoke` stays reachable from background code by design: it only takes consent away (a module may switch
   * its own workflow off, say when it can no longer do its work), so it needs no user authority.
   */
  grants: ModuleGrants;
}

/** A module's view of its workflows' grants. */
interface ModuleGrants {
  status(workflowId: string): Promise<GrantStatus>;
  revoke(workflowId: string, options: { expectedRevision: number }): Promise<RevokeOutcome>;
}

/** What composition supplies, unbound: the host narrows it to one module (`bindBackground`). */
export interface BackgroundServices {
  /** `options.onProgress` receives the interim results the background sends for this request (a page's send only; see `PageRelay`). */
  send(message: { type: string } & Record<string, JsonValue>, options?: { onProgress?: (data: JsonValue) => void }): Promise<unknown>;
  listJobs?(kind: string): Promise<JobView[]>;
  cancelJob?(kind: string, id: string): Promise<JobView | undefined>;
  submitJob(kind: string, spec: { id: string; params: JsonValue }): Promise<JobView>;
  runModels<T>(request: WorkflowRequest, work: (services: WorkflowServices) => Promise<T>): Promise<T>;
  modelDestination(): Promise<ModelDestination | undefined>;
  newMailChanged(): Promise<void>;
  grants: {
    status(workflowId: string): Promise<GrantStatus>;
    grant(workflowId: string, spec: GrantSpec, options: { expectedRevision: number; tagKeys: readonly string[]; signal?: AbortSignal; live?: () => boolean }): Promise<GrantOutcome>;
    revoke(workflowId: string, options: { expectedRevision: number }): ReturnType<ModuleGrants["revoke"]>;
  };
}

/** The namespace of a module's page requests. */
export const MODULE_REQUEST_PREFIX = "tbas.module.";

/** A message in the `tbas.module.*` namespace (a module's page request). */
export const isModuleMessage = (message: unknown): boolean => typeof message === "object" && message !== null && typeof (message as { type?: unknown }).type === "string" && (message as { type: string }).type.startsWith(MODULE_REQUEST_PREFIX);

/** The background `send`: refuses every request (see `BackgroundAccess.request`). Only `browser.runtime.onMessage` from an extension page reaches `ModuleRequests`. */
export const refuseBackgroundSelfRequest: BackgroundServices["send"] = () => Promise.reject(new BackgroundSelfRequestError());

/** The reserved request type that cancels a module's live request (`target`: its id). */
const CANCEL_TYPE = "cancel";

/** `services` narrowed to module `moduleId`: requests go to its own namespace, jobs and model access only under workflow ids it registered. */
export function bindBackground(services: BackgroundServices, moduleId: () => string, owns: (workflowId: string) => boolean): BackgroundAccess {
  const own = (workflowId: unknown): string => {
    if (typeof workflowId !== "string" || !owns(workflowId)) throw new Error(`workflow was not registered by this module: ${String(workflowId)}`);
    return workflowId;
  };
  return Object.freeze({
    async request(type: string, payload: Record<string, JsonValue> = {}, options: { signal?: AbortSignal; onProgress?: (data: JsonValue) => void } = {}) {
      if (!/^[a-z][a-z0-9-]*$/.test(type) || type === CANCEL_TYPE) throw new Error(`invalid request type: ${type}`);
      const body = cloneJson(payload) as Record<string, JsonValue>;
      const id = moduleId();
      const { signal } = options;
      signal?.throwIfAborted();
      // Random, not a per-page counter: every page mints ids on its own, and the background (and each page's relay) keys requests by them.
      const requestId = `${id}-${crypto.randomUUID()}`;
      const onProgress = typeof options.onProgress === "function" ? options.onProgress : undefined;
      const answer = services.send({ ...body, type: `${MODULE_REQUEST_PREFIX}${id}.${type}`, id: requestId }, onProgress === undefined ? undefined : { onProgress });
      if (signal === undefined) return (await answer) as JsonValue;
      // Aborted: rejects now (a late answer is dropped) and asks the background to stop the request; the cancel's own answer does not matter.
      const cancel = () => void services.send({ type: `${MODULE_REQUEST_PREFIX}${id}.${CANCEL_TYPE}`, target: requestId }).catch(() => undefined);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        return (await untilAborted(answer, signal)) as JsonValue;
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    },
    listJobs: async (kind: string) => services.listJobs?.(own(kind)) ?? [],
    cancelJob: async (kind: string, id: string) => services.cancelJob?.(own(kind), id),
    submitJob: async (workflowId: string, spec: { id: string; params: JsonValue }) => services.submitJob(own(workflowId), { id: String(spec.id), params: cloneJson(spec.params) }),
    runModels: async <T>(request: WorkflowRequest, work: (services: WorkflowServices) => Promise<T>): Promise<T> => {
      own(request?.workflowId);
      return services.runModels({ workflowId: request.workflowId, approvalId: String(request.approvalId), refs: request.refs, signal: request.signal }, work);
    },
    modelDestination: () => services.modelDestination(),
    newMailChanged: () => services.newMailChanged(),
    grants: Object.freeze({
      status: async (workflowId: string) => services.grants.status(own(workflowId)),
      revoke: async (workflowId: string, options: { expectedRevision: number }) => services.grants.revoke(own(workflowId), { expectedRevision: options.expectedRevision }),
    }),
  });
}

/** A registration's background contributions, read once (see `snapshotRegistration`): the callbacks bound to the object they were read from. */
export interface BackgroundContributions {
  newMail: readonly NewMailContribution[];
  jobs: readonly JobContribution[];
  requests: RequestContribution | undefined;
  lifecycle: LifecycleContribution | undefined;
  insights: InsightContribution | undefined;
}

const bind = <F>(fn: F, owner: object): F => (typeof fn === "function" ? (fn.bind(owner) as F) : fn);

/** Reads the background fields of a registration once, field by field (a prototype method is captured as well as an own one). */
export function snapshotBackground(registration: { newMail?: NewMailContribution[]; jobs?: JobContribution[]; requests?: RequestContribution; lifecycle?: LifecycleContribution; insights?: InsightContribution }): BackgroundContributions {
  const { newMail, jobs, requests, lifecycle, insights } = registration;
  const deadlines = requests?.deadlines;
  const hook = <K extends keyof LifecycleContribution>(key: K): Partial<LifecycleContribution> => (lifecycle?.[key] === undefined ? {} : { [key]: bind(lifecycle[key], lifecycle) });
  return {
    newMail: Object.freeze((newMail ?? []).map((n) => Object.freeze({ monitorAllFolders: bind(n.monitorAllFolders, n), arrive: bind(n.arrive, n), eligible: bind(n.eligible, n), handle: bind(n.handle, n) }))),
    jobs: Object.freeze((jobs ?? []).map((j) => Object.freeze({ workflowId: j.workflowId, handler: j.handler }))),
    requests: requests === undefined ? undefined : Object.freeze({ handle: bind(requests.handle, requests), ...(deadlines === undefined ? {} : { deadlines: Object.freeze({ ...deadlines }) }) }),
    insights: insights === undefined ? undefined : Object.freeze({ cached: bind(insights.cached, insights) }),
    lifecycle: lifecycle === undefined ? undefined : Object.freeze({ ...hook("started"), ...hook("modelChanged"), ...hook("permissionsRemoved"), ...hook("clearMailEffects"), ...(lifecycle.tagKeys === undefined ? {} : { tagKeys: Object.freeze(Array.isArray(lifecycle.tagKeys) ? [...lifecycle.tagKeys] : lifecycle.tagKeys) }) }),
  };
}

/** Throws for a malformed background contribution (before anything of the registration is committed). */
export function checkBackground(id: string, background: BackgroundContributions, workflowIds: readonly string[], kindTaken: (kind: string) => boolean, tagKeyTaken: (key: string) => boolean = () => false): void {
  for (const [i, job] of background.jobs.entries()) {
    if (!workflowIds.includes(job.workflowId) || kindTaken(job.workflowId) || background.jobs.findIndex((j) => j.workflowId === job.workflowId) !== i) throw new Error(`module ${id}: job ${String(job.workflowId)} must name one of its own workflows, once`);
    if (typeof job.handler?.runBatch !== "function") throw new Error(`module ${id}: job ${job.workflowId}: runBatch must be a function`);
  }
  for (const n of background.newMail) if (![n.monitorAllFolders, n.arrive, n.eligible, n.handle].every((f) => typeof f === "function")) throw new Error(`module ${id}: a new-mail subscriber needs monitorAllFolders, arrive, eligible and handle`);
  if (background.requests !== undefined && typeof background.requests.handle !== "function") throw new Error(`module ${id}: requests.handle must be a function`);
  const deadlines = background.requests?.deadlines;
  if (deadlines !== undefined && !Object.values(deadlines).every((ms) => Number.isSafeInteger(ms) && ms > 0)) throw new Error(`module ${id}: requests.deadlines must be positive integers (ms)`);
  if (background.insights !== undefined && typeof background.insights.cached !== "function") throw new Error(`module ${id}: insights.cached must be a function`);
  const { lifecycle } = background;
  if (lifecycle !== undefined && ![lifecycle.started, lifecycle.modelChanged, lifecycle.permissionsRemoved, lifecycle.clearMailEffects].every((f) => f === undefined || typeof f === "function")) throw new Error(`module ${id}: lifecycle hooks must be functions`);
  const keys = lifecycle?.tagKeys;
  if (keys !== undefined && (!Array.isArray(keys) || !keys.every((k) => typeof k === "string" && (isExtensionTagKey(k) || /^tbas_[a-z0-9_]+_\*$/.test(k))))) throw new Error(`module ${id}: lifecycle.tagKeys must be extension-owned tag keys (tbas_...)`);
  if (lifecycle?.clearMailEffects !== undefined && (keys === undefined || keys.length === 0)) throw new Error(`module ${id}: lifecycle.clearMailEffects needs the tagKeys it removes`);
  // A tag key has one owner: a module's cleanup never removes the projection's result tag or another module's tag.
  for (const [i, key] of (keys ?? []).entries()) {
    if (overlap(key, DEFAULT_RESULT_TAG_KEY) || tagKeyTaken(key) || keys!.slice(0, i).some(other => overlap(key, other))) throw new Error(`module ${id}: lifecycle tag key ${key} is the projection's or another module's, or declared twice`);
  }
}

interface LifecycleOptions {
  /** Mints the narrowed actions of one `clearMailEffects` call (`GuardedActionsHost.untagScope`). */
  untagScope(tagKeys: readonly string[]): ActionsScope;
  logger?: Pick<Logger, "warn">;
  timeoutMs?: number;
  /** The clear latch: `started`, `modelChanged` and `permissionsRemoved` are told to stop (their signal fires) when a Clear all begins. */
  latch?: Pick<ClearGate, "allSignal">;
}

/** Runs one hook under its own deadline: it is handed the signal, and the wait for it ends at the deadline even if it ignores that signal. */
async function bounded<T>(timeoutMs: number, outer: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = outer ? AbortSignal.any([outer, deadline]) : deadline;
  return untilAborted(Promise.resolve().then(() => run(signal)), signal);
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : "error");

/** A cleanup report is two non-negative safe integers; anything else is not trusted (logged, and counted as one tag left). */
const isCount = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

/**
 * Every module's lifecycle hooks, for the background composition. No member rejects: each hook runs under its own deadline
 * (`LIFECYCLE_HOOK_TIMEOUT_MS`), and a hook that fails or overruns is logged and the next one still runs.
 * - `started`: once, when the background composition is built.
 * - `modelChanged`: after a generative model save or removal (`EndpointOps.onConfigChanged`).
 * - `permissionsRemoved`: after `permissions.onRemoved` (`PermissionWatcher`).
 *   These three are also told to stop (their signal fires) when a Clear all begins (`latch`), so their writes recreate nothing after it.
 * - `clearMailEffects`: inside "Clear all local data". Each hook gets its own `untagScope(tagKeys)`, revoked when it settles; one that fails
 *   or reports something other than counts counts as one tag left, so the clear stops before deleting anything unless it is forced. The clear's
 *   deadline (`given.signal`) fires before this one, so a hook still running then makes the clear `cleanup_cut_off`.
 */
export function moduleLifecycle(hooks: () => readonly LifecycleContribution[], options: LifecycleOptions) {
  const { logger } = options;
  const timeoutMs = options.timeoutMs ?? LIFECYCLE_HOOK_TIMEOUT_MS;
  /** Runs `call` for every hook that defines it, one after the other; a failure is logged with `what` and the next one still runs. */
  const each = async (what: string, call: (hook: LifecycleContribution) => ((signal: AbortSignal) => Promise<void>) | undefined): Promise<void> => {
    // Captured before the first hook: a maintenance pass that began before a Clear all writes nothing after it (AC-HARD-5).
    const cleared = options.latch?.allSignal?.();
    for (const hook of hooks()) {
      const run = call(hook);
      if (run === undefined) continue;
      try {
        await bounded(timeoutMs, cleared, run);
      } catch (error) {
        logger?.warn(what, { errorName: errorName(error) });
      }
    }
  };
  return {
    started: (): Promise<void> => each("a module could not re-check its approval when the background started", (hook) => hook.started && ((signal) => hook.started!({ signal }))),
    modelChanged: (): Promise<void> =>
      each("a module could not re-check its approval after the generative model changed", (hook) => hook.modelChanged && ((signal) => hook.modelChanged!({ signal }))),
    permissionsRemoved: (removed: ModulePermissionRemoval): Promise<void> => {
      const given = Object.freeze({ permissions: Object.freeze([...removed.permissions]), origins: Object.freeze([...removed.origins]), generativeOriginRemoved: removed.generativeOriginRemoved });
      return each("a module could not re-check its approval after a permission was removed", (hook) => hook.permissionsRemoved && ((signal) => hook.permissionsRemoved!(given, { signal })));
    },
    async clearMailEffects(given: { signal?: AbortSignal } = {}): Promise<{ removed: number; remaining: number }> {
      const total = { removed: 0, remaining: 0 };
      for (const hook of hooks()) {
        if (hook.clearMailEffects === undefined) continue;
        const scope = options.untagScope(hook.tagKeys ?? []);
        try {
          const r = await bounded(timeoutMs, given.signal, (signal) => hook.clearMailEffects!(scope.actions, { signal }));
          if (!isCount(r?.removed) || !isCount(r?.remaining)) {
            logger?.warn("a module reported its tag cleanup in a form that is not two counts; it counts as one tag left");
            total.remaining += 1;
            continue;
          }
          total.removed += r.removed;
          total.remaining += r.remaining;
        } catch (error) {
          logger?.warn("a module could not remove its tags while clearing local data", { errorName: errorName(error) });
          total.remaining += 1;
        } finally {
          scope.revoke();
        }
      }
      return total;
    },
  };
}

/** How long one module job batch may keep the event page alive. */
export const MODULE_BATCH_CAP_MS = 5 * 60_000;

/**
 * A module job handler whose every batch runs under `keepAlive` (the composition passes `keepAliveWhile`): the event page is not stopped while a
 * batch awaits, a slow model call say, which would otherwise end the page mid-batch and repeat the batch on every wake. Bounded: at `capMs` the
 * batch's signal is aborted and it gets `graceMs` to settle; then the beat stops and the run ends with `BatchCappedError` (carrying the batch when
 * it is still pending), which the runner handles (see there), so a batch that never settles cannot keep the page alive for ever. Once the cap fired
 * the run always ends so, even when the batch resolves or rejects within the grace: a late result commits no checkpoint and is no failure.
 */
export function keptAliveJobHandler(handler: JobHandler, keepAlive: <T>(work: () => Promise<T>) => Promise<T>, capMs = MODULE_BATCH_CAP_MS, graceMs = WORK_SETTLE_GRACE_MS): JobHandler {
  return Object.freeze({
    ...handler,
    runBatch: (context: JobBatchContext): Promise<JobBatchResult> => {
      const cap = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const batch = handler.runBatch({ ...context, signal: AbortSignal.any([context.signal, cap.signal]) });
      // At the cap the batch is told to stop and given the grace to do so (the beat goes on meanwhile: a write it has under way may land).
      const capped = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          cap.abort(new BatchCappedError());
          void settledWithin(batch, graceMs).then((settled) => reject(new BatchCappedError(settled ? undefined : batch)));
        }, capMs);
      });
      // Once the cap fired the run ends with `BatchCappedError` whatever the batch does in the grace: a late result commits no checkpoint, and the
      // rejection its abort causes is no failure of the job.
      const own = batch.then((result) => (cap.signal.aborted ? capped : result), (error: unknown) => (cap.signal.aborted ? capped : Promise.reject(error)));
      return keepAlive(() => Promise.race([own, capped])).finally(() => clearTimeout(timer));
    },
  });
}

/** The job runner's view of a module job: the contribution's handler under the kind of its workflow. Its `this` stays the contribution's. */
export function moduleJobHandler(contribution: JobContribution): JobHandler {
  const { workflowId, handler } = contribution;
  const call = <K extends keyof Omit<JobHandler, "kind">>(key: K) => (typeof handler[key] === "function" ? { [key]: (handler[key] as (...a: unknown[]) => unknown).bind(handler) } : {});
  return Object.freeze({
    kind: workflowId,
    runBatch: (context: JobBatchContext): Promise<JobBatchResult> => handler.runBatch(context),
    ...call("release"),
    ...call("completed"),
    ...call("identity"),
    ...call("rebuildParams"),
    ...call("sweep"),
    ...call("describe"),
  }) as JobHandler;
}

type ModuleResponse = JsonValue;

/** Routes `tbas.module.<id>.<type>` from trusted pages to the module's handler, under `BackgroundModuleHost`: fresh interactive authority, a deadline, settlement. */
export class ModuleRequests extends BackgroundRequests<ModuleResponse> {
  readonly #host: BackgroundModuleHost;

  readonly #grants: (moduleId: string, actions: GuardedActions, signal: AbortSignal) => RequestGrants;

  readonly #authority: (confirmation?: UserConfirmation) => ActionsScope;
  readonly #confirmation: ((requestId: string) => UserConfirmation) | undefined;
  readonly #progress: ((requestId: string) => (data: JsonValue) => void) | undefined;
  readonly #keepAlive: <T>(work: () => Promise<T>) => Promise<T>;
  readonly #timeoutMs: number;
  /** The module of each live request (by id): a cancel stops only a request of its own module, whatever the ids look like. */
  readonly #owners = new Map<string, string>();

  /** Interactive requests can retain messages from several accounts across calls. */
  readonly #accountSignal: (() => AbortSignal) | undefined;

  /**
   * `grants` mints the grant capability of one request (`ModuleHost.requestGrants`); without it no request can grant. `confirmation` is who a
   * request's confirm-class actions ask (`relayConfirmation`: the page that sent it); without it, the authority's own. `keepAlive` keeps the event
   * page alive around a request whose type declares a deadline longer than the default.
   */
  constructor(private readonly handlers: (moduleId: string) => RequestContribution | undefined, options: { accountSignal?: () => AbortSignal; authority: (confirmation?: UserConfirmation) => ActionsScope; latch?: ClearGate; timeoutMs?: number; grants?: (moduleId: string, actions: GuardedActions, signal: AbortSignal) => RequestGrants; confirmation?: (requestId: string) => UserConfirmation; progress?: (requestId: string) => (data: JsonValue) => void; keepAlive?: <T>(work: () => Promise<T>) => Promise<T> }) {
    super(MODULE_REQUEST_PREFIX, () => ({ ok: false, error: "forbidden" }));
    this.#accountSignal = options.accountSignal;
    this.#grants = options.grants ?? (() => NO_REQUEST_GRANTS);
    this.#authority = options.authority;
    this.#confirmation = options.confirmation;
    this.#progress = options.progress;
    this.#keepAlive = options.keepAlive ?? ((work) => work());
    this.#timeoutMs = options.timeoutMs ?? MODULE_REQUEST_DEFAULT_MS;
    this.#host = new BackgroundModuleHost({ authority: () => options.authority(), latch: options.latch, index: false, timeoutMs: this.#timeoutMs });
  }

  protected override async route(request: { type: string } & Record<string, unknown>): Promise<ModuleResponse | undefined> {
    const rest = request.type.slice(MODULE_REQUEST_PREFIX.length);
    const dot = rest.indexOf(".");
    const moduleId = rest.slice(0, Math.max(dot, 0));
    const handler = dot > 0 ? this.handlers(moduleId) : undefined;
    const type = rest.slice(dot + 1);
    // A cancel names a live request of the same module (`chat` never stops one of `chat-x`); an unknown or finished one is a no-op.
    if (handler !== undefined && type === CANCEL_TYPE) {
      if (typeof request.target === "string" && this.#owners.get(request.target) === moduleId) this.cancel(request.target);
      return { ok: true };
    }
    if (handler === undefined || typeof request.id !== "string" || request.id === "" || request.id.length > 200) return { ok: false, error: "invalid_request" };
    const requestId = request.id;
    const given = cloneJson({ ...request, type }) as { type: string } & Record<string, JsonValue>;
    const declared = handler.deadlines?.[type];
    const timeoutMs = declared === undefined ? this.#timeoutMs : Math.min(declared, MODULE_REQUEST_MAX_MS);
    const confirmation = this.#confirmation?.(requestId);
    const sendProgress = this.#progress?.(requestId);
    const run = (signal: AbortSignal) => {
      // Taken before the host starts the request's timer: never later than the timeout itself.
      const deadline = Date.now() + timeoutMs;
      return this.#host.run<ModuleResponse>(signal, (reason) => ({ ok: false, error: reason }), async ({ actions, operation }) => {
        // Interim results stop with the request: nothing is sent once it settled, was cancelled or timed out.
        let settled = false;
        const progress = (data: JsonValue) => {
          if (!settled && !operation.signal.aborted && sendProgress !== undefined) sendProgress(cloneJson(data));
        };
        try {
          return await handler.handle(given, { actions, signal: operation.signal, deadline, grants: this.#grants(moduleId, actions, operation.signal), progress });
        } finally {
          settled = true;
        }
      }, { timeoutMs, authority: () => this.#authority(confirmation) });
    };
    return this.dispatch(requestId, () => ({ ok: false, error: "busy" }), (signal) => {
      this.#owners.set(requestId, moduleId);
      if (this.#accountSignal) signal = AbortSignal.any([signal, this.#accountSignal()]);
      return (timeoutMs > this.#timeoutMs ? this.#keepAlive(() => run(signal)) : run(signal)).finally(() => this.#owners.delete(requestId));
    });
  }
}
