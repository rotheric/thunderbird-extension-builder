// AC-MCP-4: a call made for an approved configuration is refused, before anything is sent, when the server is configured
// otherwise now (another endpoint or authentication, or the same id removed and created again): `open()` never resolves the
// current configuration in place of the expected one.
import { afterEach, describe, expect, it } from "vitest";
import { startMockMcp, type MockMcp } from "../../mock-mcp-server";
import { addServer, harness } from "./harness";

const open: MockMcp[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((m) => m.close()));
});
const mock = async () => {
  const m = await startMockMcp({ tools: [{ name: "echo", call: () => ({ text: "ok" }) }] });
  open.push(m);
  return m;
};

describe("callTool with an expected binding", () => {
  it("is made as before when the configuration is the bound one", async () => {
    const m = await mock();
    const h = harness();
    await addServer(h, "a", m);
    const expected = await h.connector.bind("a");
    expect(expected).toMatchObject({ origin: m.origin });
    expect(await h.connector.callTool({ server: "a", tool: "echo", args: {}, expected })).toEqual({ text: "ok" });
    await h.connector.close("a");
  });

  it("is refused server_changed, delivery no, when the endpoint was edited: no request reaches either endpoint", async () => {
    const oldServer = await mock();
    const newServer = await mock();
    const h = harness();
    await addServer(h, "a", oldServer);
    const expected = await h.connector.bind("a");
    await h.servers.save({ id: "a", name: "a", url: newServer.url, auth: { kind: "none" }, enabledTools: [] }); // saved without close()
    await expect(h.connector.callTool({ server: "a", tool: "echo", args: {}, expected })).rejects.toMatchObject({ kind: "connect_failed", code: "server_changed", delivery: "no" });
    expect(oldServer.requests).toEqual([]);
    expect(newServer.requests).toEqual([]);
  });

  it("is refused when the server was closed (removed) and configured again, though url and authentication are the same", async () => {
    const m = await mock();
    const h = harness();
    await addServer(h, "a", m);
    const expected = await h.connector.bind("a");
    await h.connector.close("a"); // what removing the server does
    await expect(h.connector.callTool({ server: "a", tool: "echo", args: {}, expected })).rejects.toMatchObject({ code: "server_changed", delivery: "no" });
    expect(m.requests).toEqual([]);
  });

  it("without an expected binding the current configuration is used, as ever", async () => {
    const m = await mock();
    const h = harness();
    await addServer(h, "a", m);
    await h.connector.close("a");
    expect(await h.connector.callTool({ server: "a", tool: "echo", args: {} })).toEqual({ text: "ok" });
    await h.connector.close("a");
  });
});
