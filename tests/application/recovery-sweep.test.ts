// Class xvi, beyond the job runner and the wizard: every other rollback or recovery path that can itself fail partway.
//  - MCP save: the configuration is written, then the credentials; a credentials failure puts the configuration back (or says it is saved, when it cannot);
//  - MCP disconnect: the tools leave the registry before the cache is removed, so a failed cache write leaves no callable tool of a disconnected server;
//  - projection: a ledger write that fails after the outcome is decided never replaces the outcome (the ledger on disk is a superset, which cleanup handles);
//  - saving the embedding endpoint: a failed re-check of the new-mail opt-in is said, not silently dropped;
//  - clear all: a delete step that fails says it may have done part of its work.
import { describe, expect, it } from "vitest";
import { createJsonSchemaValidator } from "../../src/adapters/pi";
import { FUTURE_INDEXING_KEY, LEDGER_KEY, MCP_CREDENTIALS_PREFIX, MCP_TOOLS_PREFIX, McpPartialSaveError, McpServerStore, McpService, PROJECTION_COLLECTION, PROVIDER_WIRE_CONSTRAINTS, ProjectionServiceImpl, RECHECK_FAILED_NOTE, ToolRegistryImpl, createMcpCredentialStore, describeMcpSaveFailure, namespacedToolName } from "../../src/application";
import type { McpConnector, McpServerConfig, McpToolInfo, SettingsStorage } from "../../src/domain";
import { messageBox, projectionHarness, refsFor } from "../doubles/projection";
import { ScriptedConfirmation } from "../doubles/ports";
import { MemorySettingsStorage } from "../doubles/settings-storage";
import { discoverAndSelect } from "../doubles/mcp-select";
import { settle, world } from "./onboarding-rig";

const TOOLS = (server: string): McpToolInfo[] => ["alpha", "beta"].map((name) => ({ server, name, inputSchema: { type: "object", properties: {} } }));
const CONFIG: McpServerConfig = { id: "s1", name: "S1", url: "https://a.example/mcp", auth: { kind: "bearer" }, enabledTools: [] };

/** A settings storage whose writes and removals fail where `rule(op, key, nth)` says so (a rejected call changes nothing, like a failed storage write). */
class FlakyStorage extends MemorySettingsStorage {
  rule: ((op: "set" | "remove", key: string, nth: number) => boolean) | undefined;
  readonly #counts = new Map<string, number>();
  #check(op: "set" | "remove", key: string) {
    const nth = (this.#counts.get(`${op}:${key}`) ?? 0) + 1;
    this.#counts.set(`${op}:${key}`, nth);
    if (this.rule?.(op, key, nth)) throw new Error("storage write failed");
  }
  override async set(key: string, value: unknown) {
    this.#check("set", key);
    return super.set(key, value);
  }
  override async remove(key: string) {
    this.#check("remove", key);
    return super.remove(key);
  }
}

function mcpWorld() {
  const storage = new FlakyStorage();
  const servers = new McpServerStore({ storage });
  const credentials = createMcpCredentialStore(storage);
  const registry = new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS });
  const connector: McpConnector = {
    connect: async () => ({ name: "x", version: "1", protocolVersion: "2025-06-18", capabilities: ["tools"] }),
    authorize: async () => undefined,
    close: async () => undefined,
    callTool: async () => ({ text: "" }),
    bind: async (server) => ({ generation: 0, signature: server, origin: "https://mcp.example.test" }),
    listTools: async (server) => TOOLS(server),
  };
  const service = new McpService({ servers, credentials, connector, registry, storage });
  return { storage, servers, credentials, registry, service, names: () => registry.list().map((t) => t.name) };
}
const credentialKey = (id: string) => MCP_CREDENTIALS_PREFIX + id;

describe("MCP save: the configuration and the credentials are one operation to the user", () => {
  it("a NEW server whose credentials cannot be stored is not left saved: it is removed again, and the original error is raised", async () => {
    const w = mcpWorld();
    w.storage.rule = (op, key) => op === "set" && key.startsWith(MCP_CREDENTIALS_PREFIX);
    await expect(w.service.save(CONFIG, { bearer: "secret-token-1234" })).rejects.toThrow("storage write failed");
    expect(await w.service.list()).toEqual([]);
    expect(await w.credentials.get("s1")).toBeUndefined();
  });

  it("an existing server moved to another address whose credentials cannot be stored goes back to what it was, disconnected (its old credentials never follow it)", async () => {
    const w = mcpWorld();
    await w.service.save(CONFIG, { bearer: "old-token-123456" });
    await discoverAndSelect(w.service, "s1", "all");
    expect(w.names()).toHaveLength(2);
    w.storage.rule = (op, key) => op === "set" && key.startsWith(MCP_CREDENTIALS_PREFIX);
    await expect(w.service.save({ ...CONFIG, url: "https://b.example/mcp" }, { bearer: "new-token-123456" })).rejects.toThrow("storage write failed");
    const [config] = await w.service.list();
    expect(config).toMatchObject({ id: "s1", url: "https://a.example/mcp" }); // the address it had
    expect(await w.credentials.get("s1")).toBeUndefined(); // what the move dropped is dropped: disconnected, not holding anything of the other address
    expect(w.names()).toEqual([]);
  });

  it("when the configuration cannot be put back either, the error says the server IS saved and its credentials are not", async () => {
    const w = mcpWorld();
    await w.service.save({ ...CONFIG, auth: { kind: "none" } });
    const serverKey = [...(await w.storage.keys())].find((k) => !k.startsWith(MCP_CREDENTIALS_PREFIX) && !k.startsWith(MCP_TOOLS_PREFIX))!;
    w.storage.rule = (op, key, nth) => (op === "set" && key.startsWith(MCP_CREDENTIALS_PREFIX)) || (op === "set" && key === serverKey && nth > 2); // the save's own write passes, the put-back fails
    const error = await w.service.save({ ...CONFIG, url: "https://a.example/other" }, { bearer: "new-token-123456" }).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(McpPartialSaveError);
    expect(describeMcpSaveFailure(error)).toEqual({ status: "failed", message: "The server was saved, but its credentials could not be stored. Enter them again." });
    expect((await w.service.list())[0]).toMatchObject({ url: "https://a.example/other" });
  });
});

describe("MCP disconnect: no tool of a disconnected server stays callable when the cache write fails", () => {
  it("the cache removal fails, the registry is already empty", async () => {
    const w = mcpWorld();
    await w.service.save(CONFIG, { bearer: "old-token-123456" });
    await discoverAndSelect(w.service, "s1", "all");
    expect(w.names()).toEqual([namespacedToolName("s1", "alpha"), namespacedToolName("s1", "beta")]);
    w.storage.rule = (op, key) => op === "remove" && key === MCP_TOOLS_PREFIX + "s1";
    await expect(w.service.disconnect("s1")).rejects.toThrow("storage write failed");
    expect(w.names()).toEqual([]);
    expect(w.service.registeredTools("s1")).toEqual([]);
    expect(await w.credentials.get("s1")).toBeUndefined(); // the credentials went first
  });
});

describe("projection: a ledger write that fails after the outcome is decided does not replace the outcome", () => {
  const failing = (h: ReturnType<typeof projectionHarness>, rule: (op: "put" | "delete", nth: number) => boolean) => {
    const counts = { put: 0, delete: 0 };
    const records = {
      ...h.records,
      put: async (collection: string, key: string, value: Parameters<typeof h.records.put>[2]) => {
        if (collection === PROJECTION_COLLECTION && key === LEDGER_KEY && rule("put", ++counts.put)) throw new Error("ledger write failed");
        return h.records.put(collection, key, value);
      },
      delete: async (collection: string, key: string) => {
        if (collection === PROJECTION_COLLECTION && key === LEDGER_KEY && rule("delete", ++counts.delete)) throw new Error("ledger delete failed");
        return h.records.delete(collection, key);
      },
    };
    return new ProjectionServiceImpl({ records, resolver: h.resolver, permissions: h.permissions, clock: h.clock });
  };

  it("tagging succeeded and the `applied` marker cannot be written: the outcome is still `projected`, and the ledger still names every tagged message for cleanup", async () => {
    const { mailbox, uids } = messageBox(3);
    const h = projectionHarness({ mailbox });
    const service = failing(h, (op, nth) => op === "put" && nth === 2); // 1: applying, 2: applied
    const refs = await refsFor(h, uids);
    expect(await service.project(h.actions, { refs })).toMatchObject({ status: "projected", tagged: 3 });
    expect(await service.ledger()).toHaveLength(3);
    expect(await service.cleanup(h.actions)).toMatchObject({ removed: 3, remaining: 0 });
  });

  it("the user declined and the ledger cannot be written back: the outcome is still `declined`, and a later cleanup of the superset is harmless", async () => {
    const { mailbox, uids } = messageBox(2);
    const h = projectionHarness({ mailbox, confirmation: new ScriptedConfirmation(false) });
    const service = failing(h, (op, nth) => op === "delete" && nth === 1); // the write that takes this run back out of the ledger
    const refs = await refsFor(h, uids);
    expect(await service.project(h.actions, { refs })).toMatchObject({ status: "declined" });
    expect(mailbox.tagFolderMembers("tbas_result")).toEqual([]); // nothing was tagged
    expect(await service.cleanup(h.actions)).toMatchObject({ failed: 0, remaining: 0 }); // the stale ledger names untagged messages: removing a tag they do not carry is a no-op
  });
});

describe("saving the embedding endpoint says when the new-mail setting could not be re-checked", () => {
  it("the save stands, and the message says the opt-in was not re-checked", async () => {
    const gates = { failFuture: false };
    const w = world();
    const flaky: SettingsStorage = {
      get: (k) => (gates.failFuture && k === FUTURE_INDEXING_KEY ? Promise.reject(new Error("read failed")) : w.storage.get(k)),
      keys: () => w.storage.keys(),
      remove: (k) => w.storage.remove(k),
      set: (k, v) => w.storage.set(k, v),
      setMany: (items) => w.storage.setMany(items),
    };
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    const background = w.startBackground({ settingsStorage: flaky });
    const page = w.startPage();
    const config = { ...w.defaultEmbedding, model: "emb-2" };
    w.origins.granted.add("https://emb.example.test/*");
    const ok = await page.setup.saveModel("embedding", config);
    expect(ok).toMatchObject({ status: "saved" });
    expect((ok as { message: string }).message).not.toContain(RECHECK_FAILED_NOTE);
    gates.failFuture = true;
    const noted = await page.setup.saveModel("embedding", { ...config, model: "emb-3" });
    expect(noted).toMatchObject({ status: "saved" });
    expect((noted as { message: string }).message).toContain(RECHECK_FAILED_NOTE);
    await settle(background);
  });
});
