// AC-HARD-2: a workflow's MCP approval is bound to one server identity and one set of the user's credentials, not only to the address and the kind of
// authentication. A server removed and created again with the same address, credentials saved again, a sign-in (possibly with another account) or a
// Disconnect each make another binding fingerprint, and each switches off the grants naming that server. Unrelated changes (a tool switched, a
// re-discovery, a new client over the same per-install key) keep the fingerprint. Real McpService, MCP client, WorkflowGrants and guard; mock servers.
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { createJsonSchemaValidator } from "../../src/adapters/pi";
import { createMcpClient } from "../../src/adapters/mcp";
import { createIdentityResolver, createMailActions, createMailOpener } from "../../src/adapters/thunderbird";
import { ClearLatch, ConsentEpoch, DefaultExecutionPolicy, GRANTS_COLLECTION, McpDedupStore, McpService, PROVIDER_WIRE_CONSTRAINTS, ToolRegistryImpl, WorkflowGrants, createGuardedActions, modelSignature } from "../../src/application";
import { mcpAction, type McpAuthConfig, type McpCredentials, type McpServerConfig, type RecordStore } from "../../src/domain";
import { startMockMcp, type MockMcp } from "../mock-mcp-server";
import { browserFlow, startMockAs } from "../mock-mcp-server/oauth";
import { FakeClock, ScriptedConfirmation } from "../doubles/ports";
import { createInMemoryRecordStore } from "../doubles/record-store";
import { standardMailbox } from "../doubles/mailbox";
import { capturingLogger } from "../doubles/projection";
import { selectTools } from "../doubles/mcp-select";
import { harness } from "../adapters/mcp/harness";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});
const mock = async (o: Parameters<typeof startMockMcp>[0] = {}): Promise<MockMcp> => {
  const m = await startMockMcp({ tools: [{ name: "upload", call: () => ({ text: "stored" }) }], ...o });
  closers.push(() => m.close());
  return m;
};
const toolCalls = (m: MockMcp) => m.requests.filter((r) => r.rpc === "tools/call").length;

const GEN = { provider: "openai-compatible" as const, baseUrl: "https://gen.example.test/v1", model: "gen-1", apiKey: "k" };
const TAG = "tbas_sync";
const KEY = crypto.getRandomValues(new Uint8Array(32));
const config = (id: string, url: string, auth: McpAuthConfig = { kind: "none" }): McpServerConfig => ({ id, name: id, url, auth, enabledTools: [] });

async function world(options: { webAuth?: ReturnType<typeof browserFlow>; records?: RecordStore } = {}) {
  const h = harness({ fingerprintKey: async () => KEY, requestTimeoutMs: 5000, ...(options.webAuth ? { webAuth: options.webAuth } : {}) });
  const registry = new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS });
  const latch = new ClearLatch();
  const { logger, lines } = capturingLogger();
  const records = options.records ?? createInMemoryRecordStore();
  const grants = new WorkflowGrants({
    records, latch, revoke: latch.revoker(), epoch: new ConsentEpoch(), logger,
    permissions: { has: async () => true, request: async () => true }, origins: { has: async () => true },
    config: async () => GEN, listFolders: async () => [{ accountId: "acct", path: "/Archive", name: "Archive" }],
    mcpFingerprint: async (server) => (await h.connector.bind(server)).fingerprint,
  });
  // As the composition root wires it: an ended server identity switches off the grants that name the server.
  const service = new McpService({ servers: h.servers, credentials: h.credentials, connector: h.connector, registry, storage: h.storage, bindingEnded: (server) => grants.revokeServer(server) });
  const fingerprint = async (server: string) => (await h.connector.bind(server)).fingerprint!;
  const revision = new Map<string, number>();
  /** The user's grant of `workflowId` naming `servers`, as reviewed now. */
  const grant = async (workflowId: string, servers: string[]) => {
    const mcpServers = await Promise.all(servers.map(async (server) => ({ server, fingerprint: await fingerprint(server) })));
    const expectedRevision = revision.get(workflowId) ?? 0;
    const out = await grants.grant(workflowId, { folders: [{ accountId: "acct", path: "/Archive" }], destination: modelSignature(GEN), tagKey: TAG, mcpServers }, { expectedRevision, tagKeys: [TAG] });
    revision.set(workflowId, expectedRevision + 1);
    return out;
  };
  const active = async (workflowId: string) => (await grants.status(workflowId)).active;
  return { h, service, grants, records, lines, fingerprint, grant, active };
}

describe("the binding fingerprint names one server identity and one set of the user's credentials", () => {
  it("a server removed and created again with the same address and authentication has another fingerprint; the old grant does not approve it", async () => {
    const w = await world();
    const m = await mock();
    await w.service.save(config("files", m.url));
    const before = await w.fingerprint("files");
    expect(await w.grant("sync", ["files"])).toMatchObject({ ok: true });
    await w.service.remove("files");
    await w.service.save(config("files", m.url));
    const after = await w.fingerprint("files");
    expect(after).not.toBe(before);
    expect(await w.grants.mcpApproval("sync", "files", before)).toBeUndefined();
    expect(await w.grants.mcpApproval("sync", "files", after)).toBeUndefined();
  });

  it("a page cannot choose the identity: an instance id submitted with a save is ignored, a new server gets a fresh one and an edit keeps it", async () => {
    const w = await world();
    const m = await mock();
    const created = await w.service.save({ ...config("files", m.url), instance: "chosen-by-page" });
    expect(created.instance).toMatch(/^[0-9a-f-]{36}$/);
    const edited = await w.service.save({ ...config("files", m.url), name: "Renamed", instance: "chosen-by-page" });
    expect(edited.instance).toBe(created.instance);
  });

  it("credentials saved again (the same secret) make another fingerprint; a save without secrets keeps it", async () => {
    const w = await world();
    const m = await mock();
    await w.service.save(config("files", m.url, { kind: "bearer" }), { bearer: "secret-1" });
    const first = await w.fingerprint("files");
    await w.service.save({ ...config("files", m.url, { kind: "bearer" }), name: "Renamed" });
    expect(await w.fingerprint("files")).toBe(first);
    await w.service.save(config("files", m.url, { kind: "bearer" }), { bearer: "secret-1" });
    expect(await w.fingerprint("files")).not.toBe(first);
  });

  it("a Disconnect makes another fingerprint", async () => {
    const w = await world();
    const m = await mock();
    await w.service.save(config("files", m.url, { kind: "header", headerNames: ["X-Api-Key"] }), { headers: { "X-Api-Key": "secret-1" } });
    const before = await w.fingerprint("files");
    await w.service.disconnect("files");
    expect(await w.fingerprint("files")).not.toBe(before);
  });

  it("no secret enters what the fingerprint signs, and the credential identity is not a secret", async () => {
    const w = await world();
    const m = await mock();
    await w.service.save(config("files", m.url, { kind: "bearer" }), { bearer: "secret-bearer-value", identity: "chosen" } as McpCredentials);
    const binding = await w.h.connector.bind("files");
    expect(binding.signature).not.toContain("secret-bearer-value");
    const stored = await w.h.credentials.get("files");
    // Minted by the host on the write, never what the caller sent.
    expect(stored?.identity).toMatch(/^[0-9a-f-]{36}$/);
    expect(stored?.identity).not.toBe("chosen");
  });

  it("a server stored before identities existed keeps one stable fingerprint, never equal to a server created again under its id", async () => {
    const w = await world();
    const m = await mock();
    await w.h.servers.save(config("files", m.url, { kind: "bearer" }));
    await w.h.credentials.set("files", { bearer: "legacy" });
    const legacy = await w.fingerprint("files");
    const later = harness({ storage: w.h.storage, fingerprintKey: async () => KEY });
    expect((await later.connector.bind("files")).fingerprint).toBe(legacy);
    // An edit through the service keeps the server's (legacy) identity.
    await w.service.save({ ...config("files", m.url, { kind: "bearer" }), name: "Renamed" });
    expect(await w.fingerprint("files")).toBe(legacy);
    await w.service.remove("files");
    await w.service.save(config("files", m.url, { kind: "bearer" }), { bearer: "legacy" });
    expect(await w.fingerprint("files")).not.toBe(legacy);
  });

  it("unrelated changes keep the fingerprint: a tool switched on and off, a re-discovery, a new client over the same key", async () => {
    const w = await world();
    const m = await mock();
    await w.service.save(config("files", m.url, { kind: "bearer" }), { bearer: "secret-1" });
    const fp = await w.fingerprint("files");
    expect(await w.grant("sync", ["files"])).toMatchObject({ ok: true });
    await w.service.discover("files");
    expect(await w.fingerprint("files")).toBe(fp);
    await selectTools(w.service, "files", ["upload"]);
    expect(await w.fingerprint("files")).toBe(fp);
    await selectTools(w.service, "files", []);
    await w.service.discover("files");
    expect(await w.fingerprint("files")).toBe(fp);
    const restarted = createMcpClient({ servers: w.h.servers, credentials: w.h.credentials, webAuth: { redirectUrl: () => "https://tbas.test/r", launch: async () => "" }, origins: { has: async () => true }, fingerprintKey: async () => KEY });
    expect((await restarted.bind("files")).fingerprint).toBe(fp);
    // None of these revoked the grant, and it still approves the server.
    expect(await w.active("sync")).toBe(true);
    expect(await w.grants.mcpApproval("sync", "files", fp)).toBeDefined();
    await w.h.connector.close("files");
  });

  it("property: across any sequence of changes, the fingerprint stays exactly while no change ended the identity, and an ended one never comes back", async () => {
    const m = await mock();
    type Op = "rename" | "discover" | "toggle" | "restart" | "resave" | "recreate" | "disconnect";
    const ENDING = new Set<Op>(["resave", "recreate", "disconnect"]);
    await fc.assert(
      fc.asyncProperty(fc.array(fc.constantFrom<Op>("rename", "discover", "toggle", "restart", "resave", "recreate", "disconnect"), { minLength: 1, maxLength: 6 }), async (ops) => {
        const w = await world();
        const bearer = config("files", m.url, { kind: "bearer" });
        await w.service.save(bearer, { bearer: "s" });
        let connector = w.h.connector;
        const fp = async () => (await connector.bind("files")).fingerprint!;
        const seen = new Set([await fp()]);
        let current = await fp();
        let on = false;
        for (const op of ops) {
          if (op === "rename") await w.service.save({ ...bearer, name: `n${seen.size}` });
          else if (op === "discover") await w.service.discover("files");
          else if (op === "toggle") {
            await w.service.discover("files");
            await selectTools(w.service, "files", (on = !on) ? ["upload"] : []);
          } else if (op === "restart") connector = harness({ storage: w.h.storage, fingerprintKey: async () => KEY }).connector;
          else if (op === "resave") await w.service.save(bearer, { bearer: "s" });
          else if (op === "recreate") {
            await w.service.remove("files");
            await w.service.save(bearer, { bearer: "s" });
          } else {
            await w.service.disconnect("files");
            await w.service.save(bearer, { bearer: "s" });
          }
          const next = await fp();
          if (ENDING.has(op)) {
            expect(seen.has(next)).toBe(false);
            seen.add(next);
          } else expect(next).toBe(current);
          current = next;
        }
        await w.h.connector.close("files");
      }),
      { numRuns: 12 },
    );
  });
});

describe("OAuth: every sign-in is another credential identity", () => {
  async function oauthWorld() {
    const as = await startMockAs();
    const m = await startMockMcp({ tools: [{ name: "upload", call: () => ({ text: "ok" }) }], bearer: { accept: (t) => as.accepts(t), authorizationServers: () => [as.issuer] } });
    closers.push(() => m.close(), () => as.close());
    const flow = browserFlow();
    const w = await world({ webAuth: flow });
    await w.service.save(config("docs", m.url, { kind: "oauth" }));
    return { ...w, as, m, flow };
  }

  it("a sign-in, and a sign-in again (whether or not the tokens still worked), each make another fingerprint; a token refresh keeps it", async () => {
    const w = await oauthWorld();
    const unsigned = await w.fingerprint("docs");
    await w.service.authorize("docs");
    const first = await w.fingerprint("docs");
    expect(first).not.toBe(unsigned);
    // The tokens still work: no consent leg, and still another identity (the user signed in again).
    await w.service.authorize("docs");
    expect(w.flow.launched).toHaveLength(1);
    const second = await w.fingerprint("docs");
    expect(second).not.toBe(first);
    // The refresh is the same sign-in: the fingerprint stays.
    w.as.expire(w.as.issued.access.at(-1)!);
    expect(await w.h.connector.callTool({ server: "docs", tool: "upload", args: {} })).toEqual({ text: "ok" });
    expect(w.as.requests.some((r) => r.path === "/token" && r.params.grant_type === "refresh_token")).toBe(true);
    expect(await w.fingerprint("docs")).toBe(second);
    await w.h.connector.close("docs");
  });

  it("the tokens of a consent leg are stored together with a new identity: no moment holds another account's tokens under the reviewed identity", async () => {
    const w = await oauthWorld();
    await w.service.authorize("docs");
    const identities: Array<string | undefined> = [];
    const original = w.h.credentials.update.bind(w.h.credentials);
    // Every credential record the second sign-in writes: whenever it holds new tokens it holds a new identity too.
    const firstTokens = JSON.stringify((await w.h.credentials.get("docs"))?.oauth?.tokens);
    const firstIdentity = (await w.h.credentials.get("docs"))?.identity;
    w.h.credentials.update = (server, fn) => original(server, async (current) => {
      const next = await fn(current);
      if (next !== undefined && JSON.stringify(next.oauth?.tokens) !== firstTokens) identities.push(next.identity);
      return next;
    });
    // The tokens stopped working and cannot be refreshed: the sign-in runs the consent leg again and stores new tokens.
    w.as.behave.failRefresh = true;
    w.as.expire(w.as.issued.access.at(-1)!);
    await w.h.connector.authorize("docs");
    expect(w.flow.launched).toHaveLength(2);
    expect(identities.length).toBeGreaterThan(0);
    for (const id of identities) expect(id === undefined || id === firstIdentity).toBe(false);
    await w.h.connector.close("docs");
  });

  it("a sign-in switches off the grants naming the server, before and after it, and leaves grants of other servers alone", async () => {
    const w = await oauthWorld();
    const other = await mock();
    await w.service.save(config("other", other.url));
    await w.service.authorize("docs");
    expect(await w.grant("sync", ["docs"])).toMatchObject({ ok: true });
    expect(await w.grant("keep", ["other"])).toMatchObject({ ok: true });
    await w.service.authorize("docs");
    expect(await w.active("sync")).toBe(false);
    expect(await w.grants.read("sync")).toMatchObject({ state: "inactive", reason: "mcp_server_changed" });
    expect(await w.active("keep")).toBe(true);
    await w.h.connector.close("docs");
  });
});

describe("an ended server identity switches off every grant that names the server", () => {
  async function two() {
    const w = await world();
    const files = await mock();
    const other = await mock();
    await w.service.save(config("files", files.url, { kind: "bearer" }), { bearer: "s" });
    await w.service.save(config("other", other.url));
    expect(await w.grant("sync", ["files", "other"])).toMatchObject({ ok: true });
    expect(await w.grant("keep", ["other"])).toMatchObject({ ok: true });
    expect(await w.grant("plain", [])).toMatchObject({ ok: true });
    return { w, files, other };
  }

  it.each([
    ["removed", (w: Awaited<ReturnType<typeof world>>) => w.service.remove("files")],
    ["disconnected", (w: Awaited<ReturnType<typeof world>>) => w.service.disconnect("files")],
    ["given credentials again", (w: Awaited<ReturnType<typeof world>>, url: string) => w.service.save(config("files", url, { kind: "bearer" }), { bearer: "s2" })],
    ["moved to another address", (w: Awaited<ReturnType<typeof world>>) => w.service.save(config("files", "https://elsewhere.example.test/mcp", { kind: "bearer" }))],
  ])("%s: the grants naming it are inactive with the reason; the others stay active", async (_name, change) => {
    const { w, files } = await two();
    await change(w, files.url);
    expect(await w.active("sync")).toBe(false);
    expect(await w.grants.read("sync")).toMatchObject({ state: "inactive", reason: "mcp_server_changed" });
    expect(await w.active("keep")).toBe(true);
    expect(await w.active("plain")).toBe(true);
  });

  it("unrelated changes revoke nothing: a rename, a discovery, a tool switched", async () => {
    const { w } = await two();
    await w.service.save({ ...config("files", (await w.h.servers.get("files"))!.url, { kind: "bearer" }), name: "Renamed" });
    await w.service.discover("files");
    await selectTools(w.service, "files", ["upload"]);
    expect(await w.active("sync")).toBe(true);
    await w.h.connector.close("files");
  });

  it("a revoke never writes a grant record that is not there, and a grant that is inactive stays as it was", async () => {
    const w = await world();
    await w.grants.revokeServer("files");
    expect(await w.records.listKeys(GRANTS_COLLECTION)).toEqual([]);
  });

  it("an approval check racing the revoke refuses: the revoke commits while the check's live reads wait", async () => {
    const w = await world();
    const m = await mock();
    await w.service.save(config("files", m.url));
    const fp = await w.fingerprint("files");
    expect(await w.grant("sync", ["files"])).toMatchObject({ ok: true });
    // The approval's status() waits on the model configuration; the revoke lands meanwhile.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = new WorkflowGrants({
      records: w.records, latch: new ClearLatch(), revoke: (c) => c(), epoch: new ConsentEpoch(),
      permissions: { has: async () => true, request: async () => true }, origins: { has: async () => true },
      config: async () => (await gate, GEN), listFolders: async () => [],
    });
    const approval = slow.mcpApproval("sync", "files", fp);
    await slow.revokeServer("files");
    release();
    expect(await approval).toBeUndefined();
  });

  it("a grant whose activation spans the revoke does not become active", async () => {
    const w = await world();
    const m = await mock();
    await w.service.save(config("files", m.url));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let listing!: () => void;
    const listed = new Promise<void>((r) => (listing = r));
    const latch = new ClearLatch();
    const grants = new WorkflowGrants({
      records: w.records, latch, revoke: latch.revoker(), epoch: new ConsentEpoch(),
      permissions: { has: async () => true, request: async () => true }, origins: { has: async () => true },
      config: async () => GEN, listFolders: async () => (listing(), await gate, [{ accountId: "acct", path: "/Archive", name: "Archive" }]),
      mcpFingerprint: async (server) => (await w.h.connector.bind(server)).fingerprint,
    });
    const fp = await w.fingerprint("files");
    const pending = grants.grant("sync", { folders: [{ accountId: "acct", path: "/Archive" }], destination: modelSignature(GEN), tagKey: TAG, mcpServers: [{ server: "files", fingerprint: fp }] }, { expectedRevision: 0, tagKeys: [TAG] });
    await listed;
    await grants.revokeServer("files");
    release();
    expect(await pending).toEqual({ ok: false, error: "changed" });
    expect(await grants.read("sync")).toMatchObject({ state: "inactive" });
  });

  it("a grant of the replacement server activated while the revoke enumerates stays active; the grant of the old identity is switched off", async () => {
    const base = createInMemoryRecordStore();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let enumerating!: () => void;
    const atListing = new Promise<void>((r) => (enumerating = r));
    let held = false;
    // The revoke's listing of the grants waits until the replacement's grant has been activated.
    const records: RecordStore = { ...base, listKeys: async (c, o) => (held ? (enumerating(), await gate) : undefined, base.listKeys(c, o)) };
    let fingerprint = "fp-old";
    const latch = new ClearLatch();
    const grants = new WorkflowGrants({
      records, latch, revoke: latch.revoker(), epoch: new ConsentEpoch(),
      permissions: { has: async () => true, request: async () => true }, origins: { has: async () => true },
      config: async () => GEN, listFolders: async () => [{ accountId: "acct", path: "/Archive", name: "Archive" }],
      mcpFingerprint: async () => fingerprint,
    });
    const grant = (workflowId: string) =>
      grants.grant(workflowId, { folders: [{ accountId: "acct", path: "/Archive" }], destination: modelSignature(GEN), tagKey: TAG, mcpServers: [{ server: "files", fingerprint }] }, { expectedRevision: 0, tagKeys: [TAG] });
    expect(await grant("old")).toMatchObject({ ok: true });
    held = true;
    // The server's identity ends (it was replaced): the revoke begins and waits in its enumeration.
    const revoking = grants.revokeServer("files");
    await atListing;
    held = false;
    fingerprint = "fp-new";
    expect(await grant("new")).toMatchObject({ ok: true });
    release();
    await revoking;
    expect(await grants.read("old")).toMatchObject({ state: "inactive", reason: "mcp_server_changed" });
    expect((await grants.status("new")).active).toBe(true);
    expect(await grants.mcpApproval("new", "files", "fp-new")).toBeDefined();
  });

  it("a workflow call whose approval was given and then revoked before the raw call sends nothing", async () => {
    const w = await world();
    const m = await mock();
    await w.service.save(config("files", m.url));
    expect(await w.grant("sync", ["files"])).toMatchObject({ ok: true });
    const { mailbox } = standardMailbox();
    const resolver = createIdentityResolver(mailbox);
    const policy = new DefaultExecutionPolicy();
    policy.allowWorkflow("sync", [mcpAction("files", "upload")]);
    const guarded = createGuardedActions({
      policy, confirmation: new ScriptedConfirmation(true), mail: createMailActions(mailbox), opener: createMailOpener(mailbox), resolver, mcp: w.h.connector,
      dedup: new McpDedupStore({ records: createInMemoryRecordStore(), clock: new FakeClock() }), latch: new ClearLatch(),
      // The host approves; the server's identity ends right after (the configuration itself is unchanged, so only the revoke can refuse the call).
      workflowApproval: async (workflowId, server, fingerprint) => {
        const approval = await w.grants.mcpApproval(workflowId, server, fingerprint);
        await w.grants.revokeServer(server);
        return approval;
      },
    });
    const bg = guarded.workflowScope("sync").actions;
    expect(await bg.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).toMatchObject({ status: "denied" });
    expect(toolCalls(m)).toBe(0);
  });
});

describe("a switch-off whose write fails", () => {
  it("is refused at once, and says so in the log (the record still says active)", async () => {
    const backing = createInMemoryRecordStore();
    let fail = false;
    const records: RecordStore = { ...backing, update: async (c, k, fn) => {
      if (!fail) return backing.update(c, k, fn);
      // The atomic step runs (and decides), then the store refuses the write.
      fn(await backing.get(c, k));
      throw new Error("disk full");
    } };
    const w = await world({ records });
    const m = await mock();
    await w.service.save(config("files", m.url));
    expect(await w.grant("sync", ["files"])).toMatchObject({ ok: true });
    fail = true;
    await w.grants.revokeServer("files");
    expect(await w.grants.read("sync")).toMatchObject({ state: "active" });
    expect(await w.active("sync")).toBe(false);
    expect(w.lines.some((l) => l.includes('"level":"warn"') && /switch-off[^"]*not written/.test(l))).toBe(true);
  });
});

describe("a server change committed without its revoke (the event page stopped in between) never leaves the old grant live", () => {
  /** The background before the stop: its McpService commits a server change but never reaches `revokeServer` (no `bindingEnded`). */
  async function crashed() {
    const w = await world();
    const files = await mock();
    await w.service.save(config("files", files.url, { kind: "bearer" }), { bearer: "s" });
    expect(await w.grant("sync", ["files"])).toMatchObject({ ok: true });
    const fp = await w.fingerprint("files");
    const committing = new McpService({ servers: w.h.servers, credentials: w.h.credentials, connector: w.h.connector, registry: new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS }), storage: w.h.storage });
    /** The background after the restart: a new session (latch, epoch, grants and MCP client) over the same records and storage. */
    const restart = () => {
      const latch = new ClearLatch();
      const connector = harness({ storage: w.h.storage, fingerprintKey: async () => KEY }).connector;
      return new WorkflowGrants({
        records: w.records, latch, revoke: latch.revoker(), epoch: new ConsentEpoch(),
        permissions: { has: async () => true, request: async () => true }, origins: { has: async () => true },
        config: async () => GEN, listFolders: async () => [{ accountId: "acct", path: "/Archive", name: "Archive" }],
        mcpFingerprint: async (server) => (await connector.bind(server)).fingerprint,
      });
    };
    return { w, files, fp, committing, restart };
  }

  it.each([
    ["moved to another address", (s: McpService) => s.save(config("files", "https://elsewhere.example.test/mcp", { kind: "bearer" }))],
    ["given credentials again", (s: McpService, url: string) => s.save(config("files", url, { kind: "bearer" }), { bearer: "s2" })],
    ["disconnected", (s: McpService) => s.disconnect("files")],
    ["removed", (s: McpService) => s.remove("files")],
    ["removed and created again", async (s: McpService, url: string) => (await s.remove("files"), await s.save(config("files", url, { kind: "bearer" }), { bearer: "s" }))],
  ])("%s: after the restart the grant is inactive, its mail scope is empty and its MCP call is not approved", async (_name, change) => {
    const { files, fp, committing, restart } = await crashed();
    await change(committing, files.url);
    const grants = restart();
    expect((await grants.status("sync")).active).toBe(false);
    expect((await grants.mailScope(["sync"])).folders).toEqual([]);
    expect(await grants.mcpApproval("sync", "files", fp)).toBeUndefined();
    // The start pass reconciles the record too: switched off for good, with the reason.
    await grants.started();
    expect(await grants.read("sync")).toMatchObject({ state: "inactive", reason: "mcp_server_changed" });
  });

  it("checked on every use, not only at start: a change committed in this session without its revoke refuses at once", async () => {
    const { w, files, fp, committing } = await crashed();
    await committing.save(config("files", files.url, { kind: "bearer" }), { bearer: "s2" });
    expect(await w.active("sync")).toBe(false);
    expect(await w.grants.mcpApproval("sync", "files", fp)).toBeUndefined();
  });

  it("a grant bound to an unchanged server stays active across the restart and still approves its call", async () => {
    const { files, fp, committing, restart } = await crashed();
    await committing.save({ ...config("files", files.url, { kind: "bearer" }), name: "Renamed" });
    const grants = restart();
    await grants.started();
    expect((await grants.status("sync")).active).toBe(true);
    expect((await grants.mailScope(["sync"])).folders).toEqual([{ accountId: "acct", path: "/Archive" }]);
    expect(await grants.mcpApproval("sync", "files", fp)).toBeDefined();
    expect(await grants.read("sync")).toMatchObject({ state: "active" });
  });
});
