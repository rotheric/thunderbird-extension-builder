// A module's page requests (S14): Cancel and unmount stop work already sent (`tbas.module.<id>.cancel`), each request type runs under its own
// deadline (default 30 s, at most MODULE_REQUEST_MAX_MS, the longer ones under keep-alive), interim results stream to the page in order and stop
// with the request, and a confirm-class action inside a request asks the page that sent THAT request, not the background's own confirmation.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createJsonSchemaValidator } from "../../src/adapters/pi";
import { DefaultExecutionPolicy, MODULE_REQUEST_DEFAULT_MS, MODULE_REQUEST_MAX_MS, MODULE_REQUEST_PREFIX, ModuleHost, ModuleRequests, PROVIDER_WIRE_CONSTRAINTS, ToolRegistryImpl, bindBackground, type BackgroundServices, type ModuleRegistration, type RequestContribution } from "../../src/application";
import type { ConfirmationRequest, JsonValue, UserConfirmation } from "../../src/domain";
import { ScriptedConfirmation, hostDeps, refs } from "../doubles/ports";

type Sent = { type: string } & Record<string, JsonValue>;

/** A background `ModuleRequests` over a real guarded host whose own confirmation declines everything, and a page access bound to `moduleId`. */
function rig(handlers: Record<string, RequestContribution>, options: { timeoutMs?: number; confirmation?: (requestId: string) => UserConfirmation; keepAlive?: <T>(work: () => Promise<T>) => Promise<T> } = {}) {
  const background = new ScriptedConfirmation(false);
  const deps = hostDeps(new DefaultExecutionPolicy(), background);
  const progressed: Array<{ request: string; data: JsonValue }> = [];
  const requests = new ModuleRequests((id) => handlers[id], {
    authority: (asks) => deps.guarded.interactiveScope(asks),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.confirmation === undefined ? {} : { confirmation: options.confirmation }),
    ...(options.keepAlive === undefined ? {} : { keepAlive: options.keepAlive }),
    progress: (request) => (data) => void progressed.push({ request, data }),
  });
  const sent: Sent[] = [];
  const services: BackgroundServices = {
    send: async (message) => (sent.push(structuredClone(message)), requests.handle(structuredClone(message), true)),
    submitJob: async () => ({}) as never,
    runModels: async () => undefined as never,
    modelDestination: async () => undefined,
    newMailChanged: async () => {},
    grants: { status: async () => ({ grant: undefined, revision: 0, active: false }), grant: async () => ({ ok: false, error: "failed" }), revoke: async () => ({ ok: true, changed: false }) },
  };
  const access = (moduleId: string) => bindBackground(services, () => moduleId, () => true);
  return { requests, access, sent, progressed, deps, background };
}

/** A handler that waits for its signal and records what it saw. */
const waiting = (seen: { signal?: AbortSignal; aborted?: boolean }): RequestContribution => ({
  handle: (_request, ctx) => {
    seen.signal = ctx.signal;
    return new Promise((resolve) => ctx.signal.addEventListener("abort", () => ((seen.aborted = true), resolve({ late: true })), { once: true }));
  },
});

const flush = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

describe("cancelling a page request", () => {
  it("aborting the page's signal sends the reserved cancel naming the live request: the handler's signal aborts and the request answers `cancelled`", async () => {
    const seen: { signal?: AbortSignal; aborted?: boolean } = {};
    const r = rig({ sorter: waiting(seen) });
    const controller = new AbortController();
    const asked = r.access("sorter").request("run", {}, { signal: controller.signal });
    await vi.waitFor(() => expect(seen.signal).toBeDefined());
    const pending = r.requests.handle(structuredClone(r.sent[0]), true); // the same id again is busy while it is live
    expect(await pending).toEqual({ ok: false, error: "busy" });
    controller.abort();
    await expect(asked).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(seen.aborted).toBe(true));
    const [request, cancel] = r.sent;
    expect(cancel).toEqual({ type: `${MODULE_REQUEST_PREFIX}sorter.cancel`, target: request!.id });
    await vi.waitFor(() => expect(r.requests.inFlight).toBe(0));
  });

  it("the original request answers `cancelled` to the background's caller once its handler stopped", async () => {
    const seen: { signal?: AbortSignal } = {};
    const r = rig({ sorter: waiting(seen) });
    const answer = r.requests.handle({ type: `${MODULE_REQUEST_PREFIX}sorter.run`, id: "sorter-1-1" }, true);
    await vi.waitFor(() => expect(seen.signal).toBeDefined());
    expect(await r.requests.handle({ type: `${MODULE_REQUEST_PREFIX}sorter.cancel`, target: "sorter-1-1" }, true)).toEqual({ ok: true });
    expect(await answer).toEqual({ ok: false, error: "cancelled" });
  });

  it("a cancel for another module's request, for an unknown id or without a target is a no-op, also when the other module's id extends this one's", async () => {
    const seen: { signal?: AbortSignal; aborted?: boolean } = {};
    const r = rig({ sorter: waiting(seen), "sorter-x": waiting({}), other: waiting({}) });
    const answer = r.requests.handle({ type: `${MODULE_REQUEST_PREFIX}sorter-x.run`, id: "sorter-x-1-1" }, true);
    const own = r.requests.handle({ type: `${MODULE_REQUEST_PREFIX}sorter.run`, id: "sorter-1-1" }, true);
    await vi.waitFor(() => expect(seen.signal).toBeDefined());
    for (const cancel of [
      { type: `${MODULE_REQUEST_PREFIX}other.cancel`, target: "sorter-1-1" },
      { type: `${MODULE_REQUEST_PREFIX}sorter.cancel`, target: "sorter-x-1-1" },
      { type: `${MODULE_REQUEST_PREFIX}sorter.cancel`, target: "sorter-9-9" },
      { type: `${MODULE_REQUEST_PREFIX}sorter.cancel` },
    ]) expect(await r.requests.handle(cancel, true)).toEqual({ ok: true });
    await flush();
    expect(seen.aborted).toBeUndefined();
    expect(r.requests.inFlight).toBe(2);
    // The modules' own cancels still work.
    await r.requests.handle({ type: `${MODULE_REQUEST_PREFIX}sorter-x.cancel`, target: "sorter-x-1-1" }, true);
    await r.requests.handle({ type: `${MODULE_REQUEST_PREFIX}sorter.cancel`, target: "sorter-1-1" }, true);
    expect(await answer).toEqual({ ok: false, error: "cancelled" });
    expect(await own).toEqual({ ok: false, error: "cancelled" });
  });

  it("a cancel from an untrusted sender is forbidden and stops nothing", async () => {
    const seen: { signal?: AbortSignal; aborted?: boolean } = {};
    const r = rig({ sorter: waiting(seen) });
    void r.requests.handle({ type: `${MODULE_REQUEST_PREFIX}sorter.run`, id: "sorter-1-1" }, true);
    await vi.waitFor(() => expect(seen.signal).toBeDefined());
    expect(await r.requests.handle({ type: `${MODULE_REQUEST_PREFIX}sorter.cancel`, target: "sorter-1-1" }, false)).toEqual({ ok: false, error: "forbidden" });
    await flush();
    expect(seen.aborted).toBeUndefined();
    r.requests.abortAll();
  });

  it("a module cannot request the reserved type `cancel` (nor send one with an already aborted signal)", async () => {
    const r = rig({ sorter: { handle: async () => ({ ok: true }) } });
    await expect(r.access("sorter").request("cancel", { target: "sorter-1-1" })).rejects.toThrow(/invalid request type/);
    await expect(r.access("sorter").request("run", {}, { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(r.sent).toEqual([]);
  });

  it("a request that answered before the signal aborts sends no cancel afterwards", async () => {
    const r = rig({ sorter: { handle: async () => ({ ok: true }) } });
    const controller = new AbortController();
    expect(await r.access("sorter").request("run", {}, { signal: controller.signal })).toEqual({ ok: true });
    controller.abort();
    expect(r.sent.map((m) => m.type)).toEqual([`${MODULE_REQUEST_PREFIX}sorter.run`]);
  });
});

describe("per-type request deadlines", () => {
  afterEach(() => vi.useRealTimers());

  /** Asserts a request of `type` is still running at `ms - 1` and answers `timeout` at `ms`; returns how often it was kept alive. */
  async function expectDeadline(handler: RequestContribution, type: string, ms: number): Promise<number> {
    vi.useFakeTimers();
    let kept = 0;
    const r = rig({ m: handler }, { keepAlive: (work) => (kept++, work()) });
    let answer: unknown;
    void r.requests.handle({ type: `${MODULE_REQUEST_PREFIX}m.${type}`, id: "m-1" }, true).then((a) => (answer = a));
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toEqual({ ok: false, error: "timeout" });
    return kept;
  }

  it("a type without a declared deadline times out at the default (30 s) and is not kept alive", async () => {
    expect(await expectDeadline({ ...waiting({}), deadlines: { other: 60_000 } }, "run", MODULE_REQUEST_DEFAULT_MS)).toBe(0);
  });

  it("a declared deadline above the default holds the request that long, under keep-alive", async () => {
    expect(await expectDeadline({ ...waiting({}), deadlines: { long: 90_000 } }, "long", 90_000)).toBe(1);
  });

  it("a declared deadline is clamped to MODULE_REQUEST_MAX_MS", async () => {
    expect(await expectDeadline({ ...waiting({}), deadlines: { huge: MODULE_REQUEST_MAX_MS * 10 } }, "huge", MODULE_REQUEST_MAX_MS)).toBe(1);
  });

  it("a declared deadline below the default shortens the request and needs no keep-alive", async () => {
    expect(await expectDeadline({ ...waiting({}), deadlines: { quick: 50 } }, "quick", 50)).toBe(0);
  });

  it.each([[0], [-1], [1.5], [Number.NaN], [Number.POSITIVE_INFINITY], ["1000"]])("a deadline of %s is refused at registration, and the module is not registered", (ms) => {
    const registry = new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS });
    const policy = new DefaultExecutionPolicy();
    const deps = hostDeps(policy);
    const host = new ModuleHost({ registry, workflows: policy, guarded: deps.guarded, scheduler: deps.scheduler });
    expect(() => host.register({ id: "m", requests: { handle: async () => ({}), deadlines: { run: ms } } } as unknown as ModuleRegistration)).toThrow(/requests.deadlines must be positive integers/);
    expect(host.modules()).toEqual([]);
    expect(host.requestHandler("m")).toBeUndefined();
  });
});

describe("interim results of a page request", () => {
  it("reach the background's progress sender in order, as copies, for the request's own id", async () => {
    const data = { n: 1, list: [1] };
    let release!: () => void;
    const r = rig({
      m: {
        handle: async (_request, ctx) => {
          ctx.progress(data);
          data.n = 2; // mutating after the call changes nothing that was sent
          data.list.push(2);
          ctx.progress("two");
          ctx.progress([3]);
          await new Promise<void>((resolve) => (release = resolve));
          return { done: true };
        },
      },
    });
    const answer = r.requests.handle({ type: `${MODULE_REQUEST_PREFIX}m.run`, id: "m-7" }, true);
    await vi.waitFor(() => expect(r.progressed).toHaveLength(3));
    release();
    expect(await answer).toEqual({ done: true });
    expect(r.progressed).toEqual([{ request: "m-7", data: { n: 1, list: [1] } }, { request: "m-7", data: "two" }, { request: "m-7", data: [3] }]);
  });

  it("nothing is sent after the request settled, was cancelled or timed out", async () => {
    let saved: ((data: JsonValue) => void) | undefined;
    const r = rig({ m: { handle: async (_request, ctx) => ((saved = ctx.progress), { ok: true }) }, w: { handle: (_request, ctx) => ((saved = ctx.progress), new Promise((resolve) => ctx.signal.addEventListener("abort", () => resolve({})))) } }, { timeoutMs: 20 });
    await r.requests.handle({ type: `${MODULE_REQUEST_PREFIX}m.run`, id: "m-1" }, true);
    saved!("late");
    const cancelled = r.requests.handle({ type: `${MODULE_REQUEST_PREFIX}w.run`, id: "w-1" }, true);
    await vi.waitFor(() => expect(saved).toBeDefined());
    await r.requests.handle({ type: `${MODULE_REQUEST_PREFIX}w.cancel`, target: "w-1" }, true);
    saved!("after cancel");
    expect(await cancelled).toEqual({ ok: false, error: "cancelled" });
    saved = undefined;
    const timedOut = r.requests.handle({ type: `${MODULE_REQUEST_PREFIX}w.run`, id: "w-2" }, true);
    await vi.waitFor(() => expect(saved).toBeDefined());
    expect(await timedOut).toEqual({ ok: false, error: "timeout" });
    saved!("after timeout");
    expect(r.progressed).toEqual([]);
  });

  it("reach the page's onProgress through bindBackground's send, the request's answer staying authoritative", async () => {
    const got: JsonValue[] = [];
    const services: BackgroundServices = {
      send: async (message, options) => {
        options?.onProgress?.({ step: 1 });
        options?.onProgress?.({ step: 2 });
        return { ok: true, id: message.id };
      },
      submitJob: async () => ({}) as never,
      runModels: async () => undefined as never,
      modelDestination: async () => undefined,
      newMailChanged: async () => {},
      grants: { status: async () => ({ grant: undefined, revision: 0, active: false }), grant: async () => ({ ok: false, error: "failed" }), revoke: async () => ({ ok: true, changed: false }) },
    };
    const answer = await bindBackground(services, () => "m", () => true).request("run", {}, { onProgress: (data) => void got.push(data) });
    expect(got).toEqual([{ step: 1 }, { step: 2 }]);
    expect(answer).toMatchObject({ ok: true });
  });
});

describe("a confirm-class action inside a page request", () => {
  it("asks the confirmation of THAT request id, not the background's own (which declines everything)", async () => {
    const asked: Array<{ requestId: string; request: ConfirmationRequest }> = [];
    const r = rig(
      { m: { handle: async (_request, ctx) => ({ status: (await ctx.actions.mail.addTag(refs(1), "work")).status }) } },
      { confirmation: (requestId) => ({ confirm: async (request) => (asked.push({ requestId, request }), true) }) },
    );
    expect(await r.requests.handle({ type: `${MODULE_REQUEST_PREFIX}m.run`, id: "m-42" }, true)).toEqual({ status: "ok" });
    expect(asked).toEqual([{ requestId: "m-42", request: expect.objectContaining({ kind: "tag" }) }]);
    expect(r.background.requests).toEqual([]);
    expect(r.deps.mail.calls.map((c) => c.method)).toEqual(["addTag"]);
  });

  it("a decline of the requesting page stops the action; two requests each ask their own page", async () => {
    const asked: string[] = [];
    const r = rig(
      { m: { handle: async (request, ctx) => ({ status: (await ctx.actions.mail.addTag(refs(1), String(request.tag))).status }) } },
      { confirmation: (requestId) => ({ confirm: async () => (asked.push(requestId), requestId === "m-yes") }) },
    );
    const [yes, no] = await Promise.all([r.requests.handle({ type: `${MODULE_REQUEST_PREFIX}m.run`, id: "m-yes", tag: "work" }, true), r.requests.handle({ type: `${MODULE_REQUEST_PREFIX}m.run`, id: "m-no", tag: "home" }, true)]);
    expect(yes).toEqual({ status: "ok" });
    expect(no).toEqual({ status: "denied" });
    expect(asked.sort()).toEqual(["m-no", "m-yes"]);
    expect(r.deps.mail.calls).toEqual([{ method: "addTag", args: [refs(1), "work"] }]);
  });

  it("without a relay the background's own confirmation is asked (and declines)", async () => {
    const r = rig({ m: { handle: async (_request, ctx) => ({ status: (await ctx.actions.mail.addTag(refs(1), "work")).status }) } });
    expect(await r.requests.handle({ type: `${MODULE_REQUEST_PREFIX}m.run`, id: "m-1" }, true)).toEqual({ status: "denied" });
    expect(r.background.requests).toHaveLength(1);
    expect(r.deps.mail.calls).toEqual([]);
  });
});
