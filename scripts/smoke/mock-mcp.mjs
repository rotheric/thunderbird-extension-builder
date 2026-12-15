// Local mock MCP server over Streamable HTTP (JSON-response mode), used by the S2 smoke and by
// the vitest MCP feasibility test. Binds 127.0.0.1 only. A real McpServer, not a hand-rolled
// JSON-RPC stub, so `initialize` and `tools/list` exercise the client against the reference
// server implementation.
import { createServer } from "node:http";
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { z } from "zod/v4";

/**
 * @param {{port?: number, host?: string, log?: (entry: object) => void, cors?: boolean}} [opts]
 * @returns {Promise<{url: string, port: number, requests: object[], close: () => Promise<void>}>}
 */
export async function startMockMcp({ port = 0, host = "127.0.0.1", log = () => {}, cors = true } = {}) {
  const requests = [];
  const sockets = new Set();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    let rpcMethod = null;
    try {
      rpcMethod = JSON.parse(body.toString("utf8") || "null")?.method ?? null;
    } catch {}
    const entry = { method: req.method, url: req.url, origin: req.headers.origin ?? null, rpcMethod, at: Date.now() };
    requests.push(entry);
    log(entry);
    // CORS: an extension page's fetch is cross-origin in the web sense; host permissions lift it in
    // a real extension, and a plain preflight answer keeps the mock usable from any context.
    if (cors) {
      res.setHeader("access-control-allow-origin", "*");
      res.setHeader("access-control-allow-headers", "*");
      res.setHeader("access-control-allow-methods", "GET,POST,DELETE,OPTIONS");
      res.setHeader("access-control-expose-headers", "mcp-session-id");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(cors ? 204 : 405).end();
      return;
    }
    if (!req.url?.startsWith("/mcp")) {
      res.writeHead(404).end();
      return;
    }
    // Stateless: a fresh server and transport per request, as the SDK's own stateless example does.
    const mcp = new McpServer({ name: "tbas-mock-mcp", version: "0.0.1" });
    // outputSchema makes the client validate structuredContent, which runs its JSON Schema
    // validator (cfworker in a browser bundle; Ajv would need new Function) at call time.
    mcp.registerTool(
      "echo",
      { description: "Echo text back", inputSchema: { text: z.string() }, outputSchema: { echoed: z.string() } },
      async ({ text }) => ({ content: [{ type: "text", text: `echo:${text}` }], structuredContent: { echoed: text } }),
    );
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await mcp.connect(transport);
    const url = `http://${req.headers.host}${req.url}`;
    const webReq = new Request(url, { method: req.method, headers: req.headers, body: ["GET", "HEAD"].includes(req.method ?? "") ? undefined : body });
    const webRes = await transport.handleRequest(webReq, { parsedBody: body.length ? JSON.parse(body.toString("utf8")) : undefined });
    res.writeHead(webRes.status, Object.fromEntries(webRes.headers));
    res.end(Buffer.from(await webRes.arrayBuffer()));
    await mcp.close();
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(port, host, resolve));
  const actual = server.address().port;
  return {
    url: `http://localhost:${actual}/mcp`,
    port: actual,
    requests,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
