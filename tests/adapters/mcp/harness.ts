import { createMcpClient } from "../../../src/adapters/mcp";
import { createMcpCredentialStore, McpServerStore } from "../../../src/application";
import type { FingerprintKey, Logger, OriginPermissions, McpAuthConfig, McpConnector, McpCredentials, McpServerConfig, WebAuthFlow } from "../../../src/domain";
import { allowAllOrigins } from "../../doubles/origins";
import { MemorySettingsStorage } from "../../doubles/settings-storage";
import type { MockMcp } from "../../mock-mcp-server";

export const noWebAuth: WebAuthFlow = { redirectUrl: () => "https://tbas.test/redirect", launch: async () => { throw new Error("no browser in this test"); } };

export interface Harness {
  storage: MemorySettingsStorage;
  servers: McpServerStore;
  credentials: ReturnType<typeof createMcpCredentialStore>;
  connector: McpConnector;
}

/** A connector over in-memory storage; `fetch` is the real one unless given. */
export function harness(options: { webAuth?: WebAuthFlow; fetch?: typeof fetch; requestTimeoutMs?: number; storage?: MemorySettingsStorage; logger?: Logger; fingerprintKey?: FingerprintKey; origins?: Pick<OriginPermissions, "has"> } = {}): Harness {
  const storage = options.storage ?? new MemorySettingsStorage();
  const servers = new McpServerStore({ storage });
  const credentials = createMcpCredentialStore(storage);
  const connector = createMcpClient({ servers, credentials, webAuth: options.webAuth ?? noWebAuth, origins: options.origins ?? allowAllOrigins, ...(options.fetch ? { fetch: options.fetch } : {}), ...(options.logger ? { logger: options.logger } : {}), ...(options.fingerprintKey ? { fingerprintKey: options.fingerprintKey } : {}), ...(options.requestTimeoutMs ? { requestTimeoutMs: options.requestTimeoutMs } : {}) });
  return { storage, servers, credentials, connector };
}

export async function addServer(h: Harness, id: string, mock: { url: string }, auth: McpAuthConfig = { kind: "none" }, secrets?: McpCredentials, enabledTools: string[] = []): Promise<McpServerConfig> {
  const saved = await h.servers.save({ id, name: id, url: mock.url, auth, enabledTools });
  if (secrets) await h.credentials.set(id, secrets);
  return saved;
}

export type { MockMcp };
