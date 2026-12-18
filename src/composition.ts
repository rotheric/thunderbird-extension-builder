import { AccountActivation, activeMail, activeResolver, activeSelection } from "./application/account-activation";
// The composition root (spec section 3.1; AC-ARCH-2): the only module that imports concrete
// adapters, and the only place that holds the raw `MailActions` and `McpClient`. Plain constructor
// injection, no container, no service locator.
//
// Egress and consent invariants (docs/architecture.md, "Egress and consent invariants"); this file is where each is wired, and a
// change here that loosens one is a defect even when no test names it:
//  E1  every request to a configured origin is preceded by a host-permission check for exactly that origin, made by ONE helper
//      (`hostPermitted`, src/domain/egress.ts) at the transport: `permittedModelFetch` wraps the `fetch` of EVERY model client built
//      below (generative, agent, embedding with its dimension probe, the connection test), and the MCP connector gets `origins`, so
//      every MCP request (OAuth refresh and session end included) is checked. Without the permission: `permission_denied`, no fetch.
//      `origins` (bound fetch, MCP client) and `fetch` (model client, agent runtime) are REQUIRED options: no transport defaults to the global `fetch`.
//  E2  background egress under persisted consent is bound to the destination the user reviewed: `destinationOf` is the one
//      definition, the wizard's review shows it (from one snapshot of the configuration), confirmation carries it back, the opt-in stores it,
//      new mail compares it per event, and a job compares its persisted destination before any provider (so any probe) is built. New-mail
//      jobs are persisted before any probe, tagged `future`, cancelled when the opt-in is withdrawn and refused while it is off.
//  E2' future-indexing consent is ONE persisted record `{epoch, destination, folders}` (`OnboardingStore`). Every future-sourced egress, whether a
//      queued or resumed job or a direct small-batch `indexMessages`, carries the consent epoch it was created under. Immediately before
//      each embed (inside the existing `IndexingService#egress` gate, same synchronous step) it checks four things:
//        - the opt-in is enabled;
//        - the epoch is still current;
//        - the destination matches;
//        - every ref in the batch is inside the current folder scope.
//      Any change to the opt-in bumps the epoch: disable, a folder change, or a destination change. Withdrawal or a scope change also cancels
//      future jobs and aborts tracked direct future operations (`onFutureWithdrawn`, `onFutureChanging`). The wizard's completion is ONE
//      background operation (`completeOnboarding`): setup lock, reviewed destination re-checked first, then the initial job, then the consent;
//      any rejection starts and stores nothing, and a store failure after the start undoes exactly what this transaction did to the job. Onboarding
//      completion is a transaction: an immutable snapshot of the reviewed choices (`ReviewSnapshot`) is sent with confirm and executed exactly; the
//      flag and the consent are ONE `storage.local.set` (`setMany`); rollback undoes only what this transaction created, resumed or rebuilt; and the
//      clear barrier (`OnboardingStore.barrier`/`idle`, the setup lock) includes the completion. A message is embedded where it is NOW (the current
//      location at embed time); indexing never probes copies outside the chosen folders.
//  E3' pages perform no endpoint network I/O and no credential or configuration storage writes. The page does exactly two things: the
//      synchronous `permissions.request` inside the click, then a trusted `tbas.setup.*` message. The background (`EndpointOps`)
//      performs everything else: save, test, save-and-test, discover, disconnect, remove, MCP authorize, model save and model test,
//      and the wizard's completion. A page composition therefore builds NO `EndpointOps`, holds its storage READ-ONLY, instantiates modules over `pageModuleServices` (read-only records and projection, refused model and agent paths), and gives its
//      transports a `fetch` and a sign-in that refuse (`page-role.ts`); the single credential lock, the per-server generation, the
//      clearing latch (E4) and the unused-origin release all live in the one background instance. The page composition RETURNS no IndexedDB
//      writer (`PageComposition`: no stores, job runner, indexing, projection, cleaner, new-mail indexer or module context). A page module's
//      `search` is the remote (`createRemoteSearch`): the query's embedding and the vector search run in the background's `SearchHost` (S1, S2).
//  E4  "Clear all local data" holds ONE `ClearLatch` for its whole duration; the new-mail indexer, indexing, the job runner and the
//      MCP restore and sync, the endpoint operations, and the setup and job messages that start work, all check it. It ends with every store empty.
//
// Module blocks (Decision 10). Each reference module owns exactly one block below, delimited by
// `// <module:ID>` and `// </module:ID>`, containing everything that mentions the module: its import
// and its factory registration. Removing a module = deleting `src/reference/<id>/` and its block.
// A block receives no raw port: factories are called by `ModuleHost.instantiate` with a `ModuleContext`, which has
// `MailAccess` and a runner for the module's own workflows only (no raw scheduler); `GuardedActions` reach a module bound, as a revocable argument at dispatch (AC-POL-5; `check:deps` enforces both rules).
import { EMBEDDING_DIMENSIONS_COLLECTION, createEmbeddingProvider, embeddingProviderId, plannedEmbeddingSpace } from "./adapters/embeddings";
import { createIndexedDbJobStore } from "./adapters/indexeddb/job-store";
import { createIndexedDbRecordStore } from "./adapters/indexeddb/record-store";
import { createIndexedDbVectorStore } from "./adapters/indexeddb/vector-store";
import { createMcpClient } from "./adapters/mcp";
import { createBrowserSettingsStorage, permittedModelFetch, resolveCapabilities, type FetchFn } from "./adapters/models";
import { PiAgentRuntime, PiModelClient, createJsonSchemaValidator } from "./adapters/pi";
import { createBrowserAlarms } from "./adapters/thunderbird/alarms";
import { createBrowserMailApi, createBrowserMessenger, createBrowserNewMailSource, createUiHost, createBrowserOriginPermissions, createBrowserPageOpener, createBrowserPermissionEvents, createBrowserPermissionGate, createBrowserWebAuthFlow, createIdentityResolver, keepAliveWhile, createMailAccess, createMailActions, createMailOpener, createMailSelection, type ThunderbirdMailApi } from "./adapters/thunderbird";
import {
  AgentAccessImpl,
  AgentRefusedError,
  ModelCapacity,
  WorkflowModels,
  WorkflowGrants,
  ConsentEpoch,
  hostOwnedRecords,
  latchedRecords,
  keptAliveJobHandler,
  InflightMutations,
  DEFAULT_CONCURRENCY,
  AlarmScheduler,
  ClearLatch,
  CompletionRolledBackError,
  refuseWhileClearing,
  observeClear,
  refuseIfCleared,
  DefaultExecutionPolicy,
  DestinationChangedError,
  EndpointOps,
  EndpointSetup,
  INDEX_BATCH_SIZE,
  INDEX_WORKFLOW_ACTIONS,
  INDEX_WORKFLOW_ID,
  INDEX_JOB_KIND,
  scopeAccountIds,
  IndexScanSchedule,
  IndexingService,
  JobRunner,
  LocalDataCleaner,
  McpDedupStore,
  McpServerStore,
  McpService,
  ModelSettingsStore,
  ModuleHost,
  ModuleRequests,
  PageRelay,
  UiIntegrations,
  relayConfirmation,
  relayProgress,
  isModuleMessage,
  moduleLifecycle,
  moduleJobHistory,
  refuseBackgroundSelfRequest,
  summarizeModelDestination,
  modelSignature,
  sameModelSignature,
  configForModel,
  type ModelSignature,
  NewMailDispatcher,
  NewMailIndexer,
  OnboardingFlow,
  OnboardingLauncher,
  ONBOARDING_COMMIT_HOLD,
  ONBOARDING_PAGE,
  OnboardingStore,
  PROVIDER_WIRE_CONSTRAINTS,
  PermissionWatcher,
  ProjectionServiceImpl,
  PromptExecutorImpl,
  READ_PERMISSIONS,
  SearchHost,
  SearchRequests,
  SearchService,
  ToolRegistryImpl,
  createExecutionLog,
  createGuardedActions,
  createLogger,
  createMcpCredentialStore,
  createBackgroundLink,
  createRemoteEndpointBackend,
  createRemoteSearch,
  consentKey,
  endpointOriginsInUse,
  isSearchMessage,
  isSetupMessage,
  pageFetch,
  pageModuleServices,
  pageWebAuth,
  readOnlySettingsStorage,
  createModelResolver,
  declineAllConfirmation,
  handleJobRequest,
  handleSetupRequest,
  loadSettingsModel,
  modelEndpointUrl,
  modelFullOrigin,
  modelOrigin,
  patternCovers,
  requestReadAccess,
  unavailableAlarms,
  type BackgroundLink,
  type EmbeddingDestination,
  type GuardedActions,
  type GuardedActionsHost,
  type JobResponse,
  type BackgroundServices,
  type ModuleFactory,
  type ModuleServices,
  type OnboardingCompletion,
  type OnboardingCompletionOutcome,
  createInstallKey,
  TEST_ORIGIN_RELEASE_GRACE_MS,
  type PostCommitNotice,
  type ProjectionService,
  type SearchAccess,
  type SearchResponse,
  type SettingsModel,
  type SetupResponse,
  type StartOutcome,
  scopedModuleMail,
} from "./application";
import { ModelError, ModelNotConfiguredError, isInboxFolder, type FingerprintKey, isLoopbackUrl, originPattern, type AgentRuntime, type AlarmsPort, type Clock, type EmbeddingProvider, type ExecutionLog, type JobHold, type MailSelection, type JobRecord, type JobStore, type Logger, type MailAccess, type McpClient, type ModelCapabilities, type ModelClient, type ModelConfig, type ModelResolver, type ModelRole, type NewMailSource, type OriginPermissions, type PageOpener, type PermissionEvents, type PermissionGate, type ProviderKind, type RecordStore, type WebAuthFlow, type SettingsStorage, type ToolRegistry, type UiHost, type UserConfirmation, type VectorStore } from "./domain";

import { appearance } from "./ui/appearance";
import manifest from "../manifest.json";

const moduleFactories: ModuleFactory[] = [];

// <module:chat>
import { chatModule } from "./reference/chat";
moduleFactories.push(chatModule);
// </module:chat>

// <module:filter>
import { filterModule } from "./reference/filter";
moduleFactories.push(filterModule);
// </module:filter>

// <module:classification>
import { classificationModule } from "./reference/classification";
moduleFactories.push(classificationModule);
// </module:classification>

// <module:semantic-search>
import { semanticSearchModule } from "./reference/semantic-search";
moduleFactories.push(semanticSearchModule);
// </module:semantic-search>

// <module:briefing>
import { briefingModule } from "./reference/briefing";
moduleFactories.push(briefingModule);
// </module:briefing>

/** Test seams. Everything defaults to the real thing; nothing here is needed in production. */
export interface CompositionOverrides {
  /**
   * Where this composition runs. The `background` event page (default) owns everything that must exist once: the alarm listener,
   * the new-mail subscription, the permission listeners and the job runner's work. A `page` (onboarding, settings, the Space) builds
   * the same services for its own use but registers no listener of any kind and never runs a job: what needs the background
   * (starting, controlling and clearing indexing, clearing all data, telling it about MCP changes) goes through `Composition.link`.
   * A page composition also holds the page's own `permissions` and `origins`, because `permissions.request` is honoured only
   * in the context of the click that asked.
   */
  role?: "background" | "page";
  indexedDB?: IDBFactory;
  /** The `IDBKeyRange` that goes with an injected `indexedDB` (the global one by default). */
  keyRange?: typeof IDBKeyRange;
  alarms?: AlarmsPort;
  /** The module factories to instantiate (default: the reference modules this file registers). A test seam: it lets a test observe the context a page gives a module. */
  modules?: readonly ModuleFactory[];
  /** The Thunderbird mail API the mail adapters run over; tests inject the fixture mailbox. Real, and looked up per call, by default. */
  mailApi?: ThunderbirdMailApi;
  /** `browser.permissions` by default (looked up per call); tests inject a double. */
  permissions?: PermissionGate;
  /** Host permissions of the configured endpoints (`browser.permissions` with origins); tests inject a double. */
  origins?: OriginPermissions;
  /** `permissions.onRemoved` / `onAdded`, registered while a background composition is built; tests inject a double. */
  permissionEvents?: PermissionEvents;
  /** `messages.onNewMailReceived`, subscribed while a background composition is built; tests inject a double. */
  newMail?: NewMailSource;
  /** Opens the extension's own pages (`tabs.create`, `runtime.openOptionsPage`); tests inject a double. */
  opener?: PageOpener;
  /** Sends a runtime message to the background and resolves with its reply (`runtime.sendMessage`); tests route it to a background composition. */
  send?: (message: unknown) => Promise<unknown>;
  clock?: Clock;
  logger?: Logger;
  confirmation?: UserConfirmation;
  /** `browser.storage.local` by default (model configurations and credentials, Decision 9). */
  settingsStorage?: SettingsStorage;
  /** How long an unsaved test's host permission is kept before it is given back (default `TEST_ORIGIN_RELEASE_GRACE_MS`; tests that look at the release pass `0`). */
  releaseGraceMs?: number;
  /** The `fetch` every model request goes through; recorded-response tests inject theirs. */
  fetch?: FetchFn;
  /** The `fetch` every MCP request goes through (default: the global one, looked up per request). */
  mcpFetch?: FetchFn;
  /** `browser.identity.launchWebAuthFlow` by default (looked up per call); tests inject a double. */
  webAuth?: WebAuthFlow;
  /** Messages per index-job batch (default 16); tests use a small one to get several checkpoints. */
  indexBatchSize?: number;
  backgroundModelConcurrency?: number;
  /** How long an aborted unattended model run waits for its work to settle (`WorkflowModels`; default 5 s). A test seam. */
  workSettleGraceMs?: number;
  /** How long Clear all waits for the mail writes of workflows and modules still on their way (`InflightMutations`; default 5 s). A test seam. */
  mutationSettleMs?: number;
  /** The cap of one module job batch's keep-alive (default `MODULE_BATCH_CAP_MS`, 5 minutes). A test seam. */
  moduleBatchCapMs?: number;
  /** How long Clear all waits for the background work it cancelled (`LocalDataCleaner`; default 30 s). A test seam. */
  clearJobWaitMs?: number;
  /** Keeps the event page alive around each module job batch (default `keepAliveWhile`). A test seam. */
  keepAlive?: <T>(work: () => Promise<T>) => Promise<T>;
  /** How long a workflow grant's final step may take (`WorkflowGrants`; default 20 s). A test seam. */
  grantTimeoutMs?: number;
  /** Wraps the job store the composition builds (a test seam: a store whose writes can be made to fail at chosen moments). */
  wrapJobStore?: (store: JobStore) => JobStore;
  /** The backoff wait between 429 retries; tests inject one that does not sleep. */
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
  /** The host's UI integration points (Space, menus, display script, tabs); tests inject a double. */
  uiHost?: UiHost;
}

/** The model side of the composition: the stored configurations, the resolver that turns them into clients, and the agent runtime. */
export interface ModelServices {
  settings: ModelSettingsStore;
  /** What a provider's models can do by default (the embedding section lists only providers whose `embeddings` is true). */
  capabilitiesOf(provider: ProviderKind): ModelCapabilities;
  /** A client for one configuration, for the connection test (the wizard and the settings page test a configuration before it is saved). */
  createClient(config: ModelConfig): ModelClient;
  /** Resolves a role to a client for that role's own configured provider only; no cross-role or cross-provider fallback. */
  resolve: ModelResolver;
  /** An agent runtime over the configured generative model; rejects with `ModelNotConfiguredError` when there is none. */
  agentRuntime(): Promise<AgentRuntime>;
}

export interface Composition {
  workflowModels: WorkflowModels;
  workflowGrants: WorkflowGrants;
  records: RecordStore;
  registry: ToolRegistry;
  policy: DefaultExecutionPolicy;
  /** For the shell and the host only. It is never given to a module: authority reaches a module bound, at dispatch (see `ModuleHost`). */
  guarded: GuardedActionsHost;
  modules: ModuleHost;
  scheduler: AlarmScheduler;
  /** What each module factory receives, less its own `workflows` runner (added per module by `ModuleHost.instantiate`). */
  context: ModuleServices;
  models: ModelServices;
  /** MCP servers, credentials, discovery and the registry entries of each server, for the shell (S10's settings). Nothing here runs at start-up except `restore()`, which reads storage only. */
  mcp: McpService;
  /** The projection ledger and cleanup, for the shell (S10's "clear all local data" runs `cleanup` with interactive actions before it deletes the ledger). */
  projection: ProjectionService;
  /** Vectors, jobs and the execution log (S9). Nothing here touches mail, a model or the network at start-up: `jobs.resumeAll()` does, only when a job is waiting. */
  vectors: VectorStore;
  jobStore: JobStore;
  executionLog: ExecutionLog;
  /** Runs persistent jobs in batches under a background scope; the background calls `jobs.resumeAll()` at start. */
  jobs: JobRunner;
  /** Indexing (a job kind) and the scan; starting needs interactive actions (the user's activation of a defined scope). */
  indexing: IndexingService;
  /** Semantic search over the active embedding space. */
  search: SearchService;
  /**
   * Answers a `tbas.search.*` runtime message (invariant S2): the background search host behind `ModuleContext.search` of a page's modules.
   * Only an extension page (`trusted`) is answered; `undefined` for any other message.
   */
  handleSearchMessage(message: unknown, trusted: boolean): Promise<SearchResponse | undefined>;
  /**
   * Answers a `tbas.module.<id>.*` runtime message: the request handler a module registered, run under `BackgroundModuleHost` with fresh interactive
   * authority (S23). Only an extension page (`trusted`) is answered; `undefined` for any other message.
   */
  handleModuleMessage(message: unknown, trusted: boolean): Promise<unknown>;
  /** The Space, the module menus, the display script and the inline panel's answers (S14, background only). */
  ui: UiIntegrations;
  /** The scheduled index scan (AC-EMB-5, invariant S4): the background calls `wake()` at every start; the alarm runs the rest. */
  indexScan: IndexScanSchedule;
  /** Answers a `tbas.jobs.*` runtime message; `trusted` is true only for a sender that is one of the extension's own pages. `undefined` for any other message. */
  handleJobMessage(message: unknown, trusted: boolean): Promise<JobResponse | undefined>;
  /** Answers a `tbas.setup.*` runtime message (clear the index, clear all local data, MCP changed); same trust rule. */
  handleSetupMessage(message: unknown, trusted: boolean): Promise<SetupResponse | undefined>;
  /** `runtime.onInstalled`: a first install opens the onboarding tab once (AC-ONB-1). */
  handleInstalled(details: { reason?: string }): Promise<"opened" | "ignored" | "failed">;
  /**
   * `runtime.onStartup` (the runtime's start-up, never an event-page wake): the one start-up sweep. It sweeps stale job state (`jobs.resumeAll({ startup: true })`) and
   * gives up the endpoint origins nothing uses (`EndpointOps.sweepOrphanOrigins`: a grant whose grace-delayed release died with the previous background). Each part
   * logs its own failure and never stops the other.
   */
  startupSweep(): Promise<void>;
  /** The persisted storage (`storage.local`): settings, credentials, the onboarding flag. */
  storage: SettingsStorage;
  /** The page's own permission requests: the tag and read permissions (`permissions`) and the endpoints' origins (`origins`). */
  permissions: PermissionGate;
  origins: OriginPermissions;
  /** Saving, testing and removing the model, embedding and MCP endpoints with the host-permission flow (AC-PERM-1). */
  setup: EndpointSetup;
  onboarding: OnboardingStore;
  /** New-mail indexing (AC-ONB-4); the background routes every `messages.onNewMailReceived` event here. */
  newMailIndexer: NewMailIndexer;
  newMailDispatcher: NewMailDispatcher;
  /** Clears all local data in the order of AC-SEC-5. */
  cleaner: LocalDataCleaner;
  /** How a page reaches the background (jobs, indexing, clearing, MCP). */
  link: BackgroundLink;
  /** Requests the mail read permissions (called first in a click handler). */
  requestReadAccess: () => ReturnType<typeof requestReadAccess>;
  /** A fresh onboarding wizard state over this composition's services. */
  createOnboarding(): OnboardingFlow;
  /**
   * A page's answer to the background's `tbas.confirm` for one of its own module requests in flight (S14: a confirm-class action inside the request
   * asks this page's dialog). `undefined`, synchronously, for any other message: it is not this page's to answer.
   */
  answerConfirmation(message: unknown): Promise<{ approved: boolean }> | undefined;
  /** Read-only: the active mail tab's selection and the message the active tab displays (the toolbar popup reads it). */
  selection: MailSelection;
  /** What the settings page renders now. */
  loadSettings(): Promise<SettingsModel>;
  setAccountActive(id: string, active: boolean): Promise<void>;
  logger: Logger;
}

/**
 * What `compose({ role: "page" })` returns (E3'): no store, no job runner, no indexing, no projection, no cleaner, no new-mail indexer and
 * no scheduler, and no `context` (it holds the stores and the projection). The IndexedDB stores are not read-only wrapped; they are
 * LEFT OUT, so the type system, not a runtime refusal, keeps a page from writing them, and the page composition returns none of
 * the objects that hold one. What a page does for indexing, clearing and endpoints is a trusted message (`link`, `setup`), which
 * the background answers.
 */
export type PageComposition = Pick<
  Composition,
  "registry" | "policy" | "guarded" | "modules" | "models" | "mcp" | "storage" | "permissions" | "origins" | "setup" | "onboarding" | "link" | "requestReadAccess" | "createOnboarding" | "loadSettings" | "setAccountActive" | "handleSetupMessage" | "logger" | "answerConfirmation" | "selection"
>;

/** The keys a page composition returns: the one list the runtime object and the type agree on. */
export const PAGE_COMPOSITION_KEYS = ["registry", "policy", "guarded", "modules", "models", "mcp", "storage", "permissions", "origins", "setup", "onboarding", "link", "requestReadAccess", "createOnboarding", "loadSettings", "setAccountActive", "handleSetupMessage", "logger", "answerConfirmation", "selection"] as const satisfies ReadonlyArray<keyof PageComposition>;

/**
 * `browser.alarms` is optional as far as start-up goes: a missing API or a failing listener registration must not
 * abort the event page before its other listeners (`runtime.onInstalled`) are registered. The scheduler then runs
 * over an `AlarmsPort` that reports nothing scheduled and rejects `schedule`, and the failure is logged.
 */
function createScheduler(alarms: AlarmsPort | undefined, clock: Clock, logger: Logger): AlarmScheduler {
  try {
    return new AlarmScheduler({ alarms: alarms ?? createBrowserAlarms(), clock, logger });
  } catch (error) {
    logger.error("browser.alarms is unavailable; scheduling is disabled", { error });
    return new AlarmScheduler({ alarms: unavailableAlarms(), clock, logger });
  }
}

export function compose(overrides: CompositionOverrides & { role: "page" }): PageComposition;
export function compose(overrides?: CompositionOverrides & { role?: "background" }): Composition;
export function compose(overrides: CompositionOverrides): Composition | PageComposition;
export function compose(overrides: CompositionOverrides = {}): Composition | PageComposition {
  const role = overrides.role ?? "background";
  const clock = overrides.clock ?? { now: () => Date.now() };
  const logger = overrides.logger ?? createLogger({ sink: ({ level, message, fields }) => console[level](message, fields ?? "") });
  // E4: the one latch of "Clear all local data" in this composition; everything that starts background work holds a reference to it.
  const latch = new ClearLatch();
  // How a page reaches the background (a runtime message per request); the background composition answers them.
  const send = overrides.send ?? createBrowserMessenger();
  const link = createBackgroundLink(send);
  const pageOpener = overrides.opener ?? createBrowserPageOpener();
  // E1: the host permissions every transport below asks before it sends anything.
  const origins = overrides.origins ?? createBrowserOriginPermissions();
  const idb = { ...(overrides.indexedDB ? { indexedDB: overrides.indexedDB } : {}), ...(overrides.keyRange ? { keyRange: overrides.keyRange } : {}) };
  const records = createIndexedDbRecordStore(idb);
  const vectors = createIndexedDbVectorStore(idb);
  const jobStore = (overrides.wrapJobStore ?? ((store: JobStore) => store))(createIndexedDbJobStore(idb));
  const executionLog = createExecutionLog({ records, clock, logger, latch });
  const registry = new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS });
  const policy = new DefaultExecutionPolicy();

  // Mail adapters over the Thunderbird API (nothing reads `browser` until a call is made). The resolver is shared: it
  // finds messages for MailAccess and reconciles every ref before GuardedActions acts on it (AC-MAIL-3).
  const mailApi = overrides.mailApi ?? createBrowserMailApi();
  const hostResolver = createIdentityResolver(mailApi);

  // MCP: configuration and credentials in storage.local, one connector over the Streamable HTTP client. Nothing connects, and
  // `browser.identity` is not looked up, until a call or an authorization asks.
  // E3': a page holds the storage READ-ONLY (every write rejects), refuses every endpoint request and every sign-in. What it does for an endpoint is the
  // synchronous `permissions.request` and one trusted `tbas.setup.*` message; the background composition does everything else.
  const rawStorage = overrides.settingsStorage ?? createBrowserSettingsStorage();
  const accounts = new AccountActivation(rawStorage, () => mailApi.accounts.list(false), latch);
  const resolver = activeResolver(hostResolver, accounts);
  const hostMail = createMailAccess(mailApi, { resolver: hostResolver, clock, logger });
  const mail = activeMail(hostMail, accounts);
  const mcpStorage = role === "page" ? readOnlySettingsStorage(rawStorage) : rawStorage;
  const browserWebAuth = createBrowserWebAuthFlow();
  // The opt-in to future indexing, with the new-mail jobs it started: withdrawing it (the wizard completed without it, or it was switched off) cancels them.
  const onboarding = new OnboardingStore(mcpStorage, { onFutureWithdrawn: async (epoch) => {
    if (role === "background") void newMailDispatcher.refresh().catch(() => undefined);
    return indexing.cancelFutureJobs(epoch);
  }, onFutureChanging: () => indexing.abortFutureOperations(), latch });
  const mcpServers = new McpServerStore({ storage: mcpStorage });
  const mcpCredentials = createMcpCredentialStore(mcpStorage);
  // The per-install key of every fingerprint a consent surface shows or a consent key carries (`keyedFingerprint`). Only the background writes it; a page reads it,
  // and asks the background to make it when it is absent (a page may not write storage, E3'). Wiped with the rest of the namespace by "Clear all local data".
  // `latch`: a key is never made while a clear holds the latch (a key written during "Clear all local data" could outlive the clear's wipe of the namespace).
  const installKey = createInstallKey(rawStorage, { create: role !== "page", latch });
  const askInstallKey = (): Promise<void> => link.ensureInstallKey();
  const fingerprintKey: FingerprintKey =
    role === "page"
      ? async () => {
          const existing = await installKey.peek();
          if (existing !== undefined) return existing;
          await askInstallKey();
          const made = await installKey.peek();
          if (made === undefined) throw new Error("the install key is not available");
          return made;
        }
      : installKey.key;
  const mcpConnector = createMcpClient({ fingerprintKey, servers: mcpServers, credentials: mcpCredentials, webAuth: role === "page" ? pageWebAuth(() => browserWebAuth.redirectUrl()) : (overrides.webAuth ?? browserWebAuth), ...(role === "page" ? { fetch: pageFetch } : overrides.mcpFetch ? { fetch: overrides.mcpFetch } : {}), origins, logger, clock });

  // Raw ports: they live in this function and go nowhere but GuardedActions. The connector's administration side
  // (connect, authorize, close) goes only to McpService; GuardedActions holds the call side.
  const rawMailActions = createMailActions(mailApi, { logger });
  const rawMailOpener = createMailOpener(mailApi);
  const rawMcpClient: McpClient = { listTools: (server, options) => mcpConnector.listTools(server, options), callTool: (request) => mcpConnector.callTool(request), bind: (server) => mcpConnector.bind(server) };
  // AC-CONS-15: the raw mail writes of workflow and module scopes, registered until they settle; Clear all waits for them before its tag cleanup.
  const inflight = new InflightMutations(overrides.mutationSettleMs);
  // AC-HARD-2: a workflow's MCP call is approved by the host, from an active grant of that workflow naming the server with its binding fingerprint.
  const guarded = createGuardedActions({ latch, policy, confirmation: overrides.confirmation ?? declineAllConfirmation, mail: rawMailActions, opener: rawMailOpener, resolver, cleanupResolver: hostResolver, mcp: rawMcpClient, dedup: new McpDedupStore({ records, clock }), logger, inflight,
    workflowApproval: (workflowId, server, fingerprint) => workflowGrants.mcpApproval(workflowId, server, fingerprint) });

  // Registers the single alarm listener now, synchronously, as an event page must. Off by default:
  // nothing is scheduled until a module asks.
  // A page composition registers no listener (an alarm fires once, in the background).
  const scheduler = role === "page" ? new AlarmScheduler({ alarms: overrides.alarms ?? unavailableAlarms(), clock, logger }) : createScheduler(overrides.alarms, clock, logger);

  // Model access: configurations in storage.local, one Pi-backed client per resolved role, the prompt executor over them.
  // E1: no model client is built without `clientOptionsFor`, so every request of every one (a chat, an agent run, an embedding, the
  // dimension probe, a connection test) is asked of the host permission of its origin first, per request.
  const modelFetch: FetchFn = role === "page" ? pageFetch : (overrides.fetch ?? ((input, init) => globalThis.fetch(input, init)));
  const capacity = new ModelCapacity(overrides.backgroundModelConcurrency ?? DEFAULT_CONCURRENCY);
  // A removal counts against a client only when it takes away what its sends need: the mail read permissions, or a pattern covering its own
  // endpoint (an endpoint with no pattern depends on every origin). Kept per distinct removed pattern, the latest removal of each.
  let permissionRevision = 0;
  let readRemovedAt = 0;
  const originRemovedAt = new Map<string, number>();
  const removedSince = (since: number, pattern: string | undefined) =>
    readRemovedAt > since || [...originRemovedAt].some(([removed, at]) => at > since && (pattern === undefined || patternCovers(removed, pattern)));
  // `refused`: what the guard's own refusals throw (an attempt to another origin, a permission removed since the client was built). The
  // default fits unattended work; an interactive send passes a typed `ModelError`, which the transport reports as the item's or run's failure.
  const clientOptionsFor = (config: Pick<ModelConfig, "provider" | "baseUrl">, check?: () => Promise<void>, refused: (why: "origin" | "revision") => Error = () => new AgentRefusedError("background")) => {
    // Recheck the workflow after the asynchronous origin lookup on every attempt.
    const revision = permissionRevision;
    const pattern = modelOrigin(config);
    const guardedSend: FetchFn = !check ? modelFetch : async (input, init) => {
      const url = typeof input === "string" || input instanceof URL ? input : input.url;
      if (new URL(url).origin !== modelFullOrigin(config)) throw refused("origin");
      await check();
      if (removedSince(revision, pattern)) throw refused("revision");
      init?.signal?.throwIfAborted();
      return modelFetch(input, init);
    };
    const send = permittedModelFetch(guardedSend, origins, config.provider);
    return { logger, fetch: send, ...(overrides.sleep ? { sleep: overrides.sleep } : {}) };
  };
  const settings = new ModelSettingsStore({ storage: mcpStorage, capabilitiesOf: resolveCapabilities, logger });
  const createClient = (config: ModelConfig): ModelClient => new PiModelClient(config, clientOptionsFor(config));
  const resolve = createModelResolver({ settings, create: createClient });
  const promptExecutor = new PromptExecutorImpl({ latch, models: resolve, logger });
  // AC-HARD-1: an interactive send bound to the destination the page displayed. The configuration is compared with it when the client is built
  // and again before every fetch (`clientOptionsFor`'s guarded send: each attempt, a 429 retry and a re-ask included). Another model saved
  // meanwhile is `ModelError` `destination_changed`: a typed transport refusal, so the client and the agent runtime report it as such (not as a
  // network error) and the executor does not redo it. The client is built per request and never cached: it cannot outlive its expectation.
  // `model`: another model id of the configured provider, typed on the page next to the destination it shows (the filter's model field). The
  // sends go to the shown destination with that model id: the configuration actually sent to is compared with it, and the stored one with the
  // shown one, at the build and before every fetch.
  const boundTo = async (expected: ModelSignature, role: ModelRole, model?: string) => {
    const changed = (provider: ProviderKind, what: string) => new ModelError({ kind: "destination_changed", provider, message: `the model settings changed after the page showed the model; ${what}` });
    const sendsTo: ModelSignature = model ? { ...expected, model } : expected;
    const holds = (now: ModelConfig | undefined): boolean => now !== undefined && sameModelSignature(modelSignature(now), expected) && sameModelSignature(modelSignature(configForModel(now, model)), sendsTo);
    const stored = await settings.get(role);
    // The configuration the page showed was removed: that is a changed destination too (the page reports it as such), not an unconfigured model.
    if (!stored || !holds(stored)) throw changed(stored?.provider ?? expected.provider, "nothing was sent");
    const config = configForModel(stored, model);
    const check = async () => {
      if (!holds(await settings.get(role))) throw changed(config.provider, "this request was not sent");
    };
    const refused = (why: "origin" | "revision") => why === "origin" ? changed(config.provider, "this request was not sent") : new ModelError({ kind: "permission_denied", provider: config.provider, message: "a permission was removed after the request started; this request was not sent" });
    return { config, options: clientOptionsFor(config, check, refused) };
  };
  const boundResolver = (expected: ModelSignature): ModelResolver => async (role, options) => {
    const { config, options: transport } = await boundTo(expected, role, options?.model);
    return new PiModelClient(config, transport);
  };
  const bindAgent = async (expected?: ModelSignature) => {
    if (expected !== undefined) {
      const { config, options } = await boundTo(expected, "generative");
      return { runtime: new PiAgentRuntime(config, options), provider: config.provider };
    }
    const config = await settings.get("generative");
    if (!config) throw new ModelNotConfiguredError("generative");
    return { runtime: new PiAgentRuntime(config, clientOptionsFor(config)), provider: config.provider };
  };
  const models: ModelServices = {
    settings,
    resolve,
    capabilitiesOf: (provider) => resolveCapabilities({ provider }),
    createClient,
    agentRuntime: async () => (await bindAgent()).runtime,
  };
  // Agent runs for modules: the configured generative model's runtime and the registry's tools, under the caller's actions.
  const interactive = (actions: import("./application").GuardedActions) => guarded.owns(actions) && actions.context.kind === "interactive";
  const agent = new AgentAccessImpl({ latch, bind: bindAgent, registry, logger, accepts: interactive });
  const permissions = overrides.permissions ?? createBrowserPermissionGate();
  // S25: the consent records of unattended work are the host's (`WorkflowGrants`, collection `workflow-grants`): a module asks for a grant, the host
  // mints its identity and makes it active only after its final checks; the consent epoch refuses every grant whose dependency went since.
  const consentEpoch = new ConsentEpoch();
  const workflowGrants = new WorkflowGrants({
    // The only latch-exempt write path (switch-offs stay durable during a clear), claimed here so no other code can take it.
    records, latch, revoke: latch.revoker(), epoch: consentEpoch, permissions, origins, logger,
    config: () => settings.get("generative"),
    listFolders: () => hostMail.listFolders(),
    // A grant names each MCP server with the fingerprint the user reviewed; activation binds it only while it is the server's configuration's now (AC-HARD-2).
    mcpFingerprint: async (server) => (await mcpConnector.bind(server)).fingerprint,
    ...(overrides.grantTimeoutMs === undefined ? {} : { timeoutMs: overrides.grantTimeoutMs }),
    switchedOff: () => void newMailDispatcher.refresh().catch(() => undefined),
  });
  const workflowModels = new WorkflowModels({
    guarded, grants: workflowGrants, latch, resolver, accountSignal: ids => accounts.signal(ids), registry, capacity, registered: (id) => policy.hasWorkflow(id),
    config: () => settings.get("generative"),
    ...(overrides.workSettleGraceMs === undefined ? {} : { settleGraceMs: overrides.workSettleGraceMs }),
    client: (config, check) => new PiModelClient(config, clientOptionsFor(config, check)),
    agent: (config, check) => ({ runtime: new PiAgentRuntime(config, clientOptionsFor(config, check)), provider: config.provider }),
  });

  // Projection: tags results natively and cleans them up (seam projection-service). Its mail effects take the caller's
  // GuardedActions; it holds no raw port. `selection` is the read-only view of the active mail tab.
  const projection = new ProjectionServiceImpl({ records, resolver, isAccountActive: id => accounts.isActive(id), permissions, clock, logger, latch });
  // S1: modules search through `SearchAccess`. A page gets the remote, which asks the background's search host for every call, and builds no host
  // at all. Background code gets the host's coverage, but its search is `denied` with nothing sent: the host would answer it under a fresh
  // interactive scope, authority that stands for a user gesture on a page, as `background.send` refuses it.
  const remoteSearch = role === "page" ? createRemoteSearch(send) : undefined;
  const backgroundSearch: SearchAccess = {
    search: async () => ({ status: "denied" }),
    coverage: () => searchHost!.coverage(),
    openSetup: () => searchHost!.openSetup(),
  };
  // What a module may use of the background (bound per module by `ModuleHost`): its own requests, jobs of its own workflow kinds, model access for an
  // approval of its own workflow (S21), the generative destination and its new-mail requirement (AC-CLS-5).
  const moduleHistory = moduleJobHistory({ pruneDone: (match, keep) => jobs.pruneDone(match, keep) }, logger);
  const backgroundServices: BackgroundServices = {
    // A module's request handler answers its pages only: background code asking it would obtain interactive authority without a user gesture.
    send: refuseBackgroundSelfRequest,
    // The kind's finished history is bounded at every submit (and at every completion, `moduleHistory.handler`): AC-HARD-5.
    listJobs: kind => jobs.list(kind),
    cancelJob: async (kind, id) => (await jobs.get(id, kind)) ? jobs.cancel(id) : undefined,
    submitJob: async (kind, spec) => {
      const job = await jobs.submit({ id: spec.id, kind, params: spec.params });
      await moduleHistory.prune(kind);
      return job;
    },
    runModels: (request, work) => workflowModels.run(request, work),
    modelDestination: async () => {
      const config = await settings.get("generative");
      if (!config) return undefined;
      const signature = modelSignature(config);
      // Read live: a host permission removed since the configuration was saved means no send to it can be made (AC-PERM-2).
      const origin = modelOrigin(config);
      const permitted = origin !== undefined && (await origins.has(origin).catch(() => false));
      return { signature, text: summarizeModelDestination(signature), permitted };
    },
    newMailChanged: async () => void (await newMailDispatcher.refresh()),
    grants: {
      status: (workflowId) => workflowGrants.status(workflowId),
      grant: (workflowId, spec, options) => workflowGrants.grant(workflowId, spec, options),
      revoke: (workflowId, options) => workflowGrants.revoke(workflowId, options),
    },
  };
  // A module's records never include a host collection (`hostOwnedRecords`: the grants, the projection ledger, the MCP dedup, the log, the index state, the embedding dimensions), and they create nothing once a Clear all began (`latchedRecords`).
  const context: ModuleServices = { mail, resolver, records: hostOwnedRecords(latchedRecords(records, latch), [EMBEDDING_DIMENSIONS_COLLECTION]), clock, logger, promptExecutor, selection: activeSelection(createMailSelection(mailApi, id => accounts.isActive(id)), accounts), agent, projection, hasReadAccess: () => permissions.has([...READ_PERMISSIONS]), requestReadAccess: () => requestReadAccess(permissions), search: remoteSearch ?? backgroundSearch, background: backgroundServices };
  // The one new-mail listener (S18d): every subscriber is added before the background subscribes (indexing below, modules at instantiation).
  const newMailDispatcher = new NewMailDispatcher(logger, undefined, () => accounts.activeIds(), (ids) => accounts.signal(ids));
  // AC-HARD-2: a server removed, disconnected, signed in again or given other credentials switches off the grants that name it (the background writes them).
  const mcp = new McpService({ servers: mcpServers, credentials: mcpCredentials, connector: mcpConnector, registry, storage: mcpStorage, logger, latch, clock, ...(role === "background" ? { bindingEnded: (server: string) => workflowGrants.revokeServer(server) } : {}) });
  const modules = new ModuleHost({ latch, registry, workflows: policy, guarded, scheduler, logger, executionLog, reservedJobKinds: [INDEX_JOB_KIND],
    // AC-HARD-2: in the background a module reads mail only inside its own workflows' active grants, unless a read names live interactive
    // authority of its dispatch (a page request, a view, a tool call of a chat turn). A page's mail stays unscoped: no background code runs there.
    ...(role === "background" ? { scopeMail: (base: MailAccess, own: () => readonly string[]) => scopedModuleMail({ mail: base, resolver, interactive: (actions) => interactive(actions) && actions.isLive(), scope: () => workflowGrants.mailScope(own()) }) } : {}),
    ...(role === "background" ? { promptFor: (actions, expectedSignature) => {
      if (!interactive(actions) || !actions.isLive()) throw new AgentRefusedError("inactive");
      return new PromptExecutorImpl({ latch, models: expectedSignature === undefined ? resolve : boundResolver(expectedSignature), logger, authority: actions });
    } } : {}),
  });

  // Index jobs (S9): run as the background workflow `index-job`, whose allow-list is the only thing the policy lets a job do
  // (read the scope, read messages, send text to the embedding provider). The embedding provider is the embedding role's own
  // configured endpoint; a missing configuration is `ModelNotConfiguredError` and nothing is sent.
  policy.allowWorkflow(INDEX_WORKFLOW_ID, INDEX_WORKFLOW_ACTIONS);
  // E2: the destination of an embedding configuration, as the review shows it, the opt-in stores it and every event compares it. The
  // one definition: provider kind, endpoint (origin, path, query digest) and model. `undefined` for an endpoint the rule refuses.
  const destinationOf = async (config: ModelConfig): Promise<EmbeddingDestination | undefined> => {
    const url = modelEndpointUrl(config);
    if (url === undefined) return undefined;
    try {
      const origin = originPattern(url);
      return { key: consentKey(await embeddingProviderId(config, await fingerprintKey()), config.model), ...(origin === undefined ? {} : { origin }), local: isLoopbackUrl(url) };
    } catch {
      return undefined;
    }
  };
  const embeddingProvider = async (options: { signal?: AbortSignal; expectedDestination?: string } = {}): Promise<EmbeddingProvider> => {
    const config = await settings.get("embedding");
    if (!config) throw new ModelNotConfiguredError("embedding");
    // Bound to what a caller was told (E2): another endpoint or model is refused BEFORE a client exists, so not even the dimension probe goes there.
    if (options.expectedDestination !== undefined && (await destinationOf(config))?.key !== options.expectedDestination) throw new DestinationChangedError();
    // One snapshot: the space the provider reports and the client that sends are both built from `config`, so a settings change
    // between two reads can never pair one endpoint's space with another endpoint's client.
    return createEmbeddingProvider({ client: new PiModelClient(config, clientOptionsFor(config)), config, records, key: await fingerprintKey(), ...(options.signal ? { signal: options.signal } : {}) });
  };
  // The space of the embedding configuration with no request: new-mail work is persisted with it before any probe (see `IndexingService.submitRefs`).
  const plannedSpace = async (options: { expectedDestination?: string } = {}) => {
    const config = await settings.get("embedding");
    if (!config) throw new ModelNotConfiguredError("embedding");
    if (options.expectedDestination !== undefined && (await destinationOf(config))?.key !== options.expectedDestination) throw new DestinationChangedError();
    return plannedEmbeddingSpace(config, records, await fingerprintKey());
  };
  const indexBatchSize = overrides.indexBatchSize ?? INDEX_BATCH_SIZE;
  // A job the wizard created for its confirmation is stored held (not runnable) and released only after the completion record is committed. The
  // decision about a hold that is still there (background start, wake alarm): released when its commit is in the store, cancelled when the
  // process died before the commit, left alone while a completion is in flight in this very instance.
  let completionsInFlight = 0;
  const settleHold = async (hold: JobHold): Promise<"release" | "cancel" | "wait"> => {
    if (completionsInFlight > 0) return "wait";
    if (hold.requires !== ONBOARDING_COMMIT_HOLD) return "cancel";
    const state = await onboarding.state();
    return state.completed && state.completedAt === hold.token ? "release" : "cancel";
  };
  // A module's job kind is the id of one of its own workflows (`ModuleHost.ownsJobKind`); each run gets a fresh scope of exactly that workflow (S18a).
  const jobs = new JobRunner({ store: jobStore, scheduler, clock, authority: (kind) => kind === INDEX_JOB_KIND ? guarded.workflowScope(INDEX_WORKFLOW_ID) : modules.ownsJobKind(kind) ? guarded.workflowScope(kind) : undefined, log: executionLog, logger, latch, indexClearAffects: (kind) => kind === INDEX_JOB_KIND, settleHold });
  // A scope that names no account (folder paths only) gets no account signal: switching off an unrelated account must not stop it.
  const indexing = new IndexingService({ capacity, mail: context.mail, resolver, vectors, accountSignal: (scope) => {
    const ids = scopeAccountIds(scope);
    return ids.length ? accounts.signal(ids) : undefined;
  }, provider: embeddingProvider, plannedSpace, futureConsent: () => onboarding.future(), permissions, jobs, records, clock, logger, latch, batchSize: indexBatchSize, keepAlive: (work) => keepAliveWhile(work), ...(overrides.sleep ? { sleep: (ms, signal) => overrides.sleep!(ms, signal) } : {}) });
  // `space`: the active space with no request, so a search that cannot find anything sends nothing (S2).
  const search = new SearchService({ vectors, provider: embeddingProvider, space: () => plannedSpace(), accountIds: () => accounts.activeIds() });
  // S2: the background search host. Each request mints its own interactive scope (revoked when it ends); a page builds none.
  const searchHost =
    role === "background"
      ? new SearchHost({ search, vectors, accountIds: () => accounts.activeIds(), accountSignal: () => accounts.signal(), jobs: () => jobStore.list(), plannedSpace: () => plannedSpace(), mail: context.mail, resolver, permissions, authority: () => guarded.interactiveScope(), latch, openSetup: () => pageOpener.openTab(ONBOARDING_PAGE + "#search"), logger })
      : undefined;
  const searchRequests = searchHost ? new SearchRequests(searchHost) : undefined;
  const handleSearchMessage = (message: unknown, trusted: boolean): Promise<SearchResponse | undefined> =>
    searchRequests ? searchRequests.handle(message, trusted) : Promise.resolve(isSearchMessage(message) ? { ok: false, error: "forbidden" } : undefined);
  // S4: the scheduled scan (AC-EMB-5), bounded per wake, under a fresh `index-job` scope per run. The background calls `wake()` at every start.
  const indexScan = new IndexScanSchedule({ indexing, scheduler, authority: () => guarded.workflowScope(INDEX_WORKFLOW_ID), permissions, vectors, records, clock, latch, logger, keepAlive: (work) => keepAliveWhile(work) });
  const handleJobMessage = (message: unknown, trusted: boolean) => handleJobRequest({ jobs, indexing, interactive: () => guarded.interactive() }, message, trusted);
  // E3': a page instantiates modules over read-only records and projection and refused model/agent paths; the background gives them the real ones.
  // A page module's background requests are trusted runtime messages; in the background `background.request` is refused (`refuseBackgroundSelfRequest`).
  // A page's module requests are tracked while in flight, so the page can answer the background's confirmation for exactly those (S14).
  const pageRelay = new PageRelay();
  const pageConfirmation = overrides.confirmation ?? declineAllConfirmation;
  const moduleServices = remoteSearch !== undefined ? pageModuleServices(context, { search: remoteSearch, send: pageRelay.tracking(send) }) : context;
  for (const factory of overrides.modules ?? moduleFactories) modules.instantiate(factory, moduleServices);
  // Module batches keep the event page alive like indexing batches do (a slow model call must not outlive the page and repeat on every wake).
  const moduleKeepAlive = overrides.keepAlive ?? (<T>(work: () => Promise<T>) => keepAliveWhile(work));
  if (role === "background") for (const handler of modules.jobHandlers()) jobs.register(moduleHistory.handler(keptAliveJobHandler(handler, moduleKeepAlive, overrides.moduleBatchCapMs, overrides.workSettleGraceMs)));
  // A confirm-class action inside a page's request asks that page (`relayConfirmation` over `send`, which reaches the extension's pages); a request
  // type with a longer deadline keeps the event page alive while it runs.
  const moduleRequests = role === "background" ? new ModuleRequests((id) => modules.requestHandler(id), { accountSignal: () => accounts.signal(), authority: (asks) => guarded.interactiveScope(asks), latch, grants: (id, actions, signal) => modules.requestGrants(id, actions, signal), confirmation: (requestId) => relayConfirmation(send, requestId), progress: (requestId) => relayProgress(send, requestId), keepAlive: moduleKeepAlive }) : undefined;
  const handleModuleMessage = (message: unknown, trusted: boolean): Promise<unknown> =>
    moduleRequests ? moduleRequests.handle(message, trusted) : Promise.resolve(isModuleMessage(message) ? { ok: false, error: "forbidden" } : undefined);

  // ---- onboarding, settings, permissions (S10) ----
  // E3': the background composition performs every endpoint operation (`EndpointOps`: one credential lock, one generation, the clearing latch, the
  // origin release); a page composition builds no such service, only the proxy that sends each request to the background.
  // `onConfigChanged` (never rejects): a saved or removed embedding endpoint that is not the destination the opt-in was reviewed for switches the opt-in off
  // right away; a saved or removed generative endpoint lets every module switch off an approval it holds for another model (E2).
  const lifecycle = moduleLifecycle(() => modules.lifecycleHooks(), { untagScope: (tagKeys) => guarded.untagScope(tagKeys), logger, latch });
  const onConfigChanged = async (changed: ModelRole, committed: ModelConfig | undefined): Promise<boolean> => {
    if (changed === "generative") {
      // Logged in the consent epoch first, synchronously with what was committed: a grant for another model is refused and switched off for good.
      await workflowGrants.modelChanged(committed === undefined ? undefined : modelSignature(committed));
      await lifecycle.modelChanged();
      return true;
    }
    try {
      await onboarding.disableFutureIfDestinationDiffers(await embeddingDestinationKey(), clock.now());
      return true;
    } catch (error) {
      logger.warn("the future-indexing consent could not be re-checked after the embedding endpoint changed", { errorName: error instanceof Error ? error.name : "error" });
      return false;
    }
  };
  const ops = role === "background" ? new EndpointOps({ releaseGraceMs: overrides.releaseGraceMs ?? TEST_ORIGIN_RELEASE_GRACE_MS, models: settings, mcp, origins, createClient, latch, logger, keepAlive: (work) => keepAliveWhile(work), onConfigChanged }) : undefined;
  const setup = new EndpointSetup({ origins, backend: ops ?? createRemoteEndpointBackend(link), logger });
  const embeddingOrigin = async () => {
    const config = await settings.get("embedding");
    return config ? modelOrigin(config) : undefined;
  };
  const embeddingDestinationKey = async (): Promise<string | undefined> => {
    const config = await settings.get("embedding");
    return config ? (await destinationOf(config))?.key : undefined;
  };
  const newMailIndexer = new NewMailIndexer({
    store: onboarding,
    submit: (refs, { actions, expectedDestination, future }) => indexing.submitRefs(refs, { actions, future, ...(expectedDestination === undefined ? {} : { expectedDestination }) }),
    authority: () => guarded.workflowScope(INDEX_WORKFLOW_ID),
    endpointAllowed: async () => {
      const origin = await embeddingOrigin();
      return origin !== undefined && (await origins.has(origin));
    },
    destination: embeddingDestinationKey,
    latch,
    clock,
    logger,
  });
  newMailDispatcher.add({
    // AC-CLS-5: all folders only while future indexing is on for a folder that is not an inbox.
    monitorAllFolders: async () => {
      const future = await onboarding.future();
      return future.enabled && future.folders.some((f) => !isInboxFolder(f));
    },
    arrive: () => newMailIndexer.arrive(),
    eligible: (folder, arrival) => newMailIndexer.eligible(folder, arrival),
    handle: (event, arrival) => newMailIndexer.handle(event, arrival),
  });
  for (const subscriber of modules.newMailSubscribers()) newMailDispatcher.add(subscriber);
  const refreshNewMail = () => void newMailDispatcher.refresh().catch((error: unknown) => logger.warn("the new-mail folder option could not be updated", { errorName: error instanceof Error ? error.name : "error" }));
  // The wizard's completion runs under this lock, one at a time (see `completeOnboardingNow`); the clear awaits it.
  let setupLock: Promise<unknown> = Promise.resolve();
  const cleaner = new LocalDataCleaner({
    indexing,
    latch,
    // `refresh`: the cleared approvals and the future-indexing choice no longer need all folders (AC-CLS-5).
    newMail: { async drain() { await newMailDispatcher.drain(); await newMailIndexer.drain(); }, refresh: refreshNewMail },
    ...(ops ? { endpoint: ops } : {}),
    // E2'/E4: the clear barrier includes the wizard's completion: the store's serialized writes and the completion that holds the setup lock.
    ...(role === "background" ? { onboarding: { barrier: () => onboarding.barrier(), idle: async () => { await setupLock; await onboarding.idle(); } } } : {}),
    projection,
    // AC-SEC-5: what modules tagged outside the projection ledger (the classifier's tag) goes in the same step.
    ...(role === "background" ? { modules: lifecycle, mutations: inflight } : {}),
    actions: () => guarded.clearProjectionActions(),
    records,
    mcp,
    storage: mcpStorage,
    origins: {
      used: () => endpointOriginsInUse({ models: settings, mcp }),
      remove: (origin) => origins.remove(origin),
      ...(origins.grantedOrigins ? { grantedOrigins: () => origins.grantedOrigins!() } : {}),
    },
    logger,
    ...(overrides.clearJobWaitMs === undefined ? {} : { jobWaitMs: overrides.clearJobWaitMs }),
  });
  // The wizard's completion (E2'): ONE background operation. It takes the setup lock (completions run one at a time) and refuses while
  // local data is being cleared; re-checks the reviewed destination FIRST; checks the permissions the indexing needs; stores the
  // initial job HELD (not runnable: nothing is read or sent for it); commits the consent record and the completion in one write; and only
  // then releases the job. A refusal anywhere before leaves nothing runnable or stored. If the commit fails the held job is cancelled and the error
  // is reported to the caller; if the process dies between the two, the next background start finds the hold, sees no completion record with its token
  // and cancels it (`settleHold`), or sees one and releases it.
  const completeOnboardingNow = async (completion: OnboardingCompletion, actions: GuardedActions): Promise<OnboardingCompletionOutcome> => {
    completionsInFlight++;
    try {
      return await completeOnboardingBody(completion, actions);
    } finally {
      completionsInFlight--;
    }
  };
  const completeOnboardingBody = async (completion: OnboardingCompletion, actions: GuardedActions): Promise<OnboardingCompletionOutcome> => {
    refuseWhileClearing(latch, "completing the setup");
    if (completion.keepIndexing) {
      await onboarding.finishWithoutIndexing();
      return { status: "completed" };
    }
    // observed from here: a "Clear index" that starts AND finishes during the checks and the start below (it deletes the held job) is noticed before the
    // commit, though the latch is free again by then; the completion then rolls back instead of recording a start whose job is gone.
    const cleared = observeClear(latch);
    const indexingChosen = completion.initial !== undefined || completion.future !== undefined;
    const accountIds = [...new Set([...(completion.initial?.folders ?? []), ...(completion.future?.folders ?? [])].map(folder => folder.accountId))];
    const accountSignal = accounts.signal(accountIds);
    const inactive: OnboardingCompletionOutcome = { status: "start_failed", start: { status: "invalid", message: "Choose folders in enabled mail accounts." } };
    if (indexingChosen && (await embeddingDestinationKey()) !== completion.destination) return { status: "review_changed" };
    if (indexingChosen) {
      const origin = await embeddingOrigin();
      if (origin === undefined || !(await origins.has(origin).catch(() => false))) return { status: "start_failed", start: { status: "permission_denied", what: "embedding" } };
      if (!(await permissions.has([...READ_PERMISSIONS]).catch(() => false))) return { status: "start_failed", start: { status: "permission_denied", what: "mail" } };
    }
    if (!(await Promise.all(accountIds.map(id => accounts.isActive(id)))).every(Boolean) || accountSignal.aborted) return inactive;
    // The commit's identity: the completion record carries `completedAt === at`, and the job's hold carries the same number.
    // It is strictly greater than the completion already stored (identity from a value that can repeat): an attempt that started in the same millisecond as the
    // earlier completion, or after the clock went back, must not carry a token the earlier record already has, or `settleHold` would take the earlier commit for its own.
    const at = Math.max(clock.now(), ((await onboarding.state()).completedAt ?? 0) + 1);
    const hold = { requires: ONBOARDING_COMMIT_HOLD, token: at };
    let start: StartOutcome | undefined;
    // What `start` did to the job store, as soon as it did it (`onSubmitted` runs right after the held write): the rollback undoes exactly this, whether `start`
    // goes on to answer or throws. `previous` is the record a resume or rebuild replaced (nothing when it created the job).
    let submitted: { id: string; how: string; previous?: JobRecord } | undefined;
    let stopped: Awaited<ReturnType<typeof indexing.cancelInitialJobs>> | undefined;
    try {
      if (completion.initial) {
        const { folders, limit } = completion.initial;
        // `restartDone`: the wizard is an explicit user request for this scope; a finished job of it is rebuilt so mail that arrived since is selected.
        // `hold`: the job exists, but it is not runnable until the record below is committed.
        start = await indexing.start({ scope: { folders: [...folders] }, ...(limit === undefined ? {} : { limit }), restartDone: true, hold, onSubmitted: (s) => (submitted = s), ...(completion.destination === undefined ? {} : { expectedDestination: completion.destination }) }, actions);
        if (start.status === "denied" && start.reason === "review_changed") return { status: "review_changed" };
        if (start.status !== "started") return { status: "start_failed", start };
      }
      // The choice is authoritative (the review said so): the indexing of existing mail that is already running or waiting and is not what was chosen is stopped
      // as part of this commit, and given back exactly if the commit fails. (Future indexing needs no such step: the store's `complete` cancels the new-mail jobs
      // of the superseded epoch when the opt-in is off or changed, after its write.)
      // With an initial choice the same rule holds for every OTHER job of existing mail (other folders, another limit or another destination): the
      // wizard's choice is authoritative, so it is stopped here, in the same transaction (all or nothing, restored exactly on a failed commit). The job this
      // completion started or kept (an identical scope) is excluded: it continues.
      stopped = await indexing.cancelInitialJobs(start?.status === "started" ? start.job.id : undefined);
      await stopped.settled;
      refuseIfCleared(cleared, latch, "completing the setup");
      accountSignal.throwIfAborted();
      const future = completion.future;
      // ONE storage write (the store's `complete`): the flag and the consent record land together or not at all.
      await onboarding.complete({ at, ...(future ? { future: { enabled: true, folders: [...future.folders], enabledAt: at, ...(completion.destination === undefined ? {} : { destination: completion.destination }) } } : {}) });
    } catch (error) {
      // Rollback undoes exactly what THIS transaction did to the job store, and each step of it can fail on its own: every step runs whatever the others did, and
      // what could not be undone is REPORTED (`CompletionRolledBackError`), never swallowed, because the wizard's words depend on it.
      //  - jobs it cancelled (no initial indexing chosen): `stopped.restore()` writes each back by compare-and-set; one that fails stays cancelled, visible and
      //    startable in the settings;
      //  - a job it created: cancelled (a held job never ran). If that write fails the job stays HELD, which is not runnable, and the `settleHold` of the next wake
      //    (there is an alarm: the held write scheduled it) cancels it, because no completion record carries its token;
      //  - a job it resumed or rebuilt: the record it replaced is written back by compare-and-set on this transaction's hold. If that write fails the hold
      //    carries the same record (`JobHold.previous`), so the next wake's `settleHold` puts it back from the store alone;
      //  - a job that was already queued or running (`unchanged`) was not changed by it and is left as it is.
      let rolledBack = true;
      const attempt = async (step: () => Promise<unknown>): Promise<void> => {
        try {
          await step();
        } catch (failure) {
          rolledBack = false;
          logger.warn("a step of the setup's rollback failed", { errorName: failure instanceof Error ? failure.name : "error" });
        }
      };
      if (stopped !== undefined) await attempt(() => stopped!.restore());
      if (submitted !== undefined && submitted.how !== "unchanged") {
        const { id, previous: replaced } = submitted;
        if (submitted.how === "started" || replaced === undefined) await attempt(() => jobs.cancel(id));
        else await attempt(async () => void (await jobs.restoreHeld(id, replaced, hold)));
      }
      if (rolledBack && error === accountSignal.reason && accountSignal.aborted) return inactive;
      if (rolledBack) throw error;
      throw new CompletionRolledBackError("incomplete", error);
    }
    // COMMITTED. Everything below is its own step with its own failure: none of them may make the caller believe nothing was saved (the wizard says "nothing was
    // saved" for a throw), so none of them throws. What did not complete is reported in `notices`, and the job is released or deliberately left held (below).
    const notices: PostCommitNotice[] = [];
    // The destination was checked at the top and the commit came after several awaits: an embedding endpoint saved in between is NOT the one this consent was
    // reviewed for. Its own save re-checked the consent before this one existed, so the consent just committed is re-checked here, once, against the record as it is.
    // The destination is read INSIDE the guarded step: a storage read that fails here must not turn a committed setup into an error.
    if (completion.future !== undefined) {
      try {
        if (await onboarding.disableFutureIfDestinationDiffers(await embeddingDestinationKey(), clock.now())) notices.push("new_mail_switched_off");
      } catch (error) {
        notices.push("destination_not_rechecked");
        logger.warn("the new-mail destination could not be re-checked after the setup was saved", { errorName: error instanceof Error ? error.name : "error" });
      }
    }
    // Only now may the job run, and it is released whether or not the re-check above worked: the job carries its own space and destination and every batch of it
    // is checked against the configuration and the consent record before it sends (`IndexingService.runBatch`), so a failed re-check cannot make it send anywhere
    // it should not. If the release itself fails the job stays HELD on purpose: the completion record with this token is in the store, so the next
    // `settleHold` (background start or wake alarm) releases it; the notice tells the user it has not started yet.
    if (start?.status === "started" && start.how !== "unchanged") {
      try {
        await jobs.release(start.job.id, hold);
      } catch (error) {
        notices.push("initial_not_released");
        logger.warn("the initial index job could not be released; it is released at the next wake", { errorName: error instanceof Error ? error.name : "error" });
      }
    }
    return { status: "completed", ...(start ? { start } : {}), ...(stopped !== undefined && stopped.count > 0 ? { stopped: stopped.count } : {}), ...(notices.length > 0 ? { notices } : {}) };
  };
  const completeOnboarding = (completion: OnboardingCompletion, actions: GuardedActions): Promise<OnboardingCompletionOutcome> => {
    const run = setupLock.then(() => completeOnboardingNow(completion, actions));
    setupLock = run.catch(() => undefined);
    // The opt-in may now cover a folder that is not an inbox (AC-CLS-5).
    void run.finally(() => role === "background" && refreshNewMail()).catch(() => undefined);
    return run;
  };
  // A page never answers a setup message (only the background has a listener); the role check keeps a page composition from running one by mistake.
  const setAccountActive = async (id: string, active: boolean): Promise<void> => {
    const reply = await send({ type: "tbas.setup.account-active", id, active });
    if (typeof reply !== "object" || reply === null || !("ok" in reply) || reply.ok !== true) throw new Error("The account setting could not be saved.");
  };
  const handleSetupMessage = async (message: unknown, trusted: boolean): Promise<SetupResponse | undefined> => {
    if (typeof message === "object" && message !== null && "type" in message && message.type === "tbas.setup.account-active") {
      if (!trusted || role !== "background") return { ok: false, error: "forbidden" };
      if (!("id" in message) || typeof message.id !== "string" || !("active" in message) || typeof message.active !== "boolean") return { ok: false, error: "invalid_request" };
      if (latch.held()) return { ok: false, error: "clearing" };
      try {
        await accounts.set(message.id, message.active);
        void newMailDispatcher.refresh().catch(() => undefined);
        // Reactivation restores access: index jobs that switching the account off stopped continue from their checkpoint.
        if (message.active) void indexing.resumeForAccount(message.id).catch((error: unknown) => logger.warn("index jobs could not be resumed for a reactivated account", { errorName: error instanceof Error ? error.name : "error" }));
        return { ok: true };
      } catch {
        return { ok: false, error: "failed" };
      }
    }
    return (ops === undefined ? Promise.resolve(isSetupMessage(message) ? { ok: false, error: "forbidden" } : undefined) : handleSetupRequest({ indexing, cleaner, endpoint: ops, completeOnboarding, interactive: () => guarded.interactive(), ensureInstallKey: () => installKey.key(), latch }, message, trusted));
  };
  const launcher = new OnboardingLauncher({ store: onboarding, opener: pageOpener, logger });
  const watcher = new PermissionWatcher({
    store: onboarding,
    jobs,
    embeddingOrigin,
    generativeOrigin: async () => {
      const config = await settings.get("generative");
      return config ? modelOrigin(config) : undefined;
    },
    mcpServers: async () => (await mcp.list()).flatMap((server) => {
      const origin = originPattern(server.url);
      return origin === undefined ? [] : [{ id: server.id, origin }];
    }),
    closeMcp: (id) => mcp.closeSessions([id]),
    modules: lifecycle,
    grants: workflowGrants,
    clock,
    logger,
  });
  // S14: the Space, the module menus, the display script and the inline panel (background only: a page registers nothing).
  // `mail`: an insight reads exactly the displayed message through the host's mail (a module's own mail is scoped to its grants, AC-HARD-2).
  const ui = new UiIntegrations({
    space: appearance.showSpace && modules.views().length ? { name: "tbas", title: manifest.name } : false,
    host: overrides.uiHost ?? createUiHost(mailApi), menus: () => modules.moduleMenus(), insights: () => modules.insights(), permissions, mail: context.mail, latch, logger });
  if (role === "background") {
    void ui.start();
    // A permission removed while the background was not running raised no event: each module re-checks its approval now (AC-PERM-2).
    void workflowGrants.started();
    void lifecycle.started();
    // Listeners: registered while the event page evaluates, so the events wake it. Each guards its own failure.
    // The event exists only while the mail permissions are granted: without them the subscription is a no-op, and it is tried
    // again when `permissions.onAdded` reports the grant. Once subscribed it is not repeated (a second listener would index twice).
    const newMail = overrides.newMail ?? createBrowserNewMailSource(undefined, { onError: (error) => logger.warn("a page of a new-mail delivery could not be read", { errorName: error instanceof Error ? error.name : "error" }) });
    // The dispatcher is the one owner of the subscription state: after a lost listener (AC-CONS-16) a later permission grant subscribes again.
    const subscribe = () => {
      if (newMailDispatcher.subscribed) return;
      if (!newMailDispatcher.subscribe(newMail)) logger.info("messages.onNewMailReceived is not available; new mail is not indexed until the mail permissions are granted");
      // Registered as wide as before (all folders) and narrowed to the subscribers' union once their requirements are read (AC-CLS-5).
      else refreshNewMail();
    };
    subscribe();
    const events = overrides.permissionEvents ?? createBrowserPermissionEvents();
    events.onAdded((added) => {
      if (added.permissions.some((p) => READ_PERMISSIONS.includes(p))) subscribe();
      // The display script needs `scripting` and `messagesRead`: registered as soon as both are granted.
      void ui.permissionsChanged().catch((error: unknown) => logger.warn("the message display script could not be registered", { errorName: error instanceof Error ? error.name : "error" }));
    });
    events.onRemoved((removed) => {
      // Invalidate held workflow clients even if a grant was withdrawn during the mail checks.
      if (removed.origins.length || removed.permissions.some((p) => READ_PERMISSIONS.includes(p))) permissionRevision++;
      for (const origin of removed.origins) originRemovedAt.set(origin, permissionRevision);
      if (removed.permissions.some((p) => READ_PERMISSIONS.includes(p))) readRemovedAt = permissionRevision;
      void watcher.handleRemoved(removed).catch((error: unknown) => logger.warn("permission removal handling failed", { errorName: error instanceof Error ? error.name : "error" }));
    });
  }
  const createOnboarding = () =>
    new OnboardingFlow({
      mail: context.mail,
      complete: role === "page" ? (completion) => link.completeOnboarding(completion) : completeOnboarding,
      embedding: () => settings.get("embedding"),
      destination: (config) => destinationOf(config),
      requestReadAccess: () => requestReadAccess(permissions),
      mailAllowed: () => permissions.has([...READ_PERMISSIONS]),
      embeddingAllowed: async () => {
        const origin = await embeddingOrigin();
        return origin === undefined ? false : origins.has(origin).catch(() => false);
      },
      clock,
      logger,
    });
  const startupSweep = async (): Promise<void> => {
    const [swept, released, display] = await Promise.allSettled([jobs.resumeAll({ startup: true }), ops ? ops.sweepOrphanOrigins() : Promise.resolve([]), ui.permissionsChanged()]);
    if (display.status === "rejected") logger.warn("the message display script could not be registered", { errorName: display.reason instanceof Error ? display.reason.name : "error" });
    if (swept.status === "rejected") logger.warn("job start-up sweep failed", { error: swept.reason });
    if (released.status === "rejected") logger.warn("origin start-up sweep failed", { errorName: released.reason instanceof Error ? released.reason.name : "error" });
    else if (released.value.length > 0) logger.info("orphaned host permissions released at start-up", { count: released.value.length });
  };
  // S10.6: an update restarts the background like a start-up does, so the grace-delayed releases of the previous one died with it: the orphan-origin
  // sweep runs then too (never on an ordinary wake). It is logged and never changes what `onInstalled` answers.
  const handleInstalled = async (details: { reason?: string }) => {
    if (details?.reason === "update" && ops) void ops.sweepOrphanOrigins().catch((error: unknown) => logger.warn("origin sweep after an update failed", { errorName: error instanceof Error ? error.name : "error" }));
    // An install or an update starts without the registrations of an earlier run: the display script is registered again when it is permitted.
    if (role === "background" && (details?.reason === "install" || details?.reason === "update")) void ui.permissionsChanged().catch((error: unknown) => logger.warn("the message display script could not be registered", { errorName: error instanceof Error ? error.name : "error" }));
    if (!appearance.showOnboarding || (!modules.features().some(f => f !== "tools") && !modules.wizardSteps().length)) return "ignored" as const;
    return launcher.handleInstalled(details);
  };
  const loadSettings = async () => ({ ...await loadSettingsModel({ models: settings, capabilitiesOf: (provider) => resolveCapabilities({ provider }), mcp, snapshot: (id) => setup.mcpSnapshot(id), origins, permissions, store: onboarding, link, destination: embeddingDestinationKey }), accounts: await accounts.list().catch(() => undefined) });

  const answerConfirmation = (message: unknown) => pageRelay.answer(message, pageConfirmation);
  const surface = { registry, policy, guarded, modules, models, mcp, storage: mcpStorage, permissions, origins, setup, onboarding, link, requestReadAccess: () => requestReadAccess(permissions), createOnboarding, loadSettings, setAccountActive, handleSetupMessage, logger, answerConfirmation, selection: context.selection } satisfies PageComposition;
  // E3': a page gets none of the objects that hold an IndexedDB writer (records, vectors, jobs, the job runner, indexing, projection, the cleaner).
  if (role === "page") return surface;
  return { ...surface, workflowModels, workflowGrants, records, scheduler, context, projection, vectors, jobStore, executionLog, jobs, indexing, search, handleSearchMessage, handleModuleMessage, indexScan, handleJobMessage, handleInstalled, startupSweep, ui, newMailIndexer, newMailDispatcher, cleaner };
}
