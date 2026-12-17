// The `fetch` every MCP request goes through (AC-MCP-4). Credentials belong to the configured server origin and nowhere else:
//  - configured header credentials and a static bearer are attached here, and only to requests whose origin IS the server's;
//    the transport is given no `requestInit` headers, so nothing is merged into the OAuth requests that go to the
//    authorization server;
//  - a request to any other origin has the configured header names and any Authorization that carries a known bearer
//    token removed before it is sent (the SDK adds Authorization to the MCP endpoint's requests only; this is the second
//    lock, for a future change that gets it wrong);
//  - a redirect is never followed (`redirect: "manual"`): the answer is refused as `redirect_blocked`, so a 307 to another
//    origin never makes the browser re-send the body or the headers there. A tool result's URL is data, never fetched.
// Egress (E1, AC-HARD-3): a request to the server's origin needs the server's host permission; a request to any OTHER origin (the authorization server the server
// names in its metadata: discovery, registration, code exchange, refresh) needs that origin's OWN permission, which the user grants in the settings. Neither covers the other.
import { McpError, hostPermitted, originPattern, type Logger, type OriginPermissions } from "../../domain";

export type FetchFn = typeof globalThis.fetch;

/**
 * Names the operation a request belongs to. The client sets it as a per-request header of a `tools/call`; the bound fetch reads
 * it, records it on the trace entry and strips it from EVERY request before anything is sent: it never reaches a server.
 */
export const OPERATION_HEADER = "x-tbas-operation";

const REDIRECT_HINT = "the server redirected; set the server URL to the final address (check http vs https, a trailing slash, or a proxy path)";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const isRedirect = (response: Response): boolean => response.type === "opaqueredirect" || REDIRECT_STATUSES.has(response.status);

/**
 * What the wrapper observed, shared with the connection that owns it. Both lists only grow: an operation (connect, list, call)
 * takes their lengths when it starts and reads what was appended after, so what an earlier request of the same connection
 * saw (a redirect refused on the response stream, say) is never attributed to a later operation.
 */
export interface FetchTrace {
  /**
   * `tools/call` requests handed to the network, in order; `status` is the HTTP status of the answer once one arrived and
   * `operation` the id the calling operation tagged the request with (absent: the request cannot be attributed to any one
   * operation, so every operation must treat it as its own).
   */
  toolCalls: Array<{ operation?: string; status?: number }>;
  /** The redirects that were refused, in order: reported instead of whatever the SDK makes of the failed request. */
  blocked: McpError[];
}

export const createTrace = (): FetchTrace => ({ toolCalls: [], blocked: [] });

export interface BoundFetchOptions {
  server: string;
  /** The configured server URL: credentials go to its origin only. */
  serverUrl: string;
  fetch: () => FetchFn;
  /**
   * Current secrets of the server, read per request: header values, bearer, OAuth access token. Told which HTTP method the
   * request has: a connection that is being closed may read them for its session DELETE and for nothing else.
   */
  credentials: (request: { method: string }) => Promise<{ headers: Record<string, string>; bearer?: string; secrets: readonly string[] }>;
  trace: FetchTrace;
  /**
   * Invariant E1, REQUIRED: no request of this connection is sent unless the host permission of the origin it goes to is granted (asked per request, before any
   * credential is read): the server's own for its requests, the authorization server's own for an OAuth request that goes there (AC-HARD-3). A refusal is
   * `connect_failed` / `permission_denied` with `refusedOrigin` naming the origin and its role. There is no unguarded connection: a test with no browser passes an
   * always-granted double (`tests/doubles/origins.ts`).
   */
  origins: Pick<OriginPermissions, "has">;
  logger?: Logger;
}

const urlOf = (input: RequestInfo | URL): string => (typeof input === "string" ? input : input instanceof URL ? input.href : input.url);

/** A tools/call POST is detected from its JSON body (the SDK sends a string). */
function isToolCall(init: RequestInit | undefined): boolean {
  if (init?.method?.toUpperCase() !== "POST" || typeof init.body !== "string") return false;
  try {
    const body = JSON.parse(init.body) as unknown;
    return typeof body === "object" && body !== null && (body as { method?: unknown }).method === "tools/call";
  } catch {
    return false;
  }
}

/** The form body of a refresh-token grant (the SDK sends URLSearchParams), as text; otherwise undefined. */
function refreshGrantBody(init: RequestInit | undefined): string | undefined {
  if (init?.method?.toUpperCase() !== "POST") return undefined;
  const text = init.body instanceof URLSearchParams ? init.body.toString() : typeof init.body === "string" ? init.body : undefined;
  return text !== undefined && new URLSearchParams(text).get("grant_type") === "refresh_token" ? text : undefined;
}

export function createBoundFetch(options: BoundFetchOptions): FetchFn {
  const origin = new URL(options.serverUrl).origin;
  const { trace } = options;
  // The SDK refreshes per request: the response stream and a tool call that meet the same expired token would both spend the
  // one refresh token, and a rotating authorization server rejects the second. Identical in-flight refreshes share one answer.
  const refreshing = new Map<string, Promise<Response>>();
  const single = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const body = refreshGrantBody(init);
    if (body === undefined) return inner(input, init);
    const key = `${urlOf(input)}\n${body}`;
    let shared = refreshing.get(key);
    if (!shared) {
      shared = inner(input, init);
      refreshing.set(key, shared);
      void shared.then(() => refreshing.delete(key), () => refreshing.delete(key));
    }
    return (await shared).clone();
  };
  const inner = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    const target = new URL(url).origin;
    const headers = new Headers(init?.headers ?? (typeof input === "object" && "headers" in input ? (input as Request).headers : undefined));
    const method = (init?.method ?? (typeof input === "object" && "method" in input ? (input as Request).method : undefined) ?? "GET").toUpperCase();
    const creds = await options.credentials({ method });
    if (target === origin) {
      for (const [name, value] of Object.entries(creds.headers)) headers.set(name, value);
      // A static bearer only fills the gap: an OAuth provider's own token (set by the transport) wins.
      if (creds.bearer !== undefined && !headers.has("authorization")) headers.set("authorization", `Bearer ${creds.bearer}`);
    } else {
      for (const name of Object.keys(creds.headers)) headers.delete(name);
      const auth = headers.get("authorization");
      if (auth !== null && creds.secrets.some((s) => s.length >= 4 && auth.includes(s))) headers.delete("authorization");
    }
    const operation = headers.get(OPERATION_HEADER) ?? undefined;
    headers.delete(OPERATION_HEADER);
    const call = isToolCall(init);
    const sent: { operation?: string; status?: number } = operation === undefined ? {} : { operation };
    if (call) trace.toolCalls.push(sent);
    const response = await options.fetch()(input, { ...init, headers, redirect: "manual" });
    if (call) sent.status = response.status;
    if (isRedirect(response)) {
      await response.body?.cancel().catch(() => undefined);
      const location = response.headers.get("location");
      let to: string | undefined;
      try {
        to = location ? new URL(location, url).origin : undefined;
      } catch {
        to = undefined;
      }
      const blocked = new McpError({
        kind: "connect_failed",
        server: options.server,
        code: "redirect_blocked",
        ...(response.type === "opaqueredirect" || response.status === 0 ? {} : { status: response.status }),
        delivery: call ? "maybe" : "no",
        message: `the server answered with a redirect${to ? ` to ${to}` : ""}; redirects are not followed, so no credential was re-sent`,
        hint: REDIRECT_HINT,
      });
      trace.blocked.push(blocked);
      options.logger?.warn("mcp redirect refused", { server: options.server, status: response.status, crossOrigin: to !== undefined && to !== origin });
      throw blocked;
    }
    return response;
  }) as FetchFn;
  const serverPattern = originPattern(options.serverUrl);
  // Every request is checked against the pattern of its OWN origin (the default of `hostPermitted`): the server's for the server's requests, the authorization
  // server's for the OAuth requests that go there. Patterns carry no port, so another port of the server's host is the server's origin.
  return hostPermitted(single as FetchFn, {
    origins: options.origins,
    denied: (pattern, url) => {
      const address = new URL(url).origin;
      const server = pattern !== undefined && pattern === serverPattern;
      const denied = new McpError({
        kind: "connect_failed",
        server: options.server,
        code: "permission_denied",
        delivery: "no",
        message: server ? `access to ${pattern} is not allowed; nothing was sent` : `access to the authorization server ${address} is not allowed; nothing was sent to it`,
        hint: server ? "allow access to the server in the settings" : `allow access to ${address} in the settings to sign in to this server`,
        refusedOrigin: { pattern, address, role: server ? "server" : "authorization_server" },
      });
      trace.blocked.push(denied);
      options.logger?.warn("mcp request refused: host permission missing", { server: options.server, authorizationServer: !server });
      return denied;
    },
  });
}
