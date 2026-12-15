// AC-MCP-1 / AC-MCP-6: explicit discovery always asks the server (a client-side cache of `tools/list` is never what the user is
// shown), and callers that share one connection attempt cancel independently of each other.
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
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("explicit discovery on a reused connection", () => {
  it("reflects the tool list the server has now, though the server said its earlier list stays fresh for a minute", async () => {
    const tools = [{ name: "alpha" }];
    const m = await mock({ tools, listTtlMs: 60_000 });
    const h = harness();
    await addServer(h, "a", m);
    expect((await h.connector.listTools("a")).map((t) => t.name)).toEqual(["alpha"]);
    tools.push({ name: "beta" }); // the server gained a tool; the connection is the same one
    expect((await h.connector.listTools("a")).map((t) => t.name)).toEqual(["alpha", "beta"]);
    tools.shift();
    expect((await h.connector.listTools("a")).map((t) => t.name)).toEqual(["beta"]);
    expect(m.requests.filter((r) => r.rpc === "initialize")).toHaveLength(1); // one connection throughout
    expect(m.requests.filter((r) => r.rpc === "tools/list")).toHaveLength(3);
    await h.connector.close("a");
  });
});

describe("callers sharing one connection attempt", () => {
  /** A server whose `initialize` is held until released. */
  async function slowServer() {
    const reached = deferred();
    const release = deferred();
    const m = await mock({
      tools: [{ name: "echo", call: () => ({ text: "ok" }) }],
      intercept: async (r) => {
        if (r.rpc === "initialize") {
          reached.resolve();
          await release.promise;
        }
        return undefined;
      },
    });
    return { m, reached, release };
  }
  const initializes = (m: MockMcp) => m.requests.filter((r) => r.rpc === "initialize").length;

  it("cancelling the caller that started the attempt rejects only that caller: the other still connects, on the same attempt", async () => {
    const { m, reached, release } = await slowServer();
    const h = harness({ requestTimeoutMs: 10_000 });
    await addServer(h, "a", m);
    const first = new AbortController();
    const second = new AbortController();
    const one = outcome(h.connector.callTool({ server: "a", tool: "echo", args: {}, signal: first.signal }));
    await reached.promise;
    const two = outcome(h.connector.callTool({ server: "a", tool: "echo", args: {}, signal: second.signal }));
    await sleep(50);
    first.abort();
    expect(await one).toMatchObject({ kind: "connect_failed", code: "aborted", delivery: "no" });
    release.resolve();
    expect(await two).toEqual({ text: "ok" });
    expect(initializes(m)).toBe(1);
    expect(m.calls).toHaveLength(1);
    await h.connector.close("a");
  });

  it("cancelling a later caller rejects only that caller: the one that started the attempt still connects", async () => {
    const { m, reached, release } = await slowServer();
    const h = harness({ requestTimeoutMs: 10_000 });
    await addServer(h, "a", m);
    const second = new AbortController();
    const one = outcome(h.connector.callTool({ server: "a", tool: "echo", args: {} }));
    await reached.promise;
    const two = outcome(h.connector.callTool({ server: "a", tool: "echo", args: {}, signal: second.signal }));
    await sleep(50);
    second.abort();
    expect(await two).toMatchObject({ code: "aborted" });
    release.resolve();
    expect(await one).toEqual({ text: "ok" });
    expect(initializes(m)).toBe(1);
    await h.connector.close("a");
  });

  it("the attempt is aborted when the LAST waiter leaves: nothing connects in the background and the next call starts afresh", async () => {
    const { m, reached, release } = await slowServer();
    const h = harness({ requestTimeoutMs: 10_000 });
    await addServer(h, "a", m);
    const first = new AbortController();
    const second = new AbortController();
    const one = outcome(h.connector.callTool({ server: "a", tool: "echo", args: {}, signal: first.signal }));
    await reached.promise;
    const two = outcome(h.connector.callTool({ server: "a", tool: "echo", args: {}, signal: second.signal }));
    await sleep(50);
    first.abort();
    expect(await one).toMatchObject({ code: "aborted" });
    second.abort(); // nobody needs the connection any more
    expect(await two).toMatchObject({ code: "aborted" });
    release.resolve();
    await sleep(100);
    expect(m.calls).toEqual([]);
    expect(await h.connector.callTool({ server: "a", tool: "echo", args: {} })).toEqual({ text: "ok" });
    expect(initializes(m)).toBe(2); // the abandoned attempt did not become the cached connection
    await h.connector.close("a");
  });

  it("close() still abandons the attempt for every waiter", async () => {
    const { m, reached, release } = await slowServer();
    const h = harness({ requestTimeoutMs: 10_000 });
    await addServer(h, "a", m);
    const one = outcome(h.connector.connect("a", { signal: new AbortController().signal }));
    await reached.promise;
    const two = outcome(h.connector.connect("a", { signal: new AbortController().signal }));
    await sleep(50);
    await h.connector.close("a");
    expect(await one).toMatchObject({ code: "superseded" });
    expect(await two).toMatchObject({ code: "superseded" });
    release.resolve();
  });
});
