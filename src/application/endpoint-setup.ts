import {
  McpError,
  ModelError,
  PROVIDER_DEFAULT_ENDPOINTS,
  cutSecrets,
  endpointUrlProblem,
  isEndpointOriginPattern,
  originPattern,
  type Logger,
  type McpCredentials,
  type McpServerConfig,
  type McpServerInfo,
  type ModelConfig,
  type ModelRole,
  type ProviderKind,
  type OriginPermissions,
} from "../domain";
import { clearingSentence } from "./clear-latch";
import { redactText } from "./logger";
import { McpConfigError, McpPartialSaveError, validateMcpServerConfig } from "./mcp-servers";
import type { McpShownState, McpSnapshot, McpToolDelta } from "./mcp-service";
import { BackgroundLinkError } from "./setup-messages";

/** The model form as a page reads it: every field is text. */
export interface ModelForm {
  provider: ProviderKind;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  /** Embedding role only. */
  dimensions?: string;
}

/** The configuration a form describes. Empty optional fields are left out; `dimensions` must be a positive whole number. */
export function modelConfigFromForm(form: ModelForm): { ok: true; config: ModelConfig } | { ok: false; message: string } {
  const config: ModelConfig = { provider: form.provider, model: (form.model ?? "").trim() };
  const baseUrl = form.baseUrl?.trim();
  if (baseUrl) config.baseUrl = baseUrl;
  if (form.apiKey !== undefined && form.apiKey !== "") config.apiKey = form.apiKey;
  const dimensions = form.dimensions?.trim();
  if (dimensions) {
    if (!/^\d{1,5}$/.test(dimensions) || Number(dimensions) < 1) return { ok: false, message: "Dimensions must be a positive whole number." };
    config.dimensions = Number(dimensions);
  }
  return { ok: true, config };
}

/** The MCP server form as a page reads it. Secrets are separate fields and are never part of the stored configuration. */
export interface McpForm {
  id: string;
  name: string;
  url: string;
  auth: "none" | "header" | "bearer" | "oauth";
  /** `header`: one header name and its value. */
  headerName?: string;
  headerValue?: string;
  bearer?: string;
  /** `oauth`: optional client id and scope. */
  clientId?: string;
  scope?: string;
}

/**
 * The configuration and the secrets a server form describes. The form says nothing about which tools are enabled (the checkboxes save themselves through
 * `setMcpTools`, with a revision), so `enabledTools` here is empty and the background ignores it on every save (MCP selection authority). Validation of the id and the URL is `validateMcpServerConfig`'s, at save. */
export function mcpFromForm(form: McpForm): { config: McpServerConfig; secrets?: McpCredentials } {
  const trim = (v: string | undefined) => (v ?? "").trim();
  const base = { id: trim(form.id), name: trim(form.name) || trim(form.id), url: trim(form.url), enabledTools: [] };
  switch (form.auth) {
    case "header": {
      const name = trim(form.headerName);
      return { config: { ...base, auth: { kind: "header", headerNames: name ? [name] : [] } }, ...(name && form.headerValue ? { secrets: { headers: { [name]: form.headerValue } } } : {}) };
    }
    case "bearer":
      return { config: { ...base, auth: { kind: "bearer" } }, ...(form.bearer ? { secrets: { bearer: form.bearer } } : {}) };
    case "oauth":
      return { config: { ...base, auth: { kind: "oauth", ...(trim(form.clientId) ? { clientId: trim(form.clientId) } : {}), ...(trim(form.scope) ? { scope: trim(form.scope) } : {}) } } };
    default:
      return { config: { ...base, auth: { kind: "none" } } };
  }
}

/** What the user sees for a failed Ollama connection test (AC-ONB-2). Ollama refuses a browser extension's Origin unless it is allowed. */
export const OLLAMA_ORIGINS_SETTING = "OLLAMA_ORIGINS=moz-extension://*";
const OLLAMA_HINT = `If Ollama is running but refuses this extension, start it with ${OLLAMA_ORIGINS_SETTING} and try again.`;

/** Removes the given secrets and every credential shape from text that is about to be shown or logged (the adapters scrub the configured key already; this is the second line). */
export function scrubForDisplay(text: string, secrets: readonly (string | undefined)[] = []): string {
  return redactText(cutSecrets(text, secrets));
}

const secretsOf = (config: Pick<ModelConfig, "apiKey">, credentials?: McpCredentials): string[] => [
  ...(config.apiKey ? [config.apiKey] : []),
  ...(credentials?.bearer ? [credentials.bearer] : []),
  ...Object.values(credentials?.headers ?? {}),
];

/** The endpoint a model configuration talks to: its `baseUrl`, else the provider's own. `undefined` when there is none or the endpoint rule refuses it. */
export function modelEndpointUrl(config: Pick<ModelConfig, "provider" | "baseUrl">): string | undefined {
  if (config.baseUrl !== undefined) return config.baseUrl;
  return config.provider === "openai-compatible" ? undefined : PROVIDER_DEFAULT_ENDPOINTS[config.provider];
}

/** The full origin (scheme, host AND port) of a model configuration's endpoint, or `undefined` when it has none. For credential decisions, never for permissions. */
export function modelFullOrigin(config: Pick<ModelConfig, "provider" | "baseUrl">): string | undefined {
  const url = modelEndpointUrl(config);
  try {
    return url === undefined ? undefined : new URL(url).origin;
  } catch {
    return undefined;
  }
}

const sameEndpointOrigin = (a: Pick<ModelConfig, "provider" | "baseUrl">, b: Pick<ModelConfig, "provider" | "baseUrl">): boolean => {
  const origin = modelFullOrigin(a);
  return origin !== undefined && origin === modelFullOrigin(b);
};

/**
 * A form that leaves the key empty keeps the key stored for the same provider and the same ORIGIN; a different endpoint never
 * inherits it. The origin here is a credential decision, so it is the full origin, port included (`http://localhost:8000` and
 * `http://localhost:9000` are different servers); the port-less match pattern is for host permissions only.
 */
export function keepStoredKey(before: ModelConfig | undefined, config: ModelConfig): ModelConfig {
  if (config.apiKey !== undefined || before?.apiKey === undefined || before.provider !== config.provider) return config;
  return sameEndpointOrigin(before, config) ? { ...config, apiKey: before.apiKey } : config;
}

/** The stored per-model settings the model form does not show (so a form save is not their authority): retries, the context budget and the capability override. */
const UNSHOWN_MODEL_FIELDS = ["maxRetries", "contextBudget", "capabilities"] as const;

/**
 * A form save writes what the form showed and nothing else: the stored per-model settings it does not show (`UNSHOWN_MODEL_FIELDS`) are kept when the
 * submitted configuration is the same model at the same endpoint (provider, model name and endpoint URL), and left behind for another model, which they do not
 * describe. A value the submission carries itself wins.
 */
export function keepStoredOverrides(before: ModelConfig | undefined, config: ModelConfig): ModelConfig {
  if (before === undefined || before.provider !== config.provider || before.model !== config.model || modelEndpointUrl(before) !== modelEndpointUrl(config)) return config;
  const out: ModelConfig = { ...config };
  for (const field of UNSHOWN_MODEL_FIELDS) if (out[field] === undefined && before[field] !== undefined) (out as unknown as Record<string, unknown>)[field] = before[field];
  return out;
}

/**
 * The names (never the values) of the stored per-model settings the form does not show and a save of the same model at the same endpoint keeps
 * (`keepStoredOverrides`), in a fixed order: what the settings page names as kept, and what a reset of them is bound to.
 */
export const storedOverrides = (config: ModelConfig): string[] => UNSHOWN_MODEL_FIELDS.filter((field) => config[field] !== undefined);

/**
 * `before` without the per-model settings the form does not show, when it is still what the page displayed: the same signature (provider, model, endpoint) and the
 * same kept names. `undefined` otherwise (`stale`: another tab changed it), and nothing is to be stored. The key and every shown field stay as stored.
 */
export function withoutStoredOverrides(before: ModelConfig | undefined, expected: ModelSignature, kept: readonly string[]): ModelConfig | undefined {
  if (before === undefined || !sameModelSignature(modelSignature(before), expected)) return undefined;
  const names = storedOverrides(before);
  if (names.length === 0 || names.length !== kept.length || names.some((n, i) => n !== kept[i])) return undefined;
  const out: ModelConfig = { ...before };
  for (const field of UNSHOWN_MODEL_FIELDS) delete out[field];
  return out;
}

/** The host-permission pattern of a model configuration (see `originPattern`), or `undefined` when its endpoint is missing or refused. */
export const modelOrigin = (config: Pick<ModelConfig, "provider" | "baseUrl">): string | undefined => {
  const url = modelEndpointUrl(config);
  return url === undefined ? undefined : originPattern(url);
};

export type SaveOutcome =
  | { status: "saved"; origin: string; message: string }
  /** The input was refused before anything was requested or stored. */
  | { status: "invalid"; message: string }
  /** The user declined the host permission (or the browser has no permissions API): nothing was stored. `permission_denied` is the code of AC-PERM-2. */
  | { status: "permission_denied"; origin: string; message: string }
  /**
   * The grant the click obtained was gone again when the save reached the background (given back by the release of an unsaved test, or withdrawn): NOT a refusal by
   * the user. Nothing was stored; saving once more asks again.
   */
  | { status: "permission_needed"; origin: string; message: string }
  /** `kind` says why when it is not the save itself: `clearing` (local data is being cleared), `unreachable` (the background did not answer). */
  | { status: "failed"; message: string; kind?: string };

export type TestOutcome =
  | { status: "ok"; origin: string; message: string }
  | { status: "invalid"; message: string }
  | { status: "permission_denied"; origin: string; message: string }
  /** See `SaveOutcome`: the grant was gone when the operation reached the background; nothing was stored or sent, and trying again asks again. */
  | { status: "permission_needed"; origin: string; message: string }
  /** The request was made and failed: `kind` is the `ModelErrorKind` / `McpErrorKind`, `hint` what to try, `code` the stable detail (`redirect_blocked`, ...). */
  | { status: "failed"; origin: string; kind: string; code?: string; message: string; hint?: string };

export type McpSaveOutcome = SaveOutcome;
/**
 * `saved` carries what the background persisted: the enabled set after the delta and the server's new revision, which the page adopts (MCP selection authority).
 * `stale`: the server was changed or rediscovered (here or in another tab) after the page showed its tools; nothing was stored and the page refreshes.
 */
export type McpToolsOutcome =
  /** `shown`: the server state `revision` was computed from (configuration and credentials counter); the page binds Disconnect and Remove to `revision` only when it is the state its form displays. */
  | { status: "saved"; message: string; enabled: string[]; revision: string; shown: McpShownState }
  | { status: "failed" | "stale"; message: string };

/**
 * What a page displayed of a model configuration, and what a Remove of it is bound to: the provider, the model and the endpoint address (`modelEndpointUrl`;
 * `null` when the configuration has none). A Remove from a tab that displayed another configuration than the stored one is `stale` and removes nothing.
 */
export interface ModelSignature {
  provider: ProviderKind;
  model: string;
  endpoint: string | null;
}
export const modelSignature = (config: Pick<ModelConfig, "provider" | "model" | "baseUrl">): ModelSignature => ({ provider: config.provider, model: config.model, endpoint: modelEndpointUrl(config) ?? null });
export const sameModelSignature = (a: ModelSignature | undefined, b: ModelSignature | undefined): boolean => a !== undefined && b !== undefined && a.provider === b.provider && a.model === b.model && a.endpoint === b.endpoint;

/**
 * The outcome of a Remove model, Remove server or Disconnect. `stale`: the page displayed another state than the stored one (another tab changed it): nothing was
 * changed, and the page draws the section again from storage.
 */
export type RemoveOutcome = { status: "removed" | "stale" | "failed"; message: string };
/**
 * `saved: true`: the SUBMITTED server was stored by this operation, whatever the network step that followed it did (test, discovery and sign-in all
 * save first). A `failed` outcome with `saved: true` is a connection that failed AFTER the configuration committed: the stored state changed, the
 * message says so, and the page must show it. Absent: this operation stored nothing (refused or denied before the save, or the save itself failed).
 */
export type McpTestOutcome = TestOutcome & {
  tools?: number;
  server?: Pick<McpServerInfo, "name" | "version" | "protocolVersion">;
  saved?: boolean;
  /** With `permission_needed`: `origin` is the server's AUTHORIZATION SERVER (AC-HARD-3), whose own grant the sign-in needs; the page offers to allow exactly it. */
  authorizationServer?: true;
};

/** The sign-in of an MCP server whose authorization server's origin the click requests (AC-HARD-3): `authorizationServer` is that origin's pattern. */
export interface McpAuthorizeOptions {
  authorizationServer?: string;
}

const deniedMessage = (origin: string): string => `Access to ${origin} was not granted, so this endpoint cannot be used. Nothing was saved or sent. Allow the access when asked to continue.`;

const neededMessage = (origin: string): string => `Access to ${origin} is not granted any more (it was given back while this was being saved). Nothing was saved or sent. Click Save once more and allow the access when asked.`;

/** The grant a save was made under is gone when it is checked at the write: not a denial by the user, so it is not said to be one. Saving once more asks again. */
export function permissionNeeded(origin: string): { status: "permission_needed"; origin: string; message: string } {
  return { status: "permission_needed", origin, message: neededMessage(origin) };
}

/** A refusal with a stable `permission_denied` outcome. */
export function denied(origin: string): { status: "permission_denied"; origin: string; message: string } {
  return { status: "permission_denied", origin, message: deniedMessage(origin) };
}

/**
 * What the background does for the setup pages (invariant E3': a page performs no endpoint network I/O and no credential or
 * configuration write). Every method takes what the FORM submitted and validates it itself: the background never acts on a
 * stored configuration the form did not describe. `EndpointOps` (src/application/endpoint-ops.ts) is the implementation; a page
 * composition holds a proxy that sends each call to the background as one `tbas.setup.endpoint` message.
 */
export interface EndpointBackend {
  saveModel(role: ModelRole, config: ModelConfig): Promise<SaveOutcome>;
  testModel(role: ModelRole, config: ModelConfig): Promise<TestOutcome>;
  /** `expected`: the signature of the configuration the page displayed; another stored one is `stale` and nothing is removed. */
  removeModel(role: ModelRole, expected: ModelSignature): Promise<RemoveOutcome>;
  /**
   * Stores the configuration of `role` without the per-model settings the form does not show (`storedOverrides`): "Reset kept settings". Bound to what the page
   * displayed, the signature and the kept names (`withoutStoredOverrides`); another stored state is `stale` and nothing is changed. `removed` when they are gone.
   */
  resetModelOverrides(role: ModelRole, expected: ModelSignature, kept: readonly string[]): Promise<RemoveOutcome>;
  saveMcp(config: McpServerConfig, secrets?: McpCredentials): Promise<McpSaveOutcome>;
  /** Saves the submitted server, then tests it. */
  saveAndTestMcp(config: McpServerConfig, secrets?: McpCredentials): Promise<McpTestOutcome>;
  /** Saves the submitted server, then lists, caches and registers its tools: what is discovered is what the form describes. The enabled set is not touched (only `setMcpTools` changes it). */
  discoverMcp(config: McpServerConfig, options?: { secrets?: McpCredentials }): Promise<McpTestOutcome>;
  /**
   * Saves the submitted server, then runs its OAuth sign-in (`identity.launchWebAuthFlow`, from the background). `authorizationServer`: the authorization server's
   * origin the click was granted; given back afterwards when nothing stored uses it.
   */
  authorizeMcp(config: McpServerConfig, secrets?: McpCredentials, options?: McpAuthorizeOptions): Promise<McpTestOutcome>;
  /**
   * A per-tool delta applied to the stored set (MCP selection authority). `revision`: the revision of the server as the page displayed it (`mcpSnapshot`); a change
   * naming a tool outside that discovery, or made on another discovery, is `stale` and stores nothing. There is no selection without one.
   */
  setMcpTools(id: string, change: McpToolDelta, revision: string): Promise<McpToolsOutcome>;
  /** The server's configuration, cached tools and revision as ONE state (`McpService.snapshot`), read by the background under the server's lock. `undefined`: no such server. */
  mcpSnapshot(id: string): Promise<McpSnapshot | undefined>;
  /** `revision`: the server's revision as the page displayed it; another stored state is `stale` and nothing is changed. */
  disconnectMcp(id: string, revision: string): Promise<RemoveOutcome>;
  /** As `disconnectMcp`. */
  removeMcp(id: string, revision: string): Promise<RemoveOutcome>;
}

interface EndpointSetupDeps {
  /** Only `request` is used: the one thing a page does itself, synchronously, inside the click. */
  origins: Pick<OriginPermissions, "request">;
  /** Everything else: the background (`EndpointOps`), or its proxy in a page composition. */
  backend: EndpointBackend;
  logger?: Logger;
}

/** What a page is told when the background answered `clearing`, or could not be reached. */
const clearingMessage = (detail: string | undefined): string => `${clearingSentence(detail === "index" ? "index" : "all")}, so nothing was changed. Try again when it is done.`;
// The background may have stored the change before it stopped answering (a save that is followed by a network step can outlive the event page), so this
// never claims that nothing was changed.
const UNREACHABLE_MESSAGE = "The extension's background did not answer, so it is not known whether the change was made. Check the settings shown and try again.";

const refusal = (error: unknown): { kind: string; message: string } =>
  error instanceof BackgroundLinkError && error.reason === "clearing" ? { kind: "clearing", message: clearingMessage(error.detail) } : { kind: "unreachable", message: UNREACHABLE_MESSAGE };

/**
 * The click side of saving, testing and removing the model, embedding and MCP endpoints from the wizard and the settings page, with
 * the host-permission flow (AC-PERM-1, AC-PERM-2). It is all a page does for them (invariant E3'):
 *
 * - Every `save*`, `test*`, `discover*` and `authorize*` method checks the form's endpoint, then requests the permission for
 *   exactly the endpoint's origin as the FIRST thing it does, synchronously, before any `await`: the browser honours
 *   `permissions.request` only while the click's user gesture is live, so each click makes one call and one request. A method is
 *   therefore a plain function that returns a promise, not an `async` function that might await first. The request is made even
 *   when the permission is already granted (it then resolves true without a prompt); `has` would be a second round trip and could
 *   not run in the gesture anyway.
 * - A denied request stores nothing and sends nothing: `permission_denied` with a message.
 * - The second and last thing a page does is the trusted `tbas.setup.endpoint` message (`backend`): the background saves, tests,
 *   discovers, signs in, disconnects and removes, under its one credential lock and generation, the clearing latch (E4), the
 *   host-permission check at the transport (E1) and the release of an origin nothing uses any more.
 */
export class EndpointSetup {
  readonly #d: EndpointSetupDeps;

  constructor(deps: EndpointSetupDeps) {
    this.#d = deps;
  }

  // ---- models -----------------------------------------------------------------------------------------------------

  saveModel(role: ModelRole, config: ModelConfig): Promise<SaveOutcome> {
    const checked = checkModelConfig(role, config);
    if (checked.status !== "ok") return Promise.resolve(checked.outcome);
    return this.#request(checked.origin).then((granted) => (granted ? this.#d.backend.saveModel(role, config).catch((error: unknown): SaveOutcome => ({ status: "failed", ...refusal(error) })) : denied(checked.origin)));
  }

  /** Sends one request to the configured endpoint: a one-sentence completion for the generative role, one short embedding for the embedding role. Stores nothing. */
  testModel(role: ModelRole, config: ModelConfig): Promise<TestOutcome> {
    const checked = checkModelConfig(role, config);
    if (checked.status !== "ok") return Promise.resolve(checked.outcome);
    return this.#request(checked.origin).then((granted) => (granted ? this.#d.backend.testModel(role, config).catch((error: unknown): TestOutcome => ({ status: "failed", origin: checked.origin, ...refusal(error) })) : denied(checked.origin)));
  }

  /** Clears the configuration of a role, if it is still the one the page displayed (`expected`), and gives its origin up when no other configuration uses it. */
  removeModel(role: ModelRole, expected: ModelSignature): Promise<RemoveOutcome> {
    return this.#d.backend.removeModel(role, expected).catch((error: unknown) => ({ status: "failed" as const, message: refusal(error).message }));
  }

  /**
   * Drops the kept per-model settings of the displayed configuration (`EndpointBackend.resetModelOverrides`). No permission is requested: the endpoint and its
   * origin stay as stored, so there is nothing new to grant, and the stored configuration keeps working under the grant it has.
   */
  resetModelOverrides(role: ModelRole, expected: ModelSignature, kept: readonly string[]): Promise<RemoveOutcome> {
    return this.#d.backend.resetModelOverrides(role, expected, kept).catch((error: unknown) => ({ status: "failed" as const, message: refusal(error).message }));
  }

  // ---- MCP servers ------------------------------------------------------------------------------------------------

  /** Saves a server (and its credentials). */
  saveMcp(config: McpServerConfig, secrets?: McpCredentials): Promise<McpSaveOutcome> {
    const checked = checkMcpConfig(config);
    if (checked.status !== "ok") return Promise.resolve(checked.outcome);
    return this.#request(checked.origin).then((granted) => (granted ? this.#d.backend.saveMcp(config, secrets).catch((error: unknown): McpSaveOutcome => ({ status: "failed", ...refusal(error) })) : denied(checked.origin)));
  }

  /** Saves, then tests, in ONE click: a single permission request covers both. */
  saveAndTestMcp(config: McpServerConfig, secrets?: McpCredentials): Promise<McpTestOutcome> {
    return this.#mcpAction(config, () => this.#d.backend.saveAndTestMcp(config, secrets));
  }

  /**
   * Lists the server's tools, caches them and registers the enabled ones, for the server the FORM describes (the permission request
   * is for the form's address, so the form's server is what is saved first and then discovered). A discovery the server's own
   * change overtook is reported as "the tool list was not updated", with nothing stored.
   */
  discoverMcp(config: McpServerConfig, options: { secrets?: McpCredentials } = {}): Promise<McpTestOutcome> {
    return this.#mcpAction(config, () => this.#d.backend.discoverMcp(config, options));
  }

  /**
   * The interactive OAuth sign-in of the server the form describes (the permission request first: the sign-in talks to the server's origin). With
   * `authorizationServer` (the follow-up of a `permission_needed` that named the server's authorization server, AC-HARD-3) the click requests THAT origin instead,
   * once and before anything awaits: the server's own grant was in use a moment ago, and the background re-checks it before it saves.
   */
  authorizeMcp(config: McpServerConfig, secrets?: McpCredentials, options: McpAuthorizeOptions = {}): Promise<McpTestOutcome> {
    const extra = options.authorizationServer;
    if (extra === undefined) return this.#mcpAction(config, () => this.#d.backend.authorizeMcp(config, secrets));
    if (!isEndpointOriginPattern(extra)) return Promise.resolve({ status: "invalid", message: "The authorization server's address cannot be allowed." });
    return this.#mcpAction(config, () => this.#d.backend.authorizeMcp(config, secrets, { authorizationServer: extra }), extra);
  }

  /** Changes which discovered tools are offered (storage only: no network, so no permission request). */
  setMcpTools(id: string, change: McpToolDelta, revision: string): Promise<McpToolsOutcome> {
    return this.#d.backend.setMcpTools(id, change, revision).catch((error: unknown) => ({ status: "failed" as const, message: refusal(error).message }));
  }

  /** What the settings page shows of one server, as one state read by the background: rejects when the background cannot be reached (the page then offers no selection). */
  mcpSnapshot(id: string): Promise<McpSnapshot | undefined> {
    return this.#d.backend.mcpSnapshot(id);
  }

  /** Removes a server and its credentials (in the background, which owns them, E3') and gives its origin up when nothing else uses it. */
  removeMcp(id: string, revision: string): Promise<RemoveOutcome> {
    return this.#d.backend.removeMcp(id, revision).catch((error: unknown) => ({ status: "failed" as const, message: refusal(error).message }));
  }

  /** Disconnects a server (credentials and discovery go, the configuration stays: its origin stays too), if it is still the one the page displayed. */
  disconnectMcp(id: string, revision: string): Promise<RemoveOutcome> {
    return this.#d.backend.disconnectMcp(id, revision).catch((error: unknown) => ({ status: "failed" as const, message: refusal(error).message }));
  }

  // ---- shared -----------------------------------------------------------------------------------------------------

  /** `requested`: the origin the click asks for (default: the server's). */
  #mcpAction(config: McpServerConfig, act: () => Promise<McpTestOutcome>, requested?: string): Promise<McpTestOutcome> {
    const checked = checkMcpConfig(config);
    if (checked.status !== "ok") return Promise.resolve(checked.outcome as McpTestOutcome);
    const origin = requested ?? checked.origin;
    return this.#request(origin).then((granted) => (granted ? act().catch((error: unknown): McpTestOutcome => ({ status: "failed", origin: checked.origin, ...refusal(error) })) : (denied(origin) as McpTestOutcome)));
  }

  /** The request, made synchronously. A synchronous throw and a rejection are both a denial. */
  #request(origin: string): Promise<boolean> {
    try {
      return this.#d.origins.request(origin).then(
        (granted) => granted === true,
        () => false,
      );
    } catch {
      return Promise.resolve(false);
    }
  }
}

/** The model form's endpoint, checked before anything is requested or sent: the same check the background makes again on what it receives. */
export function checkModelConfig(role: ModelRole, config: ModelConfig): { status: "ok"; origin: string } | { status: "invalid"; outcome: { status: "invalid"; message: string } } {
  if (role !== "generative" && role !== "embedding") return { status: "invalid", outcome: { status: "invalid", message: "Unknown model role." } };
  if (typeof config?.model !== "string" || config.model.trim() === "") return { status: "invalid", outcome: { status: "invalid", message: "A model name is required." } };
  const url = modelEndpointUrl(config);
  if (url === undefined) return { status: "invalid", outcome: { status: "invalid", message: "An OpenAI-compatible endpoint needs a base URL." } };
  const problem = endpointUrlProblem(url);
  if (problem !== undefined) return { status: "invalid", outcome: { status: "invalid", message: problem.replace(/^baseUrl/, "The base URL") } };
  const origin = originPattern(url);
  return origin === undefined ? { status: "invalid", outcome: { status: "invalid", message: "The endpoint address is not allowed." } } : { status: "ok", origin };
}

/** The MCP form's server, validated: its normalised configuration and the origin pattern of its address. */
export function checkMcpConfig(config: McpServerConfig): { status: "ok"; origin: string; config: McpServerConfig } | { status: "invalid"; outcome: { status: "invalid"; message: string } } {
  try {
    const valid = validateMcpServerConfig(config);
    const origin = originPattern(valid.url);
    return origin === undefined ? { status: "invalid", outcome: { status: "invalid", message: "The server address is not allowed." } } : { status: "ok", origin, config: valid };
  } catch (error) {
    return { status: "invalid", outcome: { status: "invalid", message: error instanceof McpConfigError ? error.message : "The server configuration is invalid." } };
  }
}


const MODEL_KIND_TEXT: Record<string, string> = {
  unauthorized: "The endpoint rejected the credentials (HTTP 401). Check the API key.",
  forbidden: "The endpoint refused the request (HTTP 403).",
  rate_limited: "The endpoint is rate limiting requests. Try again in a moment.",
  provider_error: "The endpoint answered with an error or an unreadable reply.",
  invalid_request: "The endpoint did not accept the request. Check the model name.",
  network: "No answer from the endpoint. Check that it is running and the address is right.",
  redirect_blocked: "The endpoint answered with a redirect. Redirects are not followed, so nothing was resent.",
  aborted: "The test was cancelled.",
  unsupported_capability: "This model cannot do what the test asked of it.",
  context_exceeded: "The test request does not fit the model's context window.",
  permission_denied: "Access to the endpoint is not allowed, so nothing was sent. Save the endpoint again to allow it.",
};

/** A failed model request as the user is told: a sentence per kind, the scrubbed detail, and the hint (the Ollama origin setting for every failed Ollama test, AC-ONB-2). */
export function describeModelFailure(error: unknown, config: Pick<ModelConfig, "provider" | "apiKey">, origin: string): Extract<TestOutcome, { status: "failed" }> {
  const secrets = secretsOf(config);
  if (error instanceof ModelError) {
    const detail = scrubForDisplay(error.detail, secrets);
    const text = MODEL_KIND_TEXT[error.kind] ?? "The endpoint could not be used.";
    const hints = [error.hint === undefined ? undefined : scrubForDisplay(error.hint, secrets), config.provider === "ollama" && !(error.hint ?? "").includes(OLLAMA_ORIGINS_SETTING) ? OLLAMA_HINT : undefined].filter((h): h is string => h !== undefined);
    return { status: "failed", origin, kind: error.kind, message: detail === "" ? text : `${text} (${detail})`, ...(hints.length > 0 ? { hint: hints.join(" ") } : {}) };
  }
  return { status: "failed", origin, kind: "error", message: "The connection test failed unexpectedly.", ...(config.provider === "ollama" ? { hint: OLLAMA_HINT } : {}) };
}

const MCP_KIND_TEXT: Record<string, string> = {
  connect_failed: "Could not connect to the server.",
  unauthorized: "The server wants credentials the extension does not have, or refused the ones it has.",
  tool_error: "The server answered with an error.",
};

/** The text of a `server_changed` refusal: the server's configuration differs from the one the user approved. */
export const SERVER_CHANGED_MESSAGE = "The server's configuration changed after you approved this call, so nothing was sent. Check the server in the settings and try again.";

/** An MCP failure (`McpError`: the three AC-MCP-7 kinds, with the code and hint) or a configuration error, scrubbed. `permission_denied` (E1, a `connect_failed` with that code) is reported by the callers (`mcpOperationFailure`): a denial of the server's origin, or `permission_needed` for its authorization server. */
export function describeMcpFailure(error: unknown, origin: string, credentials?: McpCredentials): Extract<TestOutcome, { status: "failed" }> {
  const secrets = secretsOf({}, credentials);
  if (error instanceof McpError) {
    if (error.code === "server_changed") return { status: "failed", origin, kind: error.kind, code: error.code, message: SERVER_CHANGED_MESSAGE };
    const detail = scrubForDisplay(error.message, secrets);
    return { status: "failed", origin, kind: error.kind, ...(error.code === undefined ? {} : { code: error.code }), message: `${MCP_KIND_TEXT[error.kind] ?? "The MCP request failed."}${detail === "" ? "" : ` (${detail})`}`, ...(error.hint === undefined ? {} : { hint: scrubForDisplay(error.hint, secrets) }) };
  }
  if (error instanceof McpConfigError) return { status: "failed", origin, kind: "config", message: `The tool list was not updated: ${scrubForDisplay(error.message, secrets)}` };
  return { status: "failed", origin, kind: "error", message: "The MCP request failed unexpectedly." };
}

export function describeMcpSaveFailure(error: unknown): { status: "invalid" | "failed"; message: string } {
  if (error instanceof McpPartialSaveError) return { status: "failed", message: error.message };
  if (error instanceof McpConfigError) return { status: "invalid", message: scrubForDisplay(error.message) };
  return { status: "failed", message: "The server could not be saved." };
}
