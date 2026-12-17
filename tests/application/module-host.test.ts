import { describe, expect, it } from "vitest";
import { createJsonSchemaValidator } from "../../src/adapters/pi";
import { ALARM_PREFIX, DefaultExecutionPolicy, ModuleHost, PROVIDER_WIRE_CONSTRAINTS, ToolRegistryImpl, WORKFLOW_SCHEDULE_PREFIX, toWireName, type GuardedActions, type ModuleContext, type ModuleRegistration } from "../../src/application";
import { mcpAction } from "../../src/domain";
import { hostDeps, refs } from "../doubles/ports";

const setup = () => {
  const registry = new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS });
  const policy = new DefaultExecutionPolicy();
  const deps = hostDeps(policy);
  return { registry, policy, deps, host: new ModuleHost({ registry, workflows: policy, guarded: deps.guarded, scheduler: deps.scheduler }) };
};
const noRun = async () => {};
const tool = (name: string) => ({ name, description: "d", inputSchema: { type: "object" }, handler: async () => ({ text: "" }) });
const reg = (id: string, extra: Partial<ModuleRegistration> = {}): ModuleRegistration => ({ id, ...extra });

describe("ModuleHost (Decision 10: registered modules only)", () => {
  it("contributes tools, views, menus, settings, wizard steps, handlers and workflow allow-lists", () => {
    const { host, registry, policy } = setup();
    const mount = () => {};
    host.register(
      reg("chat", {
        tools: [tool("chat_ask")],
        views: [{ id: "chat", title: "Chat", mount }],
        menus: [{ id: "m", title: "M", contexts: ["message_list"], onClick: () => {} }],
        settingsSections: [{ id: "s", title: "S", mount }],
        wizardSteps: [{ id: "w", title: "W", mount }],
        handlers: [{ event: "new-mail", handle: () => {} }],
        workflows: [{ id: "chat-wf", allowedActions: ["mail_tag"], run: noRun }],
      }),
    );
    host.register(reg("briefing", { handlers: [{ event: "alarm", handle: () => {} }] }));
    expect(registry.get("chat_ask")).toBeDefined();
    expect(policy.decide({ action: "mail_tag", context: { kind: "background", workflowId: "chat-wf" } })).toBe("allow");
    expect(host.views().map((v) => v.id)).toEqual(["chat"]);
    expect(host.menus()).toHaveLength(1);
    expect(host.settingsSections()).toHaveLength(1);
    expect(host.wizardSteps()).toHaveLength(1);
    expect(host.handlers("new-mail")).toHaveLength(1);
    expect(host.handlers("alarm")).toHaveLength(1);
    expect(host.modules().map((m) => m.id)).toEqual(["chat", "briefing"]);
  });

  it("an unregistered module contributes nothing: the shell sees only registered modules", () => {
    const { host } = setup();
    expect(host.views()).toEqual([]);
    expect(host.modules()).toEqual([]);
  });

  it("rejects bad ids and duplicate modules, tools and workflows, registering nothing from a rejected module", () => {
    const { host, registry, policy } = setup();
    expect(() => host.register(reg("Bad Id"))).toThrow(/invalid module id/);
    host.register(reg("a", { tools: [tool("t1")], workflows: [{ id: "wf", allowedActions: [], run: noRun }] }));
    expect(() => host.register(reg("a"))).toThrow(/already registered/);
    expect(() => host.register(reg("b", { tools: [tool("fresh"), tool("t1")] }))).toThrow(/duplicate tool name: t1/);
    expect(() => host.register(reg("c", { tools: [tool("x"), tool("x")] }))).toThrow(/duplicate tool name: x/);
    expect(() => host.register(reg("d", { tools: [tool("ok")], workflows: [{ id: "wf", allowedActions: [], run: noRun }] }))).toThrow(/duplicate workflow id/);
    expect(registry.get("fresh")).toBeUndefined();
    expect(registry.get("ok")).toBeUndefined();
    expect(registry.get("x")).toBeUndefined();
    expect(policy.hasWorkflow("wf")).toBe(true);
    expect(host.modules().map((m) => m.id)).toEqual(["a"]);
  });

  it("a workflow may list MCP actions explicitly; undeclared ones stay denied", () => {
    const { host, policy } = setup();
    host.register(reg("m", { workflows: [{ id: "wf", allowedActions: [mcpAction("files", "put")], run: noRun }] }));
    const ctx = { kind: "background", workflowId: "wf" } as const;
    // Listed: `confirm`, which the host answers from the workflow's grant of that server (AC-HARD-2), never `allow` by the list alone.
    expect(policy.decide({ action: mcpAction("files", "put"), context: ctx })).toBe("confirm");
    expect(policy.decide({ action: mcpAction("files", "get"), context: ctx })).toBe("deny");
  });

  it("register is atomic: an invalid later tool leaves nothing registered (tools, workflows, module), and the corrected registration succeeds", () => {
    const { host, registry, policy } = setup();
    const broken = { ...tool("second"), inputSchema: { type: "string" } } as unknown as ReturnType<typeof tool>;
    const registration = reg("m", { tools: [tool("first"), broken, tool("third")], workflows: [{ id: "wf-m", allowedActions: ["mail_tag"], run: noRun }] });
    expect(() => host.register(registration)).toThrow(/module m: .*second.*inputSchema/);
    expect(registry.list()).toEqual([]);
    expect(registry.get("first")).toBeUndefined();
    expect(policy.hasWorkflow("wf-m")).toBe(false);
    expect(host.modules()).toEqual([]);
    expect(registry.resolveWireName("first", "openai")).toBeUndefined();

    host.register(reg("m", { tools: [tool("first"), tool("second"), tool("third")], workflows: [{ id: "wf-m", allowedActions: ["mail_tag"], run: noRun }] }));
    expect(registry.list().map((t) => t.name)).toEqual(["first", "second", "third"]);
    expect(policy.hasWorkflow("wf-m")).toBe(true);
    expect(host.modules().map((m) => m.id)).toEqual(["m"]);
  });

  it("register is atomic for a later invalid workflow too: the module's tools are not left behind", () => {
    const { host, registry, policy } = setup();
    expect(() => host.register(reg("m", { tools: [tool("t")], workflows: [{ id: "ok", allowedActions: [], run: noRun }, { id: "", allowedActions: [], run: noRun }] }))).toThrow(/workflow id/);
    expect(() => host.register(reg("m", { tools: [tool("t")], workflows: [{ id: "ok", allowedActions: "mail_tag" as unknown as string[], run: noRun }] }))).toThrow(/allowedActions/);
    expect(registry.get("t")).toBeUndefined();
    expect(policy.hasWorkflow("ok")).toBe(false);
    host.register(reg("m", { tools: [tool("t")], workflows: [{ id: "ok", allowedActions: [], run: noRun }] }));
    expect(registry.get("t")).toBeDefined();
  });

  it("a wire-name collision between two tools of one registration is rejected before anything is committed", () => {
    const { registry, host } = setup();
    const openai = PROVIDER_WIRE_CONSTRAINTS.find((c) => c.provider === "openai")!;
    const clashing = toWireName("has space", openai); // the wire name "has space" is rewritten to...
    expect(clashing).not.toBe("has space");
    // ...is a perfectly valid registry name of its own, which would then share a wire name with the first tool.
    expect(() => host.register(reg("m", { tools: [tool("fine"), tool("has space"), tool(clashing)] }))).toThrow(/wire name .* collides/);
    expect(registry.list()).toEqual([]);
    host.register(reg("m", { tools: [tool("fine"), tool("has space")] }));
    expect(registry.list().map((t) => t.name)).toEqual(["fine", "has space"]);
  });


  it("modules() and the contribution lists are frozen snapshots: mutating them, or the caller's registration afterwards, changes neither the host nor a workflow's allow-list", () => {
    const { host, policy, registry } = setup();
    const allowed = ["mail_tag"];
    const registration = reg("m", {
      tools: [tool("t")],
      menus: [{ id: "menu", title: "M", contexts: ["message_list"], onClick: () => {} }],
      views: [{ id: "v", title: "V", mount: () => {} }],
      workflows: [{ id: "wf", allowedActions: allowed, run: noRun }],
    });
    host.register(registration);
    // The caller keeps editing its own registration after the fact.
    allowed.push("mail_untag");
    registration.workflows![0]!.allowedActions = ["mail_untag"];
    registration.workflows!.push({ id: "late", allowedActions: ["mail_tag"], run: noRun });
    registration.views![0]!.title = "changed";
    registration.menus![0]!.contexts.push("tools_menu");
    registration.tools!.push(tool("late-tool"));
    // Another consumer edits what the host hands out.
    const handed = host.modules()[0]!;
    for (const mutate of [
      () => (handed.workflows![0]!.allowedActions as string[]).push("mail_untag"),
      () => ((handed.workflows![0]!.allowedActions as string[])[0] = "mail_untag"),
      () => ((handed.workflows![0] as { id: string }).id = "other"),
      () => (handed.workflows as unknown as unknown[]).push({ id: "extra", allowedActions: ["mail_tag"] }),
      () => ((handed.views![0] as { title: string }).title = "hacked"),
      () => handed.menus![0]!.contexts.push("x"),
      () => ((handed.tools![0] as { policyAction?: string }).policyAction = "mail_search"),
      () => ((handed.tools![0]!.inputSchema as { type: string }).type = "string"),
      () => ((handed as { id: string }).id = "other"),
    ]) {
      try {
        mutate();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
      }
    }
    const wf = (action: string, workflowId = "wf") => policy.decide({ action, context: { kind: "background", workflowId } });
    expect(wf("mail_tag")).toBe("allow");
    expect(wf("mail_untag")).toBe("deny");
    expect(policy.hasWorkflow("late")).toBe(false);
    expect(policy.hasWorkflow("extra")).toBe(false);
    expect(host.modules().map((m) => m.id)).toEqual(["m"]);
    const again = host.modules()[0]!;
    expect(again.workflows).toEqual([{ id: "wf", allowedActions: ["mail_tag"] }]);
    expect(again.tools!.map((t) => t.name)).toEqual(["t"]);
    expect(again.tools![0]).toBe(registry.get("t")); // the registry's own frozen copy, not the caller's object
    expect(host.views().map((v) => v.title)).toEqual(["V"]);
    expect(host.menus()[0]!.contexts).toEqual(["message_list"]);
    expect(Object.isFrozen(again) && Object.isFrozen(again.workflows) && Object.isFrozen(again.workflows![0]!.allowedActions)).toBe(true);
  });

  describe("class-instance contributions (fields and callbacks on the prototype)", () => {
    class ClassView {
      mounted: Element[] = [];
      get id() { return "cv"; }
      get title() { return "Class view"; }
      mount(target: Element) {
        this.mounted.push(target);
        return () => this.mounted.pop();
      }
    }
    class ClassHandler {
      seen: unknown[] = [];
      get event() { return "new-mail"; }
      handle(payload: unknown) {
        this.seen.push(payload);
      }
    }
    class ClassMenu {
      clicks = 0;
      get id() { return "cm"; }
      get title() { return "Menu"; }
      get contexts() { return ["message_list"]; }
      onClick() { this.clicks++; }
    }
    class ClassTool {
      calls = 0;
      get name() { return "class_tool"; }
      get description() { return "d"; }
      get inputSchema() { return { type: "object" }; }
      get policyAction() { return "class_tool"; }
      async handler() { this.calls++; return { text: `call ${this.calls}` }; }
    }
    class ClassWorkflow {
      get id() { return "class-wf"; }
      get allowedActions() { return ["mail_tag"]; }
      async run() {}
    }

    it("a class-based handler keeps its event and its `this`", async () => {
      const { host } = setup();
      const handler = new ClassHandler();
      host.register(reg("h", { handlers: [handler] }));
      const [registered] = host.handlers("new-mail");
      expect(registered?.event).toBe("new-mail");
      await registered!.handle({ n: 1 });
      expect(handler.seen).toEqual([{ n: 1 }]);
    });

    it("a class-based view keeps its id, title and mount's `this`; settings sections and wizard steps likewise", () => {
      const { host } = setup();
      const view = new ClassView();
      const section = new ClassView();
      const step = new ClassView();
      host.register(reg("v", { views: [view], settingsSections: [section], wizardSteps: [step] }));
      expect(host.views().map((v) => [v.id, v.title])).toEqual([["cv", "Class view"]]);
      const target = {} as Element;
      const unmount = host.views()[0]!.mount(target) as () => void;
      expect(view.mounted).toEqual([target]);
      unmount();
      expect(view.mounted).toEqual([]);
      host.settingsSections()[0]!.mount(target);
      host.wizardSteps()[0]!.mount(target);
      expect(section.mounted).toEqual([target]);
      expect(step.mounted).toEqual([target]);
    });

    it("class-based menus, tools and workflows are captured too: fields, bound callbacks, allow-list", async () => {
      const { host, registry, policy, deps } = setup();
      const menu = new ClassMenu();
      const toolInstance = new ClassTool();
      host.register(reg("c", { menus: [menu], tools: [toolInstance], workflows: [new ClassWorkflow()] }));
      host.menus()[0]!.onClick();
      expect(menu.clicks).toBe(1);
      expect(host.menus()[0]).toMatchObject({ id: "cm", title: "Menu", contexts: ["message_list"] });
      expect(registry.get("class_tool")?.policyAction).toBe("class_tool");
      const outcome = await registry.invoke("class_tool", {}, { actions: deps.guarded.interactive() });
      expect(outcome).toMatchObject({ ok: true, result: { text: "call 1" } });
      expect(toolInstance.calls).toBe(1);
      expect(policy.decide({ action: "mail_tag", context: { kind: "background", workflowId: "class-wf" } })).toBe("allow");
    });
  });
});

describe("a module id is read once (S3 carry-over)", () => {
  it("an id that answers differently on a second read is validated and stored as the id of the first read", () => {
    const { host } = setup();
    let reads = 0;
    const shifty = {
      get id() {
        reads++;
        return reads === 1 ? "first-read" : "second-read";
      },
    } as ModuleRegistration;
    host.register(shifty);
    expect(reads).toBe(1);
    expect(host.modules().map((m) => m.id)).toEqual(["first-read"]);
    // The duplicate check saw the same id the record carries.
    expect(() => host.register(reg("first-read"))).toThrow(/already registered: first-read/);
    expect(() => host.register(reg("second-read"))).not.toThrow();
  });

  it("an id that is valid on the first read and invalid on the second is registered as valid, not half-validated", () => {
    const { host } = setup();
    let reads = 0;
    host.register({ get id() { return ++reads === 1 ? "ok-id" : "NOT VALID"; } } as ModuleRegistration);
    expect(host.modules().map((m) => m.id)).toEqual(["ok-id"]);
  });

  it("an id that is invalid on the first read is rejected whatever a later read says, and nothing is registered", () => {
    const { host } = setup();
    let reads = 0;
    expect(() => host.register({ tools: [tool("t1")], get id() { return ++reads === 1 ? "BAD ID" : "good-id"; } } as ModuleRegistration)).toThrow(/invalid module id/);
    expect(host.modules()).toEqual([]);
  });
});

describe("authority is bound at dispatch (AC-POL-5)", () => {
  /** Builds a module the way composition does and returns the context its factory saw. */
  const build = (host: ModuleHost, registration: ModuleRegistration): ModuleContext => {
    let seen: ModuleContext | undefined;
    const services = { mail: {}, resolver: {}, records: {}, clock: { now: () => 0 }, logger: { debug() {}, info() {}, warn() {}, error() {} } } as never;
    host.instantiate((context) => {
      seen = context;
      return registration;
    }, services);
    return seen!;
  };
  /** Records the actions a workflow was given and what `use` (run while they are live: they are revoked once `run` settles) returned. */
  const recorder = <T = never>(use?: (actions: GuardedActions) => Promise<T>) => {
    const seen: GuardedActions[] = [];
    const used: T[] = [];
    return {
      seen,
      used,
      run: async (actions: GuardedActions) => {
        seen.push(actions);
        if (use) used.push(await use(actions));
      },
    };
  };

  it("module A cannot run, schedule or cancel under module B's workflow id, and its own workflow acts as A", async () => {
    const { host, deps } = setup();
    const b = recorder((actions) => actions.mail.addTag(refs(1), "tbas_result"));
    const a = recorder((actions) => actions.mail.addTag(refs(1), "tbas_result"));
    const ctxB = build(host, { id: "module-b", workflows: [{ id: "wf-b", allowedActions: ["mail_tag"], run: b.run }] });
    const ctxA = build(host, { id: "module-a", workflows: [{ id: "wf-a", allowedActions: [], run: a.run }] });

    for (const attempt of [() => ctxA.workflows.run("wf-b"), () => ctxA.workflows.schedule("wf-b", 5), () => ctxA.workflows.cancel("wf-b"), () => ctxA.workflows.run("nope")]) {
      await expect(attempt()).rejects.toThrow(/workflow was not registered by this module/);
    }
    expect(b.seen).toEqual([]);
    expect(deps.alarms.created).toEqual([]);
    // Nor can A register under B's id.
    expect(() => host.register({ id: "module-c", workflows: [{ id: "wf-b", allowedActions: ["mail_tag"], run: noRun }] })).toThrow(/duplicate workflow id/);

    // A's own workflow is bound to wf-a, whose allow-list is empty: the tag is denied by policy and never reaches the raw port.
    await ctxA.workflows.run("wf-a");
    expect(a.seen).toHaveLength(1);
    expect(a.seen[0]!.context).toEqual({ kind: "background", workflowId: "wf-a" });
    expect(a.used).toEqual([{ status: "denied", reason: "policy", action: "mail_tag" }]);
    expect(deps.mail.calls).toEqual([]);

    // B's runner reaches B's workflow, bound to wf-b, whose allow-list alone cannot authorize a tag.
    await ctxB.workflows.run("wf-b");
    expect(b.seen[0]!.context).toEqual({ kind: "background", workflowId: "wf-b" });
    expect(b.used[0]!.status).toBe("denied");
    expect(deps.mail.calls).toHaveLength(0);
  });

  it("the module context has no member that yields actions for a chosen id or an interactive context", () => {
    const { host } = setup();
    const ctx = build(host, { id: "m" });
    const members = [...Object.entries(ctx), ...Object.entries(ctx.workflows)];
    for (const [name] of members) expect(["guarded", "interactive", "forWorkflow"], name).not.toContain(name);
    for (const [, member] of members) if (typeof member === "object" && member !== null) for (const key of ["interactive", "forWorkflow"]) expect(key in member).toBe(false);
    expect(Object.isFrozen(ctx) && Object.isFrozen(ctx.workflows)).toBe(true);
  });

  it("a background workflow gets background authority only: interactive-only actions are denied, with no confirmation", async () => {
    const { host, deps } = setup();
    const wf = recorder(async (actions) => ({
      kind: actions.context.kind,
      // Interactively these are allowed (mail_search) or confirmed (a user's own tag key); a workflow gets neither.
      search: actions.decide("mail_search"),
      tag: await actions.mail.addTag(refs(1), "work"),
      mcp: await actions.mcp.callTool("files", "read_file", {}),
    }));
    const ctx = build(host, { id: "m", workflows: [{ id: "wf", allowedActions: ["mail_tag"], run: wf.run }] });
    await ctx.workflows.run("wf");
    const [seen] = wf.used;
    expect(seen!.kind).toBe("background");
    expect(seen!.search).toBe("deny");
    expect(seen!.tag).toEqual({ status: "denied", reason: "policy", action: "mail_tag" });
    expect(seen!.mcp).toMatchObject({ status: "denied", reason: "policy" });
    expect(deps.confirmation.requests).toEqual([]);
    expect(deps.mail.calls).toEqual([]);
    expect(deps.mcp.calls).toEqual([]);
  });

  it("an event handler receives only its payload: no authority at all", async () => {
    const { host } = setup();
    const argc: number[] = [];
    build(host, { id: "m", handlers: [{ event: "new-mail", handle: (...args: unknown[]) => void argc.push(args.length) }] });
    await host.handlers("new-mail")[0]!.handle({ id: 1 });
    expect(argc).toEqual([1]);
  });

  it("user-initiated entry points (a view, a menu, a settings section, a wizard step, a tool) receive interactive actions", async () => {
    const { host, registry, deps } = setup();
    const got: Array<[string, GuardedActions]> = [];
    const entry = (name: string) => (...args: unknown[]) => void got.push([name, args.at(-1) as GuardedActions]);
    build(host, {
      id: "m",
      views: [{ id: "v", title: "V", mount: entry("view") as never }],
      menus: [{ id: "mn", title: "M", contexts: ["message_list"], onClick: entry("menu") as never }],
      settingsSections: [{ id: "s", title: "S", mount: entry("settings") as never }],
      wizardSteps: [{ id: "w", title: "W", mount: entry("wizard") as never }],
      tools: [{ name: "t", description: "d", inputSchema: { type: "object" }, handler: async (_args, context) => (got.push(["tool", context.actions]), { text: "" }) }],
    });
    const target = {} as Element;
    host.views()[0]!.mount(target);
    host.menus()[0]!.onClick();
    host.settingsSections()[0]!.mount(target);
    host.wizardSteps()[0]!.mount(target);
    await registry.invoke("t", {}, { actions: deps.guarded.interactive() });
    expect(got.map(([name]) => name)).toEqual(["view", "menu", "settings", "wizard", "tool"]);
    for (const [name, actions] of got) expect(actions.context, name).toEqual({ kind: "interactive" });
    // Interactive authority: the user's own tag key is confirmed and then applied.
    expect((await got[0]![1].mail.addTag(refs(1), "work")).status).toBe("ok");
    expect(deps.confirmation.requests).toEqual([{ kind: "tag", operation: "add", tagKey: "work", messageCount: 1 }]);
  });

  it("a scheduled workflow fires with actions bound to its own id; an unregistered runner cannot run before registration", async () => {
    const { host, deps } = setup();
    const wf = recorder();
    let early: Promise<void> | undefined;
    host.instantiate((context) => {
      early = context.workflows.run("wf"); // during the factory: the module is not registered yet
      return { id: "m", workflows: [{ id: "wf", allowedActions: ["mail_tag"], run: wf.run }] };
    }, { mail: {}, resolver: {}, records: {}, clock: { now: () => 0 }, logger: { debug() {}, info() {}, warn() {}, error() {} } } as never);
    await expect(early).rejects.toThrow(/only once the module is registered/);

    // Schedule through the owning module's runner.
    const owner = build(host, { id: "owner", workflows: [{ id: "wf-sched", allowedActions: ["mail_tag"], run: wf.run }] });
    await owner.workflows.schedule("wf-sched", 5);
    expect(deps.alarms.created).toEqual([{ name: `${ALARM_PREFIX}${WORKFLOW_SCHEDULE_PREFIX}wf-sched`, periodInMinutes: 5 }]);
    deps.clock.advanceMinutes(5);
    deps.alarms.fire(`${ALARM_PREFIX}${WORKFLOW_SCHEDULE_PREFIX}wf-sched`);
    await deps.scheduler.idle();
    expect(wf.seen).toHaveLength(1);
    expect(wf.seen[0]!.context).toEqual({ kind: "background", workflowId: "wf-sched" });
  });
});
