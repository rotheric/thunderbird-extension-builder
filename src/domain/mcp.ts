import type { JsonValue } from "./json";
import type { JsonSchema } from "./schema";

export interface McpToolInfo {
  server: string;
  name: string;
  description?: string;
  /** The server's JSON Schema, unchanged. */
  inputSchema: JsonSchema;
}

export interface McpToolResult {
  text: string;
  isError?: boolean;
}

/**
 * The three failure kinds of AC-MCP-7. `connect_failed`: nothing usable answered (unknown server, refused or unreachable
 * endpoint, a redirect that was not followed, a malformed reply, a timeout). `unauthorized`: the server wants credentials
 * the extension does not have or could not use (HTTP 401, a failed or refused OAuth flow, a mismatched `state`).
 * `tool_error`: the server received and answered the call with a failure (a JSON-RPC error or a result with `isError`).
 */
type McpErrorKind = "connect_failed" | "unauthorized" | "tool_error";

/**
 * Whether a `tools/call` request may have reached the server when the call failed: `no` (nothing was handed to the
 * network, so a retry cannot duplicate it) or `maybe` (it was; the outcome is ambiguous). Only `maybe` forbids an
 * automatic re-send (AC-MCP-8). Always `maybe` for a failure that cannot rule the request out.
 */
export type McpDelivery = "no" | "maybe";

/**
 * The host permission a `permission_denied` refusal (E1) was missing (AC-HARD-3). `pattern`: the match pattern the request needed (`undefined`: its address can never
 * be allowed, e.g. plain `http://` to another host). `role`: whether it is the configured server's own origin, or another origin the server's OAuth sign-in or refresh
 * goes to (its authorization server, its metadata, registration or token endpoint), which needs its own grant. `address`: the request's origin, for the message.
 */
interface McpRefusedOrigin {
  pattern: string | undefined;
  address: string;
  role: "server" | "authorization_server";
}

export class McpError extends Error {
  override readonly name = "McpError";
  readonly kind: McpErrorKind;
  readonly server: string;
  /** Stable machine-readable detail, e.g. `redirect_blocked`, `unknown_server`, `state_mismatch`, `timeout`. */
  readonly code: string | undefined;
  readonly status: number | undefined;
  readonly delivery: McpDelivery;
  readonly hint: string | undefined;
  /** Set on a `permission_denied` refusal only: which origin's host permission was missing. */
  readonly refusedOrigin: McpRefusedOrigin | undefined;

  constructor(init: { kind: McpErrorKind; server: string; message: string; code?: string; status?: number; delivery?: McpDelivery; hint?: string; cause?: unknown; refusedOrigin?: McpRefusedOrigin }) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.kind = init.kind;
    this.server = init.server;
    this.code = init.code;
    this.status = init.status;
    this.delivery = init.delivery ?? "maybe";
    this.hint = init.hint;
    this.refusedOrigin = init.refusedOrigin;
  }
}

/**
 * MCP over Streamable HTTP. Modules never hold this port: `callTool` is reachable only through
 * `GuardedActions` (Decision 5, AC-POL-5). Failures reject with `McpError` (AC-MCP-7); a result the server marked
 * `isError` is a `tool_error` too, never a resolved result.
 */
export interface McpClient {
  /** Every page of `tools/list`, in server order. */
  listTools(server: string, options?: { signal?: AbortSignal }): Promise<McpToolInfo[]>;
  /**
   * With `expected`, the call is made only if the server's configuration is still the one `bind` reported: otherwise it rejects
   * `McpError` `connect_failed` / `server_changed` (`delivery: "no"`, nothing was sent), instead of resolving whatever is
   * configured now. The check and the choice of the connection are one step.
   */
  callTool(request: { server: string; tool: string; args: Record<string, unknown>; signal?: AbortSignal; expected?: McpServerBinding }): Promise<McpToolResult>;
  /**
   * The configuration `server` has right now, to bind a user's approval to it. Rejects `McpError` (`unknown_server`, `bad_url`)
   * when there is none.
   */
  bind(server: string): Promise<McpServerBinding>;
}

/**
 * What an approval is bound to: the server's configuration generation (in memory: raised by every save, disconnect, removal and
 * authorization of the server) and its signature (URL, authentication and the server's per-creation `instance`). `origin` is the
 * endpoint the user is shown.
 */
export interface McpServerBinding {
  generation: number;
  signature: string;
  origin: string;
  /**
   * What `signature` binds, as a confirmation shows it: the address with its port, path and query (credential-like values redacted), the authentication in words, and
   * a keyed fingerprint of the signature together with the credential identity (`McpCredentials.identity`): persistent, so a grant can keep it, and another one
   * once the server was created again or the user gave it credentials again (a save with secrets, a sign-in, a Disconnect). No secret enters it. Absent: a binding
   * from a connector that does not describe it.
   */
  address?: string;
  auth?: string;
  fingerprint?: string;
}

/** What `initialize` reported. */
export interface McpServerInfo {
  name: string;
  version: string;
  protocolVersion: string;
  /** Capability names the server declared (`tools`, `resources`, `prompts`, `logging`, ...). */
  capabilities: string[];
}

/** The administrative side of the client, used by the settings shell and `McpService`, never by modules or GuardedActions. */
export interface McpConnector extends McpClient {
  /** Initializes (or reuses) the session and reports what the server declared. */
  connect(server: string, options?: { signal?: AbortSignal }): Promise<McpServerInfo>;
  /**
   * Runs the interactive OAuth authorization (browser consent) for an `oauth` server. Call it from a user gesture. Resolves
   * when tokens are stored and a background (non-interactive) connection works with them: the interactive one is never kept, so
   * a later call that needs the user again fails `authorization_required` instead of opening the browser. Rejects `unauthorized` when the user cancels, the `state` does not match or the server refuses.
   */
  authorize(server: string, options?: { signal?: AbortSignal }): Promise<void>;
  /**
   * Ends the session in memory (and tells the server) and abandons a connection that is still being made: whoever waits for it
   * fails `connect_failed` / `superseded`. Stored credentials are untouched: see `McpCredentialStore.delete`.
   */
  close(server: string): Promise<void>;
}

/** How a server authenticates. Secrets are never here: they live in the credential store, under the server's id. */
export type McpAuthConfig =
  | { kind: "none" }
  /** Static request headers (for example `X-Api-Key`); only the NAMES are configuration. */
  | { kind: "header"; headerNames: string[] }
  | { kind: "bearer" }
  /** Browser OAuth (authorization code + PKCE). `clientId` is optional: without it the client registers dynamically. */
  | { kind: "oauth"; clientId?: string; scope?: string };

export interface McpServerConfig {
  /** `^[a-z0-9][a-z0-9-]{0,31}$`: it namespaces tool names and policy actions. */
  id: string;
  name: string;
  /** Streamable HTTP endpoint; `endpointUrlProblem` decides what is acceptable. */
  url: string;
  auth: McpAuthConfig;
  /** Names (as the server calls them) of the tools offered to the model. Nothing is offered until the user enables it. */
  enabledTools: string[];
  /**
   * Minted by the host (random) when a server is created under its id and kept by every later save; what a page submits is ignored. A server created
   * again under the same id, with the same address and authentication, is another instance. Absent on a server stored before instances existed.
   */
  instance?: string;
}

export const MCP_SERVER_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Secrets of one server (Decision 9: `storage.local` under one namespace; not an OS vault). */
export interface McpCredentials {
  headers?: Record<string, string>;
  bearer?: string;
  /** Opaque to everyone but the OAuth adapter: client information, tokens (each stamped with the `issuer`), discovery state. */
  oauth?: Record<string, JsonValue>;
  /**
   * Not a secret: a random id the host mints whenever the user gives the server credentials (a save with secrets, a sign-in, and in the same write as the tokens a
   * consent leg obtained); a token refresh keeps it, a Disconnect deletes it with the record. An approval is bound to it (`McpServerBinding.fingerprint`).
   */
  identity?: string;
}

export interface McpCredentialStore {
  get(server: string): Promise<McpCredentials | undefined>;
  set(server: string, credentials: McpCredentials): Promise<void>;
  /** Deletes everything stored for `server` (Disconnect, AC-MCP-6). */
  delete(server: string): Promise<void>;
  /**
   * Read-modify-write of one server's record, atomic with respect to every `set`, `delete` and `update` of that server (they run
   * one at a time, in the order they were called). `fn` gets the record as it is when its turn comes and returns the record to
   * store; `undefined` leaves the store untouched, and a throw does too (the rejection is passed on). A write that must not
   * outlive its authority checks that inside `fn`, after the read and right before it returns.
   */
  update(server: string, fn: (current: McpCredentials | undefined) => McpCredentials | undefined | Promise<McpCredentials | undefined>): Promise<void>;
}

/** Where the client finds a server's configuration. */
export interface McpServerDirectory {
  get(server: string): Promise<McpServerConfig | undefined>;
}

/**
 * Starts a browser authorization flow (`identity.launchWebAuthFlow`) and resolves with the final redirect URL. Rejects when
 * the user cancels. `redirectUrl` is the URL the authorization server must send the browser back to.
 */
export interface WebAuthFlow {
  redirectUrl(): string | Promise<string>;
  /**
   * `options.signal`: the caller stops waiting when it fires (the clear-all, a timeout). The browser cannot close an open consent window, so a
   * flow that finishes later is simply discarded by the caller: it must never be acted on.
   */
  launch(authorizationUrl: string, options: { interactive: boolean; signal?: AbortSignal }): Promise<string>;
}
