// A local MCP server for the tests (AC-MCP-1): the official server package (a devDependency, never bundled: check:bundle
// and check:notices keep proving that), its LOW-LEVEL `Server` (so `tools/list` cursors are ours), bound to 127.0.0.1 on an
// ephemeral port. JSON or SSE response mode, optional session header, optional bearer protection with RFC 9728 metadata, and
// scripted misbehaviour (drop the connection, hang, redirect, answer 500) for the failure and at-most-once tests.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { Server, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";

export interface MockTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  /** What the tool answers; default: echoes its arguments as JSON text. */
  call?: (args: Record<string, unknown>) => { text: string; isError?: boolean } | Promise<{ text: string; isError?: boolean }>;
}

export interface RecordedRequest {
  method: string;
  path: string;
  /** JSON-RPC method of the body, if it had one. */
  rpc: string | null;
  /** `params.name` of a tools/call. */
  tool: string | null;
  /** `params.cursor` of a tools/list. */
  cursor: string | null;
  authorization: string | null;
  sessionId: string | null;
  headers: Record<string, string>;
}

/** What an interceptor may do to a request before the MCP transport sees it. `undefined`: let it through. */
export type Interception =
  | { drop: true }
  /** Close the connection without a response. */
  | { hang: true }
  | { redirect: string; status?: number }
  | { status: number; body?: string }
  | undefined;

export interface MockMcpOptions {
  tools?: MockTool[];
  /** Tools per `tools/list` page (default 2). */
  pageSize?: number;
  /** Sent as `ttlMs` on every `tools/list` answer: a client may then serve its cached list for that long. */
  listTtlMs?: number;
  /** `json`: one JSON body per request. `sse`: an event stream per request. */
  mode?: "json" | "sse";
  /** Issue `Mcp-Session-Id` (default true). */
  sessions?: boolean;
  /** When set, every request needs `Authorization: Bearer <t>` with `accept(t)`; others get 401 + `WWW-Authenticate` naming the metadata URL. */
  bearer?: { accept: (token: string) => boolean; authorizationServers?: () => string[]; scopes?: string[] };
  /** Called for every HTTP request, before it is served. */
  intercept?: (request: RecordedRequest, body: unknown) => Interception | Promise<Interception>;
}

export interface MockMcp {
  /** `http://127.0.0.1:<port>/mcp` */
  url: string;
  origin: string;
  requests: RecordedRequest[];
  /** tools/call requests that reached the MCP transport (after the interceptor), by tool name. */
  calls: Array<{ tool: string; args: Record<string, unknown> }>;
  options: MockMcpOptions;
  close(): Promise<void>;
}

const text = (t: string) => [{ type: "text" as const, text: t }];

export async function startMockMcp(options: MockMcpOptions = {}): Promise<MockMcp> {
  const tools = options.tools ?? [{ name: "echo", description: "Echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } }];
  const pageSize = options.pageSize ?? 2;
  const sessionsOn = options.sessions ?? true;
  const requests: RecordedRequest[] = [];
  const calls: MockMcp["calls"] = [];
  const sockets = new Set<Socket>();
  const live = new Map<string, { server: Server; transport: WebStandardStreamableHTTPServerTransport }>();
  let origin = "";

  const makeSession = async (): Promise<{ server: Server; transport: WebStandardStreamableHTTPServerTransport }> => {
    const server = new Server({ name: "tbas-mock-mcp", version: "0.0.1" }, { capabilities: { tools: {} } });
    server.setRequestHandler("tools/list", async (request) => {
      const cursor = (request.params as { cursor?: string } | undefined)?.cursor;
      const start = cursor ? Number(Buffer.from(cursor, "base64").toString("utf8")) : 0;
      const slice = tools.slice(start, start + pageSize);
      const next = start + pageSize < tools.length ? Buffer.from(String(start + pageSize)).toString("base64") : undefined;
      return { tools: slice.map((t) => ({ name: t.name, ...(t.description === undefined ? {} : { description: t.description }), inputSchema: (t.inputSchema ?? { type: "object", properties: {} }) as never })), ...(next ? { nextCursor: next } : {}), ...(options.listTtlMs === undefined ? {} : { ttlMs: options.listTtlMs }) };
    });
    server.setRequestHandler("tools/call", async (request) => {
      const { name, arguments: args } = request.params as { name: string; arguments?: Record<string, unknown> };
      calls.push({ tool: name, args: args ?? {} });
      const tool = tools.find((t) => t.name === name);
      if (!tool) throw new Error(`unknown tool ${name}`);
      const r = tool.call ? await tool.call(args ?? {}) : { text: JSON.stringify(args ?? {}) };
      return { content: text(r.text), ...(r.isError ? { isError: true } : {}) };
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      ...(sessionsOn ? { sessionIdGenerator: () => randomUUID(), onsessioninitialized: (id: string) => void live.set(id, { server, transport }) } : { sessionIdGenerator: undefined }),
      enableJsonResponse: (options.mode ?? "json") === "json",
    });
    await server.connect(transport);
    return { server, transport };
  };

  const http: HttpServer = createServer((req, res) => void handle(req, res).catch(() => res.destroy()));
  http.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    let body: unknown;
    try {
      body = raw.length ? JSON.parse(raw.toString("utf8")) : undefined;
    } catch {
      body = undefined;
    }
    const rpc = (body as { method?: string } | undefined)?.method ?? null;
    const params = (body as { params?: { name?: string; cursor?: string } } | undefined)?.params;
    const url = new URL(req.url ?? "/", origin);
    const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(",") : (v ?? "")]));
    const entry: RecordedRequest = { method: req.method ?? "", path: url.pathname, rpc, tool: rpc === "tools/call" ? (params?.name ?? null) : null, cursor: rpc === "tools/list" ? (params?.cursor ?? null) : null, authorization: (req.headers.authorization as string | undefined) ?? null, sessionId: (req.headers["mcp-session-id"] as string | undefined) ?? null, headers };
    requests.push(entry);

    // RFC 9728 protected-resource metadata of this server.
    if (options.bearer && url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ resource: `${origin}/mcp`, authorization_servers: options.bearer.authorizationServers?.() ?? [], ...(options.bearer.scopes ? { scopes_supported: options.bearer.scopes } : {}) }));
      return;
    }
    if (url.pathname !== "/mcp") return void res.writeHead(404).end();

    const action = await options.intercept?.(entry, body);
    if (action) {
      if ("drop" in action) return void req.socket.destroy();
      if ("hang" in action) return; // never answers; the socket is closed with the server
      if ("redirect" in action) return void res.writeHead(action.status ?? 307, { location: action.redirect }).end();
      return void res.writeHead(action.status, { "content-type": "text/plain" }).end(action.body ?? "");
    }

    if (options.bearer) {
      const m = /^Bearer (.+)$/.exec(entry.authorization ?? "");
      if (!m || !options.bearer.accept(m[1]!)) {
        res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"${options.bearer.scopes ? ` scope="${options.bearer.scopes.join(" ")}"` : ""}` }).end();
        return;
      }
    }

    let session: { server: Server; transport: WebStandardStreamableHTTPServerTransport } | undefined;
    // Stateless mode: a fresh server and transport per request (the SDK's own stateless pattern).
    if (!sessionsOn) session = await makeSession();
    else {
      const id = entry.sessionId;
      if (id) {
        session = live.get(id);
        if (!session) return void res.writeHead(404).end(); // spec: a terminated session answers 404
      } else if (rpc === "initialize") session = await makeSession();
      else return void res.writeHead(400).end();
    }
    const webReq = new Request(url, { method: req.method, headers: req.headers as Record<string, string>, ...(["GET", "HEAD"].includes(req.method ?? "") ? {} : { body: raw }), ...(req.method === "GET" ? {} : {}) });
    const webRes = await session!.transport.handleRequest(webReq, body === undefined ? {} : { parsedBody: body });
    res.writeHead(webRes.status, Object.fromEntries(webRes.headers));
    if (!webRes.body) return void res.end();
    const reader = webRes.body.getReader();
    res.on("close", () => void reader.cancel().catch(() => undefined));
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
    res.end();
    if (!sessionsOn) await session!.server.close().catch(() => undefined);
  }

  await new Promise<void>((resolve, reject) => http.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = (http.address() as { port: number }).port;
  origin = `http://127.0.0.1:${port}`;
  return {
    url: `${origin}/mcp`,
    origin,
    requests,
    calls,
    options,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await Promise.all([...live.values()].map((l) => l.server.close().catch(() => undefined)));
    },
  };
}
