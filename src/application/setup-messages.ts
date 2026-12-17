import { endpointUrlProblem, isEndpointOriginPattern, type MailFolderRef, McpCredentials, McpServerConfig, ModelConfig, ModelRole } from "../domain";
import type { ClearGate } from "./clear-latch";
import type { ClearOutcome, LocalDataCleaner } from "./clear-local-data";
import type { McpSnapshot, McpToolDelta } from "./mcp-service";
import type { EndpointBackend, McpTestOutcome, McpToolsOutcome, ModelSignature, RemoveOutcome, SaveOutcome, TestOutcome } from "./endpoint-setup";
import { ClearInProgressError, type ClearReason } from "./clear-latch";
import type { GuardedActions } from "./guarded-actions";
import type { StartOutcome } from "./indexing-service";
import type { JobControlOutcome, JobView } from "./job-runner";
import { McpConfigError, validateMcpServerConfig } from "./mcp-servers";

// The pages (onboarding, settings) and the background talk by runtime messages, because the work that must not be duplicated lives in
// the background: the job runner (one writer of the jobs), `IndexingService.clear` (it aborts the in-flight work of that one instance),
// the MCP sessions, the credential store with its lock and the tool registry the background holds. Invariant E3': a page performs no
// endpoint network I/O and no credential or configuration storage write. It makes the synchronous `permissions.request` inside the
// click and then sends one of the messages below; it renders and never runs a job. Every request here changes something or contacts an
// endpoint, so every one is honoured only from this extension's own pages, and none while "Clear all local data" runs (E4).

/** What a page can ask the background to do for an endpoint (`EndpointBackend`), by name. */
export type EndpointRequest =
  | { op: "model-save"; role: ModelRole; config: ModelConfig }
  | { op: "model-test"; role: ModelRole; config: ModelConfig }
  | { op: "model-remove"; role: ModelRole; expected: ModelSignature }
  | { op: "model-reset-overrides"; role: ModelRole; expected: ModelSignature; kept: string[] }
  | { op: "mcp-save"; config: McpServerConfig; secrets?: McpCredentials }
  | { op: "mcp-save-test"; config: McpServerConfig; secrets?: McpCredentials }
  | { op: "mcp-discover"; config: McpServerConfig; secrets?: McpCredentials }
  /** `authorizationServer`: the authorization server's origin the click was granted (AC-HARD-3), one single-host pattern. */
  | { op: "mcp-authorize"; config: McpServerConfig; secrets?: McpCredentials; authorizationServer?: string }
  | { op: "mcp-tools"; id: string; enable: string[]; disable: string[]; revision: string }
  | { op: "mcp-snapshot"; id: string }
  | { op: "mcp-disconnect"; id: string; revision: string }
  | { op: "mcp-remove"; id: string; revision: string };

/**
 * The review step's confirmation, as ONE operation (E2'): everything the user chose and the destination the review showed. The
 * background re-checks the destination first and only then starts the initial indexing and persists the wizard's completion and the
 * opt-in to index new mail; on any refusal nothing was started or stored.
 */
export interface OnboardingCompletion {
  /** A setup without search changes only the completion flag. Never mint or replace an indexing hold token. */
  keepIndexing?: true;
  /** The `consentKey` of the embedding configuration the review showed (`undefined`: it showed none). Checked against the configuration now, before anything else. */
  destination?: string;
  /** Index these folders now (the newest `limit` of them, or all): started by the background with the interactive authority of the confirming click. */
  initial?: { folders: MailFolderRef[]; limit?: number };
  /** Index new mail in these folders from now on: persisted as the opt-in `{epoch, destination, folders}`. */
  future?: { folders: MailFolderRef[] };
}

/**
 * What did not finish AFTER the setup was committed (the completion and the opt-in are stored, so the outcome is `completed` and never an error):
 * `destination_not_rechecked` (the storage read that re-checks the embedding destination failed; new mail is still only sent to the reviewed endpoint, each
 * send checks it), `new_mail_switched_off` (the re-check found the endpoint changed meanwhile and switched the opt-in off), `initial_not_released` (the
 * initial job is stored but still held; the next background start or wake releases it).
 */
export type PostCommitNotice = "destination_not_rechecked" | "new_mail_switched_off" | "initial_not_released";

/** What the confirmation did, which is exactly what the wizard says: nothing happened unless `completed`. */
export type OnboardingCompletionOutcome =
  /** The initial indexing started (when asked for) and the completion and the opt-in are stored. */
  | { status: "completed"; start?: StartOutcome; /** How many running or waiting indexing jobs of existing mail the commit stopped (the choice of no initial indexing); absent: none. */ stopped?: number; /** What did not finish after the commit (never an error: the setup IS saved). */ notices?: PostCommitNotice[] }
  /** The embedding configuration is not the reviewed one (or changed while the start resolved it): nothing was started or stored. */
  | { status: "review_changed" }
  /** The initial indexing did not start (a denial, an invalid scope, no endpoint): nothing was started or stored. */
  | { status: "start_failed"; start: StartOutcome };

export type SetupRequest =
  /** Cancels all jobs and deletes the vectors, jobs and selections (settings: "Clear index"). */
  | { type: "tbas.setup.clear-index" }
  /** "Clear all local data": the whole ordered sequence of AC-SEC-5. `force` goes on even when result tags cannot be removed; `leaveTags` runs no tag cleanup (after `cleanup_cut_off`). */
  /** `confirmed`: the user confirmed this clear on the page (its box ticked when the clear was asked for); a request without it is refused. */
  | { type: "tbas.setup.clear-all"; confirmed: true; force?: boolean; leaveTags?: boolean }
  /** Saves, tests, discovers, signs in, disconnects or removes a model or an MCP server, on the form's submitted configuration. */
  | ({ type: "tbas.setup.endpoint" } & EndpointRequest)
  /** Records the wizard's completion and the future-indexing opt-in. */
  | ({ type: "tbas.setup.onboarding-complete" } & OnboardingCompletion)
  /** Makes the per-install fingerprint key when there is none (a page may not write storage); the page then reads it. */
  | { type: "tbas.setup.install-key" };

export type SetupResponse =
  | { ok: true }
  | { ok: true; clear: ClearOutcome }
  | { ok: true; result: unknown }
  | { ok: false; error: "forbidden" | "invalid_request" | "failed" | "clearing"; message?: string };

/** True for a message in the `tbas.setup.*` namespace: the only other messages the background answers (and may return a Promise for). */
export const isSetupMessage = (message: unknown): boolean => typeof message === "object" && message !== null && typeof (message as { type?: unknown }).type === "string" && (message as { type: string }).type.startsWith("tbas.setup.");

interface SetupHandlerDeps {
  indexing: { clear(): Promise<void> };
  cleaner: Pick<LocalDataCleaner, "run">;
  /** The endpoint operations (`EndpointOps`). */
  endpoint: EndpointBackend;
  /**
   * Completes the wizard as one operation (see `OnboardingCompletion`). Rejects `ClearInProgressError` while local data is cleared, and with
   * whatever made the store write fail after the initial indexing started (that job was cancelled first).
   */
  completeOnboarding(completion: OnboardingCompletion, actions: GuardedActions): Promise<OnboardingCompletionOutcome>;
  /** The interactive authority the confirming click stands for (`GuardedActionsHost.interactive`): only a trusted page message reaches here. */
  interactive(): GuardedActions;
  /** Makes the per-install fingerprint key when there is none. */
  ensureInstallKey?(): Promise<unknown>;
  /** Invariant E4: while "Clear all local data" runs, everything that changes state other than the clear itself is refused (`clearing`). */
  latch?: ClearGate;
}

/** `clearing`, and when only the index is being cleared, `message: "index"` (the page words it: the wording must not say local data is cleared when it is not). */
const clearingReply = (reason: ClearReason | undefined): SetupResponse => ({ ok: false, error: "clearing", ...(reason === "index" ? { message: "index" } : {}) });

const isRecord = (candidate: unknown): candidate is Record<string, unknown> => typeof candidate === "object" && candidate !== null && !Array.isArray(candidate);
const isId = (v: unknown): v is string => typeof v === "string" && v !== "";
const isRole = (v: unknown): v is ModelRole => v === "generative" || v === "embedding";

const PROVIDERS = ["ollama", "openai-compatible", "openai", "anthropic"];

/** The model signature a Remove carries (`ModelSignature`): exactly these three fields of the right types, else `undefined`. */
function parseSignature(value: unknown): ModelSignature | undefined {
  if (!isRecord(value) || typeof value.provider !== "string" || !PROVIDERS.includes(value.provider) || typeof value.model !== "string") return undefined;
  if (value.endpoint !== null && typeof value.endpoint !== "string") return undefined;
  return { provider: value.provider as ModelSignature["provider"], model: value.model, endpoint: value.endpoint as string | null };
}
const isNames = (candidate: unknown): candidate is string[] => Array.isArray(candidate) && candidate.every((n) => typeof n === "string");

/** A model configuration from a message: only the known fields, each of the right type; anything else is refused. (`ModelSettingsStore` validates the values themselves when it stores them.) */
function parseModelConfig(value: unknown): ModelConfig | undefined {
  if (!isRecord(value) || typeof value.provider !== "string" || !PROVIDERS.includes(value.provider) || typeof value.model !== "string") return undefined;
  const out: ModelConfig = { provider: value.provider as ModelConfig["provider"], model: value.model };
  if (value.baseUrl !== undefined) {
    if (typeof value.baseUrl !== "string") return undefined;
    out.baseUrl = value.baseUrl;
  }
  if (value.apiKey !== undefined) {
    if (typeof value.apiKey !== "string") return undefined;
    out.apiKey = value.apiKey;
  }
  for (const field of ["maxRetries", "contextBudget", "dimensions"] as const) {
    const v = value[field];
    if (v === undefined) continue;
    if (typeof v !== "number") return undefined;
    out[field] = v;
  }
  if (value.capabilities !== undefined) {
    if (!isRecord(value.capabilities)) return undefined;
    out.capabilities = { ...value.capabilities } as ModelConfig["capabilities"] & object;
  }
  return out;
}

/** The secrets a server form can carry: header values and a bearer token. Nothing else is accepted from a message (OAuth state is the background's own). */
function parseSecrets(value: unknown): McpCredentials | undefined | "invalid" {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return "invalid";
  const out: McpCredentials = {};
  if (value.headers !== undefined) {
    if (!isRecord(value.headers) || !Object.values(value.headers).every((candidate) => typeof candidate === "string")) return "invalid";
    out.headers = { ...(value.headers as Record<string, string>) };
  }
  if (value.bearer !== undefined) {
    if (typeof value.bearer !== "string") return "invalid";
    out.bearer = value.bearer;
  }
  return out;
}

const parseFolders = (value: unknown): MailFolderRef[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const out: MailFolderRef[] = [];
  for (const f of value) {
    if (!isRecord(f) || typeof f.accountId !== "string" || f.accountId === "" || typeof f.path !== "string" || f.path === "") return undefined;
    out.push({ accountId: f.accountId, path: f.path });
  }
  return out;
};

/** The completion a page sent, or `undefined` when it is not what the wizard sends (only these fields, each of the right type). */
function parseCompletion(request: Record<string, unknown>): OnboardingCompletion | undefined {
  if ("keepIndexing" in request) {
    return request.keepIndexing === true && Object.keys(request).every((key) => key === "type" || key === "keepIndexing")
      ? { keepIndexing: true } : undefined;
  }
  if (request.destination !== undefined && typeof request.destination !== "string") return undefined;
  const out: OnboardingCompletion = request.destination === undefined ? {} : { destination: request.destination };
  if (request.initial !== undefined) {
    const initial = request.initial;
    const folders = isRecord(initial) ? parseFolders(initial.folders) : undefined;
    if (!isRecord(initial) || folders === undefined || folders.length === 0 || (initial.limit !== undefined && typeof initial.limit !== "number")) return undefined;
    out.initial = { folders, ...(initial.limit === undefined ? {} : { limit: initial.limit as number }) };
  }
  if (request.future !== undefined) {
    const f = request.future;
    const folders = isRecord(f) ? parseFolders(f.folders) : undefined;
    if (!isRecord(f) || folders === undefined || folders.length === 0) return undefined;
    out.future = { folders };
  }
  return out;
}

const INVALID: SetupResponse = { ok: false, error: "invalid_request" };

/** Runs one endpoint request. `INVALID` for a payload that is not what the page sends; the operations validate the VALUES themselves, against the submitted form. */
async function handleEndpoint(endpoint: EndpointBackend, request: Record<string, unknown>): Promise<SetupResponse> {
  const answer = (result: unknown): SetupResponse => ({ ok: true, result });
  const secrets = parseSecrets(request.secrets);
  switch (request.op) {
    case "model-save":
    case "model-test": {
      const config = parseModelConfig(request.config);
      if (!isRole(request.role) || config === undefined) return INVALID;
      // The narrowest point before any permission, store write or request: an address that is not one literal, allowed host (a wildcard above all) is refused here.
      const problem = config.baseUrl === undefined ? undefined : endpointUrlProblem(config.baseUrl);
      if (problem !== undefined) return { ok: false, error: "invalid_request", message: problem };
      return answer(await (request.op === "model-save" ? endpoint.saveModel(request.role, config) : endpoint.testModel(request.role, config)));
    }
    case "model-remove": {
      // A removal is bound to the configuration the page displayed: there is no Remove without its signature.
      const expected = parseSignature(request.expected);
      if (!isRole(request.role) || expected === undefined) return INVALID;
      return answer(await endpoint.removeModel(request.role, expected));
    }
    case "model-reset-overrides": {
      // Bound like a removal to what the page displayed: the signature and the names of the kept settings, both required.
      const expected = parseSignature(request.expected);
      if (!isRole(request.role) || expected === undefined || !isNames(request.kept)) return INVALID;
      return answer(await endpoint.resetModelOverrides(request.role, expected, [...request.kept]));
    }
    case "mcp-save":
    case "mcp-save-test":
    case "mcp-discover":
    case "mcp-authorize": {
      if (!isRecord(request.config) || secrets === "invalid") return INVALID;
      // The same boundary rule as for a model configuration (`parseModelConfig`): a malformed server is refused HERE, before any operation
      // (and so any permission release, store write or request) is reached. The operations validate again, against the stored state.
      let config: McpServerConfig;
      try {
        config = validateMcpServerConfig(request.config);
      } catch (error) {
        if (error instanceof McpConfigError) return { ok: false, error: "invalid_request", message: error.message };
        throw error;
      }
      if (request.op === "mcp-save") return answer(await endpoint.saveMcp(config, secrets));
      if (request.op === "mcp-save-test") return answer(await endpoint.saveAndTestMcp(config, secrets));
      if (request.op === "mcp-authorize") {
        const extra: unknown = request.authorizationServer;
        if (extra !== undefined && (typeof extra !== "string" || !isEndpointOriginPattern(extra))) return INVALID;
        return answer(await endpoint.authorizeMcp(config, secrets, extra === undefined ? {} : { authorizationServer: extra }));
      }
      // A discovery never carries a selection: the enabled set changes only through `mcp-tools` (MCP selection authority), so whatever else the message says is ignored.
      return answer(await endpoint.discoverMcp(config, secrets === undefined ? {} : { secrets }));
    }
    case "mcp-tools":
      // A selection is a per-tool delta; a whole set (`enabled`) is not accepted, so no page can write back a set it computed from an older display.
      if (!isId(request.id) || !isNames(request.enable) || !isNames(request.disable) || request.enabled !== undefined) return INVALID;
      // There is no selection without a revision.
      if (!isId(request.revision)) return INVALID;
      return answer(await endpoint.setMcpTools(request.id, { enable: request.enable, disable: request.disable }, request.revision));
    case "mcp-snapshot":
      if (!isId(request.id)) return INVALID;
      return answer((await endpoint.mcpSnapshot(request.id)) ?? null);
    case "mcp-disconnect":
    case "mcp-remove":
      // Bound to the revision the page displayed: there is no Disconnect or Remove without one.
      if (!isId(request.id) || !isId(request.revision)) return INVALID;
      return answer(request.op === "mcp-disconnect" ? await endpoint.disconnectMcp(request.id, request.revision) : await endpoint.removeMcp(request.id, request.revision));
    default:
      return INVALID;
  }
}

/** Answers a setup request, or returns `undefined` for a message that is not one. An untrusted sender (a message-display script, anything that is not an extension page) is `forbidden`. */
export async function handleSetupRequest(deps: SetupHandlerDeps, message: unknown, trusted: boolean): Promise<SetupResponse | undefined> {
  if (!isSetupMessage(message)) return undefined;
  const request = message as Record<string, unknown> & { type: string };
  if (!trusted) return { ok: false, error: "forbidden" };
  // E4: a clear that is running owns every store; the one request it accepts is another clear (it joins the running one).
  if (request.type !== "tbas.setup.clear-all" && deps.latch?.held()) return clearingReply(deps.latch.reason?.());
  switch (request.type) {
    case "tbas.setup.clear-index":
      await deps.indexing.clear();
      return { ok: true };
    case "tbas.setup.clear-all":
      // D3 (b): Clear all deletes everything; only a request that says the user confirmed it on the page runs it.
      if (request.confirmed !== true || [request.force, request.leaveTags].some((flag) => flag !== undefined && typeof flag !== "boolean")) return { ok: false, error: "invalid_request" };
      return { ok: true, clear: await deps.cleaner.run({ force: request.force === true, ...(request.leaveTags === true ? { leaveTags: true } : {}) }) };
    case "tbas.setup.install-key":
      await deps.ensureInstallKey?.();
      return { ok: true };
    case "tbas.setup.endpoint":
      return handleEndpoint(deps.endpoint, request);
    case "tbas.setup.onboarding-complete": {
      const completion = parseCompletion(request);
      if (completion === undefined) return INVALID;
      try {
        return { ok: true, result: await deps.completeOnboarding(completion, deps.interactive()) };
      } catch (error) {
        // A rollback that did not finish is said as such, whatever made the completion fail: the jobs it left are not as they were.
        if (error instanceof CompletionRolledBackError) return { ok: false, error: "failed", message: ROLLBACK_INCOMPLETE };
        if (error instanceof ClearInProgressError) return clearingReply(error.reason);
        // The completion was not stored and every job it touched was put back (or never changed): the page is told so, without the cause (it may carry paths or text).
        return { ok: false, error: "failed" };
      }
    }
    default:
      return undefined;
  }
}

/** What a page uses to reach the background: job status and control, indexing, clearing, the endpoint operations and the wizard's completion. */
export interface BackgroundLink {
  listJobs(): Promise<JobView[]>;
  /** `expect`: the status the page displayed for the job when the user clicked; the background leaves a job that is in another stage by now. */
  jobAction(action: "pause" | "resume" | "cancel" | "rebuild", id: string, expect: JobView["status"]): Promise<{ outcome: JobControlOutcome; job: JobView | null }>;
  startIndex(request: { scope: Record<string, unknown>; limit?: number; destination?: string }): Promise<StartOutcome>;
  clearIndex(): Promise<void>;
  /**
   * How many stored vectors belong to a space other than the active one (the settings' "vectors of a previous model") and the key of the active space they were
   * counted against, with its effective dimensions (`active`): one answer, so the two describe one state.
   */
  indexStats(): Promise<{ otherSpaceVectors: number; active: string }>;
  /** Deletes the vectors of every space other than the active one; resolves with how many, or `stale` when the active space is not `expect` (the one the page showed). */
  removeOldIndex(expect: string): Promise<number | "stale">;
  /** `confirmed: true` only from a page whose user confirmed this clear (the background refuses a request without it). */
  clearAll(options: { confirmed: true; force?: boolean; leaveTags?: boolean }): Promise<ClearOutcome>;
  /** Asks the background to make the per-install fingerprint key if it does not exist (a page cannot write storage). */
  ensureInstallKey(): Promise<void>;
  /** One endpoint operation, run by the background (E3'). Resolves with the operation's own outcome; rejects `BackgroundLinkError` when the background refused it (`clearing`, `invalid_request`) or did not answer. */
  endpoint(request: EndpointRequest): Promise<unknown>;
  /** Completes the wizard in the background as one operation. Resolves with what it did; rejects `BackgroundLinkError` (`clearing`, `failed`: nothing was stored and any started job was cancelled). */
  completeOnboarding(completion: OnboardingCompletion): Promise<OnboardingCompletionOutcome>;
}

/** The `message` of a `failed` reply that says the completion's rollback did not finish (see `CompletionRolledBackError`). */
export const ROLLBACK_INCOMPLETE = "rollback_incomplete";

/**
 * What `completeOnboarding` rejects with when the completion failed AND putting the indexing jobs back as they were did not finish (a write of the rollback
 * failed too): the completion is not saved, but some jobs it touched are not as they were. A completion whose rollback finished rejects with the original
 * error itself, so every other rejection means "not saved, and every job restored or left as it was". `cause` is the error that made the completion fail.
 */
export class CompletionRolledBackError extends Error {
  override readonly name = "CompletionRolledBackError";
  constructor(readonly rollback: "incomplete", cause: unknown) {
    super("the setup was not completed and its rollback did not finish", { cause });
  }
}

export class BackgroundLinkError extends Error {
  override readonly name = "BackgroundLinkError";
  /** The background's own reason (`clearing`, `forbidden`, ...), when it gave one. */
  readonly reason: string | undefined;
  /** The background's explanation of an `invalid_request`, when it gave one (a configuration the background refused). */
  readonly detail: string | undefined;
  constructor(message: string, reason?: string, detail?: string) {
    super(message);
    this.reason = reason;
    this.detail = detail;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** `BackgroundLink` over a `send` function (`runtime.sendMessage` in the page). A reply that is not the expected shape is an error, never a silent default. */
export function createBackgroundLink(send: (message: unknown) => Promise<unknown>): BackgroundLink {
  const ask = async (message: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const reply = await send(message);
    if (!isObject(reply)) throw new BackgroundLinkError("the background did not answer");
    if (reply.ok !== true) {
      throw new BackgroundLinkError(`the background refused the request (${String(reply.error ?? "unknown")})`, typeof reply.error === "string" ? reply.error : undefined, typeof reply.message === "string" ? reply.message : undefined);
    }
    return reply;
  };
  return {
    async listJobs() {
      const reply = await ask({ type: "tbas.jobs.list" });
      if (!Array.isArray(reply.jobs)) throw new BackgroundLinkError("the background sent no job list");
      return reply.jobs as JobView[];
    },
    async jobAction(action, id, expect) {
      const reply = await ask({ type: `tbas.jobs.${action}`, id, expect });
      // An answer without a known outcome is not "done": the page cannot tell what happened, so it is an error (the UI says to try again).
      if (reply.outcome !== "applied" && reply.outcome !== "stale" && reply.outcome !== "gone") throw new BackgroundLinkError("the background sent no outcome");
      return { outcome: reply.outcome, job: (reply.job ?? null) as JobView | null };
    },
    async startIndex(request) {
      const reply = await ask({ type: "tbas.jobs.start-index", scope: request.scope, ...(request.limit === undefined ? {} : { limit: request.limit }), ...(request.destination === undefined ? {} : { destination: request.destination }) });
      if (!isObject(reply.start)) throw new BackgroundLinkError("the background sent no start outcome");
      return reply.start as unknown as StartOutcome;
    },
    async ensureInstallKey() {
      await ask({ type: "tbas.setup.install-key" });
    },
    async clearIndex() {
      await ask({ type: "tbas.setup.clear-index" });
    },
    async indexStats() {
      const reply = await ask({ type: "tbas.jobs.index-stats" });
      const stats = reply.stats;
      if (!isObject(stats) || typeof stats.otherSpaceVectors !== "number" || typeof stats.active !== "string") throw new BackgroundLinkError("the background sent no index statistics");
      return { otherSpaceVectors: stats.otherSpaceVectors, active: stats.active };
    },
    async removeOldIndex(expect) {
      const reply = await ask({ type: "tbas.jobs.remove-old-index", expect });
      if (reply.stale === true) return "stale";
      if (typeof reply.removed !== "number") throw new BackgroundLinkError("the background sent no outcome");
      return reply.removed;
    },
    async clearAll(options) {
      const reply = await ask({ type: "tbas.setup.clear-all", confirmed: options.confirmed, ...(options.force === undefined ? {} : { force: options.force }), ...(options.leaveTags === true ? { leaveTags: true } : {}) });
      if (!isObject(reply.clear)) throw new BackgroundLinkError("the background sent no clear outcome");
      return reply.clear as unknown as ClearOutcome;
    },
    async endpoint(request) {
      const reply = await ask({ type: "tbas.setup.endpoint", ...request });
      if (!("result" in reply)) throw new BackgroundLinkError("the background sent no result");
      return reply.result;
    },
    async completeOnboarding(completion) {
      // A message that got no answer at all (the send rejected, the page closed, the background restarted) leaves it OPEN whether the commit happened: it is a
      // `BackgroundLinkError` without a reason, which the wizard reports as "not confirmed", never as "nothing was saved". A refusal the background itself
      // answered (`ok: false`) came before any commit (everything after the commit is reported in `notices`, never thrown).
      const reply = await ask({ type: "tbas.setup.onboarding-complete", ...completion }).catch((error: unknown) => {
        if (error instanceof BackgroundLinkError) throw error;
        throw new BackgroundLinkError("the background did not answer", undefined, error instanceof Error ? error.name : undefined);
      });
      const result = reply.result;
      if (!isObject(result) || (result.status !== "completed" && result.status !== "review_changed" && result.status !== "start_failed")) throw new BackgroundLinkError("the background sent no completion outcome");
      return result as unknown as OnboardingCompletionOutcome;
    },
  };
}

/**
 * `EndpointBackend` over the link: the page composition's whole endpoint side. Each call is one `tbas.setup.endpoint` message, and the
 * outcome is the background's own, unchanged.
 */
export function createRemoteEndpointBackend(link: Pick<BackgroundLink, "endpoint">): EndpointBackend {
  return {
    saveModel: async (role, config) => (await link.endpoint({ op: "model-save", role, config })) as SaveOutcome,
    testModel: async (role, config) => (await link.endpoint({ op: "model-test", role, config })) as TestOutcome,
    removeModel: async (role, expected) => (await link.endpoint({ op: "model-remove", role, expected })) as RemoveOutcome,
    resetModelOverrides: async (role, expected, kept) => (await link.endpoint({ op: "model-reset-overrides", role, expected, kept: [...kept] })) as RemoveOutcome,
    saveMcp: async (config, secrets) => (await link.endpoint({ op: "mcp-save", config, ...(secrets === undefined ? {} : { secrets }) })) as SaveOutcome,
    saveAndTestMcp: async (config, secrets) => (await link.endpoint({ op: "mcp-save-test", config, ...(secrets === undefined ? {} : { secrets }) })) as McpTestOutcome,
    discoverMcp: async (config, options = {}) => (await link.endpoint({ op: "mcp-discover", config, ...(options.secrets === undefined ? {} : { secrets: options.secrets }) })) as McpTestOutcome,
    authorizeMcp: async (config, secrets, options = {}) => (await link.endpoint({ op: "mcp-authorize", config, ...(secrets === undefined ? {} : { secrets }), ...(options.authorizationServer === undefined ? {} : { authorizationServer: options.authorizationServer }) })) as McpTestOutcome,
    setMcpTools: async (id, change: McpToolDelta, revision) => (await link.endpoint({ op: "mcp-tools", id, enable: [...change.enable], disable: [...change.disable], revision })) as McpToolsOutcome,
    mcpSnapshot: async (id) => ((await link.endpoint({ op: "mcp-snapshot", id })) ?? undefined) as McpSnapshot | undefined,
    disconnectMcp: async (id, revision) => (await link.endpoint({ op: "mcp-disconnect", id, revision })) as RemoveOutcome,
    removeMcp: async (id, revision) => (await link.endpoint({ op: "mcp-remove", id, revision })) as RemoveOutcome,
  };
}
