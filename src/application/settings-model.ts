import { describeAddress, originPattern, type MailFolderRef, type McpAuthConfig, type McpToolInfo, type ModelCapabilities, type ModelConfig, type ModelRole, type OriginPermissions, type PermissionGate, type ProviderKind } from "../domain";
import { modelEndpointUrl, modelOrigin, storedOverrides } from "./endpoint-setup";
import { summarizeDestination } from "./destination-text";
import type { BackgroundLink } from "./setup-messages";
import type { JobView } from "./job-runner";
import { mcpShownState, type McpService, type McpShownState, type McpSnapshot } from "./mcp-service";
import type { ModelSettingsStore } from "./model-settings";
import { type FutureIndexing, type OnboardingStore } from "./onboarding-store";
import { READ_PERMISSIONS } from "./permission-requests";
import { TAG_PERMISSIONS } from "./projection-service";

const PROVIDER_KINDS: readonly ProviderKind[] = ["ollama", "openai-compatible", "openai", "anthropic"];

/** The providers offered for a role: every provider for the generative model, only those with an embedding API for the embedding model (AC-SET-1). */
export function providersFor(role: ModelRole, capabilitiesOf: (provider: ProviderKind) => ModelCapabilities): ProviderKind[] {
  return PROVIDER_KINDS.filter((p) => role === "generative" || capabilitiesOf(p).embeddings);
}

/** A stored model configuration as the page shows it: the API key is never part of it (only whether one is set). */
interface ModelConfigView {
  provider: ProviderKind;
  model: string;
  baseUrl?: string;
  hasApiKey: boolean;
  dimensions?: number;
  /**
   * The names of the stored per-model settings the form does not show (`storedOverrides`: never their values), which a save of this model at this endpoint keeps.
   * Absent when there are none. The section names them and offers "Reset kept settings", bound to this list and the signature.
   */
  kept?: string[];
}

export interface ModelSectionModel {
  role: ModelRole;
  options: ProviderKind[];
  config?: ModelConfigView;
  /** The host-permission pattern of the configured endpoint. */
  origin?: string;
  /** The whole address requests go to, as shown (scheme, host, port, path, and the query with credential-like values redacted): what the permission pattern alone does not say. */
  address?: string;
  /** Whether that permission is granted now (`undefined` when nothing is configured). */
  originGranted?: boolean;
  /** Why the section is disabled, when it is (AC-PERM-2). */
  disabled?: string;
}

export interface McpToolView {
  name: string;
  description?: string;
  enabled: boolean;
}

/** The tool list of one server as ONE snapshot shows it: the tools, the revision a selection made on them carries, and the server state that revision vouches for. */
export interface McpToolsView {
  revision: string;
  tools: McpToolView[];
  shown: McpShownState;
}

/** The tools of a snapshot with the enabled flag of the same snapshot's configuration (never of another read). */
export const mcpToolsOf = (snap: McpSnapshot): McpToolsView => {
  const enabled = new Set(snap.config.enabledTools);
  return { revision: snap.revision, shown: mcpShownState(snap.config, snap.credentials), tools: snap.tools.map((t) => ({ name: t.name, ...(t.description === undefined ? {} : { description: t.description }), enabled: enabled.has(t.name) })) };
};

export interface McpServerModel {
  id: string;
  name: string;
  url: string;
  origin?: string;
  /** The address calls go to, with credential-like query values redacted (the stored `url` may carry a key in its query and is for the form field only). */
  address?: string;
  originGranted: boolean;
  auth: McpAuthConfig;
  /**
   * The revision of the snapshot the tools below were read from (`McpService.snapshot`): a tool selection carries it, and the background refuses one made for another
   *. Absent: there is no selection (the controls are disabled).
   */
  revision?: string;
  /**
   * What the form displays of the server, with the credentials counter read with it (the snapshot's; when the snapshot could not be read, the counter read BEFORE
   * the configuration shown). Absent: not known, so no revision fetched later can be confirmed to describe the form, and Disconnect and Remove stay unbound.
   */
  shown?: McpShownState;
  /** The snapshot could not be read (the background did not answer, or the server is gone): `tools` is only what this page's own storage read shows, the checkboxes are disabled, and the page says "tool list unavailable; retry". */
  toolsUnavailable?: boolean;
  tools: McpToolView[];
  disabled?: string;
}

export interface IndexingSectionModel {
  jobs: JobView[];
  /** The job list could not be read (the background did not answer): `jobs` is empty then, and the page says "unavailable" with a retry, never "No indexing jobs". */
  jobsUnavailable?: boolean;
  future: FutureIndexing;
  /** The label of future indexing: why it is off when something it depends on went away, else whether it is on. */
  futureLabel: string;
  /** Why starting or continuing indexing is not possible now, when it is not. */
  disabled?: string;
  mailGranted: boolean;
  /** Vectors of a space other than the active one (a model the user left), when the background said; the section offers "Remove old index" for them. */
  otherSpaceVectors?: number;
  /** From the same answer: the active space they were counted against, which "Remove old index" carries. */
  oldIndexActive?: string;
}

export interface SettingsModel {
  accounts?: { id: string; name: string; active: boolean }[] | undefined;
  generative: ModelSectionModel;
  embedding: ModelSectionModel;
  mcp: McpServerModel[];
  indexing: IndexingSectionModel;
  onboarding: { completed: boolean };
  tags: { granted: boolean; label?: string };
  /** The folders future indexing watches, for display. */
  watched: MailFolderRef[];
}

export interface SettingsDeps {
  models: ModelSettingsStore;
  capabilitiesOf: (provider: ProviderKind) => ModelCapabilities;
  mcp: Pick<McpService, "list" | "tools"> & Partial<Pick<McpService, "credentials">>;
  /**
   * One server's configuration, tools and revision as ONE state, from the background (`McpService.snapshot` under the server's lock). Rejects when the background
   * cannot be reached. The tools a selection is made on and the revision it carries both come from this one answer, never from two reads (MCP selection authority).
   */
  snapshot: (id: string) => Promise<McpSnapshot | undefined>;
  origins: Pick<OriginPermissions, "has">;
  permissions: Pick<PermissionGate, "has">;
  store: OnboardingStore;
  link: Pick<BackgroundLink, "listJobs"> & Partial<Pick<BackgroundLink, "indexStats">>;
  /** The `consentKey` of the embedding configuration now (`undefined`: none). Compared with the opt-in's reviewed destination, so the label never claims indexing for a destination nobody reviewed. */
  destination?: () => Promise<string | undefined>;
}

const viewOf = (config: ModelConfig): ModelConfigView => ({
  provider: config.provider,
  model: config.model,
  ...(config.baseUrl === undefined ? {} : { baseUrl: config.baseUrl }),
  hasApiKey: typeof config.apiKey === "string" && config.apiKey !== "",
  ...(config.dimensions === undefined ? {} : { dimensions: config.dimensions }),
  ...(storedOverrides(config).length === 0 ? {} : { kept: storedOverrides(config) }),
});

const notAllowed = (origin: string): string => `Disabled: access to ${origin} is not allowed. Save the endpoint again and allow the access.`;

/** Why future indexing is off, for its label (AC-PERM-2). */
export function describeFutureIndexing(future: FutureIndexing, mailGranted: boolean, embeddingConfigured: boolean, destinationChanged = false): string {
  if (future.disabled?.reason === "mail_permission_removed") return "Off: the permission to read mail was removed. Allow reading mail and switch it on again in the setup.";
  if (future.disabled?.reason === "endpoint_permission_removed") return "Off: access to the embedding endpoint was removed. Save the embedding endpoint again, then switch it on in the setup.";
  if (future.disabled?.reason === "embedding_not_configured") return "Off: no embedding endpoint is configured.";
  if (future.disabled?.reason === "embedding_changed") return "Off: the embedding endpoint or model changed after you chose to index new mail, so no new mail was sent to it. Review the setup again and switch it on for the new endpoint.";
  if (!future.enabled) return "Off: new mail is not indexed.";
  if (destinationChanged) return "Disabled: new mail is not being indexed: the embedding endpoint or model is not the one you reviewed. Review the setup.";
  if (!mailGranted) return "Disabled: reading mail is not allowed, so new mail is not indexed. Allow reading mail.";
  if (!embeddingConfigured) return "Disabled: no embedding endpoint is configured, so new mail is not indexed.";
  // The destination the opt-in is bound to is part of the label: provider, model, full origin with port, path and the query fingerprint.
  return `On: new mail in ${future.folders.length} chosen folder(s) is embedded by ${future.destination === undefined ? "the endpoint you reviewed" : summarizeDestination(future.destination)}.`;
}

/** Everything the settings page renders, read once: configurations without secrets, MCP servers with their cached tools, job status, permission state, and the labels of what is disabled. */
export async function loadSettingsModel(deps: SettingsDeps): Promise<SettingsModel> {
  const section = async (role: ModelRole): Promise<ModelSectionModel> => {
    const options = providersFor(role, deps.capabilitiesOf);
    const config = await deps.models.get(role);
    if (!config) return { role, options };
    const origin = modelOrigin(config);
    const originGranted = origin === undefined ? false : await deps.origins.has(origin).catch(() => false);
    const url = modelEndpointUrl(config);
    return { role, options, config: viewOf(config), ...(origin === undefined ? {} : { origin }), ...(url === undefined ? {} : { address: describeAddress(url) }), originGranted, ...(originGranted || origin === undefined ? {} : { disabled: notAllowed(origin) }) };
  };
  const [generative, embedding] = [await section("generative"), await section("embedding")];

  const mcp: McpServerModel[] = [];
  for (const listed of await deps.mcp.list()) {
    // The tools and the revision come from ONE snapshot the background read under the server's lock (MCP selection authority), and so does everything the form
    // shows of the server: a page never shows one state and offers a selection for another. When the snapshot cannot be read there is no revision, so no selection:
    // the tools this page can read itself are shown, disabled, and never paired with a revision.
    const snap: McpSnapshot | undefined = await deps.snapshot(listed.id).catch(() => undefined);
    let server = snap?.config ?? listed;
    let shown = snap === undefined ? undefined : mcpShownState(snap.config, snap.credentials);
    if (snap === undefined && deps.mcp.credentials !== undefined) {
      // No snapshot: the counter is read FIRST, then the configuration the form shows. A counter raised in between (another tab gave credentials) is newer
      // than what is shown here, so a snapshot fetched later differs and Disconnect and Remove stay unbound; the reverse order could vouch for credentials not shown.
      const credentials = await deps.mcp.credentials(listed.id).catch(() => undefined);
      const fresh = credentials === undefined ? undefined : (await deps.mcp.list().catch(() => [])).find((s) => s.id === listed.id);
      if (fresh !== undefined && credentials !== undefined) {
        server = fresh;
        shown = mcpShownState(fresh, credentials);
      }
    }
    const origin = originPattern(server.url);
    const originGranted = origin === undefined ? false : await deps.origins.has(origin).catch(() => false);
    const cached: McpToolInfo[] = snap ? snap.tools : await deps.mcp.tools(server.id).catch(() => []);
    const enabled = new Set(server.enabledTools);
    mcp.push({
      id: server.id,
      name: server.name,
      url: server.url,
      ...(origin === undefined ? {} : { origin, address: describeAddress(server.url) }),
      originGranted,
      auth: server.auth,
      ...(snap === undefined ? { toolsUnavailable: true } : { revision: snap.revision }),
      ...(shown === undefined ? {} : { shown }),
      tools: cached.map((t) => ({ name: t.name, ...(t.description === undefined ? {} : { description: t.description }), enabled: enabled.has(t.name) })),
      ...(originGranted || origin === undefined ? {} : { disabled: notAllowed(origin) }),
    });
  }

  const mailGranted = await deps.permissions.has([...READ_PERMISSIONS]).catch(() => false);
  const tagsGranted = await deps.permissions.has([...TAG_PERMISSIONS]).catch(() => false);
  const future = await deps.store.future();
  // The opt-in is on for the destination the user reviewed; a configuration that is not that destination sends nothing (E2), and the label says so.
  const destinationNow = deps.destination ? await deps.destination().catch(() => undefined) : undefined;
  const destinationChanged = deps.destination !== undefined && future.enabled && embedding.config !== undefined && destinationNow !== future.destination;
  let jobs: JobView[] = [];
  let jobsUnavailable = false;
  try {
    jobs = await deps.link.listJobs();
  } catch {
    jobsUnavailable = true;
  }
  // Not knowing is not "none": an unanswered count shows nothing rather than a number.
  const stats = deps.link.indexStats ? await deps.link.indexStats().catch(() => undefined) : undefined;
  const embeddingUsable = embedding.config !== undefined && embedding.originGranted === true;
  const disabled = !mailGranted ? "Disabled: reading mail is not allowed. Allow reading mail to index." : embedding.config === undefined ? "Disabled: no embedding endpoint is configured." : !embeddingUsable ? (embedding.disabled ?? "Disabled: the embedding endpoint is not allowed.") : undefined;
  return {
    generative,
    embedding,
    mcp,
    indexing: { jobs, ...(jobsUnavailable ? { jobsUnavailable } : {}), future, futureLabel: describeFutureIndexing(future, mailGranted, embedding.config !== undefined, destinationChanged), ...(disabled === undefined ? {} : { disabled }), mailGranted, ...(stats === undefined ? {} : { otherSpaceVectors: stats.otherSpaceVectors, oldIndexActive: stats.active }) },
    onboarding: { completed: (await deps.store.state()).completed },
    tags: { granted: tagsGranted, ...(tagsGranted ? {} : { label: "Tag projection is off: the tag permissions are not granted. Enable it in the prompt filter." }) },
    watched: future.folders,
  };
}

