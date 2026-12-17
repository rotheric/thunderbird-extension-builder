import { McpError, isEndpointOriginPattern, originPattern, type McpCredentials } from "../domain";
import { denied, describeMcpFailure, modelOrigin, type McpTestOutcome } from "./endpoint-setup";
import type { McpService } from "./mcp-service";
import type { ModelSettingsStore } from "./model-settings";

// Which host-permission origins the stored endpoints use (what the release after a save, the start-up orphan sweep and a Remove decide by), and what the setup
// pages are told when an MCP request was refused for a missing one (E1, AC-HARD-3).

/** The host-permission patterns every stored model configuration and MCP server uses: each endpoint's own, and the authorization servers MCP sign-ins go to. */
export async function endpointOriginsInUse(stores: { models: Pick<ModelSettingsStore, "get">; mcp: Pick<McpService, "list" | "authorizationOrigins"> }): Promise<Set<string>> {
  const used = new Set<string>();
  for (const role of ["generative", "embedding"] as const) {
    const config = await stores.models.get(role);
    const origin = config === undefined ? undefined : modelOrigin(config);
    if (origin !== undefined) used.add(origin);
  }
  for (const server of await stores.mcp.list()) {
    const origin = originPattern(server.url);
    if (origin !== undefined) used.add(origin);
    for (const other of await stores.mcp.authorizationOrigins(server)) used.add(other);
  }
  return used;
}

/** The authorization server's origin as the page shows it (the pattern without `/*`). */
const shownOrigin = (pattern: string): string => pattern.replace(/\/\*$/, "");

/**
 * The server's sign-in or refresh needs the host permission of its authorization server's origin, which is not granted: nothing was sent there. Not a refusal by
 * the user; the page offers a button that requests exactly that origin and signs in again (`EndpointSetup.authorizeMcp` with `authorizationServer`).
 */
function authorizationNeeded(pattern: string): Extract<McpTestOutcome, { status: "permission_needed" }> & { authorizationServer: true } {
  const origin = shownOrigin(pattern);
  return {
    status: "permission_needed",
    origin: pattern,
    authorizationServer: true,
    message: `This server's sign-in goes through its authorization server ${origin}, which the server named in its metadata. Access to ${origin} is not allowed, so nothing was sent to it. Allow ${origin} and sign in to continue.`,
  };
}

/** A pattern an `authorizationServer` request may name: one literal host the extension could ask for, other than the server's own. */
export const isAuthorizationOrigin = (pattern: unknown, serverOrigin: string): pattern is string => typeof pattern === "string" && isEndpointOriginPattern(pattern) && pattern !== serverOrigin;

/**
 * An MCP operation's failure as the setup page is told it: a host permission that is missing for the SERVER's origin is a denial of that origin (`denied`); one
 * missing for its authorization server is `authorizationNeeded`; everything else is `describeMcpFailure` (an authorization-server address that can never be
 * allowed included).
 */
export function mcpOperationFailure(error: unknown, serverOrigin: string, secrets?: McpCredentials): McpTestOutcome {
  if (error instanceof McpError && error.code === "permission_denied") {
    const refused = error.refusedOrigin;
    if (refused?.role === "authorization_server" && refused.pattern !== undefined) return authorizationNeeded(refused.pattern);
    if (refused?.role !== "authorization_server") return denied(serverOrigin) as McpTestOutcome;
  }
  return describeMcpFailure(error, serverOrigin, secrets);
}

/**
 * Marks the outcome of a network step that ran AFTER the submitted server was saved: the save committed, so `saved: true` says the stored state
 * changed whatever the step did, and a failed or denied step says so in its message (a denial here is the permission being gone now, not "nothing
 * was saved": `denied`'s own text would be wrong after a committed save).
 */
export function afterSave(outcome: McpTestOutcome): McpTestOutcome {
  if (outcome.status === "ok") return { ...outcome, saved: true };
  if (outcome.status === "permission_denied") return { ...outcome, saved: true, message: `Access to ${outcome.origin} is not granted, so the server could not be contacted. Your changes to this server were saved.` };
  if (outcome.status === "invalid") return outcome;
  return { ...outcome, saved: true, message: `${outcome.message} Your changes to this server were saved.` };
}
