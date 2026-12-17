// `McpConnector` over the MCP SDK's Streamable HTTP client (AC-MCP-1..7). Nothing here runs at start-up: a connection is
// made on the first call for a server, from what the directory and the credential store hold at that moment.
import { McpError, cutSecrets, type OriginPermissions, type Clock, type Logger, type McpConnector, type McpCredentialStore, type McpCredentials, type McpDelivery, type McpServerBinding, type McpServerConfig, type McpServerDirectory, type McpServerInfo, type McpToolInfo, type McpToolResult, type WebAuthFlow, endpointUrlProblem, describeAddress, describeAuth, keyedFingerprint, type FingerprintKey } from "../../domain";
import type { JsonSchema } from "../../domain";
import { Client, ProtocolError, SdkError, SdkErrorCode, SdkHttpError, StreamableHTTPClientTransport, UnauthorizedError } from "./client";
import { OPERATION_HEADER, createBoundFetch, createTrace, type FetchFn, type FetchTrace } from "./bound-fetch";
import { TbasOAuthProvider } from "./oauth";

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
/** A tool result longer than this is cut: it goes to the model and the chat view. */
const MAX_RESULT_CHARS = 100_000;
const MAX_ERROR_CHARS = 1_000;
/** The OAuth state fields that hold a credential (RFC 6749 / 7636 / OIDC names, and this adapter's stored `codeVerifier`); nothing else there is a secret. */
const OAUTH_SECRET_KEY = /^(?:access_token|refresh_token|id_token|client_secret|registration_access_token|code_verifier|codeVerifier|code)$/;
/** The longest the best-effort end of a session (DELETE) may take; the request timeout bounds it too when shorter. */
const SESSION_END_TIMEOUT_MS = 5_000;
const CLIENT_INFO = { name: "thunderbird-agent-skeleton", version: "0.1.0" };

export interface McpClientOptions {
  servers: McpServerDirectory;
  credentials: McpCredentialStore;
  /** Used only by `authorize` (and to build the redirect URL a provider registers). Looked up per call. */
  webAuth: WebAuthFlow;
  /** The `fetch` all requests go through; the global one, looked up per request, by default. It is only ever called by the bound fetch, behind the `origins` check. */
  fetch?: FetchFn;
  /** Invariant E1, REQUIRED: host permissions of the configured servers; every request of every connection (OAuth and session end included) is preceded by a check. */
  origins: Pick<OriginPermissions, "has">;
  logger?: Logger;
  clock?: Clock;
  requestTimeoutMs?: number;
  /** The per-install key the configuration fingerprint of a binding is an HMAC under (`keyedFingerprint`). Default: one random key per client, so a fingerprint is stable only for the client's life. */
  fingerprintKey?: FingerprintKey;
}

interface Connection {
  /** What the connection was built from: a changed configuration or credential kind drops it. */
  signature: string;
  /** The server's generation when it was built: a `close` or a changed configuration makes it stale for good. */
  generation: number;
  server: string;
  client: Client;
  transport: StreamableHTTPClientTransport;
  trace: FetchTrace;
  provider?: TbasOAuthProvider;
  info: McpServerInfo;
  /** Set while the session is being ended: the closing request is the one a stale generation may still send, to the same configuration. */
  closing: boolean;
}

/**
 * A connection being made, shared by every caller that needs it. A newer configuration, or `close`, abandons it: it is aborted and
 * nobody reuses it. A caller that gives up (its own signal) leaves it alone while another still waits; the last one to leave aborts it.
 */
interface Attempt {
  signature: string;
  generation: number;
  promise: Promise<Connection>;
  abort: AbortController;
  /** Callers still waiting for `promise`. */
  waiters: number;
}

/** What a connection's trace held when an operation started: only what was appended after belongs to that operation. */
interface Mark {
  calls: number;
  blocked: number;
  failures: number;
}

/** The instance of a server stored before instances existed: one stable value, never a minted (random) one. */
const LEGACY_INSTANCE = "legacy";
const signatureOf = (c: McpServerConfig): string => JSON.stringify([c.url, c.auth, c.instance ?? LEGACY_INSTANCE]);
/** The credential identity a binding fingerprint covers: none stored, a record written before identities existed, or the minted id. Never a secret. */
const credentialIdentityOf = (c: McpCredentials | undefined): string | null => (c === undefined ? null : typeof c.identity === "string" ? c.identity : LEGACY_INSTANCE);

const markOf = (c: Connection): Mark => ({ calls: c.trace.toolCalls.length, blocked: c.trace.blocked.length, failures: c.provider?.failures.length ?? 0 });

/** The same error with `delivery: "maybe"`. */
const asMaybe = (e: McpError): McpError =>
  new McpError({ kind: e.kind, server: e.server, message: e.message, ...(e.code === undefined ? {} : { code: e.code }), ...(e.status === undefined ? {} : { status: e.status }), delivery: "maybe", ...(e.hint === undefined ? {} : { hint: e.hint }), ...(e.cause === undefined ? {} : { cause: e.cause }), ...(e.refusedOrigin === undefined ? {} : { refusedOrigin: e.refusedOrigin }) });

const textOf = (content: unknown, structured: unknown): string => {
  const parts: string[] = [];
  if (Array.isArray(content)) {
    for (const block of content as Array<{ type?: string; text?: string; mimeType?: string; uri?: string }>) {
      if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
      else if (block?.type === "resource_link") parts.push(`[resource link: ${String(block.uri ?? "")}]`);
      else parts.push(`[${String(block?.type ?? "unknown")} content${block?.mimeType ? ` (${block.mimeType})` : ""} not shown]`);
    }
  }
  if (parts.length === 0 && structured !== undefined && structured !== null) parts.push(JSON.stringify(structured));
  const text = parts.join("\n");
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n[result cut at ${MAX_RESULT_CHARS} characters]` : text;
};

export function createMcpClient(options: McpClientOptions): McpConnector {
  const { servers, credentials, webAuth, logger } = options;
  const timeout = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const ownKey = crypto.getRandomValues(new Uint8Array(32));
  const fingerprintKey: FingerprintKey = options.fingerprintKey ?? (async () => ownKey);
  const base: () => FetchFn = () => options.fetch ?? globalThis.fetch.bind(globalThis);
  const connections = new Map<string, Connection>();
  const pending = new Map<string, Attempt>();
  /** Aborts the interactive connection `authorize` is making, by server. */
  const authorizing = new Map<string, AbortController>();
  /**
   * One counter per server, raised whenever what a connection was built for is over: `close`, or a configuration that no longer
   * matches. A connection, a pending attempt or a credential read made under an older value is stale and never used again.
   */
  const generations = new Map<string, number>();
  const generationOf = (server: string): number => generations.get(server) ?? 0;

  /** Ends the current generation of `server`: abandons the connection attempt and the sign-in under way; returns the cached connection to close. */
  const supersede = (server: string): Connection | undefined => {
    generations.set(server, generationOf(server) + 1);
    pending.get(server)?.abort.abort();
    pending.delete(server);
    authorizing.get(server)?.abort();
    authorizing.delete(server);
    const cached = connections.get(server);
    connections.delete(server);
    return cached;
  };

  const superseded = (server: string): McpError => new McpError({ kind: "connect_failed", server, code: "superseded", delivery: "no", message: `the configuration of server "${server}" changed while it was connecting; try again` });

  /**
   * Tells the server the session is over (it may refuse: 405) and drops the client. Best effort and BOUNDED: the DELETE gets the
   * shorter of the request timeout and `SESSION_END_TIMEOUT_MS`; a server that never answers it cannot hold the caller (and with
   * it a per-server queue) longer, and `client.close()` then aborts the transport, which cancels the request still open.
   *
   * The DELETE goes through the bound fetch like every request: to the connection's own origin only, carrying whatever the
   * credential store holds for the server when it is sent. A Disconnect or a changed origin has deleted that by then, so
   * the DELETE goes to the OLD origin WITHOUT credentials (the session just ends server-side by expiry if it demands them);
   * an ordinary `close` before a same-origin edit sends the old credentials. Credentials of a newer configuration are never
   * read: a closing connection is current only while the stored configuration is the one it was built for.
   */
  const end = async (c: Connection): Promise<void> => {
    c.closing = true;
    const bound = Math.min(timeout, SESSION_END_TIMEOUT_MS);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        c.transport.terminateSession().catch(() => undefined), // a server may refuse (405) or already be gone
        new Promise<void>((resolve) => (timer = setTimeout(resolve, bound))),
      ]);
    } finally {
      clearTimeout(timer);
    }
    await c.client.close().catch(() => undefined);
  };

  const configOf = async (server: string): Promise<McpServerConfig> => {
    const config = await servers.get(server);
    if (!config) throw new McpError({ kind: "connect_failed", server, code: "unknown_server", delivery: "no", message: `no MCP server is configured with the id "${server}"` });
    const problem = endpointUrlProblem(config.url);
    if (problem !== undefined) throw new McpError({ kind: "connect_failed", server, code: "bad_url", delivery: "no", message: `server "${server}": ${problem}` });
    return config;
  };

  /**
   * Every secret the server's credentials hold, to cut out of any text that leaves this module. What the user entered (header values, a
   * bearer token) counts whatever its length. Of the OAuth state only the values of credential fields (`OAUTH_SECRET_KEY`: the tokens, the
   * client secret, the PKCE verifier) of at least 4 characters do; a descriptor beside them (`token_type`, `code_challenge_method`, the
   * discovered `token_endpoint`) is not a secret and stays readable.
   */
  const secretsOf = async (server: string): Promise<string[]> => {
    const c = await credentials.get(server);
    if (!c) return [];
    const out: string[] = [...Object.values(c.headers ?? {})];
    if (c.bearer) out.push(c.bearer);
    const walk = (candidate: unknown, key: string): void => {
      if (typeof candidate === "string") {
        if (OAUTH_SECRET_KEY.test(key) && candidate.length >= 4) out.push(candidate);
      } else if (candidate && typeof candidate === "object") for (const [k, x] of Object.entries(candidate)) walk(x, k);
    };
    walk(c.oauth, "");
    return out;
  };

  const scrub = cutSecrets;

  /**
   * Maps whatever the SDK, the fetch wrapper or the provider threw onto the three kinds. `phase` tells what was being done, and
   * `mark` where the connection's trace stood when THIS operation started: evidence from before it (a redirect refused on the
   * response stream, a sign-in that failed for an earlier call) belongs to that earlier operation and is ignored.
   *
   * Delivery: an operation that handed a `tools/call` to the network has `maybe` for every failure except one the server
   * answered at the HTTP level on those very requests (the status of each of ITS OWN `tools/call` POSTs is in the trace, told
   * apart by the operation id the request was tagged with, so a concurrent call neither hides nor causes it): 401 or 403 for a
   * rejected credential, 404 for a dropped session. The same status met anywhere else (the response stream, a redirect on
   * another request) says nothing about whether the call was processed.
   */
  const mapError = async (server: string, error: unknown, ctx: { phase: "connect" | "list" | "call"; connection: Connection; mark: Mark; aborted?: boolean; tool?: string; operation?: string }): Promise<McpError> => {
    const { connection } = ctx;
    // The stored secrets and those of an authorization in flight (its code and verifier are held by the provider alone).
    const secrets = [...(await secretsOf(server)), ...(connection.provider?.inFlightSecrets() ?? [])];
    const safe = (text: string): string => scrub(text, secrets).slice(0, MAX_ERROR_CHARS);
    // The cause is kept for debugging, but as a scrubbed copy: the SDK's own errors quote response bodies.
    const cause = error instanceof Error ? Object.assign(new Error(safe(error.message)), { name: error.name }) : undefined;
    // Only this operation's own `tools/call` POSTs count: another call of the connection is answered or fails on its own. A
    // request that carries no operation id cannot be told apart, so it counts for everyone (the safe side: `maybe`).
    const dispatched = ctx.phase === "call" ? connection.trace.toolCalls.slice(ctx.mark.calls).filter((c) => c.operation === undefined || c.operation === ctx.operation) : [];
    const delivery: McpDelivery = dispatched.length > 0 ? "maybe" : "no";
    /** True when nothing was dispatched, or every dispatched request was answered with one of `statuses`. */
    const refusedBy = (...statuses: number[]): boolean => dispatched.every((c) => c.status !== undefined && statuses.includes(c.status));
    // The first McpError raised inside this operation's flow (a refused redirect, a state mismatch) beats the SDK's wrapping of it. A missing host permission
    // beats them all: it is the cause (a refresh refused for the authorization server's origin makes the SDK fall back to the consent leg, which fails too).
    const blocked = connection.trace.blocked.slice(ctx.mark.blocked);
    const known = blocked.find((e) => e.code === "permission_denied") ?? connection.provider?.failures.slice(ctx.mark.failures)[0] ?? blocked.at(-1) ?? findMcpError(error);
    if (known) return known.delivery === "no" && !refusedBy(401, 403) ? asMaybe(known) : known;
    const message = error instanceof Error ? error.message : String(error);
    const status = error instanceof SdkHttpError ? error.status : undefined;
    if (ctx.aborted) return new McpError({ kind: "connect_failed", server, code: "aborted", delivery, message: "the request was cancelled", cause });
    if (error instanceof UnauthorizedError || status === 401 || status === 403) {
      return new McpError({ kind: "unauthorized", server, delivery: refusedBy(401, 403) ? "no" : "maybe", ...(status === undefined ? {} : { status }), code: status === 403 ? "forbidden" : "unauthorized", message: safe(status === 403 ? `server "${server}" refused access (HTTP 403)` : `server "${server}" did not accept the credentials (HTTP 401): sign in or check the key`), hint: "check the server's authentication in settings" });
    }
    if (status === 404 && ctx.phase !== "connect") {
      // The server dropped the session (spec: 404 = session terminated): a call it answered 404 was not processed. Start over next time.
      if (connections.get(server) === connection) {
        connections.delete(server);
        void end(connection);
      }
      return new McpError({ kind: "connect_failed", server, code: "session_expired", status, delivery: refusedBy(404) ? "no" : "maybe", message: `server "${server}" ended the session; the next call starts a new one`, cause });
    }
    if (error instanceof ProtocolError) return new McpError({ kind: ctx.phase === "call" ? "tool_error" : "connect_failed", server, code: `jsonrpc_${String(error.code)}`, delivery: ctx.phase === "call" ? "maybe" : delivery, message: safe(`server "${server}": ${error.message}`), cause });
    if (status !== undefined) {
      return new McpError({ kind: ctx.phase === "call" ? "tool_error" : "connect_failed", server, code: `http_${status}`, status, delivery: ctx.phase === "call" ? "maybe" : delivery, message: safe(`server "${server}" answered HTTP ${status}${error instanceof Error ? `: ${message}` : ""}`), cause });
    }
    if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) return new McpError({ kind: "connect_failed", server, code: "timeout", delivery, message: safe(`server "${server}" did not answer in time`), cause });
    return new McpError({ kind: "connect_failed", server, code: "network", delivery, message: safe(`could not reach server "${server}": ${message}`), cause });
  };

  /**
   * Builds a connection for `config` under `generation`. What it may send is bound to that pair: every request first checks that
   * the server's generation and configuration are still the ones it was built for, before and after it reads the credentials,
   * and is refused otherwise. A connection made for an old endpoint can therefore never pick up what was stored for a new one,
   * whatever it still has in flight.
   */
  const buildConnection = async (config: McpServerConfig, interactive: boolean, generation: number, signal?: AbortSignal): Promise<Connection> => {
    const server = config.id;
    const signature = signatureOf(config);
    const trace = createTrace();
    // Two questions, answered differently for a connection that is being closed (`closing`), which is always also superseded:
    //  - may it READ the credential record? Yes, while the configuration is still the one it was built for: its one bounded
    //    request, the session DELETE, carries what the store holds;
    //  - may it WRITE, or send anything but that DELETE? No. A refresh that was under way when the Disconnect came must not store
    //    the tokens it obtained, and the request that failed with a 401 must not be sent again.
    const moved = (): boolean => generationOf(server) !== generation;
    const sameConfig = async (): Promise<boolean> => {
      const now = await servers.get(server);
      return now !== undefined && signatureOf(now) === signature;
    };
    const writable = async (): Promise<boolean> => !connection.closing && !moved() && (await sameConfig()) && !connection.closing && !moved();
    const readable = async (): Promise<boolean> => (connection.closing || !moved()) && (await sameConfig()) && (connection.closing || !moved());
    const assertCurrent = async (): Promise<void> => {
      if (!(await writable())) throw superseded(server);
    };
    const assertReadable = async (): Promise<void> => {
      if (!(await readable())) throw superseded(server);
    };
    const cred = async (request: { method: string }) => {
      // Closing: the DELETE only. Anything else (a retried tools/call, a refresh) is refused before it reads a secret.
      if (connection.closing ? request.method !== "DELETE" : moved()) throw superseded(server);
      const c = await credentials.get(server);
      // After the read: a read that saw credentials stored for a newer configuration is caught here (the configuration is saved first).
      await assertReadable();
      const headers = config.auth.kind === "header" ? Object.fromEntries(config.auth.headerNames.flatMap((n) => (c?.headers?.[n] === undefined ? [] : [[n, c.headers[n]!]]))) : {};
      const bearer = config.auth.kind === "bearer" ? c?.bearer : undefined;
      const accessToken = (c?.oauth?.tokens as { access_token?: string } | undefined)?.access_token;
      return { headers, ...(bearer === undefined ? {} : { bearer }), secrets: [...Object.values(headers), ...(bearer ? [bearer] : []), ...(accessToken ? [accessToken] : [])] };
    };
    const fetch = createBoundFetch({ server, serverUrl: config.url, fetch: base, credentials: cred, trace, origins: options.origins, ...(logger ? { logger } : {}) });
    let provider: TbasOAuthProvider | undefined;
    if (config.auth.kind === "oauth") provider = new TbasOAuthProvider({ config, credentials, webAuth, redirectUrl: await webAuth.redirectUrl(), interactive, assertCurrent, assertReadable, ...(signal ? { signal } : {}) });
    const client = new Client(CLIENT_INFO, { listMaxPages: 50 });
    const transport = new StreamableHTTPClientTransport(new URL(config.url), { fetch: fetch as never, ...(provider ? { authProvider: provider } : {}) });
    const connection: Connection = { signature, generation, server, client, transport, trace, ...(provider ? { provider } : {}), info: { name: "", version: "", protocolVersion: "", capabilities: [] }, closing: false };
    return connection;
  };

  const infoOf = (client: Client): McpServerInfo => {
    const v = client.getServerVersion();
    return { name: v?.name ?? "", version: v?.version ?? "", protocolVersion: client.getNegotiatedProtocolVersion() ?? "", capabilities: Object.keys(client.getServerCapabilities() ?? {}) };
  };

  const cancelled = (server: string): McpError => new McpError({ kind: "connect_failed", server, code: "aborted", delivery: "no", message: "the request was cancelled" });

  /**
   * Waits for `attempt` on behalf of ONE caller. Its `signal` ends only this caller's wait: the attempt goes on for the others,
   * and is aborted (and forgotten) only when the last waiter has left, or by `close` / supersession.
   */
  const join = (server: string, attempt: Attempt, signal: AbortSignal | undefined): Promise<Connection> => {
    if (signal?.aborted) return Promise.reject(cancelled(server));
    attempt.waiters++;
    return new Promise<Connection>((resolve, reject) => {
      let settled = false;
      const leave = (): boolean => {
        if (settled) return false;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        attempt.waiters--;
        return true;
      };
      const onAbort = (): void => {
        if (!leave()) return;
        if (attempt.waiters === 0) {
          if (pending.get(server) === attempt) pending.delete(server); // nobody needs it: the next caller starts afresh
          attempt.abort.abort();
        }
        reject(cancelled(server));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      attempt.promise.then(
        (connection) => void (leave() && resolve(connection)),
        (error: unknown) => void (leave() && reject(error)),
      );
    });
  };

  /**
   * The connection for `server` as its configuration is NOW. A cached or pending connection is reused only when it was made for
   * this very configuration and generation; one made for anything else is abandoned (aborted, closed) and a new one is made.
   * With `expected` (what a user approved a call for) a configuration or generation other than that is refused `server_changed`
   * before anything is reused, abandoned or sent.
   */
  const open = async (server: string, signal?: AbortSignal, expected?: McpServerBinding): Promise<Connection> => {
    const config = await configOf(server);
    const sig = signatureOf(config);
    if (expected && (expected.signature !== sig || expected.generation !== generationOf(server))) {
      throw new McpError({ kind: "connect_failed", server, code: "server_changed", delivery: "no", message: `server "${server}" was changed after the call was approved; nothing was sent` });
    }
    if (signal?.aborted) throw cancelled(server);
    const existing = connections.get(server);
    if (existing) {
      if (existing.signature === sig && existing.generation === generationOf(server)) return existing;
      void end(supersede(server)!);
    }
    const inFlight = pending.get(server);
    if (inFlight) {
      if (inFlight.signature === sig && inFlight.generation === generationOf(server)) return join(server, inFlight, signal);
      supersede(server);
    }
    const generation = generationOf(server);
    const abort = new AbortController();
    const promise = (async () => {
      const connection = await buildConnection(config, false, generation);
      const mark = markOf(connection);
      try {
        await connection.client.connect(connection.transport, { signal: abort.signal, timeout });
      } catch (error) {
        await connection.client.close().catch(() => undefined);
        if (generationOf(server) !== generation) throw superseded(server);
        throw await mapError(server, error, { phase: "connect", connection, mark, aborted: abort.signal.aborted });
      }
      if (generationOf(server) !== generation) {
        await connection.client.close().catch(() => undefined);
        throw superseded(server);
      }
      connection.info = infoOf(connection.client);
      connections.set(server, connection);
      logger?.info("mcp connected", { server, protocolVersion: connection.info.protocolVersion, tools: connection.info.capabilities.includes("tools") });
      return connection;
    })();
    const attempt: Attempt = { signature: sig, generation, promise, abort, waiters: 0 };
    pending.set(server, attempt);
    const forget = (): void => {
      if (pending.get(server) === attempt) pending.delete(server);
    };
    promise.then(forget, forget);
    return join(server, attempt, signal);
  };

  const toInfo = (server: string, tool: { name: string; description?: string; inputSchema: unknown }): McpToolInfo => ({
    server,
    name: tool.name,
    ...(typeof tool.description === "string" ? { description: tool.description } : {}),
    inputSchema: tool.inputSchema as JsonSchema,
  });

  return {
    async connect(server, o) {
      return (await open(server, o?.signal)).info;
    },

    async listTools(server, o) {
      const connection = await open(server, o?.signal);
      const mark = markOf(connection);
      try {
        // Always from the server: the client answers a list from its cache while the server's `ttlMs` says it is fresh, and an
        // explicit discovery (the settings "discover", a re-discovery) must see what the server offers now.
        const { tools } = await connection.client.listTools(undefined, { ...(o?.signal ? { signal: o.signal } : {}), timeout, cacheMode: "refresh" });
        return tools.map((t) => toInfo(server, t));
      } catch (error) {
        throw await mapError(server, error, { phase: "list", connection, mark, aborted: o?.signal?.aborted === true });
      }
    },

    async bind(server) {
      const config = await configOf(server);
      const signature = signatureOf(config);
      // Persistent identity: the server's instance (in `signature`) and the credentials the user gave it; nothing in memory, no secret.
      const signed = JSON.stringify([signature, credentialIdentityOf(await credentials.get(server))]);
      return { generation: generationOf(server), signature, origin: new URL(config.url).origin, address: describeAddress(config.url), auth: describeAuth(config.auth), fingerprint: await keyedFingerprint(signed, await fingerprintKey()) } satisfies McpServerBinding;
    },

    async callTool({ server, tool, args, signal, expected }) {
      // Failures before the request is built provably sent nothing.
      const connection = await open(server, signal, expected);
      const mark = markOf(connection);
      // The request carries this id as a header the fetch wrapper strips before sending: it tells this call's POSTs from any other's.
      const operation = crypto.randomUUID();
      let result;
      try {
        result = await connection.client.callTool({ name: tool, arguments: args }, { ...(signal ? { signal } : {}), timeout, headers: { [OPERATION_HEADER]: operation } });
      } catch (error) {
        // `maybe` as soon as a tools/call request of THIS call was handed to the network.
        throw await mapError(server, error, { phase: "call", connection, mark, aborted: signal?.aborted === true, tool, operation });
      }
      const text = textOf(result.content, (result as { structuredContent?: unknown }).structuredContent);
      if (result.isError === true) {
        const secrets = await secretsOf(server);
        throw new McpError({ kind: "tool_error", server, code: "tool_reported_error", delivery: "maybe", message: scrub(`tool "${tool}" failed: ${text}`, secrets).slice(0, MAX_ERROR_CHARS) });
      }
      return { text } satisfies McpToolResult;
    },

    async authorize(server, o) {
      const config = await configOf(server);
      if (config.auth.kind !== "oauth") throw new McpError({ kind: "unauthorized", server, code: "not_oauth", delivery: "no", message: `server "${server}" is not configured for OAuth` });
      await this.close(server);
      const generation = generationOf(server);
      // Every sign-in is another credential identity, also one that finds the tokens still working (it stores none): an approval of the credentials
      // before it ends here. Under this generation only; a record that does not exist is not created.
      await credentials.update(server, (c) => (c === undefined || generationOf(server) !== generation ? undefined : { ...c, identity: crypto.randomUUID() }));
      const abort = new AbortController();
      authorizing.set(server, abort);
      const linked = o?.signal ? AbortSignal.any([o.signal, abort.signal]) : abort.signal;
      try {
        const connection = await buildConnection(config, true, generation, linked);
        const provider = connection.provider!;
        const mark = markOf(connection);
        const gone = async (): Promise<never> => {
          await connection.client.close().catch(() => undefined);
          throw superseded(server);
        };
        try {
          // Connects at once when tokens are already valid or refreshable: nothing to ask.
          await connection.client.connect(connection.transport, { signal: linked, timeout });
        } catch (error) {
          if (generationOf(server) !== generation) return await gone();
          const failure = provider.failures[0];
          if (failure) throw failure;
          const callback = provider.takeCallback();
          if (!(error instanceof UnauthorizedError) || !callback) throw await mapError(server, error, { phase: "connect", connection, mark, aborted: linked.aborted });
          try {
            await connection.transport.finishAuth(callback);
          } catch (failed) {
            await connection.client.close().catch(() => undefined);
            if (generationOf(server) !== generation) throw superseded(server);
            throw await mapError(server, failed, { phase: "connect", connection, mark, aborted: linked.aborted });
          }
        }
        if (generationOf(server) !== generation) await gone();
        // The interactive connection is never kept, whichever way the tokens came: it would open the browser on any later 401.
        // The call below makes the background one.
        await end(connection);
      } finally {
        if (authorizing.get(server) === abort) authorizing.delete(server);
      }
      // Tokens are stored: connect for real, without the browser (this also proves the server accepts them).
      await open(server, o?.signal);
    },

    async close(server) {
      const cached = supersede(server);
      if (cached) await end(cached);
    },
  };
}

function findMcpError(error: unknown): McpError | undefined {
  for (let e: unknown = error, depth = 0; e instanceof Error && depth < 6; e = (e as { cause?: unknown }).cause, depth++) if (e instanceof McpError) return e;
  return undefined;
}
