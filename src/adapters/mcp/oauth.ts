// OAuth for one MCP server, on the SDK's `OAuthClientProvider` hooks (the SDK's `auth()` does the protocol: protected-resource
// metadata from the 401 (RFC 9728), authorization-server metadata (RFC 8414), dynamic client registration (RFC 7591) unless
// a client id is configured, authorization code + PKCE S256, the `resource` parameter (RFC 8707), the code exchange with the
// verifier and refresh). This class supplies what the SDK leaves to the host:
//  - the browser leg (`WebAuthFlow`, i.e. identity.launchWebAuthFlow), only when the call is interactive;
//  - the `state` check (the SDK does not validate it): a callback whose state differs is refused and its code never used;
//  - persistence: client information and tokens go to the credential store, each stamped with the authorization server's
//    `issuer`, read back only for the same issuer;
//  - no token or secret in a message: errors it raises carry none.
import manifest from "../../../manifest.json";
import { McpError, untilAborted, type McpCredentialStore, type McpServerConfig, type WebAuthFlow } from "../../domain";
import type { JsonValue } from "../../domain";
import type { OAuthClientProvider, StoredOAuthClientInformation, StoredOAuthTokens } from "./client";

interface OAuthState {
  clientInformation?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  discovery?: unknown;
}

const randomHex = (bytes: number): string => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

interface TbasOAuthOptions {
  config: McpServerConfig;
  credentials: McpCredentialStore;
  webAuth: WebAuthFlow;
  /** Resolved before the provider is built: the SDK reads `redirectUrl` synchronously. */
  redirectUrl: string;
  /** Whether the browser consent leg may open. Background use never does: it fails `unauthorized` instead. */
  interactive: boolean;
  clientName?: string;
  /**
   * Called before the provider WRITES the credential record (and again inside the store's lock, right before the write): it
   * throws when the connection this provider belongs to is no longer the current one for its server, which includes being
   * closed. A closing or superseded connection therefore never stores a token, client information or discovery state, so a
   * refresh that finishes after a Disconnect cannot bring back what the Disconnect deleted.
   */
  assertCurrent?: () => Promise<void>;
  /**
   * Called before the provider READS the credential record. Defaults to `assertCurrent`. It differs only for a connection that
   * is being closed: that one may still read (its bounded session DELETE needs the old credentials) but never write.
   */
  assertReadable?: () => Promise<void>;
  /**
   * Fires when the interactive sign-in is abandoned (the clear-all, a timeout, the user's cancel from the page): the consent leg stops being waited
   * for and fails `authorization_cancelled`; an answer that arrives later is discarded and no code is used.
   */
  signal?: AbortSignal;
}

export class TbasOAuthProvider implements OAuthClientProvider {
  readonly #o: TbasOAuthOptions;
  #verifier: string | undefined;
  #state: string | undefined;
  /** The callback of the consent leg, for `finishAuth`. */
  #callback: URLSearchParams | undefined;
  /** The authorization code of the last consent leg: kept after `takeCallback` so an exchange error that echoes it can be scrubbed. */
  #code: string | undefined;
  /**
   * Errors raised inside the SDK's flow (it may wrap them), in order. An operation reads those appended since it started: the
   * first of them is what it reports.
   */
  readonly failures: McpError[] = [];

  get failure(): McpError | undefined {
    return this.failures[0];
  }

  constructor(options: TbasOAuthOptions) {
    this.#o = options;
  }

  get redirectUrl(): string {
    return this.#o.redirectUrl;
  }

  get clientMetadata() {
    return {
      client_name: this.#o.clientName ?? manifest.name,
      redirect_uris: [this.#o.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(this.#o.config.auth.kind === "oauth" && this.#o.config.auth.scope ? { scope: this.#o.config.auth.scope } : {}),
    };
  }

  /** The callback parameters of the last consent leg (state already checked); consumed once. */
  takeCallback(): URLSearchParams | undefined {
    const c = this.#callback;
    this.#callback = undefined;
    return c;
  }

  /**
   * The secrets of the authorization in flight, which live only here (never in the credential store): the PKCE verifier and the authorization code.
   * Every error text of this provider's connection is scrubbed of them (a token endpoint's error body may echo what it received).
   */
  inFlightSecrets(): string[] {
    return [this.#verifier, this.#code].filter((s): s is string => s !== undefined && s.length >= 4);
  }

  state(): string {
    this.#state = randomHex(16);
    return this.#state;
  }

  /**
   * An interactive sign-in that was abandoned (the timeout, the user's cancel, the clear-all) stores nothing: the token exchange the SDK was in the middle of
   * ends here, before and again inside the credential lock, right before the write. (Only an INTERACTIVE provider: a background refresh must keep what the
   * authorization server just issued, because a rotated refresh token that is not stored is lost.)
   */
  #assertNotAbandoned(): void {
    if (this.#o.interactive && this.#o.signal?.aborted) throw new McpError({ kind: "unauthorized", server: this.#o.config.id, code: "authorization_cancelled", delivery: "no", message: `the sign-in for "${this.#o.config.id}" was abandoned; nothing was stored`, cause: this.#o.signal.reason });
  }

  async #load(): Promise<OAuthState> {
    await (this.#o.assertReadable ?? this.#o.assertCurrent)?.();
    return ((await this.#o.credentials.get(this.#o.config.id))?.oauth ?? {}) as unknown as OAuthState;
  }

  /**
   * Read-modify-write inside the credential store's per-server lock, the one `McpService`'s deletion goes through too: the SDK
   * saves discovery, client information and tokens without waiting for each other, and a Disconnect that began meanwhile runs
   * before or after this write, never between its read and its write. Currency is checked a second time here, after the read
   * and right before the write: a provider whose connection was closed or whose configuration changed while the read was
   * pending drops its write, so a stale one cannot bring back what a newer generation deleted or replaced.
   */
  #save(update: (s: OAuthState) => OAuthState, mint = false): Promise<void> {
    this.#assertNotAbandoned();
    return this.#o.credentials.update(this.#o.config.id, async (all) => {
      await this.#o.assertCurrent?.();
      this.#assertNotAbandoned();
      const next = update((all?.oauth ?? {}) as unknown as OAuthState);
      return { ...(all ?? {}), oauth: next as unknown as Record<string, JsonValue>, ...(mint ? { identity: crypto.randomUUID() } : {}) };
    });
  }

  async clientInformation(ctx?: { issuer: string }): Promise<StoredOAuthClientInformation | undefined> {
    const auth = this.#o.config.auth;
    if (auth.kind === "oauth" && auth.clientId) return { client_id: auth.clientId };
    const stored = (await this.#load()).clientInformation;
    if (!stored) return undefined;
    // Bound to the authorization server that issued it.
    return ctx && stored.issuer !== undefined && stored.issuer !== ctx.issuer ? undefined : stored;
  }

  async saveClientInformation(info: StoredOAuthClientInformation, ctx?: { issuer: string }): Promise<void> {
    const stamped = { ...info, ...(info.issuer === undefined && ctx ? { issuer: ctx.issuer } : {}) };
    await this.#save((s) => ({ ...s, clientInformation: stamped }));
  }

  async tokens(ctx?: { issuer: string }): Promise<StoredOAuthTokens | undefined> {
    const stored = (await this.#load()).tokens;
    if (!stored) return undefined;
    return ctx && stored.issuer !== undefined && stored.issuer !== ctx.issuer ? undefined : stored;
  }

  async saveTokens(tokens: StoredOAuthTokens, ctx?: { issuer: string }): Promise<void> {
    // Every stored token carries the issuer of the server that minted it (AC-MCP-5).
    const stamped = { ...tokens, ...(tokens.issuer === undefined && ctx ? { issuer: ctx.issuer } : {}) };
    // Tokens of a consent leg (possibly another account) get a new credential identity in the same write; a background refresh keeps the identity.
    await this.#save((s) => ({ ...s, tokens: stamped }), this.#o.interactive);
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    // Memory only, but a connection that is closed or superseded starts no new authorization: it keeps nothing to finish one with.
    await this.#o.assertCurrent?.();
    this.#verifier = codeVerifier;
  }

  codeVerifier(): string {
    if (this.#verifier === undefined) throw new McpError({ kind: "unauthorized", server: this.#o.config.id, code: "no_verifier", delivery: "no", message: "no PKCE verifier for this authorization: start the authorization again" });
    return this.#verifier;
  }

  async saveDiscoveryState(state: unknown): Promise<void> {
    await this.#save((s) => ({ ...s, discovery: JSON.parse(JSON.stringify(state)) as unknown }));
  }

  async discoveryState(): Promise<never | undefined> {
    return (await this.#load()).discovery as never;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    if (scope === "verifier") {
      this.#verifier = undefined;
      return;
    }
    await this.#save((s) => {
      if (scope === "all") return {};
      const { clientInformation, tokens, discovery, ...rest } = s;
      return { ...rest, ...(scope === "client" ? {} : { clientInformation }), ...(scope === "tokens" ? {} : { tokens }), ...(scope === "discovery" ? {} : { discovery }) };
    });
  }

  /**
   * The SDK calls this when the user has to approve. Background use refuses; interactive use opens the browser leg, checks the
   * callback's `state` and leaves the callback for `finishAuth`. The SDK then ends the request with `UnauthorizedError`.
   */
  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    const server = this.#o.config.id;
    const fail = (error: McpError): never => {
      this.failures.push(error);
      throw error;
    };
    if (!this.#o.interactive) fail(new McpError({ kind: "unauthorized", server, code: "authorization_required", delivery: "no", message: `server "${server}" needs you to sign in: authorize it in the extension's settings`, hint: "authorize the server in settings" }));
    const expected = this.#state;
    let finalUrl: string;
    try {
      finalUrl = await untilAborted(this.#o.webAuth.launch(authorizationUrl.href, { interactive: true, ...(this.#o.signal ? { signal: this.#o.signal } : {}) }), this.#o.signal);
    } catch (error) {
      return fail(new McpError({ kind: "unauthorized", server, code: "authorization_cancelled", delivery: "no", message: `the sign-in for "${server}" did not complete (it was cancelled or the browser refused it)`, cause: error }));
    }
    let params: URLSearchParams;
    try {
      params = new URL(finalUrl).searchParams;
    } catch {
      return fail(new McpError({ kind: "unauthorized", server, code: "bad_callback", delivery: "no", message: "the sign-in returned an address that is not a URL" }));
    }
    // `state` first, before anything else in the callback is trusted (mix-up and injection defense, OAuth 2.1 §7.12).
    if (expected === undefined || params.get("state") !== expected) fail(new McpError({ kind: "unauthorized", server, code: "state_mismatch", delivery: "no", message: "the sign-in answer did not match the request that started it (state mismatch); it was discarded and no code was used" }));
    const oauthError = params.get("error");
    if (oauthError) fail(new McpError({ kind: "unauthorized", server, code: "authorization_denied", delivery: "no", message: `the authorization server refused the sign-in (${oauthError.slice(0, 64)})` }));
    if (!params.get("code")) fail(new McpError({ kind: "unauthorized", server, code: "no_code", delivery: "no", message: "the sign-in answered without an authorization code" }));
    this.#callback = params;
    this.#code = params.get("code") ?? undefined;
  }
}
