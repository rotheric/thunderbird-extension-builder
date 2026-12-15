// AC-MCP-8: a claimed key is persisted before the call, and the claim is re-checked once `begin` has resolved. A scope
// revoked, or a caller cancelled, while `begin` was persisting sends nothing and frees the key (`not_sent`); after the
// call has been handed over, revocation changes no outcome rule.
import { describe, expect, it } from "vitest";
import { DefaultExecutionPolicy, McpDedupStore, createGuardedActions, type McpDedup } from "../../src/application";
import { McpError, type McpClient, type McpToolResult } from "../../src/domain";
import { FakeClock, RecordingMailActions, ScriptedConfirmation, rawExtras } from "../doubles/ports";
import { createInMemoryRecordStore } from "../doubles/record-store";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}
const deferred = <T = void>(): Deferred<T> => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};

function world(options: { callTool?: (signal?: AbortSignal) => Promise<McpToolResult> } = {}) {
  const store = new McpDedupStore({ records: createInMemoryRecordStore(), clock: new FakeClock() });
  const beginGate = { held: undefined as Deferred<void> | undefined, reached: undefined as (() => void) | undefined };
  const dedup: McpDedup = {
    peek: (k) => store.peek(k),
    begin: async (k, i) => {
      const claim = await store.begin(k, i); // the key IS persisted ...
      beginGate.reached?.();
      await beginGate.held?.promise; // ... and the answer is late
      return claim;
    },
    finish: (...a) => store.finish(...a),
  };
  const calls: Array<{ signal?: AbortSignal }> = [];
  const mcp: McpClient = {
    listTools: async () => [],
    bind: async (server) => ({ generation: 0, signature: server, origin: "https://files.example.test" }),
    callTool: async (request) => {
      calls.push({ ...(request.signal ? { signal: request.signal } : {}) });
      return options.callTool ? options.callTool(request.signal) : { text: "ok" };
    },
  };
  const host = createGuardedActions({ policy: new DefaultExecutionPolicy(), confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), ...rawExtras(), mcp, dedup });
  /** Holds `begin` (after it persisted) until released; resolves when it is being held. */
  const holdBegin = () => {
    beginGate.held = deferred();
    const reached = new Promise<void>((resolve) => (beginGate.reached = resolve));
    return { reached, release: () => beginGate.held!.resolve() };
  };
  return { store, host, calls, holdBegin };
}

describe("revoked or cancelled while the key is being persisted", () => {
  it("revocation: zero callTool, a revoked denial, and the key is free again", async () => {
    const w = world();
    const scope = w.host.interactiveScope();
    const hold = w.holdBegin();
    const run = scope.actions.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" });
    await hold.reached;
    scope.revoke();
    hold.release();
    expect(await run).toMatchObject({ status: "denied", reason: "revoked" });
    expect(w.calls).toHaveLength(0);
    expect(await w.store.peek("k1")).toBeUndefined(); // settled not_sent: the key is free
    // and a later, live run of the same key goes through
    expect((await w.host.interactive().mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).status).toBe("ok");
    expect(w.calls).toHaveLength(1);
  });

  it("cancellation: zero callTool, a cancelled denial, and the key is free again", async () => {
    const w = world();
    const abort = new AbortController();
    const hold = w.holdBegin();
    const run = w.host.interactive().mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1", signal: abort.signal });
    await hold.reached;
    abort.abort();
    hold.release();
    expect(await run).toMatchObject({ status: "denied", reason: "cancelled" });
    expect(w.calls).toHaveLength(0);
    expect(await w.store.peek("k1")).toBeUndefined();
    expect((await w.host.interactive().mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" })).status).toBe("ok");
  });
});

describe("revoked after the call was handed over: the outcome rules are unchanged", () => {
  it("a call that succeeds is still reported ok and its key is spent", async () => {
    const inFlight = deferred<McpToolResult>();
    const sent = deferred();
    const w = world({ callTool: () => (sent.resolve(), inFlight.promise) });
    const scope = w.host.interactiveScope();
    const run = scope.actions.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" });
    await sent.promise;
    scope.revoke();
    inFlight.resolve({ text: "stored" });
    expect(await run).toMatchObject({ status: "ok", value: { text: "stored" } });
    expect(await w.store.peek("k1")).toMatchObject({ outcome: "success" });
  });

  it("a call that fails after the request may have gone out leaves the key spent (unknown)", async () => {
    const inFlight = deferred<McpToolResult>();
    const sent = deferred();
    const w = world({ callTool: () => (sent.resolve(), inFlight.promise) });
    const scope = w.host.interactiveScope();
    const run = scope.actions.mcp.callToolOnce("files", "upload", {}, { dedupKey: "k1" }).then(() => undefined, (e: unknown) => e);
    await sent.promise;
    scope.revoke();
    // reject after revocation, as a timeout would
    inFlight.reject(new McpError({ kind: "connect_failed", server: "files", code: "timeout", delivery: "maybe", message: "timed out" }));
    expect(await run).toMatchObject({ code: "timeout", delivery: "maybe" });
    expect(await w.store.peek("k1")).toMatchObject({ outcome: "unknown" });
  });
});
