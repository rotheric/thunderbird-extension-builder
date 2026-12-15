// AC-MCP-4 / AC-MCP-6: a connection belongs to the configuration it was made for. A pending connection is not reused for another
// endpoint, `close` abandons it, and a connection made for an old endpoint never sends what was stored for a new one.
import { afterEach, describe, expect, it } from "vitest";
import { McpError } from "../../../src/domain";
import { startMockMcp, type MockMcp } from "../../mock-mcp-server";
import { addServer, harness } from "./harness";

const open: MockMcp[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((m) => m.close()));
});
const mock = async (o: Parameters<typeof startMockMcp>[0]) => {
  const m = await startMockMcp(o);
  open.push(m);
  return m;
};
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};
const outcome = <T>(p: Promise<T>): Promise<T | McpError> => p.then((v) => v, (e: unknown) => e as McpError);

describe("a connection that is still initializing when the configuration changes", () => {
  it("is not reused: the next call uses the new endpoint, and the new credentials never reach the old origin", async () => {
    const initializing = deferred();
    const release = deferred();
    const oldServer = await mock({
      tools: [{ name: "echo", call: () => ({ text: "from the old server" }) }],
      intercept: async (r) => {
        if (r.rpc === "initialize") {
          initializing.resolve();
          await release.promise; // the old connection is held in its initialization
        }
        return undefined;
      },
    });
    const newServer = await mock({ tools: [{ name: "echo", call: () => ({ text: "from the new server" }) }] });
    const h = harness({ requestTimeoutMs: 10_000 });
    await addServer(h, "a", oldServer, { kind: "bearer" }, { bearer: "old-token-1234" });

    const original = outcome(h.connector.callTool({ server: "a", tool: "echo", args: {} }));
    await initializing.promise;
    // The user moves the server: new endpoint, new key.
    await h.servers.save({ id: "a", name: "a", url: newServer.url, auth: { kind: "bearer" }, enabledTools: [] });
    await h.credentials.set("a", { bearer: "new-token-5678" });
    expect((await h.connector.callTool({ server: "a", tool: "echo", args: {} })).text).toBe("from the new server");

    release.resolve(); // the old initialization may now go on
    expect(await original).toMatchObject({ kind: "connect_failed", code: "superseded", delivery: "no" });
    await new Promise((resolve) => setTimeout(resolve, 150)); // anything it still tried to send has been sent by now

    expect(JSON.stringify(oldServer.requests)).not.toContain("new-token-5678");
    expect(oldServer.calls).toEqual([]);
    expect(newServer.calls).toHaveLength(1);
    expect(newServer.requests.every((r) => r.authorization === "Bearer new-token-5678")).toBe(true);
    await h.connector.close("a");
  });

  it("close() abandons it: the waiting call fails at once and the next call connects afresh", async () => {
    const initializing = deferred();
    const release = deferred();
    const m = await mock({
      tools: [{ name: "echo", call: () => ({ text: "ok" }) }],
      intercept: async (r) => {
        if (r.rpc === "initialize") {
          initializing.resolve();
          await release.promise;
        }
        return undefined;
      },
    });
    const h = harness({ requestTimeoutMs: 10_000 });
    await addServer(h, "a", m);
    const first = outcome(h.connector.connect("a"));
    await initializing.promise;
    await h.connector.close("a");
    const settled = await Promise.race([first, new Promise<string>((resolve) => setTimeout(() => resolve("still pending"), 1500))]);
    expect(settled).toMatchObject({ code: "superseded" });
    release.resolve();
    expect((await h.connector.callTool({ server: "a", tool: "echo", args: {} })).text).toBe("ok");
    expect(m.requests.filter((r) => r.rpc === "initialize")).toHaveLength(2); // its own session, not the abandoned one
    await h.connector.close("a");
  });

  it("a configuration saved without close() is noticed too: the old connection's requests are refused, not sent with the new credentials", async () => {
    const initializing = deferred();
    const release = deferred();
    const oldServer = await mock({
      intercept: async (r) => {
        if (r.rpc === "initialize") {
          initializing.resolve();
          await release.promise;
        }
        return undefined;
      },
    });
    const h = harness({ requestTimeoutMs: 10_000 });
    await addServer(h, "a", oldServer, { kind: "header", headerNames: ["X-Api-Key"] }, { headers: { "X-Api-Key": "old-key-1234" } });
    const original = outcome(h.connector.connect("a"));
    await initializing.promise;
    await h.servers.save({ id: "a", name: "a", url: "http://127.0.0.1:1/mcp", auth: { kind: "header", headerNames: ["X-Api-Key"] }, enabledTools: [] });
    await h.credentials.set("a", { headers: { "X-Api-Key": "new-key-5678" } });
    release.resolve();
    expect(await original).toBeInstanceOf(McpError);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(JSON.stringify(oldServer.requests)).not.toContain("new-key-5678");
  });
});
