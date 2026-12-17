# Providers and MCP authentication

How the extension reaches model providers and MCP servers, how it authenticates, and what has been verified. What each provider
can do is in [capabilities.md](capabilities.md); what is stored and sent is in [privacy-and-safety.md](privacy-and-safety.md).

Every request goes from the background event page, never from a page, and is refused before anything is sent unless a host
permission was granted (the manifest's `optional_host_permissions` allow `https://` addresses and plain `http://` only on
`localhost`, `127.0.0.1` and `[::1]`). Which permission depends on the destination:

- A model provider's request needs the permission of exactly the origin it goes to (`src/adapters/models/permitted-fetch.ts`).
- Every request of an MCP connection needs the permission of the origin it goes to (`src/adapters/mcp/bound-fetch.ts`): the
  configured MCP server's origin for the server's own requests, and the authorization server's own origin for the OAuth requests that
  go there (metadata discovery, client registration, the code exchange and token refresh, to an authorization server the MCP server
  names in its metadata). Granting an MCP server does not let the extension contact its authorization server. Patterns carry no port,
  so an authorization server on the MCP server's own host is covered by the server's permission.
- Configured header credentials and a static bearer are attached only to the configured MCP server's origin; a request to any
  other origin has those headers, and any Authorization that carries a known token, removed. The authorization server receives
  only OAuth protocol data: the client registration, the authorization code with its PKCE verifier, the refresh token and the
  client credentials it issued itself.

Redirects are never followed, so no credential is re-sent to another origin by a redirect. The sign-in page itself opens through
`identity.launchWebAuthFlow`, a browser window rather than an extension request.

## API keys

Ollama, an OpenAI-compatible server, OpenAI and Anthropic are configured in the settings page or the onboarding wizard, the
generative and the embedding model separately. An API key is stored with its configuration in `storage.local` under the
extension's `tbas.` namespace. That is not an operating-system vault: anyone who can read the Thunderbird profile can read the key,
so use keys with the least access that works, and "Clear all local data" deletes them. A key is sent only to the configured
endpoint, in the provider's own header, and never written to the log. A local Ollama needs no key (the extension sends a
placeholder). Keys are never compiled into the XPI; `npm run check:xpi` looks for credential sentinels in the package.

## OAuth and PKCE

An MCP server can use `none`, a custom `header`, a `bearer` token, or `oauth`. With `oauth` the extension follows the MCP
authorization specification through the official MCP TypeScript client: a 401 with `WWW-Authenticate` starts discovery of the
protected-resource and authorization-server metadata, dynamic client registration when no client id is configured, an
authorization-code flow with PKCE (`S256`) and the `resource` parameter, and token refresh. The browser part runs in the background
through `identity.launchWebAuthFlow` with the redirect URL from `identity.getRedirectURL` (`src/adapters/thunderbird/web-auth-flow.ts`).
The extension checks the returned `state` itself before it uses a code, stores tokens and client information with the issuer, and
shares one refresh between concurrent requests, because a rotating server rejects a refresh token used twice. While the sign-in
window is open the background keeps itself alive (`src/adapters/thunderbird/keep-alive.ts`). The sign-in is started by a click
in the settings page. Each sign-in, like each save of a key and each Disconnect, gives the server's credentials a new identity, so
a workflow grant naming the server is switched off and must be given again.

### Authorization server on another origin

When the MCP server's sign-in, a connection test or a discovery needs an authorization server on another origin whose permission is
not granted, nothing is sent to it. The settings page then says which origin the server named and why the sign-in needs it, and shows
an "Allow <origin> and sign in" button. Its click requests exactly that origin, so Thunderbird's own permission prompt names it too,
and then runs the sign-in again. When the token endpoint or the registration endpoint is on yet another origin, the next sign-in asks
for that one the same way, one origin at a time.

Once the sign-in has stored its state, the origins that state names (the authorization server's address, its token and registration
endpoints) count as in use: the release after a save and the start-up orphan sweep keep them. Disconnect and Remove give them up
when no other stored endpoint uses them, and "Clear all local data" releases every granted endpoint origin. An origin granted by
that button is given back when the sign-in stored nothing that uses it.

When the authorization server's permission is removed, open sessions stay open: the access token they hold is sent only to the MCP
server's origin, which is still granted. The next refresh is refused before anything is sent, and the error names the authorization
server's origin.

## Verified servers

No real MCP server or real OAuth authorization server has been verified inside Thunderbird yet. The protocol logic, including
discovery, registration, PKCE, state checking, refresh and expiry, is tested against local mock servers (`tests/mock-mcp-server/`).
Whether `identity.launchWebAuthFlow` completes a real sign-in from a Manifest V3 event page on the target ESR is manual check MV-5,
and its result belongs in the table below. Until a row says otherwise, treat OAuth to a real server as possible but unverified.

| Date | Thunderbird | Server (name, URL) | Auth | Result | Notes |
|---|---|---|---|---|---|
| pending (MV-5) | 153.9.0esr | | oauth | not yet run | Start from the settings page; spend more than 60 s on the consent screen; record whether the background stayed alive. |

## Ollama

A local Ollama refuses requests from origins it does not allow, and a Thunderbird extension's origin is `moz-extension://`. Start
Ollama with the environment variable `OLLAMA_ORIGINS=moz-extension://*` (for example `OLLAMA_ORIGINS=moz-extension://* ollama serve`,
or set it in the service's environment and restart it). Without it a request fails with HTTP 403 or a failed connection, and the
extension's error says to set exactly this variable. The default address is `http://localhost:11434/v1`; the extension asks for the
host permission for it when you save or test the configuration.
