// AC-MCP-6: Disconnect and remove tear the server down locally first; the session DELETE is best effort and bounded. A server
// that accepts the DELETE and never answers cannot hold the caller, the credentials, the tools or the per-server queue.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createJsonSchemaValidator } from "../../src/adapters/pi";
import { McpService, PROVIDER_WIRE_CONSTRAINTS, ToolRegistryImpl, namespacedToolName } from "../../src/application";
import { harness } from "../adapters/mcp/harness";
import { discoverAndSelect } from "../doubles/mcp-select";
import { startMockMcp, type MockMcp } from "../mock-mcp-server";

const open: MockMcp[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((m) => m.close()));
});

const BOUND_MS = 400; // the request timeout; the session DELETE is bounded by the shorter of it and 5 s

async function world() {
  const deletes: Array<{ authorization: string | null; storedCredentials: unknown }> = [];
  let hangDelete = true;
  let deleteArrived!: () => void;
  const arrived = new Promise<void>((resolve) => (deleteArrived = resolve));
  const h = harness({ requestTimeoutMs: BOUND_MS });
  const m = await startMockMcp({
    tools: [{ name: "echo", call: () => ({ text: "ok" }) }],
    intercept: async (r) => {
      if (r.method !== "DELETE" || !hangDelete) return undefined;
      deletes.push({ authorization: r.authorization, storedCredentials: await h.credentials.get("s1") });
      deleteArrived();
      return { hang: true }; // accepts the DELETE and never answers
    },
  });
  open.push(m);
  const registry = new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS });
  const service = new McpService({ servers: h.servers, credentials: h.credentials, connector: h.connector, registry, storage: h.storage });
  await service.save({ id: "s1", name: "S1", url: m.url, auth: { kind: "bearer" }, enabledTools: [] }, { bearer: "old-token-1234" });
  await discoverAndSelect(service, "s1", "all");
  expect(registry.list().map((t) => t.name)).toContain(namespacedToolName("s1", "echo"));
  return { h, m, registry, service, deletes, arrived, allowDelete: () => (hangDelete = false) };
}

const timed = async <T>(p: Promise<T>): Promise<{ value: T; ms: number }> => {
  const t0 = Date.now();
  const value = await p;
  return { value, ms: Date.now() - t0 };
};

describe("a session DELETE that is never answered", () => {
  it("disconnect completes within the bound; the credentials, tools and cache are gone, and the next save and discovery work", async () => {
    const w = await world();
    const { ms } = await timed(w.service.disconnect("s1"));
    expect(ms).toBeLessThan(BOUND_MS + 2_000);
    expect(w.deletes).toHaveLength(1); // the server did get the DELETE
    expect(await w.h.credentials.get("s1")).toBeUndefined();
    expect(w.registry.list().map((t) => t.name)).not.toContain(namespacedToolName("s1", "echo"));
    expect(w.service.registeredTools("s1")).toEqual([]);
    // the DELETE went to the old origin with the old key at most, never with anything newer
    expect([null, "Bearer old-token-1234"]).toContain(w.deletes[0]!.authorization);
    // the per-server queue proceeds: a following save, and a connection with the new key, work
    w.allowDelete();
    const next = await timed(w.service.save({ id: "s1", name: "S1", url: w.m.url, auth: { kind: "bearer" }, enabledTools: [] }, { bearer: "new-token-5678" }));
    expect(next.ms).toBeLessThan(BOUND_MS);
    expect((await w.h.connector.callTool({ server: "s1", tool: "echo", args: {} })).text).toBe("ok");
    expect(w.m.requests.filter((r) => r.rpc === "tools/call").at(-1)!.authorization).toBe("Bearer new-token-5678");
    await w.h.connector.close("s1");
  });

  it("the local teardown does not wait for the network: while the DELETE is unanswered, the credentials and tools are already gone", async () => {
    const w = await world();
    let settled = false;
    const disconnecting = w.service.disconnect("s1").then(() => (settled = true));
    await w.arrived;
    await vi.waitFor(async () => expect(await w.h.credentials.get("s1")).toBeUndefined(), { timeout: BOUND_MS / 2, interval: 5 });
    expect(w.registry.list().map((t) => t.name)).not.toContain(namespacedToolName("s1", "echo"));
    expect(settled).toBe(false); // the bounded close is still being awaited
    await disconnecting;
  });

  it("remove completes within the bound and leaves nothing behind", async () => {
    const w = await world();
    const { ms } = await timed(w.service.remove("s1"));
    expect(ms).toBeLessThan(BOUND_MS + 2_000);
    expect(await w.service.list()).toEqual([]);
    expect(await w.h.credentials.get("s1")).toBeUndefined();
    expect(w.registry.list().map((t) => t.name)).not.toContain(namespacedToolName("s1", "echo"));
    w.allowDelete();
    await w.service.save({ id: "s1", name: "S1", url: w.m.url, auth: { kind: "none" }, enabledTools: [] });
    expect((await w.service.list()).map((s) => s.id)).toEqual(["s1"]);
  });

  it("closing the connection directly is bounded too, and the next call starts a new session", async () => {
    const w = await world();
    const { ms } = await timed(w.h.connector.close("s1"));
    expect(ms).toBeLessThan(BOUND_MS + 2_000);
    w.allowDelete();
    expect((await w.h.connector.callTool({ server: "s1", tool: "echo", args: {} })).text).toBe("ok");
    expect(w.m.requests.filter((r) => r.rpc === "initialize")).toHaveLength(2);
    await w.h.connector.close("s1");
  });
});
