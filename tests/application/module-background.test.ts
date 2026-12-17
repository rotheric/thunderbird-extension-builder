// A module's background contributions (S12): new-mail subscribers, job handlers for its own workflows, and requests from its page, routed by
// module id. The composition wires them generically, so it names no module outside that module's own block (Decision 10).
import { describe, expect, it } from "vitest";
import { createJsonSchemaValidator } from "../../src/adapters/pi";
import { BackgroundSelfRequestError, MAIL_READ, TAG_PERMISSIONS, type GuardedActions, ClearLatch, moduleLifecycle, DefaultExecutionPolicy, MODULE_REQUEST_PREFIX, isModuleMessage, type ModuleContext, ModuleHost, ModuleRequests, PROVIDER_WIRE_CONSTRAINTS, ToolRegistryImpl, bindBackground, type BackgroundServices, type JobContribution, type ModuleRegistration, type NewMailContribution, type RequestContribution } from "../../src/application";
import { hostDeps } from "../doubles/ports";
import { refsOf, world } from "./onboarding-rig";

const setup = () => {
  const registry = new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS });
  const policy = new DefaultExecutionPolicy();
  const deps = hostDeps(policy);
  return { deps, host: new ModuleHost({ registry, workflows: policy, guarded: deps.guarded, scheduler: deps.scheduler }) };
};
const noRun = async () => {};
const job = (workflowId: string): JobContribution => ({ workflowId, handler: { runBatch: async () => ({ done: true }) } as never });
const subscriber = (): NewMailContribution => ({ monitorAllFolders: async () => false, arrive: () => undefined, eligible: async () => true, handle: async () => {} });
const answering = (answer: unknown): RequestContribution => ({ handle: async () => answer as never });

describe("module background contributions", () => {
  it("registers job handlers only for the module's own workflows, its subscribers and its request handler", () => {
    const { host } = setup();
    const requests = answering({ ok: true });
    host.register({ id: "sorter", workflows: [{ id: "sort", allowedActions: ["mail_tag"], run: noRun }], jobs: [job("sort")], newMail: [subscriber()], requests } as ModuleRegistration);
    expect(host.jobHandlers().map((h) => h.kind)).toEqual(["sort"]);
    expect(host.ownsJobKind("sort")).toBe(true);
    expect(host.ownsJobKind("index-job")).toBe(false);
    expect(host.newMailSubscribers()).toHaveLength(1);
    expect(host.requestHandler("sorter")).toBeDefined();
    expect(host.requestHandler("other")).toBeUndefined();
  });

  it("rejects a job kind the host's own services use (index), before anything is registered", () => {
    const registry = new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS });
    const policy = new DefaultExecutionPolicy();
    const deps = hostDeps(policy);
    const host = new ModuleHost({ registry, workflows: policy, guarded: deps.guarded, scheduler: deps.scheduler, reservedJobKinds: ["index"] });
    expect(() => host.register({ id: "squatter", workflows: [{ id: "index", allowedActions: [], run: noRun }], jobs: [job("index")] } as ModuleRegistration)).toThrow(/once/);
    expect(host.modules()).toEqual([]);
    expect(host.jobHandlers()).toEqual([]);
    expect(policy.hasWorkflow("index")).toBe(false);
  });

  it("the composition reserves the index kind: a module claiming it is refused by the module host, not by the job runner after it was registered", () => {
    const w = world();
    expect(() => w.startBackground({ modules: [() => ({ id: "squatter", workflows: [{ id: "index", allowedActions: [], run: noRun }], jobs: [job("index")] } as ModuleRegistration)] }))
      .toThrow(/module squatter: job index must name one of its own workflows, once/);
  });

  it("rejects a job for another module's workflow, a duplicate job and an incomplete subscriber, registering nothing", () => {
    const { host } = setup();
    host.register({ id: "a", workflows: [{ id: "wa", allowedActions: [], run: noRun }] });
    expect(() => host.register({ id: "b", workflows: [{ id: "wb", allowedActions: [], run: noRun }], jobs: [job("wa")] } as ModuleRegistration)).toThrow(/must name one of its own workflows/);
    expect(() => host.register({ id: "c", workflows: [{ id: "wc", allowedActions: [], run: noRun }], jobs: [job("wc"), job("wc")] } as ModuleRegistration)).toThrow(/once/);
    expect(() => host.register({ id: "d", newMail: [{ ...subscriber(), handle: undefined }] } as unknown as ModuleRegistration)).toThrow(/new-mail subscriber/);
    expect(() => host.register({ id: "e", requests: {} } as unknown as ModuleRegistration)).toThrow(/requests.handle/);
    expect(host.modules().map((m) => m.id)).toEqual(["a"]);
    expect(host.jobHandlers()).toEqual([]);
    expect(host.newMailSubscribers()).toEqual([]);
  });

  it("binds a module's background access to its own id and workflows", async () => {
    const sent: unknown[] = [];
    const services: BackgroundServices = {
      send: async (message) => (sent.push(message), { ok: true }),
      submitJob: async (kind) => ({ kind }) as never,
      runModels: async (_request, work) => work({} as never),
      modelDestination: async () => undefined,
      newMailChanged: async () => {},
      grants: { status: async () => ({ grant: undefined, revision: 0, active: false }), grant: async () => ({ ok: false, error: "failed" }), revoke: async () => ({ ok: true, changed: false }) },
    };
    const access = bindBackground(services, () => "sorter", (workflowId) => workflowId === "sort");
    await access.request("status", { a: 1 });
    expect(sent).toEqual([expect.objectContaining({ type: `${MODULE_REQUEST_PREFIX}sorter.status`, a: 1, id: expect.stringMatching(/^sorter-/) })]);
    await expect(access.request("Bad type")).rejects.toThrow();
    expect(await access.submitJob("sort", { id: "j", params: {} })).toEqual({ kind: "sort" });
    await expect(access.submitJob("index-job", { id: "j", params: {} })).rejects.toThrow(/not registered by this module/);
    await expect(access.runModels({ approved: { workflowId: "index-job" } } as never, async () => 1)).rejects.toThrow(/not registered by this module/);
  });
});

describe("module lifecycle hooks", () => {
  it("registers a module's hooks, rejects one that is not a function, and isolates a failing modelChanged from the next module", async () => {
    const { host } = setup();
    const calls: string[] = [];
    host.register({ id: "a", lifecycle: { modelChanged: async () => void calls.push("a") } });
    expect(() => host.register({ id: "b", lifecycle: { modelChanged: 1 } } as unknown as ModuleRegistration)).toThrow(/lifecycle hooks/);
    expect(() => host.register({ id: "b2", lifecycle: { tagKeys: ["$label1"], clearMailEffects: async () => ({ removed: 0, remaining: 0 }) } } as ModuleRegistration)).toThrow(/extension-owned/);
    expect(() => host.register({ id: "b3", lifecycle: { clearMailEffects: async () => ({ removed: 0, remaining: 0 }) } } as ModuleRegistration)).toThrow(/needs the tagKeys/);
    host.register({ id: "c", lifecycle: { tagKeys: ["tbas_c"], modelChanged: async () => { throw new Error("boom"); }, clearMailEffects: async () => ({ removed: 2, remaining: 1 }) } });
    host.register({ id: "d", lifecycle: { tagKeys: ["tbas_d"], modelChanged: async () => void calls.push("d"), clearMailEffects: async () => ({ removed: 1, remaining: 0 }) } });
    const warned: string[] = [];
    const minted: string[][] = [];
    const lifecycle = moduleLifecycle(() => host.lifecycleHooks(), { untagScope: (keys) => (minted.push([...keys]), { actions: {} as never, revoke: () => {}, child: () => { throw new Error("unused"); } }), logger: { warn: (message) => void warned.push(message) } });
    await lifecycle.modelChanged();
    expect(calls).toEqual(["a", "d"]);
    expect(warned).toHaveLength(1);
    expect(await lifecycle.clearMailEffects()).toEqual({ removed: 3, remaining: 1 });
    // One scope per consumer, narrowed to the tags that consumer declared.
    expect(minted).toEqual([["tbas_c"], ["tbas_d"]]);
  });

  it("gives every hook a deadline: one that hangs is abandoned (its actions revoked) and counts as a tag left, and the next still runs", async () => {
    const { host, deps } = setup();
    const seen: { signal?: AbortSignal; actions?: GuardedActions } = {};
    const ran: string[] = [];
    host.register({ id: "hang", lifecycle: { tagKeys: ["tbas_h"], modelChanged: ({ signal }) => ((seen.signal = signal), new Promise<void>(() => {})), clearMailEffects: (actions) => ((seen.actions = actions), new Promise(() => {})) } });
    host.register({ id: "next", lifecycle: { tagKeys: ["tbas_n"], modelChanged: async () => void ran.push("model"), clearMailEffects: async () => (ran.push("clear"), { removed: 1, remaining: 0 }) } });
    const lifecycle = moduleLifecycle(() => host.lifecycleHooks(), { untagScope: (keys) => deps.guarded.untagScope(keys), timeoutMs: 20 });
    await lifecycle.modelChanged();
    expect(seen.signal?.aborted).toBe(true);
    expect(await lifecycle.clearMailEffects()).toEqual({ removed: 1, remaining: 1 });
    expect(seen.actions?.isLive()).toBe(false);
    expect(ran).toEqual(["model", "clear"]);
  });
});

describe("lifecycle registration and reports", () => {
  it("rejects a tag key another module declared, and the projection's result tag", () => {
    const { host } = setup();
    const clear = async () => ({ removed: 0, remaining: 0 });
    host.register({ id: "a", lifecycle: { tagKeys: ["tbas_a"], clearMailEffects: clear } });
    expect(() => host.register({ id: "b", lifecycle: { tagKeys: ["tbas_a"], clearMailEffects: clear } })).toThrow(/another module/);
    expect(() => host.register({ id: "c", lifecycle: { tagKeys: ["tbas_result"], clearMailEffects: clear } })).toThrow(/projection/);
    expect(() => host.register({ id: "d", lifecycle: { tagKeys: ["tbas_d", "tbas_d"], clearMailEffects: clear } })).toThrow(/twice/);
    expect(host.modules().map((m) => m.id)).toEqual(["a"]);
  });

  it("counts a cleanup report that is not two non-negative safe integers as one tag left, and logs it", async () => {
    const { host, deps } = setup();
    const bad = [{ removed: 1, remaining: -1 }, { removed: 1.5, remaining: 0 }, { removed: 0, remaining: Number.NaN }, undefined, { removed: 2, remaining: 0 }];
    for (const [i, report] of bad.entries()) host.register({ id: `m${i}`, lifecycle: { tagKeys: [`tbas_m${i}`], clearMailEffects: async () => report as never } });
    const warned: string[] = [];
    const lifecycle = moduleLifecycle(() => host.lifecycleHooks(), { untagScope: (keys) => deps.guarded.untagScope(keys), logger: { warn: (m) => void warned.push(m) } });
    expect(await lifecycle.clearMailEffects()).toEqual({ removed: 2, remaining: 4 });
    expect(warned).toHaveLength(4);
  });

  it("hands a permission removal to every module's hook, isolated and frozen", async () => {
    const { host, deps } = setup();
    const seen: unknown[] = [];
    host.register({ id: "a", lifecycle: { permissionsRemoved: async () => { throw new Error("boom"); } } });
    host.register({ id: "b", lifecycle: { permissionsRemoved: async (removed) => void seen.push(removed) } });
    const lifecycle = moduleLifecycle(() => host.lifecycleHooks(), { untagScope: (keys) => deps.guarded.untagScope(keys) });
    await lifecycle.permissionsRemoved({ permissions: ["messagesUpdate"], origins: [], generativeOriginRemoved: false });
    expect(seen).toEqual([{ permissions: ["messagesUpdate"], origins: [], generativeOriginRemoved: false }]);
    expect(Object.isFrozen(seen[0])).toBe(true);
  });
});

describe("ModuleRequests", () => {
  const make = (handlers: Record<string, RequestContribution>) => {
    const { guarded } = hostDeps(new DefaultExecutionPolicy());
    return new ModuleRequests((id) => handlers[id], { authority: () => guarded.interactiveScope(), latch: new ClearLatch() });
  };

  it("routes a trusted request to the module it names, without the prefix, and refuses an untrusted one", async () => {
    const seen: unknown[] = [];
    const requests = make({ sorter: { handle: async (request) => (seen.push(request), { ok: true }) } });
    expect(await requests.handle({ type: `${MODULE_REQUEST_PREFIX}sorter.status`, id: "r1", x: 2 }, true)).toEqual({ ok: true });
    expect(seen).toEqual([{ type: "status", id: "r1", x: 2 }]);
    expect(await requests.handle({ type: `${MODULE_REQUEST_PREFIX}sorter.status`, id: "r2" }, false)).toEqual({ ok: false, error: "forbidden" });
    expect(await requests.handle({ type: `${MODULE_REQUEST_PREFIX}nobody.status`, id: "r3" }, true)).toEqual({ ok: false, error: "invalid_request" });
    expect(await requests.handle({ type: `${MODULE_REQUEST_PREFIX}sorter.status` }, true)).toEqual({ ok: false, error: "invalid_request" });
    expect(await requests.handle({ type: "other.status", id: "r4" }, true)).toBeUndefined();
  });

  it("answers busy to a second request with the id of one still running", async () => {
    let release!: () => void;
    const requests = make({ sorter: { handle: () => new Promise((resolve) => (release = () => resolve({ ok: true }))) } });
    const first = requests.handle({ type: `${MODULE_REQUEST_PREFIX}sorter.enable`, id: "same" }, true);
    await new Promise((r) => setTimeout(r, 0));
    expect(await requests.handle({ type: `${MODULE_REQUEST_PREFIX}sorter.enable`, id: "same" }, true)).toEqual({ ok: false, error: "busy" });
    release();
    expect(await first).toEqual({ ok: true });
  });
});

describe("a module's background requests come only from its pages", () => {
  /** A module whose request handler records the authority each request was answered under. */
  const probe = () => {
    const seen: string[] = [];
    let context: ModuleContext | undefined;
    const factory = (given: ModuleContext): ModuleRegistration => {
      context = given;
      return { id: "probe", requests: { handle: async (_request, { actions }) => (seen.push(actions.context.kind), { ok: true }) } };
    };
    return { seen, factory, context: () => context! };
  };

  it("refuses background.request from module code in the background, so it never obtains interactive actions without a user gesture", async () => {
    const p = probe();
    const c = world().startBackground({ modules: [p.factory] });
    await expect(p.context().background.request("status")).rejects.toBeInstanceOf(BackgroundSelfRequestError);
    expect(p.seen).toEqual([]);
    // The same handler still answers a request that arrived as a trusted runtime message from an extension page, under fresh interactive authority.
    expect(await c.handleModuleMessage({ type: `${MODULE_REQUEST_PREFIX}probe.status`, id: "page-1" }, true)).toEqual({ ok: true });
    expect(p.seen).toEqual(["interactive"]);
  });

  it("recognises the module namespace and nothing else", () => {
    expect(isModuleMessage({ type: `${MODULE_REQUEST_PREFIX}probe.status` })).toBe(true);
    for (const other of [{ type: "tbas.setup.clear" }, { type: 1 }, null, "tbas.module.x"]) expect(isModuleMessage(other)).toBe(false);
  });
});

describe("Clear all hands each module's cleanup actions narrowed to its own tags", () => {
  it("inside the hook only removing its declared tag is allowed; afterwards the actions are revoked", async () => {
    const w = world();
    for (const p of TAG_PERMISSIONS) w.mailPermissions.granted.add(p);
    const [mine, theirs] = w.uids.inbox as [number, number];
    w.mailbox.setTags(mine, ["tbas_probe"]);
    w.mailbox.setTags(theirs, ["tbas_result"]);
    const [mineRef, theirsRef] = await refsOf(w, [mine, theirs]);
    const inside: Record<string, unknown> = {};
    let held: GuardedActions | undefined;
    const factory = (context: ModuleContext): ModuleRegistration => ({
      id: "probe",
      lifecycle: {
        tagKeys: ["tbas_probe"],
        clearMailEffects: async (actions) => {
          held = actions;
          inside.foreign = (await actions.mail.removeTag([theirsRef!], "tbas_result")).status;
          inside.read = actions.decide(MAIL_READ);
          inside.tag = (await actions.mail.addTag([theirsRef!], "tbas_probe")).status;
          inside.own = (await actions.mail.removeTag([mineRef!], "tbas_probe")).status;
          // The cleanup context is no authority for a model or an agent run.
          inside.prompt = await context.promptExecutor.runOne({ instructions: "x", input: "y", schema: { jsonSchema: {}, parse: (v) => ({ ok: true, value: v }) }, actions }).then(() => "ran", () => "refused");
          inside.agent = await context.agent.start({ prompt: "x", actions }).then(() => "ran", () => "refused");
          return { removed: 1, remaining: 0 };
        },
      },
    });
    w.startBackground({ modules: [factory] });
    expect(await w.startPage().link.clearAll({ confirmed: true })).toMatchObject({ status: "cleared", tagsLeft: 0 });
    expect(inside).toEqual({ foreign: "denied", read: "deny", tag: "denied", own: "ok", prompt: "refused", agent: "refused" });
    expect(w.mailbox.tagsOf(mine)).toEqual([]);
    expect(w.mailbox.tagsOf(theirs)).toEqual(["tbas_result"]);
    expect(held?.isLive()).toBe(false);
  });
});

describe("module job batches run under the keep-alive (round 3)", () => {
  it("keeps the event page alive while a module's batch awaits, and stops when it settles", async () => {
    const w = world();
    let active = 0;
    let during = -1;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let ctx!: ModuleContext;
    const c = w.startBackground({
      keepAlive: async (work) => {
        active++;
        try {
          return await work();
        } finally {
          active--;
        }
      },
      modules: [(context) => {
        ctx = context;
        return {
          id: "slow",
          workflows: [{ id: "slow", allowedActions: [], run: noRun }],
          jobs: [{ workflowId: "slow", handler: { runBatch: async () => {
            await held;
            return { checkpoint: 1, counts: {}, done: true };
          } } as never }],
        } as ModuleRegistration;
      }],
    });
    await ctx.background.submitJob("slow", { id: "j", params: {} });
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
    during = active;
    release();
    await c.jobs.idle();
    expect(during).toBe(1);
    expect(active).toBe(0);
  });
});

describe("a module batch's keep-alive is bounded, and a capped batch is awaited (rounds 4 and 5)", () => {
  type Batch = (signal: AbortSignal, n: number, jobId: string) => Promise<unknown>;
  const hanging = (options: { capMs: number; graceMs: number; batch: Batch }) => {
    const w = world();
    let active = 0;
    /** Per batch: whether its keep-alive still beats. */
    const beats: boolean[] = [];
    const signals: AbortSignal[] = [];
    /** The job id of every batch started, in order. */
    const started: string[] = [];
    let ctx!: ModuleContext;
    const c = w.startBackground({
      moduleBatchCapMs: options.capMs,
      workSettleGraceMs: options.graceMs,
      keepAlive: async (work) => {
        active++;
        const beat = beats.push(true) - 1;
        try {
          return await work();
        } finally {
          active--;
          beats[beat] = false;
        }
      },
      modules: [(context) => {
        ctx = context;
        return {
          id: "hang",
          workflows: [{ id: "hang", allowedActions: [], run: noRun }],
          jobs: [{ workflowId: "hang", handler: { runBatch: ({ signal, job }: { signal: AbortSignal; job: { id: string } }) => (signals.push(signal), started.push(job.id), options.batch(signal, signals.length, job.id)) } as never }],
        } as ModuleRegistration;
      }],
    });
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
    };
    return { w, c, ctx: () => ctx, signals, started, beats, active: () => active, until };
  };
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("exposes a five-minute default cap", async () => {
    const { MODULE_BATCH_CAP_MS } = await import("../../src/application");
    expect(MODULE_BATCH_CAP_MS).toBe(5 * 60_000);
  });

  it("a batch that never settles: at the cap its signal is aborted, after the grace the pinging stops, and it is not started again in this page", async () => {
    const { c, ctx, signals, beats, until } = hanging({ capMs: 20, graceMs: 20, batch: () => new Promise(() => {}) });
    await ctx().background.submitJob("hang", { id: "h", params: {} });
    await until(() => signals.length > 0);
    expect(signals[0]!.aborted).toBe(false);
    await until(() => signals[0]!.aborted);
    expect(signals[0]!.aborted).toBe(true);
    await until(() => beats[0] === false);
    expect(beats[0]).toBe(false);
    await pause(100);
    // Held, not restarted while the first batch is unsettled; not failed: left running.
    expect(signals).toHaveLength(1);
    expect(await c.jobs.get("h")).toMatchObject({ status: "running" });
  });

  it("a batch that ignores its signal and writes after the cap: no second batch while it is unsettled, idle() waits for its write, and the held job resumes on a later resumeAll", async () => {
    let finish!: () => void;
    const late = new Promise<void>((r) => (finish = r));
    let written = false;
    const { w, c, ctx, signals, started, until } = hanging({
      capMs: 20, graceMs: 20,
      batch: async (_signal, n, jobId) => {
        if (n > 1 || jobId !== "h") return { checkpoint: 1, counts: {}, done: true };
        await late;
        await c.records.put("hang", "late", { at: 1 });
        written = true;
        return { checkpoint: 1, counts: {}, done: true };
      },
    });
    await ctx().background.submitJob("hang", { id: "h", params: {} });
    await until(() => signals.length > 0 && signals[0]!.aborted);
    await pause(60);
    expect(signals).toHaveLength(1);
    // Not even a recovery kick whose hold has passed starts a second batch while the first may still write.
    const { QUARANTINE_BASE_DELAY_MS } = await import("../../src/application");
    w.clock.time += QUARANTINE_BASE_DELAY_MS;
    await c.jobs.resumeAll();
    await pause(40);
    expect(started).toEqual(["h"]);
    let idle = false;
    const waiting = c.jobs.idle().then(() => (idle = true));
    await pause(40);
    expect(idle).toBe(false);
    finish();
    await waiting;
    expect(written).toBe(true);
    expect(await c.records.get("hang", "late")).toEqual({ at: 1 });
    expect(signals).toHaveLength(1);
    // Settled now, but held: a plain kick (another job of the kind finishing) does not start it in this page.
    await ctx().background.submitJob("hang", { id: "other", params: {} });
    await c.jobs.idle();
    expect(started).toEqual(["h", "other"]);
    // A later resumeAll (the wake) resumes it, once its hold has passed.
    w.clock.time += 2 * QUARANTINE_BASE_DELAY_MS;
    await c.jobs.resumeAll();
    await until(() => started.length > 2);
    expect(started).toEqual(["h", "other", "h"]);
    await c.jobs.idle();
    expect(await c.jobs.get("h")).toMatchObject({ status: "done" });
  });

  it("a batch that always hangs until its signal fires ends in no_progress after repeated caps", async () => {
    const { MAX_RUNS_WITHOUT_PROGRESS } = await import("../../src/application");
    const { c, ctx, signals, until } = hanging({
      capMs: 20, graceMs: 200,
      // Stops when told to (within the grace): each capped run counts as one without progress.
      batch: (signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
    });
    await ctx().background.submitJob("hang", { id: "h", params: {} });
    for (let run = 1; run <= MAX_RUNS_WITHOUT_PROGRESS; run++) {
      await until(() => signals.length >= run && signals[run - 1]!.aborted);
      await c.jobs.idle();
      await c.jobs.resumeAll();
    }
    await c.jobs.idle();
    expect(await c.jobs.get("h")).toMatchObject({ status: "failed", failure: { kind: "no_progress" } });
  });
});
