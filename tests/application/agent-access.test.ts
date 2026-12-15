// AgentAccess: a module asks for a run and gets the registry's tools under ITS OWN dispatch's actions, never more.
import { describe, expect, it } from "vitest";
import { createJsonSchemaValidator } from "../../src/adapters/pi";
import { AgentAccessImpl, AgentRefusedError, ClearLatch, DefaultExecutionPolicy, PROVIDER_WIRE_CONSTRAINTS, ToolRegistryImpl, createGuardedActions } from "../../src/application";
import { ModelNotConfiguredError, type AgentRun, type AgentRunRequest, type AgentRuntime, type Logger } from "../../src/domain";
import { RecordingMailActions, RecordingMcpClient, ScriptedConfirmation, rawExtras } from "../doubles/ports";

const schema = { type: "object", properties: {}, additionalProperties: false } as const;
const tool = (name: string, policyAction?: string) => ({ name, description: name, inputSchema: schema, ...(policyAction ? { policyAction } : {}), handler: async () => ({ text: name }) });

function setup() {
  const registry = new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS });
  registry.registerAll([tool("mail_search"), tool("mail_tag"), tool("secret_tool"), tool("aliased", "mail_read")]);
  const policy = new DefaultExecutionPolicy();
  policy.allowWorkflow("digest", ["mail_search"]);
  const guarded = createGuardedActions({ ...rawExtras(), policy, confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() });
  const requests: AgentRunRequest[] = [];
  const run = { events: (async function* () {})(), cancel() {}, result: Promise.resolve({ status: "completed", text: "" }) } as AgentRun;
  const runtime: AgentRuntime = { run: (request) => (requests.push(request), run) };
  const lines: string[] = [];
  const logger: Logger = { debug() {}, info: (m, f) => void lines.push(m + JSON.stringify(f ?? {})), warn() {}, error() {} };
  const access = new AgentAccessImpl({ bind: async () => ({ runtime, provider: "ollama" }), registry, logger });
  return { registry, guarded, requests, run, access, lines, logger };
}

describe("AgentAccessImpl", () => {
  it("offers a user-started run the tools its policy does not deny (allow and confirm), and none without a policy entry", async () => {
    const w = setup();
    expect(await w.access.start({ prompt: "p", actions: w.guarded.interactive() })).toBe(w.run);
    expect(w.requests[0]!.tools.map((t) => t.name).sort()).toEqual(["aliased", "mail_search", "mail_tag"]); // secret_tool has no policy entry: denied
  });

  it("refuses every non-interactive dispatch with a typed no_authority error, before the model binding is read and with zero model fetches", async () => {
    const w = setup();
    let bound = 0;
    const counting = new AgentAccessImpl({ bind: async () => (bound++, { runtime: { run: () => { throw new Error("must not run"); } }, provider: "ollama" }), registry: w.registry, logger: w.logger });
    for (const actions of [w.guarded.forWorkflow("digest"), w.guarded.forWorkflow("undeclared"), w.guarded.workflowScope("digest").actions]) {
      const refused = await counting.start({ prompt: "p", actions }).then(() => undefined, (e: unknown) => e);
      expect(refused).toBeInstanceOf(AgentRefusedError);
      expect(refused).toMatchObject({ code: "no_authority", contextKind: "background", message: expect.stringMatching(/agent runs require a user-started interactive dispatch/) });
    }
    expect(bound).toBe(0);
    expect(w.requests).toEqual([]);
    // The allow-list does not change this: a workflow that lists a read tool still cannot start a run.
    await expect(w.access.start({ prompt: "p", actions: w.guarded.forWorkflow("digest") })).rejects.toMatchObject({ code: "no_authority" });
    expect(w.requests).toEqual([]);
    expect(w.lines.join("\n")).not.toMatch(/agent run started/);
  });

  it("a refused start does not stop the user's own run from starting", async () => {
    const w = setup();
    await expect(w.access.start({ prompt: "p", actions: w.guarded.forWorkflow("digest") })).rejects.toBeInstanceOf(AgentRefusedError);
    expect(await w.access.start({ prompt: "p", actions: w.guarded.interactive() })).toBe(w.run);
  });

  it("the gate decides with the same actions: it blocks what they deny and passes what they allow", async () => {
    const w = setup();
    await w.access.start({ prompt: "p", actions: w.guarded.interactive() });
    const { gate } = w.requests[0]!;
    expect(await gate!({ name: "mail_search", args: {} })).toEqual({ allow: true });
    expect(await gate!({ name: "secret_tool", args: {} })).toEqual({ allow: false, reason: "not permitted by policy: secret_tool" });
    expect(await gate!({ name: "not_registered", args: {} })).toEqual({ allow: false, reason: "unknown tool: not_registered" });
  });

  it("the offered tools execute through the registry under those actions", async () => {
    const w = setup();
    await w.access.start({ prompt: "p", actions: w.guarded.interactive() });
    const search = w.requests[0]!.tools.find((t) => t.name === "mail_search")!;
    expect(await search.execute({}, { signal: new AbortController().signal })).toEqual({ text: "mail_search" });
  });

  it("passes the system prompt, the history and the prompt on, and leaves out what was not given", async () => {
    const w = setup();
    await w.access.start({ prompt: "now", actions: w.guarded.interactive() });
    expect(Object.keys(w.requests[0]!).sort()).toEqual(["gate", "prompt", "tools"]);
    await w.access.start({ systemPrompt: "sys", history: [{ role: "user", text: "a" }, { role: "assistant", text: "b" }], prompt: "now", actions: w.guarded.interactive() });
    expect(w.requests[1]).toMatchObject({ systemPrompt: "sys", prompt: "now", history: [{ role: "user", text: "a" }, { role: "assistant", text: "b" }] });
  });

  it("a missing model configuration rejects before a run exists; the log carries counts only", async () => {
    const w = setup();
    const refusing = new AgentAccessImpl({ bind: async () => { throw new ModelNotConfiguredError("generative"); }, registry: w.registry });
    await expect(refusing.start({ prompt: "p", actions: w.guarded.interactive() })).rejects.toBeInstanceOf(ModelNotConfiguredError);
    await w.access.start({ prompt: "SECRET-PROMPT", history: [{ role: "user", text: "SECRET-HISTORY" }], actions: w.guarded.interactive() });
    expect(w.lines.join("\n")).toContain('"historyMessages":1');
    expect(w.lines.join("\n")).not.toMatch(/SECRET/);
  });
  describe("a run lives as long as the dispatch that started it", () => {
    const runWith = (cancel: () => void, result: Promise<unknown> = new Promise(() => {})) => ({ events: (async function* () {})(), cancel, result }) as unknown as AgentRun;

    it("start() after the dispatch was revoked is refused with a typed error, and nothing is bound or fetched", async () => {
      const w = setup();
      let bound = 0;
      const counting = new AgentAccessImpl({ bind: async () => (bound++, { runtime: { run: () => { throw new Error("must not run"); } }, provider: "ollama" }), registry: w.registry, logger: w.logger });
      const scope = w.guarded.interactiveScope();
      scope.revoke();
      const refused = await counting.start({ prompt: "p", actions: scope.actions }).then(() => undefined, (e: unknown) => e);
      expect(refused).toBeInstanceOf(AgentRefusedError);
      expect(refused).toMatchObject({ code: "no_authority", reason: "revoked", message: expect.stringMatching(/authority was revoked/) });
      expect(bound).toBe(0);
      // A child of a revoked scope is revoked too.
      const child = w.guarded.delegate(scope.actions);
      await expect(counting.start({ prompt: "p", actions: child.actions })).rejects.toBeInstanceOf(AgentRefusedError);
      expect(bound).toBe(0);
    });

    it("revoked while the model binding is being read: refused, and the runtime is never asked to run", async () => {
      const w = setup();
      const scope = w.guarded.interactiveScope();
      let ran = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const access = new AgentAccessImpl({
        bind: async () => (await gate, { runtime: { run: () => (ran++, w.run) }, provider: "ollama" }),
        registry: w.registry,
        logger: w.logger,
      });
      const started = access.start({ prompt: "p", actions: scope.actions }).then(() => undefined, (e: unknown) => e);
      scope.revoke();
      release();
      expect(await started).toMatchObject({ name: "AgentRefusedError", reason: "revoked" });
      expect(ran).toBe(0);
    });

    it("a signal fired while the model binding is being read: the call rejects with the abort reason, and the runtime is never asked to run", async () => {
      const w = setup();
      let ran = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const access = new AgentAccessImpl({
        bind: async () => (await gate, { runtime: { run: () => (ran++, w.run) }, provider: "ollama" }),
        registry: w.registry,
        logger: w.logger,
      });
      const controller = new AbortController();
      const started = access.start({ prompt: "p", actions: w.guarded.interactive(), signal: controller.signal }).then(() => undefined, (e: unknown) => e);
      controller.abort();
      release();
      expect(await started).toMatchObject({ name: "AbortError" });
      expect(ran).toBe(0);
    });

    it("a signal that never fires, or none at all, changes nothing; one fired before the call binds nothing", async () => {
      const w = setup();
      expect(await w.access.start({ prompt: "p", actions: w.guarded.interactive(), signal: new AbortController().signal })).toBe(w.run);
      let bound = 0;
      const access = new AgentAccessImpl({ bind: async () => (bound++, { runtime: { run: () => w.run }, provider: "ollama" }), registry: w.registry });
      const controller = new AbortController();
      controller.abort();
      await expect(access.start({ prompt: "p", actions: w.guarded.interactive(), signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
      expect(bound).toBe(0);
    });

    it("revoked while the run is in progress: the run is cancelled (once), and a listener is not left behind when a run settles first", async () => {
      const w = setup();
      const scope = w.guarded.interactiveScope();
      let cancels = 0;
      const live = runWith(() => void cancels++);
      const access = new AgentAccessImpl({ bind: async () => ({ runtime: { run: () => live }, provider: "ollama" }), registry: w.registry, logger: w.logger });
      expect(await access.start({ prompt: "p", actions: scope.actions })).toBe(live);
      expect(cancels).toBe(0);
      scope.revoke();
      scope.revoke();
      expect(cancels).toBe(1);

      // A run that settled before the revoke is not cancelled by it.
      const other = w.guarded.interactiveScope();
      let lateCancels = 0;
      const done = runWith(() => void lateCancels++, Promise.resolve({ status: "completed", text: "" }));
      const finished = new AgentAccessImpl({ bind: async () => ({ runtime: { run: () => done }, provider: "ollama" }), registry: w.registry });
      await finished.start({ prompt: "p", actions: other.actions });
      await done.result;
      other.revoke();
      expect(lateCancels).toBe(0);
    });

    it("revoking the scope the run's actions were delegated from also cancels the run", async () => {
      const w = setup();
      const parent = w.guarded.interactiveScope();
      const child = w.guarded.delegate(parent.actions);
      let cancels = 0;
      const access = new AgentAccessImpl({ bind: async () => ({ runtime: { run: () => runWith(() => void cancels++) }, provider: "ollama" }), registry: w.registry });
      await access.start({ prompt: "p", actions: child.actions });
      parent.revoke();
      expect(cancels).toBe(1);
    });

    it("a live dispatch still starts a run", async () => {
      const w = setup();
      const scope = w.guarded.interactiveScope();
      expect(await w.access.start({ prompt: "p", actions: scope.actions })).toBe(w.run);
    });
  });
});

describe("agent access during clear", () => {
  it("blocks during a global clear and after one during binding, but permits an index clear", async () => {
    const w = setup();
    const latch = new ClearLatch();
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    let bound = 0;
    const access = new AgentAccessImpl({ registry: w.registry, latch, bind: async () => { bound++; await wait; return { runtime: { run: () => w.run }, provider: "ollama" }; } });
    const index = latch.hold("index");
    const pending = access.start({ prompt: "p", actions: w.guarded.interactive() });
    index();
    const clear = latch.hold("all");
    await expect(access.start({ prompt: "p", actions: w.guarded.interactive() })).rejects.toMatchObject({ name: "ClearInProgressError" });
    await expect(pending).rejects.toMatchObject({ name: "ClearInProgressError" });
    clear(); release();
    expect(bound).toBe(1);
  });

  it("cancels a live run on global clear and removes the listener after settlement", async () => {
    const w = setup();
    const latch = new ClearLatch();
    let cancels = 0;
    let finish!: (value: { status: "completed"; text: string }) => void;
    const result = new Promise<{ status: "completed"; text: string }>((resolve) => { finish = resolve; });
    const run = { events: (async function* () {})(), cancel: () => { cancels++; }, result } as AgentRun;
    const access = new AgentAccessImpl({ registry: w.registry, latch, bind: async () => ({ runtime: { run: () => run }, provider: "ollama" }) });
    await access.start({ prompt: "p", actions: w.guarded.interactive() });
    const index = latch.hold("index"); index();
    expect(cancels).toBe(0);
    const clear = latch.hold("all"); clear();
    expect(cancels).toBe(1);
    finish({ status: "completed", text: "" }); await result;
    const other = latch.hold("all"); other();
    expect(cancels).toBe(1);

    let lateCancels = 0;
    const completed = { events: (async function* () {})(), cancel: () => { lateCancels++; }, result: Promise.resolve({ status: "completed", text: "" }) } as AgentRun;
    const finished = new AgentAccessImpl({ registry: w.registry, latch, bind: async () => ({ runtime: { run: () => completed }, provider: "ollama" }) });
    const controller = new AbortController();
    await finished.start({ prompt: "p", actions: w.guarded.interactive(), signal: controller.signal });
    controller.abort();
    await completed.result;
    const after = latch.hold("all"); after();
    expect(lateCancels).toBe(0);
  });
});
