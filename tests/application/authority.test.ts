// Authority is per dispatch and revocable; a module has no raw scheduler; workflows take JSON input; tools run under the
// authority the host binds (the dispatching caller's own actions, a revocable child of them; never a default).
import { describe, expect, it } from "vitest";
import { createJsonSchemaValidator } from "../../src/adapters/pi";
import { DefaultExecutionPolicy, ModuleHost, PROVIDER_WIRE_CONSTRAINTS, ToolRegistryImpl, toolGate, type GuardedActions, type ModuleContext, type ModuleRegistration } from "../../src/application";
import { ScriptedConfirmation, hostDeps, refs } from "../doubles/ports";

const setup = (confirmation?: ScriptedConfirmation) => {
  const registry = new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS });
  const policy = new DefaultExecutionPolicy();
  const deps = hostDeps(policy, confirmation);
  const host = new ModuleHost({ registry, workflows: policy, guarded: deps.guarded, scheduler: deps.scheduler });
  // `scheduler` is deliberately passed although `ModuleServices` has no such field: it must not reach a module.
  const services = { mail: {}, resolver: {}, records: {}, promptExecutor: {}, scheduler: deps.scheduler, clock: { now: () => 0 }, logger: { debug() {}, info() {}, warn() {}, error() {} } } as never;
  const build = (registration: ModuleRegistration): ModuleContext => {
    let seen: ModuleContext | undefined;
    host.instantiate((context) => ((seen = context), registration), services);
    return seen!;
  };
  return { registry, policy, deps, host, build };
};
const signal = () => new AbortController().signal;
/** An action that would reach the raw port if it were permitted: an extension-owned tag, interactively allowed or confirmed. */
const tagOnce = (actions: GuardedActions) => actions.mail.addTag(refs(1), "tbas_result");
const REVOKED = { status: "denied", reason: "revoked", action: "mail_tag" };

describe("interactive actions are per dispatch and revoked when it ends", () => {
  it("a menu click: usable while it runs, denied from a saved reference once its promise settles (no prompt, no raw call)", async () => {
    const { host, build, deps } = setup();
    let saved: GuardedActions | undefined;
    let during: unknown;
    build({
      id: "m",
      menus: [
        {
          id: "x",
          title: "x",
          contexts: ["message_list"],
          onClick: async (_click, actions) => {
            saved = actions;
            during = (await tagOnce(actions)).status;
          },
        },
      ],
    });
    await host.menus()[0]!.onClick();
    expect(during).toBe("ok");
    expect(deps.mail.calls).toHaveLength(1);
    // The saved reference used later, e.g. from an event handler.
    expect(await tagOnce(saved!)).toEqual(REVOKED);
    expect(await saved!.mail.removeTag(refs(1), "tbas_result")).toMatchObject({ status: "denied", reason: "revoked" });
    expect(await saved!.mail.addTag([], "tbas_result")).toMatchObject({ reason: "revoked" });
    expect(await saved!.mcp.callTool("files", "upload", {})).toMatchObject({ reason: "revoked" });
    expect(saved!.decide("mail_search")).toBe("deny");
    expect(deps.mail.calls).toHaveLength(1);
    expect(deps.mcp.calls).toEqual([]);
    expect(deps.confirmation.requests).toHaveLength(1); // the live call's only: the revoked ones asked nobody
  });

  it("a menu click that throws, or returns a plain value, is revoked as well", async () => {
    const { host, build } = setup();
    const saved: GuardedActions[] = [];
    build({
      id: "m",
      menus: [
        { id: "sync", title: "s", contexts: [], onClick: (_click, a) => void saved.push(a) },
        {
          id: "throws",
          title: "t",
          contexts: [],
          onClick: (_click, a) => {
            saved.push(a);
            throw new Error("boom");
          },
        },
        {
          id: "rejects",
          title: "r",
          contexts: [],
          onClick: async (_click, a) => {
            saved.push(a);
            throw new Error("boom");
          },
        },
      ],
    });
    const [sync, throws, rejects] = host.menus();
    await sync!.onClick();
    expect(() => throws!.onClick()).toThrow("boom");
    await expect(rejects!.onClick()).rejects.toThrow("boom");
    expect(saved).toHaveLength(3);
    for (const a of saved) expect(await tagOnce(a)).toEqual(REVOKED);
  });

  it("each dispatch gets its own actions: revoking one leaves the next live", async () => {
    const { host, build } = setup();
    const saved: GuardedActions[] = [];
    build({ id: "m", menus: [{ id: "x", title: "x", contexts: [], onClick: (_click, a) => void saved.push(a) }] });
    await host.menus()[0]!.onClick();
    await host.menus()[0]!.onClick();
    expect(saved[0]).not.toBe(saved[1]);
  });

  it("a view: live while mounted, denied from a saved reference after the returned unmount runs (also when the module returned none)", async () => {
    const { host, build, deps } = setup();
    const saved: Record<string, GuardedActions> = {};
    const unmounted: string[] = [];
    build({
      id: "m",
      views: [
        { id: "with", title: "w", mount: (_t, a) => ((saved.with = a), () => void unmounted.push("with")) },
        { id: "without", title: "n", mount: (_t, a) => void (saved.without = a) },
      ],
    });
    const [withUnmount, without] = host.views();
    const unmountWith = withUnmount!.mount({} as Element) as () => void;
    const unmountWithout = without!.mount({} as Element) as () => void;
    expect(typeof unmountWith).toBe("function");
    expect(typeof unmountWithout).toBe("function");
    // Mounted: usable from an event handler of the view.
    expect((await tagOnce(saved.with!)).status).toBe("ok");
    expect((await tagOnce(saved.without!)).status).toBe("ok");
    unmountWith();
    unmountWith(); // idempotent: the module's own unmount runs once
    unmountWithout();
    expect(unmounted).toEqual(["with"]);
    expect(await tagOnce(saved.with!)).toEqual(REVOKED);
    expect(await tagOnce(saved.without!)).toEqual(REVOKED);
    expect(deps.mail.calls).toHaveLength(2);
  });

  it("settings sections and wizard steps are views: revoked on unmount", async () => {
    const { host, build } = setup();
    const saved: GuardedActions[] = [];
    build({ id: "m", settingsSections: [{ id: "s", title: "s", mount: (_t, a) => void saved.push(a) }], wizardSteps: [{ id: "w", title: "w", mount: (_t, a) => void saved.push(a) }] });
    (host.settingsSections()[0]!.mount({} as Element) as () => void)();
    (host.wizardSteps()[0]!.mount({} as Element) as () => void)();
    for (const a of saved) expect(await tagOnce(a)).toEqual(REVOKED);
  });

  it("a view whose mount throws is revoked, and the module's unmount error still revokes", async () => {
    const { host, build } = setup();
    const saved: GuardedActions[] = [];
    build({
      id: "m",
      views: [
        {
          id: "a",
          title: "a",
          mount: (_t, a) => {
            saved.push(a);
            throw new Error("mount failed");
          },
        },
        {
          id: "b",
          title: "b",
          mount: (_t, a) => {
            saved.push(a);
            return () => {
              throw new Error("unmount failed");
            };
          },
        },
      ],
    });
    const [a, b] = host.views();
    expect(() => a!.mount({} as Element)).toThrow("mount failed");
    expect(() => (b!.mount({} as Element) as () => void)()).toThrow("unmount failed");
    for (const s of saved) expect(await tagOnce(s)).toEqual(REVOKED);
  });

  it("a tool handler: live during the call, denied from a saved reference once it settles", async () => {
    const { registry, build, deps } = setup();
    let saved: GuardedActions | undefined;
    build({
      id: "m",
      tools: [
        {
          name: "t",
          description: "d",
          inputSchema: { type: "object" },
          handler: async (_args, { actions }) => {
            saved = actions;
            return { text: (await tagOnce(actions)).status };
          },
        },
      ],
    });
    expect(await registry.invoke("t", {}, { actions: deps.guarded.interactive() })).toEqual({ ok: true, result: { text: "ok" } });
    expect(await tagOnce(saved!)).toEqual(REVOKED);
    expect(deps.mail.calls).toHaveLength(1);
  });

  it("a workflow: live during run, denied from a saved reference after run settles, also when run throws", async () => {
    const { build, deps } = setup();
    const saved: GuardedActions[] = [];
    const ctx = build({
      id: "m",
      workflows: [
        { id: "ok-wf", allowedActions: ["mail_tag"], run: async (a) => void saved.push(a) },
        {
          id: "bad-wf",
          allowedActions: ["mail_tag"],
          run: async (a) => {
            saved.push(a);
            throw new Error("boom");
          },
        },
      ],
    });
    await ctx.workflows.run("ok-wf");
    await expect(ctx.workflows.run("bad-wf")).rejects.toThrow("boom");
    expect(saved).toHaveLength(2);
    for (const a of saved) expect(await tagOnce(a)).toEqual(REVOKED);
    expect(deps.mail.calls).toEqual([]);
  });

  describe("a synchronous workflow loses its authority before the runner yields (S3 carry-over, as dispatchSettling)", () => {
    it("run() returns a plain value: the saved actions are already revoked in the same turn, with no await in between", async () => {
      const { build, deps } = setup();
      let saved: GuardedActions | undefined;
      const ctx = build({ id: "m", workflows: [{ id: "sync-wf", allowedActions: ["mail_tag"], run: ((a: GuardedActions) => void (saved = a)) as never }] });
      const finished = ctx.workflows.run("sync-wf"); // not awaited: everything below happens before any microtask runs
      const attempt = tagOnce(saved!);
      expect(await attempt).toEqual(REVOKED);
      await finished;
      expect(deps.mail.calls).toEqual([]);
    });

    it("run() throws synchronously: revoked in the same turn, and the runner rejects with that error", async () => {
      const { build, deps } = setup();
      let saved: GuardedActions | undefined;
      const ctx = build({
        id: "m",
        workflows: [
          {
            id: "throws",
            allowedActions: ["mail_tag"],
            run: ((a: GuardedActions) => {
              saved = a;
              throw new Error("sync boom");
            }) as never,
          },
        ],
      });
      const finished = ctx.workflows.run("throws");
      const attempt = tagOnce(saved!);
      expect(await attempt).toEqual(REVOKED);
      await expect(finished).rejects.toThrow("sync boom");
      expect(deps.mail.calls).toEqual([]);
    });

    it("run() returns a promise (or any thenable): the actions stay live until it settles, then are revoked", async () => {
      const { build } = setup();
      let saved: GuardedActions | undefined;
      let release!: () => void;
      const ctx = build({
        id: "m",
        workflows: [
          { id: "async-wf", allowedActions: ["mail_tag"], run: async (a) => (void (saved = a), await new Promise<void>((r) => (release = r))) },
          { id: "thenable-wf", allowedActions: ["mail_tag"], run: ((a: GuardedActions) => ({ then: (resolve: () => void) => (void (saved = a), void resolve()) })) as never },
        ],
      });
      const finished = ctx.workflows.run("async-wf");
      await new Promise((r) => setTimeout(r, 0));
      expect(saved!.isLive()).toBe(true); // live while the workflow is still running
      release();
      await finished;
      expect(await tagOnce(saved!)).toEqual(REVOKED);
      await ctx.workflows.run("thenable-wf");
      expect(await tagOnce(saved!)).toEqual(REVOKED);
    });

    it("run() returns an object whose `then` getter throws: revoked, and the runner rejects with that error", async () => {
      const { build, deps } = setup();
      let saved: GuardedActions | undefined;
      const ctx = build({
        id: "m",
        workflows: [
          {
            id: "getter",
            allowedActions: ["mail_tag"],
            run: ((a: GuardedActions) => {
              saved = a;
              return {
                get then(): never {
                  throw new Error("getter boom");
                },
              };
            }) as never,
          },
        ],
      });
      await expect(ctx.workflows.run("getter")).rejects.toThrow("getter boom");
      expect(await tagOnce(saved!)).toEqual(REVOKED);
      expect(deps.mail.calls).toEqual([]);
    });
  });

  it("revoked while the user is still deciding: the late approval reaches no raw port", async () => {
    let approve!: (v: boolean) => void;
    const confirmation = new ScriptedConfirmation(() => new Promise<boolean>((r) => (approve = r)));
    const { deps } = setup(confirmation);
    const scope = deps.guarded.interactiveScope();
    const pending = scope.actions.mail.addTag(refs(1), "work"); // a user's own key: interactively confirmed
    await new Promise((r) => setTimeout(r, 0));
    expect(confirmation.requests).toHaveLength(1);
    scope.revoke();
    approve(true);
    expect(await pending).toEqual({ status: "denied", reason: "revoked", action: "mail_tag" });
    expect(deps.mail.calls).toEqual([]);
  });
});

describe("a module has no raw scheduler", () => {
  it("the context carries only the declared services, even if the host's services object holds more", () => {
    const { build } = setup();
    const ctx = build({ id: "a" });
    expect(Object.keys(ctx).sort()).toEqual(["agent", "background", "clock", "logger", "mail", "projection", "promptExecutor", "records", "requestReadAccess", "resolver", "search", "selection", "workflows"]);
    expect("scheduler" in ctx).toBe(false);
  });

  it("module A cannot displace or cancel module B's workflow schedule", async () => {
    const { build, deps } = setup();
    let bRuns = 0;
    const ctxB = build({ id: "b", workflows: [{ id: "b-wf", allowedActions: [], run: async () => void bRuns++ }] });
    const ctxA = build({ id: "a", workflows: [{ id: "a-wf", allowedActions: [], run: async () => {} }] });
    await ctxB.workflows.schedule("b-wf", 5);
    expect(await deps.scheduler.isScheduled("workflow:b-wf")).toBe(true);
    // Everything A has: no scheduler to reach `workflow:b-wf` with, and a runner that refuses B's id.
    const reach = (ctxA as unknown as { scheduler?: { schedule(id: string, m: number, fn: () => void): Promise<void>; cancel(id: string): Promise<void> } }).scheduler;
    expect(reach).toBeUndefined();
    await expect(ctxA.workflows.schedule("b-wf", 5)).rejects.toThrow(/not registered by this module/);
    await expect(ctxA.workflows.cancel("b-wf")).rejects.toThrow(/not registered by this module/);
    expect(await deps.scheduler.isScheduled("workflow:b-wf")).toBe(true);
    deps.clock.advanceMinutes(5);
    deps.alarms.fire("tbas:schedule:workflow:b-wf");
    await deps.scheduler.idle();
    expect(bRuns).toBe(1);
  });
});

describe("workflow input", () => {
  it("is validated as JSON and handed over as a clone", async () => {
    const { build } = setup();
    const received: unknown[] = [];
    const ctx = build({ id: "m", workflows: [{ id: "wf", allowedActions: [], run: async (_a, input) => void received.push(input) }] });
    const input = { ids: [1, 2], nested: { name: "x" } };
    const run = ctx.workflows.run("wf", input);
    input.ids.push(3); // mutated after the call: the workflow already has its own copy
    input.nested.name = "changed";
    await run;
    expect(received).toEqual([{ ids: [1, 2], nested: { name: "x" } }]);
    expect(received[0]).not.toBe(input);
    await ctx.workflows.run("wf");
    expect(received[1]).toBeUndefined();
    await ctx.workflows.run("wf", null);
    expect(received[2]).toBeNull();
  });

  it("rejects input that is not JSON, without running the workflow", async () => {
    const { build } = setup();
    let runs = 0;
    const ctx = build({ id: "m", workflows: [{ id: "wf", allowedActions: [], run: async () => void runs++ }] });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const bad of [() => 1, new Date(), new Map(), cyclic, { a: undefined }, Number.NaN, 1n, Symbol("s")]) await expect(ctx.workflows.run("wf", bad)).rejects.toThrow(TypeError);
    expect(runs).toBe(0);
  });
});

describe("tools under the authority the host binds", () => {
  const authorityTool = {
    id: "m",
    tools: [
      {
        name: "who",
        description: "d",
        inputSchema: { type: "object" },
        policyAction: "mail_search",
        handler: async (_args: Record<string, unknown>, { actions }: { actions: GuardedActions }) => ({ text: JSON.stringify(actions.context) }),
      },
    ],
  };

  it("toAgentTools(provider, actions) runs registry tools under the context of the actions it is given", async () => {
    const { registry, build, deps } = setup();
    build(authorityTool);
    const wf = deps.guarded.workflowScope("agent-wf");
    const [asWorkflow] = registry.toAgentTools("openai", wf.actions);
    const [asUser] = registry.toAgentTools("openai", deps.guarded.interactive());
    expect(await asWorkflow!.execute({}, { signal: signal() })).toEqual({ text: JSON.stringify({ kind: "background", workflowId: "agent-wf" }) });
    expect(await asUser!.execute({}, { signal: signal() })).toEqual({ text: JSON.stringify({ kind: "interactive" }) });
    // `invoke` passes it on as well.
    expect(await registry.invoke("who", {}, { actions: wf.actions })).toEqual({ ok: true, result: { text: JSON.stringify({ kind: "background", workflowId: "agent-wf" }) } });
  });

  it.each([true, false])("a workflow-driven module cannot tag without approval (allowlisted %s)", async (allowed) => {
    const { registry, build, deps, policy } = setup();
    build({
      id: "m",
      tools: [{ name: "tag", description: "d", inputSchema: { type: "object" }, handler: async (_a, { actions }) => ({ text: (await actions.mail.addTag(refs(1), "tbas_result")).status }) }],
      workflows: [{ id: "agent-wf", allowedActions: allowed ? ["mail_tag"] : [], run: async () => {} }],
    });
    expect(policy.decide({ action: "mail_tag", context: { kind: "background", workflowId: "agent-wf" } })).toBe(allowed ? "allow" : "deny");
    const scope = deps.guarded.workflowScope("agent-wf");
    const [asWorkflow] = registry.toAgentTools("openai", scope.actions);
    expect(await asWorkflow!.execute({}, { signal: signal() })).toEqual({ text: "denied" });
    expect(deps.mail.calls).toEqual([]);
    const [asUser] = registry.toAgentTools("openai", deps.guarded.interactive());
    expect(await asUser!.execute({}, { signal: signal() })).toEqual({ text: "ok" });
    expect(deps.mail.calls).toHaveLength(1);
  });

  describe("no authority, no run (fail closed: there is no interactive fallback)", () => {
    const counting = () => {
      const handlerCalls: unknown[] = [];
      const reg = {
        id: "m",
        tools: [{ name: "tag", description: "d", inputSchema: { type: "object" }, handler: async (_a: Record<string, unknown>, { actions }: { actions: GuardedActions }) => (handlerCalls.push(1), { text: (await tagOnce(actions)).status }) }],
      };
      return { handlerCalls, reg };
    };

    it("invoke without actions returns no_authority: zero handler calls, zero raw calls, prompt-free", async () => {
      const { registry, build, deps } = setup();
      const { handlerCalls, reg } = counting();
      build(reg);
      for (const context of [undefined, {}, { signal: signal() }, { actions: undefined }, { actions: null }]) {
        const out = await (registry as unknown as { invoke(n: string, a: unknown, c?: unknown): ReturnType<typeof registry.invoke> }).invoke("tag", {}, context);
        expect(out).toMatchObject({ ok: false, error: { code: "no_authority" } });
      }
      expect(handlerCalls).toEqual([]);
      expect(deps.mail.calls).toEqual([]);
      expect(deps.confirmation.requests).toEqual([]);
    });

    it("toAgentTools without actions: every call returns an error, zero handler calls, zero raw calls", async () => {
      const { registry, build, deps } = setup();
      const { handlerCalls, reg } = counting();
      build(reg);
      const [def] = (registry as unknown as { toAgentTools(p: string, a?: unknown): ReturnType<typeof registry.toAgentTools> }).toAgentTools("openai");
      const out = await def!.execute({}, { signal: signal() });
      expect(out).toMatchObject({ isError: true, text: expect.stringContaining("no_authority") });
      expect(handlerCalls).toEqual([]);
      expect(deps.mail.calls).toEqual([]);
    });

    it("the type system requires the actions", () => {
      const { registry } = setup();
      // @ts-expect-error invoke needs a context that carries actions
      void registry.invoke("x", {});
      // @ts-expect-error invoke's context needs actions, a signal alone is not authority
      void registry.invoke("x", {}, { signal: signal() });
      // @ts-expect-error toAgentTools needs the actions of the caller's dispatch
      void registry.toAgentTools("openai");
    });

    it("a registered tool's handler called directly without actions refuses to run", async () => {
      const { registry, build, deps } = setup();
      const { handlerCalls, reg } = counting();
      build(reg);
      await expect(registry.get("tag")!.handler({}, { signal: signal() })).rejects.toThrow(/no_authority/);
      expect(handlerCalls).toEqual([]);
      expect(deps.mail.calls).toEqual([]);
    });
  });

  describe("a tool handler runs under a revocable child of the caller's actions", () => {
    const savingTool = (saved: GuardedActions[]) => ({
      id: "m",
      tools: [{ name: "save", description: "d", inputSchema: { type: "object" }, handler: async (_a: Record<string, unknown>, { actions }: { actions: GuardedActions }) => (saved.push(actions), { text: (await tagOnce(actions)).status }) }],
      workflows: [{ id: "agent-wf", allowedActions: ["mail_tag"], run: async () => {} }],
    });

    it("after the handler settles it is denied while the parent workflow is still running; the parent's own actions still work", async () => {
      const { registry, build, deps } = setup();
      const saved: GuardedActions[] = [];
      build(savingTool(saved));
      const parent = deps.guarded.workflowScope("agent-wf", { tagKey: "tbas_result", refs: refs(1), current: async () => true });
      expect(await registry.invoke("save", {}, { actions: parent.actions })).toEqual({ ok: true, result: { text: "ok" } });
      expect(deps.mail.calls).toHaveLength(1);
      expect(saved[0]).not.toBe(parent.actions);
      expect(saved[0]!.context).toEqual({ kind: "background", workflowId: "agent-wf" }); // the parent's context and authority, no more
      expect(await tagOnce(saved[0]!)).toEqual(REVOKED);
      expect(saved[0]!.decide("mail_tag")).toBe("deny");
      expect(deps.mail.calls).toHaveLength(1);
      expect((await tagOnce(parent.actions)).status).toBe("ok"); // the parent was not revoked by the handler settling
      expect(deps.mail.calls).toHaveLength(2);
    });

    it("revoking the parent revokes a live child (the late approval reaches no raw port)", async () => {
      let approve!: (v: boolean) => void;
      const confirmation = new ScriptedConfirmation(() => new Promise<boolean>((r) => (approve = r)));
      const { registry, build, deps } = setup(confirmation);
      build({ id: "m", tools: [{ name: "tag", description: "d", inputSchema: { type: "object" }, handler: async (_a: Record<string, unknown>, { actions }: { actions: GuardedActions }) => ({ text: (await actions.mail.addTag(refs(1), "work")).status }) }] });
      const parent = deps.guarded.interactiveScope();
      const pending = registry.invoke("tag", {}, { actions: parent.actions });
      await new Promise((r) => setTimeout(r, 0));
      expect(confirmation.requests).toHaveLength(1);
      parent.revoke();
      approve(true);
      expect(await pending).toEqual({ ok: true, result: { text: "denied" } });
      expect(deps.mail.calls).toEqual([]);
    });

    it("a child scope derived directly from a scope: revoking it leaves the parent live; revoking the parent ends every depth", async () => {
      const { deps } = setup();
      const parent = deps.guarded.interactiveScope();
      const child = parent.child();
      const grandchild = child.child();
      child.revoke();
      expect(await tagOnce(child.actions)).toEqual(REVOKED);
      expect(await tagOnce(grandchild.actions)).toEqual(REVOKED); // revoked through its parent
      expect((await tagOnce(parent.actions)).status).toBe("ok");
      const other = parent.child();
      parent.revoke();
      expect(await tagOnce(other.actions)).toEqual(REVOKED);
      expect(deps.mail.calls).toHaveLength(1);
    });

    it("delegate refuses actions this host did not mint (no authority from a look-alike)", async () => {
      const { registry, build, deps } = setup();
      const { handlerCalls, reg } = (() => {
        const handlerCalls: unknown[] = [];
        return { handlerCalls, reg: { id: "m", tools: [{ name: "t", description: "d", inputSchema: { type: "object" }, handler: async () => (handlerCalls.push(1), { text: "ran" }) }] } };
      })();
      build(reg);
      const fake = { context: { kind: "interactive" }, decide: () => "allow", mail: {}, mcp: {} };
      expect(await registry.invoke("t", {}, { actions: fake })).toMatchObject({ ok: false, error: { code: "handler_error", message: expect.stringContaining("no_authority") } });
      expect(handlerCalls).toEqual([]);
      expect(deps.mail.calls).toEqual([]);
    });
  });

  describe("cancellation reaches the guarded mail mutations", () => {
    it("a tool's signal cancelled during a pending tag confirmation: the later approval makes zero raw calls", async () => {
      let approve!: (v: boolean) => void;
      const confirmation = new ScriptedConfirmation(() => new Promise<boolean>((r) => (approve = r)));
      const { registry, build, deps } = setup(confirmation);
      build({ id: "m", tools: [{ name: "tag", description: "d", inputSchema: { type: "object" }, handler: async (_a: Record<string, unknown>, { actions, signal }: { actions: GuardedActions; signal: AbortSignal }) => ({ text: (await actions.mail.addTag(refs(1), "work", { signal })).status }) }] });
      const controller = new AbortController();
      const pending = registry.invoke("tag", {}, { actions: deps.guarded.interactive(), signal: controller.signal });
      await new Promise((r) => setTimeout(r, 0));
      expect(confirmation.requests).toHaveLength(1);
      controller.abort();
      approve(true);
      expect(await pending).toEqual({ ok: true, result: { text: "denied" } });
      expect(deps.mail.calls).toEqual([]);
    });

    // A policy that confirms every mutation, so each one has a pending approval to cancel during.
    const confirmAll = (confirmation: ScriptedConfirmation) => hostDeps(new DefaultExecutionPolicy({ interactive: { mail_tag: "confirm", mail_untag: "confirm", mail_move: "confirm", mail_create_folder: "confirm" } }), confirmation);
    const folder = { accountId: "a", path: "/x" };
    const mutations: Array<[string, (a: GuardedActions, signal: AbortSignal) => Promise<unknown>]> = [
      ["addTag", (a, signal) => a.mail.addTag(refs(1), "work", { signal })],
      ["removeTag", (a, signal) => a.mail.removeTag(refs(1), "tbas_result", { signal })],
      ["move", (a, signal) => a.mail.move(refs(1)[0]!, folder, { signal })],
      ["createFolder", (a, signal) => a.mail.createFolder(folder, "n", { signal })],
    ];

    for (const [name, act] of mutations) {
      it(`${name}: an already-aborted signal asks nobody and reaches no raw port`, async () => {
        const deps = confirmAll(new ScriptedConfirmation(true));
        expect(await act(deps.guarded.interactive(), AbortSignal.abort())).toMatchObject({ status: "denied", reason: "cancelled" });
        expect(deps.confirmation.requests).toEqual([]);
        expect(deps.mail.calls).toEqual([]);
      });

      it(`${name}: aborted while the approval is pending, the late approval reaches no raw port`, async () => {
        let approve!: (v: boolean) => void;
        const deps = confirmAll(new ScriptedConfirmation(() => new Promise<boolean>((r) => (approve = r))));
        const controller = new AbortController();
        const pending = act(deps.guarded.interactive(), controller.signal);
        await new Promise((r) => setTimeout(r, 0));
        expect(deps.confirmation.requests).toHaveLength(1);
        controller.abort();
        approve(true);
        expect(await pending).toMatchObject({ status: "denied", reason: "cancelled" });
        expect(deps.mail.calls).toEqual([]);
      });
    }
  });

  it("toolGate decides with the actions it is given: a workflow's context denies what the user's allows", async () => {
    const { registry, build, deps } = setup();
    build(authorityTool);
    const call = { name: registry.wireName("who", "openai"), args: {} };
    expect(await toolGate(deps.guarded.interactive(), registry, "openai")(call)).toEqual({ allow: true });
    const gate = toolGate(deps.guarded.workflowScope("agent-wf").actions, registry, "openai");
    expect(await gate(call)).toMatchObject({ allow: false, reason: expect.stringContaining("mail_search") });
    // and it denies everything once the workflow's actions are revoked
    const scope = deps.guarded.interactiveScope();
    scope.revoke();
    expect(await toolGate(scope.actions, registry, "openai")(call)).toMatchObject({ allow: false });
  });
});

describe("a workflow registration is captured once", () => {
  it("each of id, allowedActions and run is read exactly once; the run map, the record and the policy agree", async () => {
    const { host, build, policy } = setup();
    const reads = { id: 0, allowedActions: 0, run: 0 };
    const ran: string[] = [];
    // A getter that answers differently on every read, as a hostile or merely buggy module could.
    const shifting = {
      get id() {
        return `wf-${++reads.id}`;
      },
      get allowedActions() {
        return reads.allowedActions++ === 0 ? ["mail_tag"] : ["mail_untag"];
      },
      get run() {
        const n = ++reads.run;
        return async () => void ran.push(`run-${n}`);
      },
    };
    const ctx = build({ id: "m", workflows: [shifting as never] });
    expect(reads).toEqual({ id: 1, allowedActions: 1, run: 1 });
    const [recorded] = host.modules()[0]!.workflows!;
    expect(recorded).toEqual({ id: "wf-1", allowedActions: ["mail_tag"] });
    await ctx.workflows.run(recorded!.id); // the id the record shows is the one the runner resolves
    expect(ran).toEqual(["run-1"]);
    expect(policy.decide({ action: "mail_tag", context: { kind: "background", workflowId: "wf-1" } })).toBe("allow");
    expect(policy.decide({ action: "mail_untag", context: { kind: "background", workflowId: "wf-1" } })).toBe("deny");
    await expect(ctx.workflows.run("wf-2")).rejects.toThrow(/not registered by this module/);
  });
});
