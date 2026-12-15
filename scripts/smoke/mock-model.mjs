// Local mock OpenAI-compatible streaming endpoint (chat completions SSE) for the S2 smoke and the
// vitest probe test. Bind address is configurable; the smoke binds 127.0.0.1 and the extension
// reaches it as http://localhost:<port>/v1.
//
// Behaviour by request shape:
//   - request has `tools` and no tool-role message yet -> two text deltas, then a tool call `echo`
//   - request has a tool-role message                  -> final answer, two text deltas
//   - otherwise                                        -> three text deltas
// `clientError` is how a TLS ClientHello shows up: if Thunderbird's `upgrade-insecure-requests`
// rewrote http://localhost to https://, the plain-HTTP socket receives 0x16 bytes, which we count.
import { createServer } from "node:http";

const frame = (delta, finish = null) =>
  `data: ${JSON.stringify({ id: "chatcmpl-mock", object: "chat.completion.chunk", created: 1, model: "mock", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/**
 * @param {{port?: number, host?: string, onReport?: (body: any) => void, log?: (entry: object) => void, cors?: boolean}} [opts]
 *   cors: send permissive CORS headers (default). `false` mimics a provider that does not allow the
 *   caller's origin, so only a host permission can make the request succeed.
 * @returns {Promise<{url: string, baseUrl: string, port: number, requests: object[], tlsClientHellos: () => number, close: () => Promise<void>}>}
 */
export async function startMockModel({ port = 0, host = "127.0.0.1", onReport = () => {}, log = () => {}, cors = true } = {}) {
  const requests = [];
  const sockets = new Set();
  let tls = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {}
    const entry = { method: req.method, url: req.url, origin: req.headers.origin ?? null, authorization: req.headers.authorization ?? null, body, at: Date.now() };
    requests.push(entry);
    log({ ...entry, body: undefined });
    if (cors) {
      res.setHeader("access-control-allow-origin", "*");
      res.setHeader("access-control-allow-headers", "authorization, content-type, *");
      res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
    }
    if (req.method === "OPTIONS") return void res.writeHead(cors ? 204 : 405).end();
    if (req.url === "/__ping") return void res.writeHead(200, { "content-type": "text/plain" }).end("pong");
    if (req.url === "/__report" && req.method === "POST") {
      onReport(body);
      return void res.writeHead(204).end();
    }
    if (req.url !== "/v1/chat/completions" || req.method !== "POST") return void res.writeHead(404).end();

    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const hasToolResult = Array.isArray(body?.messages) && body.messages.some((m) => m.role === "tool");
    const wantsTool = Array.isArray(body?.tools) && body.tools.length > 0 && !hasToolResult;
    const send = (s) => res.write(s);
    send(frame({ role: "assistant", content: "" }));
    if (wantsTool) {
      send(frame({ content: "Calling " }));
      send(frame({ content: "the tool." }));
      send(frame({ tool_calls: [{ index: 0, id: "call_mock_1", type: "function", function: { name: body.tools[0].function.name, arguments: '{"text":' } }] }));
      send(frame({ tool_calls: [{ index: 0, function: { arguments: '"smoke"}' } }] }));
      send(frame({}, "tool_calls"));
    } else if (hasToolResult) {
      send(frame({ content: "Tool said " }));
      send(frame({ content: "done." }));
      send(frame({}, "stop"));
    } else {
      send(frame({ content: "Hello " }));
      send(frame({ content: "from " }));
      send(frame({ content: "mock." }));
      send(frame({}, "stop"));
    }
    send(`data: ${JSON.stringify({ id: "chatcmpl-mock", object: "chat.completion.chunk", created: 1, model: "mock", choices: [], usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 } })}\n\n`);
    send("data: [DONE]\n\n");
    res.end();
  });
  server.on("clientError", (err, socket) => {
    const first = err.rawPacket?.[0];
    if (first === 0x16) tls += 1;
    log({ clientError: err.code, firstByte: first ?? null });
    socket.destroy();
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(port, host, resolve));
  const actual = server.address().port;
  return {
    url: `http://localhost:${actual}`,
    baseUrl: `http://localhost:${actual}/v1`,
    port: actual,
    requests,
    tlsClientHellos: () => tls,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
