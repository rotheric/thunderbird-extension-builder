// A user-entered MCP credential (a bearer token, a header value) is cut out of every error message whatever its length: the settings
// accept a credential of any length, so a short one is still a credential (the model errors follow the same rule, `cutSecrets`).
import { afterEach, describe, expect, it } from "vitest";
import { McpError } from "../../../src/domain";
import { startMockMcp, type MockMcp } from "../../mock-mcp-server";
import { addServer, harness } from "./harness";

const open: MockMcp[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((m) => m.close()));
});

describe("MCP error messages never carry a short user-entered credential", () => {
  it.each([["bearer", "Q7z"], ["header", "k9"]] as const)("a %s credential of %s characters is redacted from a tool's error text", async (kind, secret) => {
    const m = await startMockMcp({
      tools: [{ name: "echo", call: () => ({ text: `rejected credential ${secret} for (${secret})`, isError: true }) }],
      ...(kind === "bearer" ? { bearer: { accept: (t: string) => t === secret } } : {}),
    });
    open.push(m);
    const h = harness();
    if (kind === "bearer") await addServer(h, "s", m, { kind: "bearer" }, { bearer: secret });
    else await addServer(h, "s", m, { kind: "header", headerNames: ["X-Key"] }, { headers: { "X-Key": secret } });
    const error = await h.connector.callTool({ server: "s", tool: "echo", args: {} }).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).message).toContain("[redacted]");
    expect((error as McpError).message.replaceAll("[redacted]", "")).not.toContain(secret);
  });
});

// The stored OAuth state is walked for its credentials (tokens, the client secret, the PKCE verifier), not for every value under a
// token-, secret- or code-like key: a descriptor there (`token_type` "Bearer", `code_challenge_method` "S256", the discovered
// `token_endpoint` URL, `token_endpoint_auth_method`) is not a secret, and cutting it would blank common words and the server's own
// URL out of every error message.
describe("MCP error messages keep OAuth descriptors and cut OAuth credentials", () => {
  it("credentials are redacted; token_type, code_challenge_method, expires_in, token_endpoint and its auth method are kept", async () => {
    const oauth = {
      tokens: { access_token: "AT-sentinel-1", refresh_token: "RT-sentinel-2", id_token: "IDT-sentinel-3", token_type: "Bearer", expires_in: "3600", scope: "read" },
      clientInformation: { client_id: "client-public", client_secret: "CS-sentinel-4", token_endpoint_auth_method: "client_secret_post" },
      codeVerifier: "CV-sentinel-5",
      discovery: { authorizationServerMetadata: { token_endpoint: "https://auth.example.test/token", code_challenge_method: "S256", code_challenge_methods_supported: ["S256"] } },
    };
    const kept = ["Bearer", "S256", "3600", "https://auth.example.test/token", "client_secret_post", "client-public"];
    const secret = ["AT-sentinel-1", "RT-sentinel-2", "IDT-sentinel-3", "CS-sentinel-4", "CV-sentinel-5"];
    const m = await startMockMcp({ tools: [{ name: "echo", call: () => ({ text: [...kept, ...secret].join(" | "), isError: true }) }], bearer: { accept: (t: string) => t === "user-bearer" } });
    open.push(m);
    const h = harness();
    await addServer(h, "s", m, { kind: "bearer" }, { bearer: "user-bearer", oauth } as never);
    const error = (await h.connector.callTool({ server: "s", tool: "echo", args: {} }).then(() => undefined, (e: unknown) => e)) as McpError;
    expect(error).toBeInstanceOf(McpError);
    for (const word of kept) expect(error.message, word).toContain(word);
    for (const word of secret) expect(error.message, word).not.toContain(word);
  });
});
