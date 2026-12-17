// AC-MCP-3 (a direct workflow through GuardedActions: validate everything first, then one transfer), AC-MCP-8 (a deduplication
// key is persisted before the call; an ambiguous outcome is `unknown` and never re-sent; a re-run makes zero calls) and AC-INV-3
// (no double send under any outcome sequence or crash point), against the real MCP client and the mock server.
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIdentityResolver, createMailAccess, createMailActions, createMailOpener } from "../../src/adapters/thunderbird";
import { ClearLatch, ConsentEpoch, DefaultExecutionPolicy, McpDedupStore, MCP_DEDUP_COLLECTION, WorkflowGrants, bytesMatchType, createAttachmentTransfer, createGuardedActions, modelSignature, type McpDedup, type TransferPolicy } from "../../src/application";
import { mcpAction, type MailRef, type McpConnector } from "../../src/domain";
import { startMockMcp, type MockMcp } from "../mock-mcp-server";
import { FakeClock, ScriptedConfirmation } from "../doubles/ports";
import { createInMemoryRecordStore, type RecordBacking } from "../doubles/record-store";
import { standardMailbox } from "../doubles/mailbox";
import { addServer, harness } from "../adapters/mcp/harness";

const open: MockMcp[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((m) => m.close()));
});
const mock = async (o: Parameters<typeof startMockMcp>[0]) => {
  const m = await startMockMcp(o);
  open.push(m);
  return m;
};
const toolCalls = (m: MockMcp) => m.requests.filter((r) => r.rpc === "tools/call").length;

const POLICY: TransferPolicy = { servers: ["files"], mimeTypes: ["application/pdf"], maxBytes: 1000 };

async function world(mcpOptions: Parameters<typeof startMockMcp>[0] = {}, options: { requestTimeoutMs?: number; backing?: RecordBacking; policy?: TransferPolicy; dedupWrap?: (d: McpDedup) => McpDedup; connector?: McpConnector } = {}) {
  const m = await mock({ tools: [{ name: "upload", call: (a) => ({ text: `stored ${JSON.stringify(Object.keys(a).sort())}` }) }], ...mcpOptions });
  const { mailbox, uids } = standardMailbox();
  const clock = new FakeClock();
  const backing = options.backing ?? new Map();
  const records = createInMemoryRecordStore(backing);
  const resolver = createIdentityResolver(mailbox);
  const mail = createMailAccess(mailbox, { resolver, clock });
  const h = harness({ requestTimeoutMs: options.requestTimeoutMs ?? 5000 });
  await addServer(h, "files", m);
  const policy = new DefaultExecutionPolicy();
  const confirmation = new ScriptedConfirmation(true);
  const dedup = new McpDedupStore({ records, clock });
  // AC-HARD-2: the host's grants of unattended work, with each named MCP server bound to its configuration's fingerprint when the grant is made.
  const latch = new ClearLatch();
  const grants = new WorkflowGrants({
    records: createInMemoryRecordStore(), latch, revoke: latch.revoker(), epoch: new ConsentEpoch(),
    permissions: { has: async () => true, request: async () => true }, origins: { has: async () => true },
    config: async () => GEN, listFolders: async () => [{ accountId: "acct", path: "/Archive", name: "Archive" }],
    mcpFingerprint: async (server) => (await h.connector.bind(server)).fingerprint,
  });
  const guarded = createGuardedActions({ policy, confirmation, mail: createMailActions(mailbox), opener: createMailOpener(mailbox), resolver, mcp: h.connector, dedup: options.dedupWrap ? options.dedupWrap(dedup) : dedup, latch, workflowApproval: (workflowId, server, fingerprint) => grants.mcpApproval(workflowId, server, fingerprint) });
  const transfer = createAttachmentTransfer({ mail, resolver }, options.policy ?? POLICY);
  const refs = new Map<number, MailRef>();
  for (const s of await mail.search({})) {
    const uid = mailbox.uidOfNumeric(s.ref.lastNumericId);
    if (uid !== undefined) refs.set(uid, s.ref);
  }
  return { m, mailbox, uids, mail, resolver, records, backing, clock, h, guarded, confirmation, transfer, policy, grants, ref: refs.get(uids.report)!, plain: refs.get(uids.hello)! };
}

const GEN = { provider: "openai-compatible" as const, baseUrl: "https://gen.example.test/v1", model: "gen-1", apiKey: "k" };
const WF_TAG = "tbas_sync";
/** What the review page displays of a server: the fingerprint of its configuration now (one that cannot be bound shows a placeholder). */
const reviewed = async (w: Awaited<ReturnType<typeof world>>, server: string) => ({ server, fingerprint: (await w.h.connector.bind(server).catch(() => undefined))?.fingerprint ?? "unseen" });
/** The user's grant of workflow `sync` (made on a trusted page request in the product), naming the MCP servers it may call unattended as reviewed. */
const grantReviewed = (w: Awaited<ReturnType<typeof world>>, mcpServers: Array<{ server: string; fingerprint: string }>, expectedRevision = 0) =>
  w.grants.grant("sync", { folders: [{ accountId: "acct", path: "/Archive" }], destination: modelSignature(GEN), tagKey: WF_TAG, mcpServers }, { expectedRevision, tagKeys: [WF_TAG] });
/** Reviewed and granted at once: nothing changes between the two. */
const grantSync = async (w: Awaited<ReturnType<typeof world>>, servers: string[], expectedRevision = 0) => grantReviewed(w, await Promise.all(servers.map((s) => reviewed(w, s))), expectedRevision);

describe("direct workflow: one attachment and extracted data to an MCP server (AC-MCP-3)", () => {
  it("validates server, attachment identity, MIME and size, then makes exactly one confirmed call carrying the extracted data and the attachment", async () => {
    const w = await world();
    const out = await w.transfer.run(w.guarded.interactive(), { ref: w.ref, partName: "1.3", server: "files", tool: "upload" });
    expect(out.status).toBe("sent");
    expect(w.m.calls).toHaveLength(1);
    const args = w.m.calls[0]!.args as { subject: string; from: string; attachment: { name: string; mimeType: string; size: number; contentBase64: string } };
    expect(args.subject).toBe("Report");
    expect(args.from).toContain("alice@example.test");
    expect(args.attachment).toEqual({ name: "report.pdf", mimeType: "application/pdf", size: 6, contentBase64: Buffer.from([37, 80, 68, 70, 45, 255]).toString("base64") });
    // the mail body is not part of what is sent
    expect(JSON.stringify(args)).not.toContain("Quarterly");
    // confirm-class: one prompt naming server and tool
    expect(w.confirmation.requests).toHaveLength(1);
    expect(w.confirmation.requests[0]).toMatchObject({ kind: "mcp", server: "files", tool: "upload" });
    await w.h.connector.close("files");
  });

  it.each([
    ["a destination server that is not allowed", { server: "other" }, "server_not_allowed"],
    ["an attachment part the message does not have", { partName: "9.9" }, "attachment_missing"],
    ["an empty tool", { tool: "" }, "invalid_request"],
  ])("%s: zero MCP calls, no prompt", async (_name, patch, reason) => {
    const w = await world();
    const out = await w.transfer.run(w.guarded.interactive(), { ref: w.ref, partName: "1.3", server: "files", tool: "upload", ...patch });
    expect(out).toMatchObject({ status: "rejected", reason });
    expect(toolCalls(w.m)).toBe(0);
    expect(w.m.requests).toEqual([]);
    expect(w.confirmation.requests).toEqual([]);
  });

  it("a MIME type off the allow-list and a size over the limit: zero calls", async () => {
    const mime = await world({}, { policy: { ...POLICY, mimeTypes: ["image/png"] } });
    expect(await mime.transfer.run(mime.guarded.interactive(), { ref: mime.ref, partName: "1.3", server: "files", tool: "upload" })).toMatchObject({ status: "rejected", reason: "mime_not_allowed" });
    expect(mime.m.requests).toEqual([]);
    const size = await world({}, { policy: { ...POLICY, maxBytes: 5 } });
    expect(await size.transfer.run(size.guarded.interactive(), { ref: size.ref, partName: "1.3", server: "files", tool: "upload" })).toMatchObject({ status: "rejected", reason: "size_exceeded" });
    expect(size.m.requests).toEqual([]);
  });

  it("a rejected attachment is never read: the declared type and size are checked before the bytes are fetched", async () => {
    for (const policy of [{ ...POLICY, mimeTypes: ["image/png"] }, { ...POLICY, maxBytes: 5 }]) {
      const w = await world({}, { policy });
      let reads = 0;
      const spy = { ...w.mail, getAttachment: async (...a: Parameters<typeof w.mail.getAttachment>) => (reads++, w.mail.getAttachment(...a)) };
      const t = createAttachmentTransfer({ mail: spy, resolver: w.resolver }, policy);
      expect((await t.run(w.guarded.interactive(), { ref: w.ref, partName: "1.3", server: "files", tool: "upload" })).status).toBe("rejected");
      expect(reads).toBe(0);
    }
  });

  it("the declared size and type are claims: bytes larger than declared, or a part whose real type differs, are refused too", async () => {
    const w = await world();
    const lying = (patch: (c: NonNullable<Awaited<ReturnType<typeof w.mail.getAttachment>>>) => void) => ({
      ...w.mail,
      getAttachment: async (...a: Parameters<typeof w.mail.getAttachment>) => {
        const c = await w.mail.getAttachment(...a);
        if (c) patch(c);
        return c;
      },
    });
    const big = createAttachmentTransfer({ mail: lying((c) => void (c.bytes = new Uint8Array(2000))), resolver: w.resolver }, POLICY);
    expect(await big.run(w.guarded.interactive(), { ref: w.ref, partName: "1.3", server: "files", tool: "upload" })).toMatchObject({ status: "rejected", reason: "size_exceeded" });
    const other = createAttachmentTransfer({ mail: lying((c) => void (c.info = { ...c.info, mimeType: "application/x-msdownload" })), resolver: w.resolver }, POLICY);
    expect(await other.run(w.guarded.interactive(), { ref: w.ref, partName: "1.3", server: "files", tool: "upload" })).toMatchObject({ status: "rejected", reason: "mime_not_allowed" });
    expect(w.m.requests).toEqual([]);
  });

  it("an executable declared as application/pdf is refused (the bytes must start like the type says): zero calls, no prompt", async () => {
    const w = await world();
    const program = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]); // "MZ": a Windows executable
    const lying = {
      ...w.mail,
      listAttachments: async (...a: Parameters<typeof w.mail.listAttachments>) => (await w.mail.listAttachments(...a)).map((i) => ({ ...i, mimeType: "application/pdf", size: program.length })),
      getAttachment: async (...a: Parameters<typeof w.mail.getAttachment>) => {
        const c = await w.mail.getAttachment(...a);
        return c ? { ...c, bytes: program, info: { ...c.info, mimeType: "application/pdf", size: program.length } } : c;
      },
    };
    const t = createAttachmentTransfer({ mail: lying, resolver: w.resolver }, POLICY);
    expect(await t.run(w.guarded.interactive(), { ref: w.ref, partName: "1.3", server: "files", tool: "upload" })).toMatchObject({ status: "rejected", reason: "mime_not_allowed" });
    expect(toolCalls(w.m)).toBe(0);
    expect(w.m.requests).toEqual([]);
    expect(w.confirmation.requests).toEqual([]);
  });

  it.each([
    ["application/pdf", [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31], true],
    ["application/pdf; name=a.pdf", [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31], true],
    ["application/pdf", [0x25, 0x50, 0x44, 0x46], false], // "%PDF" without the dash
    ["application/pdf", [0x4d, 0x5a, 0x90], false],
    ["image/png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00], true],
    ["image/png", [0xff, 0xd8, 0xff, 0xe0], false],
    ["image/jpeg", [0xff, 0xd8, 0xff, 0xe0], true],
    ["image/jpeg", [0x89, 0x50, 0x4e, 0x47], false],
    ["application/zip", [0x50, 0x4b, 0x03, 0x04], true],
    ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", [0x50, 0x4b, 0x03, 0x04], true],
    ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", [0x4d, 0x5a], false],
    ["application/pdf", [], false],
    // no reliable signature: not inspected
    ["text/plain", [0x4d, 0x5a, 0x90], true],
    ["text/csv", [], true],
    ["application/octet-stream", [0x4d, 0x5a], true],
  ] as const)("the signature check for %s over %j is %s", (mime, bytes, ok) => {
    expect(bytesMatchType(mime, new Uint8Array(bytes))).toBe(ok);
  });

  it("a message that vanished or is ambiguous is not transferred (reconcile before act): zero calls", async () => {
    const gone = await world();
    gone.mailbox.delete(gone.uids.report);
    expect(await gone.transfer.run(gone.guarded.interactive(), { ref: gone.ref, partName: "1.3", server: "files", tool: "upload" })).toMatchObject({ status: "rejected", reason: "message_unresolved" });
    expect(gone.m.requests).toEqual([]);
  });

  it("a message without that attachment (the plain one) is refused: attachment identity is the message's own part", async () => {
    const w = await world();
    expect(await w.transfer.run(w.guarded.interactive(), { ref: w.plain, partName: "1.3", server: "files", tool: "upload" })).toMatchObject({ status: "rejected", reason: "attachment_missing" });
    expect(w.m.requests).toEqual([]);
  });

  it("a user who declines causes zero calls and leaves no deduplication record", async () => {
    const w = await world();
    const declining = createGuardedActions({ policy: w.policy, confirmation: new ScriptedConfirmation(false), mail: createMailActions(w.mailbox), opener: createMailOpener(w.mailbox), resolver: w.resolver, mcp: w.h.connector, dedup: new McpDedupStore({ records: w.records, clock: w.clock }) });
    const out = await w.transfer.run(declining.interactive(), { ref: w.ref, partName: "1.3", server: "files", tool: "upload" });
    expect(out).toMatchObject({ status: "denied" });
    expect(toolCalls(w.m)).toBe(0);
    expect(await w.records.list?.(MCP_DEDUP_COLLECTION)).toEqual([]);
  });

  it("a background workflow cannot use the plain callTool: it is denied, and the same call through a workflow allow-list needs a key", async () => {
    const w = await world();
    w.policy.allowWorkflow("sync", [mcpAction("files", "upload")]);
    const bg = w.guarded.forWorkflow("sync");
    expect(await bg.mcp.callTool("files", "upload", {})).toMatchObject({ status: "denied", reason: "dedup_required" });
    expect(await bg.mcp.callToolOnce("files", "upload", {}, { dedupKey: "" })).toMatchObject({ status: "denied", reason: "dedup_required" });
    expect(toolCalls(w.m)).toBe(0);
    expect(await grantSync(w, ["files"])).toMatchObject({ ok: true });
    const ok = await bg.mcp.callToolOnce("files", "upload", { a: 1 }, { dedupKey: "k1" });
    expect(ok.status).toBe("ok");
    expect(toolCalls(w.m)).toBe(1);
    // an undeclared workflow is denied by the policy
    expect(await w.guarded.forWorkflow("other").mcp.callToolOnce("files", "upload", {}, { dedupKey: "k2" })).toMatchObject({ status: "denied", reason: "policy" });
    await w.h.connector.close("files");
  });
});

describe("an MCP call in workflow context needs a host-owned approval bound to the destination server (AC-HARD-2)", () => {
  const allowed = async (w: Awaited<ReturnType<typeof world>>) => {
    w.policy.allowWorkflow("sync", [mcpAction("files", "upload"), mcpAction("other", "upload")]);
    return w.guarded.workflowScope("sync").actions;
  };

  it("allow-listed but not approved: refused at call time, nothing reaches the server, no key is spent, nobody is asked", async () => {
    const w = await world();
    const bg = await allowed(w);
    expect(bg.decide(mcpAction("files", "upload"))).toBe("confirm");
    expect(await bg.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).toMatchObject({ status: "denied", reason: "unapproved" });
    expect(w.m.requests).toEqual([]);
    expect(await w.records.get(MCP_DEDUP_COLLECTION, "k1")).toBeUndefined();
    expect(w.confirmation.requests).toEqual([]);
    // A grant without MCP servers approves no MCP call.
    expect(await grantSync(w, [])).toMatchObject({ ok: true });
    expect(await bg.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).toMatchObject({ status: "denied", reason: "unapproved" });
    expect(toolCalls(w.m)).toBe(0);
  });

  it("an approval for another server, or one whose server was reconfigured since (another fingerprint), is refused with zero calls", async () => {
    const w = await world();
    const other = await mock({});
    await addServer(w.h, "other", other);
    const bg = await allowed(w);
    expect(await grantSync(w, ["other"])).toMatchObject({ ok: true });
    expect(await bg.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).toMatchObject({ status: "denied", reason: "unapproved" });
    expect(await grantSync(w, ["files"], 1)).toMatchObject({ ok: true });
    // The server's address changes after the user approved it: the binding fingerprint differs, so the approval does not cover it.
    const moved = await mock({ tools: [{ name: "upload", call: () => ({ text: "ok" }) }] });
    await addServer(w.h, "files", moved);
    expect(await bg.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k2" })).toMatchObject({ status: "denied", reason: "unapproved" });
    expect(toolCalls(w.m) + toolCalls(moved) + toolCalls(other)).toBe(0);
  });

  it("an approval of that server with its current configuration: the call goes ahead, once", async () => {
    const w = await world();
    const bg = await allowed(w);
    expect(await grantSync(w, ["files"])).toMatchObject({ ok: true, grant: { mcp: [{ server: "files" }] } });
    expect(await bg.mcp.callToolOnce("files", "upload", { a: 1 }, { dedupKey: "k1" })).toMatchObject({ status: "ok" });
    expect(toolCalls(w.m)).toBe(1);
    expect(w.confirmation.requests).toEqual([]);
    await w.h.connector.close("files");
  });

  it("a server replaced between the user's review and activation (same id, new address or authentication) is not granted: changed, the grant stays inactive", async () => {
    for (const replace of [async (w: Awaited<ReturnType<typeof world>>) => addServer(w.h, "files", await mock({ tools: [{ name: "upload", call: () => ({ text: "ok" }) }] })), (w: Awaited<ReturnType<typeof world>>) => addServer(w.h, "files", w.m, { kind: "bearer" }, { bearer: "t" })]) {
      const w = await world();
      const bg = await allowed(w);
      const shown = await reviewed(w, "files");
      await replace(w);
      expect(await grantReviewed(w, [shown])).toEqual({ ok: false, error: "changed" });
      expect(await w.grants.read("sync")).toMatchObject({ state: "inactive" });
      expect((await w.grants.status("sync")).active).toBe(false);
      expect(await bg.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).toMatchObject({ status: "denied", reason: "unapproved" });
      // Reviewed again as it is now, the replacement can be granted: its fingerprint is the one bound.
      const again = await reviewed(w, "files");
      expect(again.fingerprint).not.toBe(shown.fingerprint);
      expect(await grantReviewed(w, [again], 1)).toMatchObject({ ok: true, grant: { state: "active", mcp: [again] } });
    }
  });

  it("a grant naming a server that does not exist stays inactive, with the reason", async () => {
    const w = await world();
    expect(await grantSync(w, ["nowhere"])).toEqual({ ok: false, error: "mcp_unavailable" });
    expect((await w.grants.status("sync")).active).toBe(false);
  });

  it("a revoke that lands while the deduplication key is persisted sends nothing: the claim settles not_sent", async () => {
    let revoke: (() => Promise<unknown>) | undefined;
    const w = await world({}, { dedupWrap: (d) => ({ peek: (k) => d.peek(k), finish: (...a) => d.finish(...a), begin: async (k, i, s) => {
      const claim = await d.begin(k, i, s);
      await revoke?.();
      return claim;
    } }) });
    const bg = await allowed(w);
    expect(await grantSync(w, ["files"])).toMatchObject({ ok: true });
    revoke = () => w.grants.revoke("sync", { expectedRevision: 1 });
    expect(await bg.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).toMatchObject({ status: "denied", reason: "revoked" });
    expect(toolCalls(w.m)).toBe(0);
    expect(await w.records.get(MCP_DEDUP_COLLECTION, "k1")).toMatchObject({ outcome: "not_sent" });
  });

  it("interactive MCP calls are unchanged: the user is asked, the host approval is not consulted", async () => {
    const w = await world();
    expect(await w.guarded.interactive().mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).toMatchObject({ status: "ok" });
    expect(w.confirmation.requests).toHaveLength(1);
    await w.h.connector.close("files");
  });
});

describe("deduplication keys (AC-MCP-8)", () => {
  it("persists the key BEFORE the call: while the call is in flight the record is already there, pending", async () => {
    let seenDuring: unknown;
    const w = await world({
      tools: [{ name: "upload", call: () => ({ text: "ok" }) }],
    });
    w.m.options.intercept = async (r) => {
      if (r.rpc === "tools/call") seenDuring = await w.records.get(MCP_DEDUP_COLLECTION, "k1");
      return undefined;
    };
    const out = await w.guarded.interactive().mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" });
    expect(out.status).toBe("ok");
    expect(seenDuring).toMatchObject({ state: "pending", server: "files", tool: "upload" });
    expect(await w.records.get(MCP_DEDUP_COLLECTION, "k1")).toMatchObject({ state: "done", outcome: "success" });
    await w.h.connector.close("files");
  });

  it("the record holds no arguments, no result and no credential", async () => {
    const w = await world({ tools: [{ name: "upload", call: () => ({ text: "RESULT-SECRET" }) }] });
    await w.guarded.interactive().mcp.callToolOnce("files", "upload", { token: "ARG-SECRET" }, { dedupKey: "k1" });
    const stored = JSON.stringify([...w.backing.get(MCP_DEDUP_COLLECTION)!.values()]);
    expect(stored).not.toContain("ARG-SECRET");
    expect(stored).not.toContain("RESULT-SECRET");
  });

  it("a timeout after the request was sent records `unknown`, is rethrown, and is never re-sent: a re-run makes zero calls and reports the prior outcome", async () => {
    const w = await world({ intercept: (r) => (r.rpc === "tools/call" ? { hang: true } : undefined) }, { requestTimeoutMs: 300 });
    const a = w.guarded.interactive();
    await expect(a.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).rejects.toMatchObject({ kind: "connect_failed", code: "timeout", delivery: "maybe" });
    expect(toolCalls(w.m)).toBe(1);
    expect(await w.records.get(MCP_DEDUP_COLLECTION, "k1")).toMatchObject({ state: "done", outcome: "unknown" });
    const prompts = w.confirmation.requests.length;
    const again = await a.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" });
    expect(again).toMatchObject({ status: "duplicate", prior: { outcome: "unknown", server: "files", tool: "upload" } });
    expect(toolCalls(w.m)).toBe(1);
    expect(w.confirmation.requests.length).toBe(prompts); // nobody is asked about a call that will not happen
  });

  it("a redirect refused on the connection's response stream earlier does not make a later call that times out after dispatch look undelivered: unknown, the key stays spent", async () => {
    const other = await mock({});
    const w = await world({ intercept: (r) => (r.method === "GET" ? { redirect: other.url } : r.rpc === "tools/call" ? { hang: true } : undefined) }, { requestTimeoutMs: 400 });
    // The connection is made first; its standalone stream is refused at once (a redirect), long before the call.
    await w.h.connector.connect("files");
    await vi.waitFor(() => expect(w.m.requests.some((r) => r.method === "GET")).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const a = w.guarded.interactive();
    await expect(a.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).rejects.toMatchObject({ code: "timeout", delivery: "maybe" });
    expect(toolCalls(w.m)).toBe(1);
    expect(await w.records.get(MCP_DEDUP_COLLECTION, "k1")).toMatchObject({ state: "done", outcome: "unknown" });
    // the key is not free: a re-run makes no call and reports the first outcome
    expect(await a.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).toMatchObject({ status: "duplicate", prior: { outcome: "unknown" } });
    expect(toolCalls(w.m)).toBe(1);
    expect(other.requests).toEqual([]);
  });

  it("a network error after the request was sent records `unknown` too", async () => {
    const w = await world({ intercept: (r) => (r.rpc === "tools/call" ? { drop: true } : undefined) });
    await expect(w.guarded.interactive().mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).rejects.toMatchObject({ delivery: "maybe" });
    expect(await w.records.get(MCP_DEDUP_COLLECTION, "k1")).toMatchObject({ outcome: "unknown" });
    expect(await w.guarded.interactive().mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).toMatchObject({ status: "duplicate", prior: { outcome: "unknown" } });
    expect(toolCalls(w.m)).toBe(1);
  });

  it("re-running after success reports it with zero calls; a tool error is also final for its key", async () => {
    const w = await world({ tools: [{ name: "upload", call: () => ({ text: "ok" }) }, { name: "bad", call: () => ({ text: "no", isError: true }) }] });
    const a = w.guarded.interactive();
    expect((await a.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).status).toBe("ok");
    expect(await a.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).toMatchObject({ status: "duplicate", prior: { outcome: "success", interrupted: false } });
    await expect(a.mcp.callToolOnce("files", "bad", {}, { dedupKey: "k2" })).rejects.toMatchObject({ kind: "tool_error" });
    expect(await a.mcp.callToolOnce("files", "bad", {}, { dedupKey: "k2" })).toMatchObject({ status: "duplicate", prior: { outcome: "tool_error" } });
    expect(toolCalls(w.m)).toBe(2);
    await w.h.connector.close("files");
  });

  it("a request that provably never left (the server was down) frees the key; the next run sends", async () => {
    let down = true;
    const w = await world({ intercept: (r) => (down && r.rpc === "initialize" ? { status: 503 } : undefined) });
    const a = w.guarded.interactive();
    await expect(a.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).rejects.toMatchObject({ delivery: "no" });
    expect(await w.records.get(MCP_DEDUP_COLLECTION, "k1")).toMatchObject({ outcome: "not_sent" });
    expect(toolCalls(w.m)).toBe(0);
    down = false;
    expect((await a.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).status).toBe("ok");
    expect(toolCalls(w.m)).toBe(1);
    await w.h.connector.close("files");
  });

  it("a crash between the call and its record (the record stays pending) blocks the key after a restart: unknown, interrupted, zero calls", async () => {
    const backing: RecordBacking = new Map();
    const crashing = (d: McpDedup): McpDedup => ({ peek: (k) => d.peek(k), begin: (k, i) => d.begin(k, i), finish: async () => { throw new Error("process died"); } });
    const first = await world({}, { backing, dedupWrap: crashing });
    // the result still reaches the caller; only the record of it was lost
    expect((await first.guarded.interactive().mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).status).toBe("ok");
    expect(toolCalls(first.m)).toBe(1);
    // "restart": new objects over the same storage and a fresh server connection
    const second = await world({}, { backing });
    const again = await second.guarded.interactive().mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" });
    expect(again).toMatchObject({ status: "duplicate", prior: { outcome: "unknown", interrupted: true } });
    expect(toolCalls(second.m)).toBe(0);
  });

  it("two concurrent runs of the same key send once", async () => {
    const w = await world();
    const a = w.guarded.interactive();
    const results = await Promise.allSettled([a.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" }), a.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })]);
    expect(toolCalls(w.m)).toBe(1);
    expect(results.filter((r) => r.status === "fulfilled" && r.value.status === "ok")).toHaveLength(1);
    await w.h.connector.close("files");
  });

  it("the transfer example derives a stable key: running it twice sends once and reports the first outcome", async () => {
    const w = await world();
    const run = () => w.transfer.run(w.guarded.interactive(), { ref: w.ref, partName: "1.3", server: "files", tool: "upload" });
    expect((await run()).status).toBe("sent");
    expect(await run()).toMatchObject({ status: "duplicate", prior: { outcome: "success" } });
    expect(toolCalls(w.m)).toBe(1);
    await w.h.connector.close("files");
  });
});

describe("concurrent calls on one connection are judged by their own requests", () => {
  it("a call refused with 401 on its own POST frees its key (delivery no) although another call of the connection went out after it and is still unanswered; that call then succeeds", async () => {
    let started!: () => void;
    const slowStarted = new Promise<void>((resolve) => (started = resolve));
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    let refusing = true;
    const w = await world({
      tools: [
        { name: "slow", call: async () => (started(), await gate, { text: "slow done" }) },
        { name: "refused", call: () => ({ text: "now accepted" }) },
      ],
      // The refusal is held back until the other call's request has gone out and is waiting for its answer.
      intercept: async (r) => {
        if (r.tool !== "refused" || !refusing) return undefined;
        await slowStarted;
        return { status: 401 };
      },
    });
    await w.h.connector.connect("files");
    const a = w.guarded.interactive();
    const refusedRun = a.mcp.callToolOnce("files", "refused", {}, { dedupKey: "kr" }).then(() => undefined, (e: unknown) => e);
    await vi.waitFor(() => expect(w.m.requests.filter((r) => r.tool === "refused")).toHaveLength(1));
    const slow = a.mcp.callToolOnce("files", "slow", {}, { dedupKey: "ks" });
    expect(await refusedRun).toMatchObject({ kind: "unauthorized", status: 401, delivery: "no" });
    expect(await a.mcp.callToolOnce("files", "slow", {}, { dedupKey: "ks" })).toMatchObject({ status: "duplicate" }); // the running call's key is held
    finish();
    expect(await slow).toMatchObject({ status: "ok", value: { text: "slow done" } });
    // the refused call's key is free: the same key runs again, and is sent this time
    refusing = false;
    expect(await a.mcp.callToolOnce("files", "refused", {}, { dedupKey: "kr" })).toMatchObject({ status: "ok", value: { text: "now accepted" } });
    await w.h.connector.close("files");
  });
});

describe("no double send under any outcome sequence or crash point (AC-INV-3)", () => {
  type Step = "success" | "tool_error" | "timeout_before_send" | "timeout_after_send" | "network_after_send" | "crash_before_record";
  const step = fc.constantFrom<Step>("success", "tool_error", "timeout_before_send", "timeout_after_send", "network_after_send", "crash_before_record");

  it("the server gets at most one request for a key whose outcome was or may have been delivered; a re-run after success never sends again", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 5 }), async (steps) => {
        let mode: Step = "success";
        const backing: RecordBacking = new Map();
        const w = await world(
          {
            tools: [{ name: "upload", call: () => (mode === "tool_error" ? { text: "no", isError: true } : { text: "ok" }) }],
            intercept: (r) => {
              if (mode === "timeout_before_send" && r.rpc === "initialize") return { status: 503 }; // the request never reaches the tool
              if (r.rpc !== "tools/call") return undefined;
              if (mode === "timeout_after_send") return { hang: true };
              if (mode === "network_after_send") return { drop: true };
              return undefined;
            },
          },
          { backing, requestTimeoutMs: 150, dedupWrap: (d) => ({ peek: (k) => d.peek(k), begin: (k, i) => d.begin(k, i), finish: (...a) => (mode === "crash_before_record" ? Promise.reject(new Error("crash")) : d.finish(...a)) }) },
        );
        const a = w.guarded.interactive();
        let blocked = false; // the model: once an attempt may have been delivered, the key is spent
        let delivered = 0;
        for (const s of steps) {
          mode = s;
          const before = toolCalls(w.m);
          const outcome = await a.mcp.callToolOnce("files", "upload", {}, { dedupKey: "K" }).then((r) => r, (e: unknown) => e);
          const sent = toolCalls(w.m) - before;
          if (blocked) {
            expect(sent, `after a blocking outcome, step ${s}`).toBe(0);
            expect(outcome).toMatchObject({ status: "duplicate" });
          } else {
            delivered += sent;
            if (s !== "timeout_before_send") blocked = true;
          }
        }
        expect(delivered).toBeLessThanOrEqual(1);
        expect(toolCalls(w.m)).toBeLessThanOrEqual(1);
        await w.h.connector.close("files");
        await w.m.close();
        open.splice(open.indexOf(w.m), 1);
      }),
      { numRuns: 25 },
    );
  }, 120_000);
});
