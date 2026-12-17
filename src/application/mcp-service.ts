import { MCP_SERVER_ID, McpError, digestOf, originPattern, type Clock, type Logger, type McpAuthConfig, type McpConnector, type McpCredentialStore, type McpCredentials, type McpServerConfig, type McpServerInfo, type McpToolInfo, type SettingsStorage, type ToolRegistry } from "../domain";
import type { ClearGate } from "./clear-latch";
import { MCP_CREDENTIALS_PREFIX, MCP_DISCOVERED_PREFIX, MCP_TOOLS_PREFIX, McpConfigError, McpPartialSaveError, validateMcpServerConfig, type McpServerStore } from "./mcp-servers";
import { mcpToolSpec } from "./mcp-tools";

/** Everything MCP keeps in `storage.local` besides the credentials: the server list (`tbas.mcp.servers`) and the discovery caches (`tbas.mcp.tools.*`). */
const MCP_NAMESPACE = "tbas.mcp.";
/**
 * A counter raised whenever the USER gave a server credentials (a save with secrets, a completed sign-in); not by a token refresh. Part of the server's state
 * revision, so a Disconnect or Remove from a tab that displayed the server before that is refused as stale instead of destroying the newer credentials. It is never
 * reset (a Disconnect or Remove keeps it, so a later sign-in cannot bring an older revision back); "Clear all local data" deletes it with the `tbas.mcp.` namespace.
 */
const MCP_CREDENTIALED_PREFIX = "tbas.mcp.credentialed.";

/** A tool selection was made for a server as the page displayed it, and the server (its address, authentication or discovered tools) is another by now: nothing was stored. */
export class McpStaleSelectionError extends Error {
  override readonly name = "McpStaleSelectionError";
  constructor(server: string) {
    super(`the MCP server "${server}" changed after its tools were shown, so the selection was not saved`);
  }
}

/** A Disconnect or Remove was asked for a server as the page displayed it, and the server is another by now (configuration, discovery, selection or credentials): nothing was changed. */
export class McpStaleServerError extends Error {
  override readonly name = "McpStaleServerError";
  constructor(server: string) {
    super(`the MCP server "${server}" changed after it was shown, so nothing was changed`);
  }
}

/**
 * What the settings form of an MCP server displays of it, plus the credentials counter it was read with: what a revision vouches for beyond the tools. Identity evidence:
 * a revision is bound to Disconnect or Remove only together with the state it was computed from, so a revision fetched later (the Retry of an unavailable tool list,
 * the reload after an unknown answer, a saved selection) is adopted only when ITS state equals the state the form displays.
 */
export interface McpShownState {
  name: string;
  url: string;
  auth: McpAuthConfig;
  credentials: number;
}
export const mcpShownState = (config: Pick<McpServerConfig, "name" | "url" | "auth">, credentials: number): McpShownState => ({ name: config.name, url: config.url, auth: config.auth, credentials });
/** JSON with sorted keys: two equal authentication configurations compare equal whatever order their keys were written in. */
const canonical = (value: unknown): string =>
  value === null || typeof value !== "object"
    ? JSON.stringify(value) ?? "null"
    : Array.isArray(value)
      ? `[${value.map(canonical).join(",")}]`
      : `{${Object.keys(value as Record<string, unknown>).sort().filter((k) => (value as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
/** Whether two shown states are the same server state; an unknown one (`undefined`) is the same as nothing. */
export const sameMcpShownState = (a: McpShownState | undefined, b: McpShownState | undefined): boolean =>
  a !== undefined && b !== undefined && a.name === b.name && a.url === b.url && a.credentials === b.credentials && canonical(a.auth) === canonical(b.auth);

/** What a page needs to show one server and to make a tool selection for it: read together, so the tools, the enabled set and the revision are one state (MCP selection authority). */
export interface McpSnapshot {
  config: McpServerConfig;
  tools: McpToolInfo[];
  /** `McpService.revision` of exactly this `config` and these `tools`. */
  revision: string;
  /**
   * The credentials counter (`MCP_CREDENTIALED_PREFIX`) the revision was computed with, read once in the same lock. A page compares it, with the configuration,
   * against what its form displays before it binds Disconnect or Remove to `revision` (a revision travels with the state it vouches for).
   */
  credentials: number;
}

/**
 * One per-tool change of the enabled set (MCP selection authority): the tools to switch on and the tools to switch off, applied to the set stored WHEN the change runs,
 * never a whole set computed from what a page displayed. A tool named in neither keeps its state, so two tabs changing different tools both take effect.
 */
export interface McpToolDelta {
  enable: readonly string[];
  disable: readonly string[];
}

/** What a selection stored: the registry outcome, the enabled set as persisted, and the revision of the server after it (the page adopts both). */
interface McpSelection extends McpDiscovery {
  enabled: string[];
  revision: string;
  /** The configuration and credentials counter `revision` was computed from: the page binds Disconnect and Remove to it only when they are what it displays. */
  config: McpServerConfig;
  credentials: number;
}

/**
 * The revision has two parts, `<discovery>.<state>`. The discovery part fingerprints what a tool name refers to: the configuration (id, name, address, authentication),
 * the time of the last discovery and the tool names found. The state part fingerprints what changes without a new discovery: the enabled set and the credentials
 * counter. A tool delta needs the discovery part only (the tools it names must exist in the discovery the page displayed); a Disconnect or Remove needs both.
 */
const discoveryPart = (revision: string): string => revision.split(".", 1)[0]!;

export interface McpDiscovery {
  /** Everything the server offers (cached for the next start-up). */
  tools: McpToolInfo[];
  /** Registry names now registered for this server: the enabled tools that could be registered. */
  registered: string[];
  /** Enabled tools the registry refused (a schema it cannot validate, ...), with the reason. */
  skipped: Array<{ name: string; reason: string }>;
}

const record = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const patternOfUrl = (value: unknown): string | undefined => (typeof value === "string" ? originPattern(value) : undefined);

/**
 * The origins OTHER than the server's own that a server's stored OAuth state sends requests to (AC-HARD-3): the authorization server's address (metadata discovery),
 * its token and registration endpoints and the protected-resource metadata, as the SDK's saved discovery state names them. Not the authorization endpoint: the
 * consent page opens in a browser window (`identity.launchWebAuthFlow`), never as an extension request. The state is the server's untrusted metadata: naming an
 * origin here only keeps a grant the user gave from being released; it grants nothing.
 */
function authorizationOriginsOf(config: Pick<McpServerConfig, "url" | "auth">, oauth: McpCredentials["oauth"]): string[] {
  if (config.auth.kind !== "oauth") return [];
  const own = originPattern(config.url);
  const discovery = record(record(oauth).discovery);
  const metadata = record(discovery.authorizationServerMetadata);
  const found = new Set<string>();
  for (const url of [discovery.authorizationServerUrl, discovery.resourceMetadataUrl, metadata.token_endpoint, metadata.registration_endpoint]) {
    const pattern = patternOfUrl(url);
    if (pattern !== undefined && pattern !== own) found.add(pattern);
  }
  return [...found];
}

/**
 * The MCP side the settings shell and the composition root use: server configuration, credentials, discovery and the
 * tool-registry entries of each server. It holds the `McpConnector` (administration) and no `GuardedActions`: a registered
 * tool reaches the server only through the actions of the dispatch that calls it.
 *
 * Start-up touches nothing: `restore()` reads storage only (no network, no identity API) and is the one call the
 * background makes.
 *
 * Lifecycle operations on one server (discover, save, enable, disconnect, remove, restore) run one at a time, and each
 * change bumps the server's generation. `discover` spends its time in the network without holding anything: it commits its
 * result only if the generation it started under still holds, so a discovery that finished after the server was removed,
 * edited, disconnected or had its tools switched cannot bring the server back, re-enable a tool or overwrite the change.
 */
export class McpService {
  readonly #servers: McpServerStore;
  readonly #credentials: McpCredentialStore;
  readonly #connector: McpConnector;
  readonly #registry: ToolRegistry;
  readonly #storage: SettingsStorage;
  readonly #logger: Logger | undefined;
  /** Registry names this service registered, by server. */
  readonly #registered = new Map<string, string[]>();
  /** Raised by every change of a server (see the class comment); a discovery commits only under the one it started with. */
  readonly #generation = new Map<string, number>();
  /** The ticket of the latest discovery started for each server: only that one may commit (see `discover`). */
  readonly #discoveries = new Map<string, number>();
  readonly #queues = new Map<string, Promise<unknown>>();

  readonly #latch: ClearGate | undefined;

  readonly #clock: Clock | undefined;
  /** The server's identity ended (removed, disconnected, signed in again, other credentials, another address or authentication): grants naming it go. Never rejects. */
  readonly #bindingEnded: ((server: string) => Promise<void>) | undefined;

  constructor(options: { servers: McpServerStore; credentials: McpCredentialStore; connector: McpConnector; registry: ToolRegistry; storage: SettingsStorage; logger?: Logger; latch?: ClearGate; clock?: Clock; bindingEnded?: (server: string) => Promise<void> }) {
    this.#bindingEnded = options.bindingEnded;
    this.#clock = options.clock;
    this.#latch = options.latch;
    this.#servers = options.servers;
    this.#credentials = options.credentials;
    this.#connector = options.connector;
    this.#registry = options.registry;
    this.#storage = options.storage;
    this.#logger = options.logger;
  }

  list(): Promise<McpServerConfig[]> {
    return this.#servers.list();
  }

  /** The origins other than its own that `server`'s stored OAuth state sends requests to (`authorizationOriginsOf`): in use while it holds that state (AC-HARD-3). */
  async authorizationOrigins(server: Pick<McpServerConfig, "id" | "url" | "auth">): Promise<string[]> {
    return server.auth.kind === "oauth" ? authorizationOriginsOf(server, (await this.#credentials.get(server.id))?.oauth) : [];
  }

  /** Runs `fn` after every earlier operation on `id` has settled, and before any later one starts. */
  #serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.#queues.get(id) ?? Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => undefined);
    this.#queues.set(id, tail);
    void tail.then(() => {
      if (this.#queues.get(id) === tail) this.#queues.delete(id);
    });
    return run;
  }

  #generationOf(id: string): number {
    return this.#generation.get(id) ?? 0;
  }

  /** Marks `id` as changed: a discovery that started before this will drop its result. Call inside `#serial`. */
  #changed(id: string): void {
    this.#generation.set(id, this.#generationOf(id) + 1);
  }

  /**
   * Saves a server (and, with `secrets`, its credentials). The submitted `enabledTools` is IGNORED (MCP selection authority: the enabled set changes only through
   * `setEnabledTools`, with a revision; a form that was displayed before another tab changed the selection must not write it back). The stored set is kept, except
   * where the endpoint changes (below) or the server is new: then it is empty. A changed ORIGIN drops what was stored for the id first:
   * credentials never follow a server to another address. A changed ENDPOINT URL on the same origin keeps the credentials
   * (they belong to the origin) but drops what was discovered at the old endpoint: the cached tools, their registry entries
   * and the enabled set, because another path is another server's tool list. A changed configuration ends the open session.
   */
  async save(config: McpServerConfig, secrets?: McpCredentials): Promise<McpServerConfig> {
    const valid = validateMcpServerConfig(config);
    return this.#serial(valid.id, async () => {
      this.#changed(valid.id);
      const before = await this.#servers.get(valid.id);
      const originChanged = before !== undefined && new URL(before.url).origin !== new URL(valid.url).origin;
      const endpointChanged = before !== undefined && new URL(before.url).href !== new URL(valid.url).href;
      if (originChanged) await this.#forget(valid.id);
      else if (before) {
        await this.#connector.close(valid.id);
        if (endpointChanged) await this.#dropDiscovery(valid.id);
      }
      // The selection is not the form's to write: what is stored stays, and a server at another endpoint (or a new one) starts with none. Neither is the
      // instance: a new server gets a fresh one, an existing one keeps its own (or none, stored before instances existed).
      const { instance: _submitted, ...form } = valid;
      const instance = before === undefined ? crypto.randomUUID() : before.instance;
      const kept = { ...form, enabledTools: before && !endpointChanged ? [...before.enabledTools] : [], ...(instance === undefined ? {} : { instance }) };
      const stored = await this.#servers.save(kept);
      if (secrets) {
        try {
          // A new credential identity with every set of secrets the user gives (in the same write); not one the caller sent.
          await this.#credentials.set(stored.id, { ...secrets, identity: crypto.randomUUID() });
        } catch (error) {
          // The configuration is stored and the credentials are not: a save is one operation to the user, so the configuration goes back to what it was (a
          // server that did not exist is removed). The old address's credentials were dropped above when the origin moved, so what is restored is a server that is
          // disconnected, never one that holds credentials of another address. If putting it back fails too, the caller is told the server IS saved.
          const undone = await (before === undefined ? this.#servers.remove(stored.id) : this.#servers.save(before)).then(() => true, () => false);
          if (!undone) throw new McpPartialSaveError(error);
          throw error;
        }
        await this.#credentialed(stored.id);
      }
      if (before) await this.#applyEnabled(stored);
      if (before && (secrets || canonical([before.url, before.auth]) !== canonical([stored.url, stored.auth]))) await this.#ended(stored.id);
      return stored;
    });
  }

  /** Connects and lists tools without changing what is registered (the settings "test"). Rejects `McpError`. */
  async test(id: string, options?: { signal?: AbortSignal }): Promise<McpServerInfo & { toolCount: number }> {
    const info = await this.#connector.connect(id, options);
    const tools = info.capabilities.includes("tools") ? await this.#connector.listTools(id, options) : [];
    return { ...info, toolCount: tools.length };
  }

  /** The interactive OAuth sign-in, run by the background (E3'; the page's click requested the host permission and sent the message). */
  async authorize(id: string, options?: { signal?: AbortSignal }): Promise<void> {
    // Before (no grant spans the sign-in) and after (one made meanwhile bound the credentials it replaced).
    await this.#ended(id);
    try {
      await this.#connector.authorize(id, options);
      // The user gave this server credentials: a Disconnect or Remove from a tab that displayed it before is stale now. Not when the sign-in was abandoned.
      if (options?.signal?.aborted !== true) await this.#serial(id, async () => void (await this.#credentialed(id)));
    } finally {
      // E3': the sign-in only stores the tokens. The session it opened to prove them is closed, so no live connection is left that could
      // refresh and write credentials after a disconnect.
      await this.#connector.close(id).catch(() => undefined);
      await this.#ended(id);
    }
  }

  /** Switches off the grants that name `id` (see `bindingEnded`), after the change committed: its fingerprint is another one by then. */
  async #ended(id: string): Promise<void> {
    await this.#bindingEnded?.(id).catch((error: unknown) => this.#logger?.warn("mcp grants not switched off", { server: id, error }));
  }

  /**
   * Lists the server's tools, caches them and REPLACES this server's registry entries with the enabled ones: a tool the
   * server dropped is unregistered and no longer enabled, so no stale entry survives (AC-MCP-6). A discovery never chooses tools
   * (MCP selection authority): the stored set is kept, only narrowed to the names the server still offers, under the server's lock;
   * a new server's set starts empty and the user enables tools through `setEnabledTools`. No AC asks a first discovery to enable
   * anything (AC-MCP-2, AC-MCP-6, AC-SET-1 "per-tool enable"), so there is no option for it. When the server was saved,
   * switched, disconnected or removed while the tools were being listed, the answer is dropped and this rejects
   * `McpConfigError`: nothing it found is stored, enabled or registered. The same holds for a discovery that a LATER one
   * overtook: each takes a ticket when it starts and only the latest started may commit, so a slow older answer finishing
   * last cannot replace the newer one (it rejects `McpConfigError`, "superseded by a newer discovery").
   */
  async discover(id: string, options?: { signal?: AbortSignal }): Promise<McpDiscovery> {
    const start = await this.#serial(id, async () => {
      const config = await this.#servers.get(id);
      let ticket = 0;
      if (config) {
        ticket = (this.#discoveries.get(id) ?? 0) + 1;
        this.#discoveries.set(id, ticket);
      }
      return { generation: this.#generationOf(id), config, ticket };
    });
    if (!start.config) throw new McpError({ kind: "connect_failed", server: id, code: "unknown_server", delivery: "no", message: `no MCP server is configured with the id "${id}"` });
    const tools = await this.#connector.listTools(id, options);
    return this.#serial(id, async () => {
      // The operation was abandoned (the clear-all, a timeout) while the tools were being listed: nothing it found is stored, enabled or registered.
      options?.signal?.throwIfAborted();
      // A discovery that started after this one is the newer answer, whenever it finishes.
      if (this.#discoveries.get(id) !== start.ticket) throw new McpConfigError(`a newer discovery of the MCP server "${id}" was started while its tools were being listed; this older result was dropped`);
      // The server was changed, disconnected or removed while its tools were being listed: this answer is about what it was.
      const config = this.#generationOf(id) === start.generation ? await this.#servers.get(id) : undefined;
      if (!config) throw new McpConfigError(`the MCP server "${id}" was changed or removed while its tools were being listed; the result was dropped`);
      await this.#storage.set(MCP_TOOLS_PREFIX + id, tools);
      await this.#storage.set(MCP_DISCOVERED_PREFIX + id, this.#clock?.now() ?? Date.now());
      const names = new Set(tools.map((t) => t.name));
      // Narrowing only: what was stored, minus what the server no longer offers. Never an addition (that is `setEnabledTools`'s alone).
      const saved = await this.#servers.save({ ...config, enabledTools: config.enabledTools.filter((n) => names.has(n)) });
      return this.#register(saved, tools);
    });
  }

  /**
   * The revision of what a page shows for a server: `<discovery>.<state>` (see `discoveryPart`): the configuration, the time of its last discovery and the
   * names of the tools discovered; then the enabled set and the credentials counter. A tool delta carries it and needs its discovery part to be current; a Disconnect
   * or Remove needs all of it.
   */
  async revision(id: string): Promise<string | undefined> {
    const config = await this.#servers.get(id);
    if (!config) return undefined;
    return this.#revisionOf(config, await this.#cachedTools(id));
  }

  async #discoveryRevision(config: McpServerConfig, cached: readonly McpToolInfo[]): Promise<string> {
    const stamp = await this.#storage.get(MCP_DISCOVERED_PREFIX + config.id);
    return digestOf(JSON.stringify([config.id, config.name, config.url, config.auth, typeof stamp === "number" ? stamp : null, cached.map((t) => t.name).sort()]));
  }

  async #revisionOf(config: McpServerConfig, cached: readonly McpToolInfo[], credentials?: number): Promise<string> {
    const counter = credentials ?? (await this.#counter(config.id));
    const state = await digestOf(JSON.stringify([[...config.enabledTools].sort(), counter]));
    return `${await this.#discoveryRevision(config, cached)}.${state}`;
  }

  /** The credentials counter of `id` as stored (0 when it was never raised). */
  async #counter(id: string): Promise<number> {
    const credentialed = await this.#storage.get(MCP_CREDENTIALED_PREFIX + id);
    return typeof credentialed === "number" ? credentialed : 0;
  }

  /**
   * The credentials counter of `id` (a storage read: a page may call it). The settings page reads it BEFORE it reads the configuration it displays when the
   * snapshot could not be read: a counter raised in between then makes a later snapshot differ from what the page displays (fail closed), never the reverse.
   */
  credentials(id: string): Promise<number> {
    return this.#counter(id);
  }

  /**
   * Raises the credentials counter of `id` (see `MCP_CREDENTIALED_PREFIX`). Call inside `#serial`. The credentials ARE stored when this runs, so a failure here is
   * logged and never turns the save or sign-in into a failure (a Disconnect from an older tab is then not refused on this ground alone).
   */
  async #credentialed(id: string): Promise<void> {
    try {
      const now = await this.#storage.get(MCP_CREDENTIALED_PREFIX + id);
      await this.#storage.set(MCP_CREDENTIALED_PREFIX + id, (typeof now === "number" ? now : 0) + 1);
    } catch (error) {
      this.#logger?.warn("mcp credentials counter not raised", { server: id, error });
    }
  }

  /** Throws `McpStaleServerError` unless `expected` is the revision of `id` as it is stored now. Call inside `#serial`. */
  async #expectRevision(id: string, expected: string): Promise<void> {
    const config = await this.#servers.get(id);
    const now = config === undefined ? undefined : await this.#revisionOf(config, await this.#cachedTools(id));
    if (typeof expected !== "string" || expected === "" || now !== expected) throw new McpStaleServerError(id);
  }

  /**
   * The configuration, the cached tools and the revision of `id`, read together under the server's lock: no change of this server (a save, a discovery, a selection)
   * lands between the three reads, so the tools shown and the revision a selection carries are one state. `undefined`: no such server.
   */
  snapshot(id: string): Promise<McpSnapshot | undefined> {
    return this.#serial(id, async () => {
      const config = await this.#servers.get(id);
      if (!config) return undefined;
      const tools = await this.#cachedTools(id);
      const credentials = await this.#counter(id);
      return { config, tools, revision: await this.#revisionOf(config, tools, credentials), credentials };
    });
  }

  /**
   * Changes which cached tools are offered to the model; no network. Run `discover` first. This is the ONLY way the enabled set changes (MCP selection authority).
   * The change is a DELTA applied under the server's lock to the set stored NOW: `enable` is added, `disable` removed, every other tool keeps its state, so changes of
   * different tools from two tabs both take effect. `revision` is the one the page displayed (see `snapshot`); its discovery part must be the current one, and every tool
   * named must be in the current discovery: otherwise (the server was changed or rediscovered since) it is refused with `McpStaleSelectionError` and nothing is stored.
   * There is no selection without a revision. The answer carries the persisted set and the new revision, which the page adopts.
   */
  setEnabledTools(id: string, change: McpToolDelta, revision: string): Promise<McpSelection> {
    return this.#serial(id, async () => {
      const config = await this.#servers.get(id);
      if (!config) throw new McpConfigError(`no MCP server is configured with the id "${id}"`);
      const cached = await this.#cachedTools(id);
      if (typeof revision !== "string" || revision === "" || discoveryPart(revision) !== (await this.#discoveryRevision(config, cached))) throw new McpStaleSelectionError(id);
      const enable = new Set(Array.isArray(change?.enable) ? change.enable : []);
      const disable = new Set(Array.isArray(change?.disable) ? change.disable : []);
      if ([...enable].some((n) => disable.has(n))) throw new McpConfigError("a tool cannot be switched on and off in one change");
      const names = new Set(cached.map((t) => t.name));
      if ([...enable, ...disable].some((n) => !names.has(n))) throw new McpStaleSelectionError(id);
      this.#changed(id);
      const next = new Set(config.enabledTools.filter((n) => names.has(n) && !disable.has(n)));
      for (const n of enable) next.add(n);
      const saved = await this.#servers.save({ ...config, enabledTools: cached.map((t) => t.name).filter((n) => next.has(n)) });
      const outcome = this.#register(saved, cached);
      const credentials = await this.#counter(id);
      return { ...outcome, enabled: [...saved.enabledTools], revision: await this.#revisionOf(saved, cached, credentials), config: saved, credentials };
    });
  }

  /** Registers the enabled tools of every configured server from the cached discovery. Storage only: no network, no identity API. */
  async restore(): Promise<void> {
    if (this.#latch?.held()) return; // E4: "Clear all local data" owns the stores; nothing is registered from them now
    for (const { id } of await this.#servers.list()) {
      try {
        await this.#serial(id, async () => {
          const config = await this.#servers.get(id); // as it is now: a server removed meanwhile stays removed
          if (config) this.#register(config, await this.#cachedTools(id));
        });
      } catch (error) {
        this.#logger?.warn("mcp tools not restored", { server: id, error });
      }
    }
  }

  /**
   * Ends the connection: closes the session, DELETES the server's stored credentials (AC-MCP-6), unregisters its tools and
   * forgets the discovery cache. The configuration stays (reconnect = authorize or enter the key again).
   * `expected`: the revision the page displayed; when given and the server is another by now, nothing is changed (`McpStaleServerError`).
   */
  disconnect(id: string, expected?: string): Promise<void> {
    return this.#serial(id, async () => {
      if (expected !== undefined) await this.#expectRevision(id, expected);
      this.#changed(id);
      await this.#forget(id);
      const config = await this.#servers.get(id);
      if (config) await this.#servers.save({ ...config, enabledTools: [] });
      await this.#ended(id);
    });
  }

  /** `disconnect` and delete the configuration. `expected`: as for `disconnect`. */
  remove(id: string, expected?: string): Promise<void> {
    return this.#serial(id, async () => {
      if (expected !== undefined) await this.#expectRevision(id, expected);
      this.#changed(id);
      await this.#forget(id);
      await this.#servers.remove(id);
      await this.#ended(id);
    });
  }

  /**
   * "Clear all local data" for MCP: every configured server is removed as `remove` does (sessions closed first, credentials
   * deleted through the per-server lock, discovery forgotten, tools unregistered, configuration deleted), and then whatever is
   * still stored under the two namespaces is deleted too: `tbas.credentials.mcp.*` (the credentials of a server that is no longer
   * configured, a damaged record) and `tbas.mcp.*` (the server list and the discovery caches). Afterwards both namespaces are empty.
   */
  async clearAll(signal?: AbortSignal): Promise<void> {
    // `signal` (Clear all's deadline) is checked right before each removal: once it fired no further one starts (the clear has given its latch back).
    signal?.throwIfAborted();
    for (const { id } of await this.#servers.list()) {
      signal?.throwIfAborted();
      await this.#serial(id, async () => {
        signal?.throwIfAborted();
        this.#changed(id);
        await this.#forget(id, signal);
        signal?.throwIfAborted();
        await this.#servers.remove(id);
      });
    }
    signal?.throwIfAborted();
    for (const key of await this.#storage.keys()) {
      signal?.throwIfAborted();
      if (key.startsWith(MCP_CREDENTIALS_PREFIX)) {
        const id = key.slice(MCP_CREDENTIALS_PREFIX.length);
        // Through the credential store (and its per-server lock) when the key is a server id; a malformed key is just removed.
        if (MCP_SERVER_ID.test(id)) await this.#credentials.delete(id);
        else await this.#storage.remove(key);
      } else if (key.startsWith(MCP_NAMESPACE)) await this.#storage.remove(key);
    }
  }

  /**
   * Makes this instance follow what another page changed in storage (the settings page saved, disconnected or removed a server): each
   * known server's session is closed (a deleted credential must not outlive in a session of this instance), and its registry entries
   * are rebuilt from the stored configuration and discovery cache, or dropped when the server is gone. Storage only: no network.
   */
  async sync(): Promise<void> {
    if (this.#latch?.held()) return; // E4: see `restore`
    const ids = new Set([...(await this.#servers.list()).map((s) => s.id), ...this.#registered.keys()]);
    for (const id of ids) {
      try {
        await this.#serial(id, async () => {
          this.#changed(id);
          await this.#connector.close(id).catch(() => undefined);
          const config = await this.#servers.get(id);
          if (!config) await this.#dropDiscovery(id);
          else this.#register(config, await this.#cachedTools(id));
        });
      } catch (error) {
        this.#logger?.warn("mcp server not synchronised", { server: id, error });
      }
    }
  }

  /**
   * Ends the sessions of the given servers and supersedes what they were doing, sending nothing the server's origin would refuse
   * (the transport asks the host permission first). Configuration, credentials and discovery stay: the server is only unreachable
   * until its origin is allowed again. Called when a server's origin permission is removed.
   */
  async closeSessions(ids: readonly string[]): Promise<void> {
    for (const id of ids) await this.#serial(id, async () => void (await this.#connector.close(id)));
  }

  /** The tools the last discovery of `id` found (cached in storage), enabled or not. Empty before the first discovery. */
  tools(id: string): Promise<McpToolInfo[]> {
    return this.#cachedTools(id);
  }

  /** Registry names currently registered for `id`. */
  registeredTools(id: string): string[] {
    return [...(this.#registered.get(id) ?? [])];
  }

  /**
   * Everything a server leaves behind. The local teardown does not wait for the network: the connection's generation ends first
   * (`close` does that synchronously, so a credential write or request it still has pending is refused, and its best-effort
   * session DELETE starts), then the credentials are deleted (through the store's per-server lock, behind any write already
   * under way), the discovery cache and the tools go, and only then is the bounded network close awaited.
   * `signal` (only `clearAll` passes one, its deadline) is checked right before each destructive call, as in `clearAll`.
   */
  async #forget(id: string, signal?: AbortSignal): Promise<void> {
    const closing = this.#connector.close(id).catch(() => undefined);
    signal?.throwIfAborted();
    await this.#credentials.delete(id);
    await this.#dropDiscovery(id, signal);
    await closing;
  }

  /** Forgets what was discovered for `id`: the cached tools and the registry entries. `signal`: as for `#forget`. */
  async #dropDiscovery(id: string, signal?: AbortSignal): Promise<void> {
    // The tools leave the registry FIRST, synchronously: if the cache write that follows fails, no tool of a server that was disconnected or changed stays callable.
    signal?.throwIfAborted();
    this.#registry.replace(this.#registered.get(id) ?? [], []);
    this.#registered.delete(id);
    signal?.throwIfAborted();
    await this.#storage.remove(MCP_TOOLS_PREFIX + id);
    signal?.throwIfAborted();
    await this.#storage.remove(MCP_DISCOVERED_PREFIX + id);
  }

  async #applyEnabled(config: McpServerConfig): Promise<void> {
    await this.#register(config, await this.#cachedTools(config.id));
  }

  async #cachedTools(id: string): Promise<McpToolInfo[]> {
    const candidate = await this.#storage.get(MCP_TOOLS_PREFIX + id);
    return Array.isArray(candidate) ? (candidate as McpToolInfo[]).filter((t) => typeof t?.name === "string" && typeof t.inputSchema === "object" && t.inputSchema !== null) : [];
  }

  /** Replaces the server's entries with the enabled ones, atomically; a tool the registry refuses is skipped alone. */
  #register(config: McpServerConfig, tools: McpToolInfo[]): McpDiscovery {
    const enabled = new Set(config.enabledTools);
    const wanted = tools.filter((t) => enabled.has(t.name));
    const old = this.#registered.get(config.id) ?? [];
    const specs = wanted.map((t) => mcpToolSpec({ ...t, server: config.id }));
    const skipped: McpDiscovery["skipped"] = [];
    let live = specs;
    try {
      this.#registry.replace(old, specs);
    } catch {
      // One tool the registry cannot take (a malformed schema, a clash) must not hide the others.
      this.#registry.replace(old, []);
      live = [];
      for (const spec of specs) {
        try {
          this.#registry.register(spec);
          live.push(spec);
        } catch (error) {
          skipped.push({ name: wanted[specs.indexOf(spec)]!.name, reason: error instanceof Error ? error.message : String(error) });
        }
      }
      this.#logger?.warn("mcp tools skipped", { server: config.id, skipped: skipped.length });
    }
    const registered = live.map((s) => s.name);
    this.#registered.set(config.id, registered);
    return { tools, registered, skipped };
  }
}
