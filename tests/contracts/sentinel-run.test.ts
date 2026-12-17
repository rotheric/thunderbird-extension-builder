// AC-SEC-2: one run of the real background composition that exercises the agent chat (a turn that reads a message with a mail tool), the
// prompt filter, indexing (embeddings) and the direct MCP workflow (an unattended call through GuardedActions, approved by a workflow grant).
// Fixture bodies carry distinct `BODY-SENTINEL-<n>` strings, the model keys and the MCP bearer are the release credential sentinels. Every
// logger call, every IndexedDB record (records, jobs, vectors, the execution log), the execution log itself, and every model and MCP request
// are captured; none may carry a body sentinel or a credential, except a credential in its auth header to its own configured origin.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { READ_PERMISSIONS, TAG_PERMISSIONS, createAttachmentTransfer, createInstallKey, modelSignature } from "../../src/application";
import { mcpAction, type MailRef, type ModelConfig } from "../../src/domain";
import { EMB_URL, GEN_URL, folder, settle, world } from "../application/onboarding-rig";
import { harness } from "../adapters/mcp/harness";
import type { Responder } from "../adapters/models/fetch-double";
import type { RecordedRequest } from "../adapters/pi/recorded";
import { sse, streamResponse } from "../adapters/pi/recorded";
import { allowAllOrigins } from "../doubles/origins";
import { startMockMcp, type MockMcp } from "../mock-mcp-server";
import { CREDENTIAL_SENTINELS, bodySentinelsIn, captureLogs, credentialLeaks, credentialSentinelsIn, dumpIndexedDb, recordingFetch, serialize, type WireRequest } from "./sentinel-scan";

const [MODEL_KEY, MCP_BEARER] = CREDENTIAL_SENTINELS as [string, string];
const EMBEDDING_KEY = `${MODEL_KEY}-embedding`;
const GEN_ORIGIN = new URL(GEN_URL).origin;
const EMB_ORIGIN = new URL(EMB_URL).origin;
const GENERATIVE: ModelConfig = { provider: "openai-compatible", baseUrl: GEN_URL, model: "gen-1", apiKey: MODEL_KEY };
const EMBEDDING: ModelConfig = { provider: "openai-compatible", baseUrl: EMB_URL, model: "emb-1", apiKey: EMBEDDING_KEY, dimensions: 4 };
const WORKFLOW = "sentinel-sync";
const WORKFLOW_TAG = "tbas_sentinel";
const FAILING_MODEL = "gen-refused";
/** Chat and the filter are removable reference modules: driven through their page requests, and only when this tree has them (AC-REL-1). */
const installed = (id: string) => existsSync(join(import.meta.dirname, "../../src/reference", id));
const HAS_CHAT = installed("chat");
const HAS_FILTER = installed("filter");

const open: MockMcp[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((m) => m.close()));
});

const textReply = (text: string) => streamResponse([sse.role(), sse.text(text), sse.finish("stop"), sse.usage(), sse.done()]);
const toolReply = (tool: string, args: unknown) => streamResponse([sse.role(), sse.toolCallStart("call_1", tool, JSON.stringify(args)), sse.finish("tool_calls"), sse.usage(), sse.done()]);
const contentOf = (m: { content?: unknown }): string => (typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p: { text?: string }) => p.text ?? "").join("") : "");
/** The email between the filter's item markers, or `undefined` for a request that is not a filter question. */
const filterItem = (request: RecordedRequest): string | undefined => {
  for (const m of (request.body?.messages ?? []) as Array<{ content?: unknown }>) {
    const hit = /<item>\n([\s\S]*?)\n<\/item>/.exec(contentOf(m));
    if (hit) return hit[1]!;
  }
  return undefined;
};

/** The fixture: four Inbox messages, each body with its own sentinel; one mentions an invoice, one carries a PDF. */
function fixture(generative: Responder) {
  const w = world({ inbox: 0, archive: 0, fetchRoutes: { [GEN_ORIGIN]: generative } });
  for (const uid of w.uids.other) w.mailbox.delete(uid);
  const now = Date.UTC(2026, 11, 10, 12);
  w.clock.time = now;
  const base = (i: number) => ({ headerMessageId: `s${i}@x.test`, date: now - i * 60_000, author: "Ann <ann@x.test>", size: 100 + i, read: false });
  const uids = {
    invoice: w.mailbox.add("acct", "/Inbox", { ...base(1), subject: "Invoice 1", text: "BODY-SENTINEL-1 please pay the invoice" }),
    lunch: w.mailbox.add("acct", "/Inbox", { ...base(2), subject: "Lunch", text: "BODY-SENTINEL-2 lunch on friday" }),
    report: w.mailbox.add("acct", "/Inbox", { ...base(3), subject: "Report", text: "BODY-SENTINEL-3 the report is attached", attachments: [{ partName: "1.3", name: "report.pdf", contentType: "application/pdf", bytes: new Uint8Array([37, 80, 68, 70, 45, 255]) }] }),
    notes: w.mailbox.add("acct", "/Inbox", { ...base(4), subject: "Notes", text: "BODY-SENTINEL-4 meeting notes" }),
  };
  return { w, uids, bodySentinels: ["BODY-SENTINEL-1", "BODY-SENTINEL-2", "BODY-SENTINEL-3", "BODY-SENTINEL-4"] };
}

/** The chat model reads the message the test names (`read`), then answers; a filter question is answered by keyword. */
function generativeModel(read: () => MailRef) {
  return (request: RecordedRequest) => {
    // The error path: a provider that refuses the key and echoes it in its error body.
    if (request.body?.model === FAILING_MODEL) return new Response(JSON.stringify({ error: { message: `invalid api key ${MODEL_KEY}` } }), { status: 401, headers: { "content-type": "application/json" } });
    const item = filterItem(request);
    if (item !== undefined) {
      const hit = item.includes("invoice");
      return textReply(JSON.stringify({ matches: hit, reason: hit ? "mentions an invoice" : "no invoice" }));
    }
    const answered = ((request.body?.messages ?? []) as Array<{ role?: string }>).some((m) => m.role === "tool");
    return answered ? textReply("It asks you to pay an invoice.") : toolReply("mail_read", { ref: read() });
  };
}


/** Every string in `value` that holds a credential sentinel: its path and whether the string is exactly a configured credential. */
function credentialPlacements(value: unknown, path = ""): Array<{ path: string; whole: boolean }> {
  if (typeof value === "string") return credentialSentinelsIn(value).length === 0 ? [] : [{ path, whole: [MODEL_KEY, EMBEDDING_KEY, MCP_BEARER].includes(value) }];
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([k, v]) => credentialPlacements(v, path === "" ? k : `${path}.${k}`));
}
const STORED_CREDENTIALS = ["tbas.credentials.mcp.files.bearer", "tbas.model.embedding.apiKey", "tbas.model.generative.apiKey"];

async function sentinelRun() {
  let chatRef: MailRef | undefined;
  const { w, bodySentinels } = fixture(generativeModel(() => chatRef!));
  const logs = captureLogs();
  const wire: WireRequest[] = [];
  const mcp = await startMockMcp({
    tools: [
      { name: "upload", call: (a) => ({ text: `stored ${Object.keys(a).sort().join(",")}` }) },
      // The error path: a tool that fails and echoes the credential it was called with.
      { name: "reject", call: () => ({ text: `rejected token ${MCP_BEARER}`, isError: true }) },
    ],
    bearer: { accept: (t) => t === MCP_BEARER },
  });
  open.push(mcp);

  w.configure(GENERATIVE, EMBEDDING);
  for (const p of [...READ_PERMISSIONS, ...TAG_PERMISSIONS]) w.mailPermissions.granted.add(p);
  const c = w.startBackground({ logger: logs.logger, origins: allowAllOrigins, fetch: recordingFetch(w.fetchDouble.fetch, "model", wire), mcpFetch: recordingFetch(fetch, "mcp", wire) });
  const refs = new Map((await c.context.mail.search({})).map((s) => [s.subject, s.ref]));

  // 1. Chat: the page's turn request (a user-started turn) in which the model reads the invoice mail with mail_read.
  chatRef = refs.get("Invoice 1")!;
  const chatted = HAS_CHAT
    ? ((await c.handleModuleMessage({ type: "tbas.module.chat.turn", id: "sentinel-chat", destination: modelSignature(GENERATIVE) as never, history: [], text: "What does the invoice mail ask me to do?" }, true)) as { ok: boolean; status?: string; text?: string })
    : undefined;

  // 2. Filter: the page's run request, answered by the module's background handler under fresh interactive authority.
  const filtered = HAS_FILTER
    ? ((await c.handleModuleMessage({ type: "tbas.module.filter.run", id: "sentinel-filter", condition: "asks for payment of an invoice", scope: { kind: "unread" }, destination: modelSignature(GENERATIVE) as never }, true)) as { ok: boolean; result?: { matches: unknown[] } })
    : undefined;

  // 3. Indexing: a job over the Inbox, embedded by the configured embedding endpoint.
  const indexed = await c.indexing.start({ scope: { folders: [folder("acct", "/Inbox")] } }, c.guarded.interactive());
  await settle(c);

  // 4. MCP workflow: the user reviews the server's configuration and grants the workflow; the transfer then runs unattended.
  await c.mcp.save({ id: "files", name: "Files", url: mcp.url, auth: { kind: "bearer" }, enabledTools: [] }, { bearer: MCP_BEARER });
  c.policy.allowWorkflow(WORKFLOW, [mcpAction("files", "upload")]);
  const reviewer = harness({ storage: w.storage, fingerprintKey: createInstallKey(w.storage, { create: false }).key, origins: allowAllOrigins });
  const reviewed = { server: "files", fingerprint: (await reviewer.connector.bind("files")).fingerprint! };
  const granted = await c.workflowGrants.grant(WORKFLOW, { folders: [{ accountId: "acct", path: "/Inbox" }], destination: modelSignature(GENERATIVE), tagKey: WORKFLOW_TAG, mcpServers: [reviewed] }, { expectedRevision: 0, tagKeys: [WORKFLOW_TAG] });
  const transfer = createAttachmentTransfer({ mail: c.context.mail, resolver: c.context.resolver, logger: c.logger }, { servers: ["files"], mimeTypes: ["application/pdf"], maxBytes: 1000 });
  const sent = await transfer.run(c.guarded.workflowScope(WORKFLOW).actions, { ref: refs.get("Report")!, partName: "1.3", server: "files", tool: "upload" });
  await settle(c);

  // 5. Error paths whose text reaches the page: a model connection test the provider refuses, and an MCP tool that fails, each echoing
  // the credential it was sent.
  const modelError = await c.handleSetupMessage({ type: "tbas.setup.endpoint", op: "model-test", role: "generative", config: { ...GENERATIVE, model: FAILING_MODEL } }, true);
  const mcpError = await reviewer.connector.callTool({ server: "files", tool: "reject", args: {} }).then((r: unknown) => ({ unexpected: r }), (e: unknown) => ({ message: (e as Error).message }));
  const replies = { chatted, filtered, indexed, granted, sent, modelError, mcpError };

  return { w, c, bodySentinels, logs, wire, mcp, chatted, filtered, indexed, granted, sent, replies, storage: Object.fromEntries(w.storage.data), records: await dumpIndexedDb(w.indexedDB), executionLog: await c.executionLog.list() };
}

describe("AC-SEC-2: no mail body or credential sentinel in logs, records, the execution log, storage.local, page replies or errors; credentials only in their auth header and their stored field", () => {
  it("a run of chat, filter, indexing and the MCP workflow leaks no sentinel", async () => {
    const run = await sentinelRun();
    const modelRequests = run.wire.filter((r) => r.via === "model");
    const mcpRequests = run.wire.filter((r) => r.via === "mcp");
    const embedRequests = modelRequests.filter((r) => r.origin === EMB_ORIGIN);
    const chatRequests = modelRequests.filter((r) => r.origin === GEN_ORIGIN && r.body.includes('"tools"'));
    const filterRequests = modelRequests.filter((r) => r.origin === GEN_ORIGIN && r.body.includes("<item>"));

    // Non-vacuity: each activity ran and reached its endpoint, and the mail went to the models (they need it).
    if (HAS_CHAT) {
      expect(run.chatted).toMatchObject({ ok: true, status: "completed", text: "It asks you to pay an invoice." });
      // The second chat request carries the mail_read result: the tool ran and read the invoice.
      expect(chatRequests.length).toBeGreaterThanOrEqual(2);
      expect(bodySentinelsIn(chatRequests.map((r) => r.body).join("\n"))).toContain("BODY-SENTINEL-1");
    }
    if (HAS_FILTER) {
      expect(run.filtered).toMatchObject({ ok: true });
      expect(run.filtered!.result!.matches).toHaveLength(1);
      expect(filterRequests).toHaveLength(4);
    }
    expect(run.indexed).toMatchObject({ status: "started" });
    expect(embedRequests.length).toBeGreaterThan(0);
    expect(bodySentinelsIn(embedRequests.map((r) => r.body).join("\n")).sort()).toEqual(run.bodySentinels);
    if (HAS_FILTER) expect(bodySentinelsIn(filterRequests.map((r) => r.body).join("\n")).sort()).toEqual(run.bodySentinels);
    expect(run.granted).toMatchObject({ ok: true });
    expect(run.sent).toMatchObject({ status: "sent" });
    expect(run.mcp.calls.filter((call) => call.tool === "upload")).toHaveLength(1);
    expect(mcpRequests.some((r) => r.body.includes('"tools/call"'))).toBe(true);
    expect(run.executionLog.length).toBeGreaterThan(0);
    expect(run.records.length).toBeGreaterThan(0);
    expect(run.logs.calls.length).toBeGreaterThan(0);
    // The credentials did travel, in their auth headers.
    expect(chatRequests.every((r) => r.headers.authorization === `Bearer ${MODEL_KEY}`)).toBe(true);
    expect(embedRequests.every((r) => r.headers.authorization === `Bearer ${EMBEDDING_KEY}`)).toBe(true);
    expect(mcpRequests.length).toBeGreaterThan(0);
    expect(mcpRequests.every((r) => r.headers.authorization === `Bearer ${MCP_BEARER}`)).toBe(true);

    // Logs (every call as made, and what the redacting logger emitted), records (every database, store, key and value) and the execution log.
    const surfaces: Record<string, string> = {
      "logger calls": run.logs.calls.join("\n"),
      "logger output": serialize(run.logs.output),
      records: serialize(run.records),
      "execution log": serialize(run.executionLog),
    };
    for (const [name, text] of Object.entries(surfaces)) {
      expect(bodySentinelsIn(text), name).toEqual([]);
      expect(credentialSentinelsIn(text), name).toEqual([]);
    }

    // Replies and errors that reach the page (each activity's answer, the refused model test, the failed MCP tool): no sentinel, and the
    // error paths did fail (non-vacuity).
    expect(run.replies.modelError).toMatchObject({ ok: true, result: { status: "failed" } });
    expect(run.replies.mcpError).toHaveProperty("message");
    const replies = serialize(run.replies);
    expect(bodySentinelsIn(replies), "page replies").toEqual([]);
    expect(credentialSentinelsIn(replies), "page replies and errors").toEqual([]);

    // storage.local: no mail body anywhere; a credential only as the whole value of the stored credential field it was saved under (the
    // settings keep it there, AC-SEC-1), never inside another value (a message, a URL, a cached error).
    expect(bodySentinelsIn(serialize(run.storage)), "storage.local").toEqual([]);
    const placed = credentialPlacements(run.storage);
    expect(placed.filter((p) => !p.whole), "a credential inside another storage value").toEqual([]);
    expect(placed.map((p) => p.path).sort()).toEqual(STORED_CREDENTIALS);

    // Requests: a credential sentinel only in the auth header to the origin it is configured for, never in a URL or a body.
    expect(
      credentialLeaks(run.wire, [
        { origin: GEN_ORIGIN, header: "authorization", value: `Bearer ${MODEL_KEY}` },
        { origin: EMB_ORIGIN, header: "authorization", value: `Bearer ${EMBEDDING_KEY}` },
        { origin: run.mcp.origin, header: "authorization", value: `Bearer ${MCP_BEARER}` },
      ]),
    ).toEqual([]);
  });
});
