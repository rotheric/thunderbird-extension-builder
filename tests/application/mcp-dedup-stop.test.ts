// AC-MCP-8: a claimed key is persisted before the call, and the claim is re-checked once `begin` has resolved. A scope
// revoked, or a caller cancelled, while `begin` was persisting sends nothing and frees the key (`not_sent`); after the
// call has been handed over, revocation changes no outcome rule.
import { describe, expect, it } from "vitest";
import { ClearLatch, DefaultExecutionPolicy, McpDedupStore, createGuardedActions, type McpDedup } from "../../src/application";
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

function world(options: { callTool?: (signal?: AbortSignal) => Promise<McpToolResult>; latch?: ClearLatch; bind?: McpClient["bind"] } = {}) {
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
    bind: options.bind ?? (async (server) => ({ generation: 0, signature: server, origin: "https://files.example.test" })),
    callTool: async (request) => {
      calls.push({ ...(request.signal ? { signal: request.signal } : {}) });
      return options.callTool ? options.callTool(request.signal) : { text: "ok" };
    },
  };
  const host = createGuardedActions({ policy: new DefaultExecutionPolicy(), confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), ...rawExtras(), mcp, dedup, latch: options.latch });
  /** Holds `begin` (after it persisted) until released; resolves when it is being held. */
  const holdBegin = () => {
    beginGate.held = deferred();
    const reached = new Promise<void>((resolve) => (beginGate.reached = resolve));
    return { reached, release: () => beginGate.held!.resolve() };
  };
  return { store, host, calls, holdBegin };
}

describe("global clear interrupts MCP", () => {
  it("discards a late successful result and does not finish its dedup record", async () => {
    const latch = new ClearLatch();
    const sent = deferred();
    const response = deferred<McpToolResult>();
    const w = world({ latch, callTool: () => { sent.resolve(); return response.promise; } });
    const run = w.host.interactive().mcp.callToolOnce("files", "upload", {}, { dedupKey: "k" });
    await sent.promise;
    latch.hold("all")();
    response.resolve({ text: "late" });
    expect(await run).toMatchObject({ status: "denied", reason: "cancelled" });
    expect(await w.store.peek("k")).toMatchObject({ interrupted: true });
  });
  it("cancels the plain call while its initial binding is pending", async () => {
    const latch = new ClearLatch();
    const gate = deferred();
    const reached = deferred();
    const w = world({ latch, bind: async (server) => {
      reached.resolve();
      await gate.promise;
      return { generation: 0, signature: server, origin: "https://files.example.test" };
    } });
    const run = w.host.interactive().mcp.callTool("files", "upload", {});
    await reached.promise;
    latch.hold("all")();
    expect(await run).toMatchObject({ status: "denied", reason: "cancelled" });
    gate.resolve();
    expect(w.calls).toHaveLength(0);
  });

  it("drains a pending dedup claim and never sends or finalizes after the clear", async () => {
    const latch = new ClearLatch();
    const w = world({ latch });
    const hold = w.holdBegin();
    const run = w.host.interactive().mcp.callToolOnce("files", "upload", {}, { dedupKey: "k" });
    await hold.reached;
    const release = latch.hold("all");
    let drained = false;
    const drain = latch.drainWrites().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    hold.release();
    await drain;
    release();
    expect(await run).toMatchObject({ status: "denied", reason: "cancelled" });
    expect(w.calls).toHaveLength(0);
    expect(await w.store.peek("k")).toBeUndefined();
    expect(await w.host.interactive().mcp.callToolOnce("files", "upload", {}, { dedupKey: "k" })).toMatchObject({ status: "ok" });
  });

  it("suppresses a provider error if a clear starts during outcome storage", async () => {
    const latch = new ClearLatch();
    const w = world({ latch, callTool: async () => { throw new Error("late"); } });
    const finish = w.store.finish.bind(w.store);
    w.store.finish = (...args) => { latch.hold()(); return finish(...args); };
    const run = w.host.interactive().mcp.callToolOnce("files", "upload", {}, { dedupKey: "k" });
    expect(await run).toMatchObject({ status: "denied", reason: "cancelled" });
  });

  it("stops after the final binder await, even if the clear has already ended", async () => {
    const latch = new ClearLatch();
    const gate = deferred();
    const reached = deferred();
    let binds = 0;
    const w = world({ latch, bind: async (server) => {
      if (++binds === 3) { reached.resolve(); await gate.promise; }
      return { generation: 0, signature: server, origin: "https://files.example.test" };
    } });
    const run = w.host.interactive().mcp.callToolOnce("files", "upload", {}, { dedupKey: "k" });
    await reached.promise;
    latch.hold("all")();
    gate.resolve();
    expect(await run).toMatchObject({ status: "denied", reason: "cancelled" });
    expect(w.calls).toHaveLength(0);
  });

  it("does not cancel an MCP call for an index-only clear", async () => {
    const latch = new ClearLatch();
    const w = world({ latch });
    const release = latch.hold("index");
    expect((await w.host.interactive().mcp.callTool("files", "upload", {})).status).toBe("ok");
    release();
  });
});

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
