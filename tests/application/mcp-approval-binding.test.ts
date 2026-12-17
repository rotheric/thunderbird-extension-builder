// AC-POL-2 / AC-MCP-3 / AC-CHAT-3: a user's approval of an MCP call belongs to the server configuration it was asked about. A
// server that is edited, or removed and created again under the same id, while the confirmation is pending gets no call from the
// approval: nothing is sent to the old endpoint or the new one. The check runs after the approval, again when a persisted key
// has been claimed, and the connector checks it a last time when it picks the connection.
import { IDBFactory } from "fake-indexeddb";
import { allowAllOrigins } from "../doubles/origins";
import { afterEach, describe, expect, it } from "vitest";
import { DefaultExecutionPolicy, McpDedupStore, createGuardedActions } from "../../src/application";
import { compose } from "../../src/composition";
import { McpError, type McpClient, type McpServerBinding, type McpToolResult } from "../../src/domain";
import { startMockMcp, type MockMcp } from "../mock-mcp-server";
import { FakeAlarms, FakeClock, RecordingMailActions, ScriptedConfirmation, rawExtras } from "../doubles/ports";
import { discoverAndSelect } from "../doubles/mcp-select";
import { createInMemoryRecordStore } from "../doubles/record-store";
import { MemorySettingsStorage } from "../doubles/settings-storage";
import { standardMailbox } from "../doubles/mailbox";

const open: MockMcp[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((m) => m.close()));
});
const mock = async (name: string) => {
  const m = await startMockMcp({ tools: [{ name: "send", inputSchema: { type: "object", properties: { to: { type: "string" } }, required: ["to"] }, call: (a) => ({ text: `${name} sent to ${String(a.to)}` }) }] });
  open.push(m);
  return m;
};
const deferred = <T = void>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A real composition whose confirmation is held until the test answers it. */
async function world() {
  const asked = deferred();
  const answer = deferred<boolean>();
  const confirmation = new ScriptedConfirmation(async () => {
    asked.resolve();
    return answer.promise;
  });
  const clock = new FakeClock();
  const c = compose({ alarms: new FakeAlarms(new Map(), clock), clock, indexedDB: new IDBFactory(), mailApi: standardMailbox().mailbox, confirmation, settingsStorage: new MemorySettingsStorage(["acct"]), origins: allowAllOrigins, logger: { debug() {}, info() {}, warn() {}, error() {} } });
  const old = await mock("old");
  const other = await mock("other");
  await c.mcp.save({ id: "mail1", name: "Mail", url: old.url, auth: { kind: "none" }, enabledTools: [] });
  await discoverAndSelect(c.mcp, "mail1", "all");
  const tool = c.registry.toAgentTools("openai", c.guarded.interactive()).find((t) => t.description.includes("server mail1"))!;
  const traffic = () => ({ old: old.requests.length, other: other.requests.length });
  return { c, old, other, confirmation, asked, answer, tool, traffic };
}

describe("the confirmation names the endpoint it is for", () => {
  it("shows the origin of the configured server", async () => {
    const w = await world();
    w.answer.resolve(true);
    await w.tool.execute({ to: "x@example.test" }, { signal: new AbortController().signal });
    expect(w.confirmation.requests[0]).toMatchObject({ kind: "mcp", server: "mail1", tool: "send", origin: w.old.origin });
  });
});

describe("a server changed while the confirmation is pending (chat path, AC-CHAT-3)", () => {
  it("edited to another endpoint: the approval is refused, and neither endpoint receives a request", async () => {
    const w = await world();
    const run = w.tool.execute({ to: "x@example.test" }, { signal: new AbortController().signal });
    await w.asked.promise;
    await w.c.mcp.save({ id: "mail1", name: "Mail", url: w.other.url, auth: { kind: "none" }, enabledTools: [] });
    const before = w.traffic();
    w.answer.resolve(true);
    const result = await run;
    await sleep(100);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/denied \(server_changed\)/);
    expect(w.traffic()).toEqual(before); // nothing after the approval, to the old endpoint or the new one
    expect(w.old.calls).toEqual([]);
    expect(w.other.requests).toEqual([]); // the new endpoint was never contacted at all
    expect(w.other.calls).toEqual([]);
  });

  it("removed and created again under the same id (another endpoint): refused, zero calls to either", async () => {
    const w = await world();
    const run = w.tool.execute({ to: "x@example.test" }, { signal: new AbortController().signal });
    await w.asked.promise;
    await w.c.mcp.remove("mail1");
    await w.c.mcp.save({ id: "mail1", name: "Mail", url: w.other.url, auth: { kind: "none" }, enabledTools: [] });
    const before = w.traffic();
    w.answer.resolve(true);
    const result = await run;
    await sleep(100);
    expect(result.text).toMatch(/denied \(server_changed\)/);
    expect(w.traffic()).toEqual(before);
    expect(w.old.calls).toEqual([]);
    expect(w.other.calls).toEqual([]);
    expect(w.other.requests).toEqual([]);
  });

  it("removed and created again under the same id AND the same endpoint: it is a different server, so the approval does not carry over", async () => {
    const w = await world();
    const run = w.tool.execute({ to: "x@example.test" }, { signal: new AbortController().signal });
    await w.asked.promise;
    await w.c.mcp.remove("mail1");
    await w.c.mcp.save({ id: "mail1", name: "Mail", url: w.old.url, auth: { kind: "none" }, enabledTools: [] });
    const before = w.traffic();
    w.answer.resolve(true);
    const result = await run;
    await sleep(100);
    expect(result.text).toMatch(/denied \(server_changed\)/);
    expect(w.traffic()).toEqual(before);
    expect(w.old.calls).toEqual([]);
  });

  it("an unchanged server is called as approved", async () => {
    const w = await world();
    const run = w.tool.execute({ to: "x@example.test" }, { signal: new AbortController().signal });
    await w.asked.promise;
    w.answer.resolve(true);
    expect((await run).text).toContain("old sent to x@example.test");
    expect(w.old.calls).toHaveLength(1);
  });
});

describe("callTool and callToolOnce report the change as a denial after the approval", () => {
  it("callTool: denied server_changed, post_confirm", async () => {
    const w = await world();
    const run = w.c.guarded.interactive().mcp.callTool("mail1", "send", { to: "x" });
    await w.asked.promise;
    await w.c.mcp.save({ id: "mail1", name: "Mail", url: w.other.url, auth: { kind: "none" }, enabledTools: [] });
    w.answer.resolve(true);
    expect(await run).toMatchObject({ status: "denied", reason: "server_changed", stage: "post_confirm" });
    expect(w.other.requests).toEqual([]);
  });

  it("callToolOnce: denied server_changed, post_confirm; no key was claimed", async () => {
    const w = await world();
    const run = w.c.guarded.interactive().mcp.callToolOnce("mail1", "send", { to: "x" }, { dedupKey: "k1" });
    await w.asked.promise;
    await w.c.mcp.remove("mail1");
    await w.c.mcp.save({ id: "mail1", name: "Mail", url: w.other.url, auth: { kind: "none" }, enabledTools: [] });
    w.answer.resolve(true);
    expect(await run).toMatchObject({ status: "denied", reason: "server_changed", stage: "post_confirm" });
    expect(w.other.requests).toEqual([]);
    expect(w.old.calls).toEqual([]);
  });
});

describe("callToolOnce: the server changes while the key is being persisted", () => {
  it("nothing is sent, the claim is settled not_sent and the key is free again", async () => {
    const store = new McpDedupStore({ records: createInMemoryRecordStore(), clock: new FakeClock() });
    const gate = deferred();
    const reached = deferred();
    const dedup = { peek: (k: string) => store.peek(k), finish: (...a: Parameters<typeof store.finish>) => store.finish(...a), begin: async (k: string, i: { server: string; tool: string }) => {
      const claim = await store.begin(k, i);
      reached.resolve();
      await gate.promise;
      return claim;
    } };
    let generation = 1;
    const sent: string[] = [];
    const mcp: McpClient = {
      listTools: async () => [],
      bind: async (server): Promise<McpServerBinding> => ({ generation, signature: server, origin: "https://files.example.test" }),
      callTool: async (request): Promise<McpToolResult> => {
        sent.push(request.tool);
        return { text: "ok" };
      },
    };
    const host = createGuardedActions({ policy: new DefaultExecutionPolicy(), confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), ...rawExtras(), mcp, dedup });
    const run = host.interactive().mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" });
    await reached.promise; // approved, claimed, not yet sent
    generation = 2; // the server was removed and created again
    gate.resolve();
    expect(await run).toMatchObject({ status: "denied", reason: "server_changed", stage: "post_confirm" });
    expect(sent).toEqual([]);
    expect(await store.peek("k1")).toBeUndefined();
  });

  it("the connector's own refusal (server_changed, delivery no) is a denial too, not a rejection, and frees the key", async () => {
    const store = new McpDedupStore({ records: createInMemoryRecordStore(), clock: new FakeClock() });
    const mcp: McpClient = {
      listTools: async () => [],
      bind: async (server) => ({ generation: 1, signature: server, origin: "https://files.example.test" }),
      callTool: async () => {
        throw new McpError({ kind: "connect_failed", server: "files", code: "server_changed", delivery: "no", message: "changed" });
      },
    };
    const host = createGuardedActions({ policy: new DefaultExecutionPolicy(), confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), ...rawExtras(), mcp, dedup: store });
    expect(await host.interactive().mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).toMatchObject({ status: "denied", reason: "server_changed" });
    expect(await store.peek("k1")).toBeUndefined();
  });
});
