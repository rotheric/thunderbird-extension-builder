import { MCP_SERVER_ID, endpointUrlProblem, type McpAuthConfig, type McpCredentialStore, type McpCredentials, type McpServerConfig, type McpServerDirectory, type SettingsStorage } from "../domain";

/** `storage.local` keys. Credentials share ONE namespace prefix (Decision 9); configuration holds no secret. */
const MCP_SERVERS_KEY = "tbas.mcp.servers";
export const MCP_CREDENTIALS_PREFIX = "tbas.credentials.mcp.";
export const MCP_TOOLS_PREFIX = "tbas.mcp.tools.";
/** When the tools of a server were last discovered (epoch ms): part of the revision a tool selection is bound to. */
export const MCP_DISCOVERED_PREFIX = "tbas.mcp.discovered.";

export class McpConfigError extends Error {
  override readonly name = "McpConfigError";
}

/**
 * A save wrote the server's configuration and then could not store its credentials, AND could not put the configuration back as it was: the server is saved
 * (at its new address, without the credentials just entered). Raised so the page says exactly that, never "could not be saved".
 */
export class McpPartialSaveError extends Error {
  override readonly name = "McpPartialSaveError";
  constructor(cause: unknown) {
    super("The server was saved, but its credentials could not be stored. Enter them again.", { cause });
  }
}

const MCP_INSTANCE = /^[A-Za-z0-9-]{1,64}$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
/** Headers the transport owns: a configured credential must not override them. */
const RESERVED_HEADERS = new Set(["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "host", "content-length", "origin", "cookie", "last-event-id"]);

function validateAuth(input: unknown): McpAuthConfig {
  if (typeof input !== "object" || input === null) throw new McpConfigError("auth must be an object");
  const a = input as Record<string, unknown>;
  switch (a.kind) {
    case "none":
    case "bearer":
      return { kind: a.kind };
    case "header": {
      const names = a.headerNames;
      if (!Array.isArray(names) || names.length === 0 || !names.every((n) => typeof n === "string" && HEADER_NAME.test(n))) throw new McpConfigError("header authentication needs one or more valid header names");
      for (const n of names as string[]) if (RESERVED_HEADERS.has(n.toLowerCase())) throw new McpConfigError(`the header ${n} is managed by the transport and cannot carry a credential`);
      return { kind: "header", headerNames: [...(names as string[])] };
    }
    case "oauth": {
      if (a.clientId !== undefined && (typeof a.clientId !== "string" || a.clientId === "")) throw new McpConfigError("clientId must be a non-empty string");
      if (a.scope !== undefined && typeof a.scope !== "string") throw new McpConfigError("scope must be a string");
      return { kind: "oauth", ...(a.clientId === undefined ? {} : { clientId: a.clientId as string }), ...(a.scope === undefined ? {} : { scope: a.scope as string }) };
    }
    default:
      throw new McpConfigError(`unknown authentication kind: ${JSON.stringify(a.kind)}`);
  }
}

/** Validates and normalizes a server configuration (AC-MCP-6: the endpoint rule of `endpointUrlProblem`). Throws `McpConfigError`. */
export function validateMcpServerConfig(input: unknown): McpServerConfig {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new McpConfigError("a server configuration must be an object");
  const c = input as Record<string, unknown>;
  if (typeof c.id !== "string" || !MCP_SERVER_ID.test(c.id)) throw new McpConfigError("the server id must be 1-32 characters of a-z, 0-9 and '-', starting with a letter or digit");
  if (typeof c.name !== "string" || c.name.trim() === "" || c.name.length > 80) throw new McpConfigError("the server needs a name of at most 80 characters");
  if (typeof c.url !== "string") throw new McpConfigError("url must be an http(s) URL");
  const problem = endpointUrlProblem(c.url);
  if (problem !== undefined) throw new McpConfigError(problem.replace(/^baseUrl/, "the server URL"));
  const enabled = c.enabledTools ?? [];
  if (!Array.isArray(enabled) || !enabled.every((n) => typeof n === "string" && n !== "")) throw new McpConfigError("enabledTools must be a list of tool names");
  // The instance is the host's (`McpService.save`); a malformed one is dropped, never trusted.
  const instance = typeof c.instance === "string" && MCP_INSTANCE.test(c.instance) ? { instance: c.instance } : {};
  return { id: c.id, name: c.name.trim(), url: c.url, auth: validateAuth(c.auth), enabledTools: [...new Set(enabled as string[])], ...instance };
}

/** MCP server configurations in `storage.local` (no secrets). */
export class McpServerStore implements McpServerDirectory {
  readonly #storage: SettingsStorage;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: { storage: SettingsStorage }) {
    this.#storage = options.storage;
  }

  async list(): Promise<McpServerConfig[]> {
    const stored = await this.#storage.get(MCP_SERVERS_KEY);
    if (!Array.isArray(stored)) return [];
    const out: McpServerConfig[] = [];
    for (const entry of stored) {
      try {
        out.push(validateMcpServerConfig(entry)); // a damaged entry is skipped, never trusted
      } catch {
        /* ignored */
      }
    }
    return out;
  }

  async get(id: string): Promise<McpServerConfig | undefined> {
    return (await this.list()).find((s) => s.id === id);
  }

  /** Adds or replaces (by id). */
  save(config: McpServerConfig): Promise<McpServerConfig> {
    const valid = validateMcpServerConfig(config);
    return this.#serial(async () => {
      const all = (await this.list()).filter((s) => s.id !== valid.id);
      await this.#storage.set(MCP_SERVERS_KEY, [...all, valid]);
      return valid;
    });
  }

  remove(id: string): Promise<boolean> {
    return this.#serial(async () => {
      const all = await this.list();
      const rest = all.filter((s) => s.id !== id);
      if (rest.length === all.length) return false;
      await this.#storage.set(MCP_SERVERS_KEY, rest);
      return true;
    });
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => undefined);
    return run;
  }
}

/** Per-key tails of the credential writes, shared by every store made over the same storage object. */
const credentialQueues = new WeakMap<SettingsStorage, Map<string, Promise<unknown>>>();

/**
 * Server credentials in `storage.local`, one record per server under `tbas.credentials.mcp.`. Every write (`set`, `delete`,
 * `update`) of one server runs one at a time in call order, so a deletion (Disconnect) and a read-modify-write that began
 * before it cannot interleave: the later one sees the earlier one's result. Reads are not queued.
 */
export function createMcpCredentialStore(storage: SettingsStorage): McpCredentialStore {
  const key = (server: string): string => {
    if (!MCP_SERVER_ID.test(server)) throw new McpConfigError("invalid server id");
    return MCP_CREDENTIALS_PREFIX + server;
  };
  let queues = credentialQueues.get(storage);
  if (!queues) credentialQueues.set(storage, (queues = new Map()));
  const tails = queues;
  const exclusive = <T>(k: string, fn: () => Promise<T>): Promise<T> => {
    const run = (tails.get(k) ?? Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => undefined);
    tails.set(k, tail);
    void tail.then(() => {
      if (tails.get(k) === tail) tails.delete(k);
    });
    return run;
  };
  const read = async (k: string): Promise<McpCredentials | undefined> => {
    const value = await storage.get(k);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (structuredClone(value) as McpCredentials) : undefined;
  };
  return {
    get: async (server) => read(key(server)),
    set: (server, credentials) => {
      const k = key(server);
      return exclusive(k, () => storage.set(k, structuredClone(credentials)));
    },
    delete: (server) => {
      const k = key(server);
      return exclusive(k, () => storage.remove(k));
    },
    update: (server, fn) => {
      const k = key(server);
      return exclusive(k, async () => {
        const next = await fn(await read(k));
        if (next !== undefined) await storage.set(k, structuredClone(next));
      });
    },
  };
}
