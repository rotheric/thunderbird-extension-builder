// The only module under src/ that may import `@modelcontextprotocol/client` (enforced by
// tests/adapters/pi/imports.test.ts, and in the bundle by check:bundle's ZOD_JITLESS_ORDER rule).
//
// ES modules evaluate their dependencies in source order, so importing the zod guard first makes
// `z.config({ jitless: true })` run before the MCP client creates a Zod schema. Importing this
// file is therefore the only way to reach the client, and the ordering cannot be forgotten by a
// caller. The first statement below must stay the guard import.
import "./zod-jitless";

export { Client, ProtocolError, SdkError, SdkErrorCode, SdkHttpError, StreamableHTTPClientTransport, UnauthorizedError, extractWWWAuthenticateParams } from "@modelcontextprotocol/client";
export type { OAuthClientProvider, StoredOAuthClientInformation, StoredOAuthTokens, FetchLike } from "@modelcontextprotocol/client";
