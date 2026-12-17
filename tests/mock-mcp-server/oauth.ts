// A local OAuth 2.1 authorization server for the MCP OAuth tests (AC-MCP-5), on 127.0.0.1: RFC 8414 metadata, RFC 7591
// dynamic registration, an authorize endpoint that answers like a browser's redirect would (the tests' `WebAuthFlow` double
// fetches it and returns the Location), and a token endpoint that VERIFIES: PKCE S256 against the stored challenge, the
// `resource` parameter, redirect_uri, single-use codes, refresh-token rotation. Every request it receives is recorded.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

export interface AsRequest {
  method: string;
  path: string;
  /** Query (GET) or form (POST) parameters, or the JSON body of a registration. */
  params: Record<string, string>;
  json?: Record<string, unknown>;
  /** HTTP status and OAuth error code of the answer. */
  status?: number;
  error?: string;
}

export interface MockAs {
  issuer: string;
  requests: AsRequest[];
  /** Tokens it issued that are still good. The MCP mock's `bearer.accept` reads this. */
  accepts(token: string): boolean;
  /** Makes an access token expire (the resource server then answers 401). */
  expire(token: string): void;
  issued: { access: string[]; refresh: string[] };
  /** Misbehaviour switches. */
  behave: { tamperState?: boolean; omitState?: boolean; denyAuthorize?: boolean; failRefresh?: boolean; noDcr?: boolean; omitIssuer?: boolean; /** The host the metadata names for the token and registration endpoints (another origin than the issuer; the test maps it back). */ endpointHost?: string; /** Awaited at the start of every /token request (before anything is minted): a test uses it to act while an exchange is in flight. */ beforeToken?: () => Promise<void> | void; /** The code exchange fails with an error body that echoes the code and the PKCE verifier it received. */ echoExchange?: boolean };
  close(): Promise<void>;
}

const b64url = (b: Buffer): string => b.toString("base64url");

/**
 * `issuerHost`: the host the issuer (and every endpoint in the metadata) names, while the server still listens on 127.0.0.1. A test that needs the authorization
 * server on ANOTHER host-permission origin than the MCP server (patterns carry no port) names `localhost` here and maps it back to 127.0.0.1 in its fetch.
 */
export async function startMockAs(options: { issuerHost?: string } = {}): Promise<MockAs> {
  const requests: AsRequest[] = [];
  const sockets = new Set<Socket>();
  const clients = new Map<string, { redirectUris: string[] }>();
  const codes = new Map<string, { challenge: string; clientId: string; redirectUri: string; resource: string | undefined; used: boolean }>();
  const access = new Map<string, boolean>(); // token -> still valid
  const refresh = new Map<string, { clientId: string; resource: string | undefined; used: boolean }>();
  const issued = { access: [] as string[], refresh: [] as string[] };
  const behave: MockAs["behave"] = {};
  let issuer = "";

  const entries = new WeakMap<ServerResponse, AsRequest>();
  const json = (res: ServerResponse, status: number, body: unknown): void => {
    const current = entries.get(res);
    if (current) {
      current.status = status;
      if (typeof (body as { error?: unknown }).error === "string") current.error = (body as { error: string }).error;
    }
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "/", issuer);
    const type = String(req.headers["content-type"] ?? "");
    const entry: AsRequest = { method: req.method ?? "", path: url.pathname, params: {} };
    if (req.method === "GET") entry.params = Object.fromEntries(url.searchParams);
    else if (type.includes("json")) entry.json = JSON.parse(raw || "{}") as Record<string, unknown>;
    else entry.params = Object.fromEntries(new URLSearchParams(raw));
    requests.push(entry);
    entries.set(res, entry);

    if (url.pathname === "/.well-known/oauth-authorization-server") {
      const endpoints = behave.endpointHost === undefined ? issuer : issuer.replace(/\/\/[^:/]+(?=:\d+$)|\/\/\[[^\]]+\](?=:\d+$)/, `//${behave.endpointHost}`);
      return json(res, 200, {
        issuer: behave.omitIssuer ? `${issuer}/other` : issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${endpoints}/token`,
        ...(behave.noDcr ? {} : { registration_endpoint: `${endpoints}/register` }),
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (url.pathname === "/register" && req.method === "POST") {
      const uris = (entry.json?.redirect_uris as string[] | undefined) ?? [];
      const clientId = `client-${randomBytes(6).toString("hex")}`;
      clients.set(clientId, { redirectUris: uris });
      return json(res, 201, { client_id: clientId, redirect_uris: uris, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
    }
    if (url.pathname === "/authorize") {
      const p = entry.params;
      const reg = clients.get(p.client_id ?? "") ?? (p.client_id?.startsWith("static-") ? { redirectUris: [p.redirect_uri ?? ""] } : undefined);
      // A real server must not redirect to an unregistered URI: it shows an error instead.
      if (!reg || !reg.redirectUris.includes(p.redirect_uri ?? "")) return json(res, 400, { error: "invalid_request", error_description: "unknown client or redirect_uri" });
      if (p.response_type !== "code" || p.code_challenge_method !== "S256" || !p.code_challenge) return json(res, 400, { error: "invalid_request" });
      const back = new URL(p.redirect_uri!);
      if (behave.denyAuthorize) {
        back.searchParams.set("error", "access_denied");
        if (p.state) back.searchParams.set("state", p.state);
        return void res.writeHead(302, { location: back.href }).end();
      }
      const code = randomBytes(12).toString("hex");
      codes.set(code, { challenge: p.code_challenge, clientId: p.client_id!, redirectUri: p.redirect_uri!, resource: p.resource, used: false });
      back.searchParams.set("code", code);
      if (!behave.omitState && p.state) back.searchParams.set("state", behave.tamperState ? `${p.state}-tampered` : p.state);
      return void res.writeHead(302, { location: back.href }).end();
    }
    if (url.pathname === "/token" && req.method === "POST") {
      await behave.beforeToken?.();
      const p = entry.params;
      const fail = (error: string, status = 400): void => json(res, status, { error });
      const mint = (clientId: string, resource: string | undefined) => {
        const a = `at-${randomBytes(10).toString("hex")}`;
        const r = `rt-${randomBytes(10).toString("hex")}`;
        access.set(a, true);
        refresh.set(r, { clientId, resource, used: false });
        issued.access.push(a);
        issued.refresh.push(r);
        return { access_token: a, token_type: "Bearer", expires_in: 3600, refresh_token: r, scope: "mcp" };
      };
      if (p.grant_type === "authorization_code") {
        if (behave.echoExchange) return json(res, 400, { error: "invalid_grant", error_description: `rejected code=${p.code ?? ""} with code_verifier=${p.code_verifier ?? ""}; raw ${p.code ?? ""} / ${p.code_verifier ?? ""}` });
        const c = codes.get(p.code ?? "");
        if (!c || c.used) return fail("invalid_grant");
        c.used = true; // single use
        const expected = b64url(createHash("sha256").update(p.code_verifier ?? "").digest());
        if (!p.code_verifier || expected !== c.challenge) return fail("invalid_grant"); // PKCE S256
        if (p.redirect_uri !== c.redirectUri || p.client_id !== c.clientId) return fail("invalid_grant");
        if (c.resource !== undefined && p.resource !== c.resource) return fail("invalid_target");
        return json(res, 200, mint(c.clientId, c.resource));
      }
      if (p.grant_type === "refresh_token") {
        const r = refresh.get(p.refresh_token ?? "");
        if (behave.failRefresh || !r || r.used) return fail("invalid_grant");
        r.used = true; // rotated
        return json(res, 200, mint(r.clientId, r.resource));
      }
      return fail("unsupported_grant_type");
    }
    res.writeHead(404).end();
  };

  const http = createServer((req, res) => void handle(req, res).catch(() => res.destroy()));
  http.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve, reject) => http.once("error", reject).listen(0, "127.0.0.1", resolve));
  issuer = `http://${options.issuerHost ?? "127.0.0.1"}:${(http.address() as { port: number }).port}`;
  return {
    issuer,
    requests,
    accepts: (t) => access.get(t) === true,
    expire: (t) => void access.set(t, false),
    issued,
    behave,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

/** A `WebAuthFlow` that does what a browser does: open the authorization URL, follow nothing, return the redirect's address. */
export function browserFlow(redirectUrl = "https://tbas-redirect.test/cb"): { redirectUrl: () => string; launch: (url: string, o: { interactive: boolean }) => Promise<string>; launched: string[] } {
  const launched: string[] = [];
  return {
    redirectUrl: () => redirectUrl,
    launched,
    launch: async (url) => {
      launched.push(url);
      const r = await fetch(url, { redirect: "manual" });
      const location = r.headers.get("location");
      if (!location) throw new Error(`the authorization server did not redirect (HTTP ${r.status})`);
      return location;
    },
  };
}
