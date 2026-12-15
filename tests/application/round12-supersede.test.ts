// (xviii) Previously authorised background work that a newer user choice supersedes is superseded: the wizard's initial choice is authoritative for every initial job,
// a host permission granted for a test nobody saved is given back, an MCP tool selection is bound to the server revision the page displayed, and an abandoned hold
// never undoes a restart the user made.
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it } from "vitest";
import { AlarmScheduler, ClearLatch, DefaultExecutionPolicy, INDEX_JOB_KIND, JobRunner, MODEL_SETTINGS_KEYS, McpStaleSelectionError, ONBOARDING_KEY, STOP_OTHER_NOTE, createGuardedActions, type JobBatchContext, type JobHandler, type OnboardingFlow } from "../../src/application";
import { compose } from "../../src/composition";
import { emptyCounts, type JobHold, type JobRecord, type JobStore, type SettingsStorage } from "../../src/domain";
import { startMockMcp, type MockMcp } from "../mock-mcp-server";
import { allowAllOrigins } from "../doubles/origins";
import { createInMemoryJobStore } from "../doubles/job-store";
import { standardMailbox } from "../doubles/mailbox";
import { FakeAlarms, FakeClock, RecordingMailActions, RecordingMcpClient, ScriptedConfirmation, rawExtras } from "../doubles/ports";
import { MemorySettingsStorage } from "../doubles/settings-storage";
import { EMB_URL, folder, settle, world, type World } from "./onboarding-rig";

const EMB_ORIGIN = new URL(EMB_URL).origin;
const EMB = "https://emb.example.test/*";
const pause = async (n = 15) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};
const embedVectors = (request: { body: any }) =>
  new Response(JSON.stringify({ object: "list", data: (request.body.input as string[]).map((_, i) => ({ object: "embedding", index: i, embedding: [1, 0, 0, 0] })) }), { status: 200, headers: { "content-type": "application/json" } });
const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open };
};

describe("the wizard's initial choice is authoritative for every initial job (class xviii)", () => {
  function slowEmbedding() {
    const g = gate();
    const route = async (request: { body: any }, signal: AbortSignal | undefined) => {
      await Promise.race([g.opened, new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }))]);
      return embedVectors(request);
    };
    return { route, open: g.open };
  }
  function gatedStorage(w: World, gates: { fail: boolean }): SettingsStorage {
    return {
      get: (k) => w.storage.get(k),
      keys: () => w.storage.keys(),
      remove: (k) => w.storage.remove(k),
      set: (k, v) => (gates.fail && k === ONBOARDING_KEY ? Promise.reject(new Error("quota exceeded")) : w.storage.set(k, v)),
      setMany: async (items) => {
        if (gates.fail && ONBOARDING_KEY in items) throw new Error("quota exceeded");
        return w.storage.setMany(items);
      },
    };
  }
  async function start(gates: { fail: boolean } = { fail: false }) {
    const slow = slowEmbedding();
    const w = world({ fetchRoutes: { [EMB_ORIGIN]: slow.route as never } });
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.mailPermissions.grantRead();
    w.origins.granted.add(EMB);
    const background = w.startBackground({ settingsStorage: gatedStorage(w, gates) });
    const page = w.startPage();
    const wizard = async (): Promise<OnboardingFlow> => {
      const flow = page.createOnboarding();
      await flow.loadMail();
      return flow;
    };
    return { w, slow, background, page, wizard };
  }
  const choose = (flow: OnboardingFlow, path: string, initial: Parameters<OnboardingFlow["setInitial"]>[0]) => {
    flow.selectFolders([folder("acct", path)]);
    flow.setInitial(initial);
    flow.setFuture(false);
  };

  it("Inbox (all), then a rerun with Archive (newest 10): the review says it, the Inbox job is cancelled and embeds nothing more, the Archive job runs", async () => {
    const { w, slow, background, page, wizard } = await start();
    const first = await wizard();
    choose(first, "/Inbox", { kind: "all" });
    expect(await first.confirm(page.guarded.interactive(), (await first.review()).snapshot)).toMatchObject({ status: "completed", start: { status: "started" } });
    await pause();
    const [inbox] = await background.jobStore.list();
    expect(inbox).toMatchObject({ kind: INDEX_JOB_KIND, status: "running" });

    const rerun = await wizard();
    choose(rerun, "/Archive", { kind: "recent", n: 10 });
    const review = await rerun.review();
    expect(review.initial.text).toContain(STOP_OTHER_NOTE.trim().slice(0, 60)); // disclosed before the confirmation
    const outcome = await rerun.confirm(page.guarded.interactive(), review.snapshot);
    expect(outcome).toMatchObject({ status: "completed", start: { status: "started" }, message: expect.stringContaining("Stopped 1 other indexing job") });

    const stopped = await background.jobStore.get(inbox!.id);
    expect(stopped?.status).toBe("cancelled");
    const processedAtCommit = stopped!.counts.processed;
    slow.open();
    await settle(background);
    await background.jobs.resumeAll();
    await settle(background);
    const after = await background.jobStore.get(inbox!.id);
    expect(after).toMatchObject({ status: "cancelled", checkpoint: stopped!.checkpoint });
    expect(after!.counts.processed).toBe(processedAtCommit); // the Inbox job made no further progress
    const archive = (await background.jobStore.list()).find((j) => j.id !== inbox!.id && j.kind === INDEX_JOB_KIND);
    expect(archive).toMatchObject({ status: "done" });
    expect(w.fetchDouble.count(EMB_ORIGIN)).toBeGreaterThan(0);
  });

  it("an identical scope keeps the existing job (it continues; nothing is stopped)", async () => {
    const { slow, background, page, wizard } = await start();
    const first = await wizard();
    choose(first, "/Inbox", { kind: "all" });
    await first.confirm(page.guarded.interactive(), (await first.review()).snapshot);
    await pause();
    const [running] = await background.jobStore.list();
    const rerun = await wizard();
    choose(rerun, "/Inbox", { kind: "all" });
    const outcome = await rerun.confirm(page.guarded.interactive(), (await rerun.review()).snapshot);
    expect(outcome).toMatchObject({ status: "completed", start: { status: "started", how: "unchanged" } });
    expect(outcome.status === "completed" && outcome.message).not.toContain("Stopped");
    slow.open();
    await settle(background);
    expect((await background.jobStore.get(running!.id))?.status).toBe("done");
  });

  it("a commit that fails gives the Inbox job back exactly, and the Archive job it started is cancelled", async () => {
    const gates = { fail: false };
    const { slow, background, page, wizard } = await start(gates);
    const first = await wizard();
    choose(first, "/Inbox", { kind: "all" });
    await first.confirm(page.guarded.interactive(), (await first.review()).snapshot);
    await pause();
    const [inbox] = await background.jobStore.list();
    expect(inbox).toMatchObject({ status: "running" });

    gates.fail = true;
    const rerun = await wizard();
    choose(rerun, "/Archive", { kind: "recent", n: 10 });
    expect(await rerun.confirm(page.guarded.interactive(), (await rerun.review()).snapshot)).toMatchObject({ status: "failed" });
    const restored = await background.jobStore.get(inbox!.id);
    expect(restored?.status).not.toBe("cancelled");
    expect(restored).toMatchObject({ params: inbox!.params, checkpoint: inbox!.checkpoint, counts: inbox!.counts, createdAt: inbox!.createdAt });
    const others = (await background.jobStore.list()).filter((j) => j.id !== inbox!.id);
    expect(others.every((j) => j.status === "cancelled")).toBe(true);
    slow.open();
    await settle(background);
    expect((await background.jobStore.get(inbox!.id))?.status).toBe("done");
  });
});

describe("a hold that is abandoned never undoes a restart the user made (class xviii)", () => {
  function build(settle: () => Promise<"release" | "cancel" | "wait">) {
    const clock = new FakeClock();
    const inner = createInMemoryJobStore();
    const store: JobStore = { ...inner };
    const policy = new DefaultExecutionPolicy();
    policy.allowWorkflow("job-x", []);
    const guarded = createGuardedActions({ ...rawExtras(), policy, confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() });
    const handler: JobHandler = { kind: "step", async runBatch(ctx: JobBatchContext) { return { checkpoint: { n: 1 }, counts: { ...ctx.job.counts, processed: 1 }, done: true }; } };
    const jobs = new JobRunner({ store, scheduler: new AlarmScheduler({ alarms: new FakeAlarms(new Map(), clock), clock }), clock, authority: () => guarded.workflowScope("job-x"), latch: new ClearLatch(), settleHold: settle });
    jobs.register(handler);
    return { jobs, inner, clock };
  }
  const hold: JobHold = { requires: "onboarding", token: 1 };
  const stored = (): JobRecord => ({ id: "a", kind: "step", status: "done", checkpoint: { n: 9 }, params: {}, counts: { ...emptyCounts(), processed: 9, total: 9 }, createdAt: 1, updatedAt: 1 });

  it("a held job that was paused and rebuilt survives the abandonment of its hold", async () => {
    const { jobs, inner, clock } = build(async () => "cancel");
    await jobs.submitDetailed({ id: "a", kind: "step", params: {} }, { hold });
    expect((await inner.get("a"))?.hold?.placedAt).toBeDefined();
    clock.advanceMinutes(1);
    await jobs.pause("a");
    clock.advanceMinutes(1);
    const rebuilt = await jobs.rebuild("a");
    expect(rebuilt?.status).toBe("queued");
    expect((await inner.get("a"))?.hold).toBeUndefined(); // a user restart carries its own authority
    await jobs.resumeAll(); // the settlement decides "cancel" for the abandoned hold
    await pause();
    expect((await inner.get("a"))?.status).not.toBe("cancelled");
    await jobs.dispose();
  });

  it("a job the user paused while held is not cancelled by the abandoned hold, and a hold's undo does not overwrite a user's later write", async () => {
    const { jobs, inner, clock } = build(async () => "cancel");
    await inner.update("a", () => stored());
    await jobs.submitDetailed({ id: "a", kind: "step", params: {} }, { hold, restartDone: true }); // restarted under the hold, `previous` is the done record
    clock.advanceMinutes(1);
    await jobs.pause("a"); // the user's own write
    expect(await jobs.restoreHeld("a", stored(), hold)).toBe(false); // the failed completion's undo does not apply to it
    await jobs.resumeAll();
    await pause();
    expect((await inner.get("a"))?.status).toBe("paused");
    expect((await inner.get("a"))?.counts.processed).toBe(0); // not put back to the old done record
    await jobs.dispose();
  });

  it("an untouched hold is still abandoned and undone (the stamp does not weaken the recovery)", async () => {
    const { jobs, inner } = build(async () => "cancel");
    await inner.update("a", () => stored());
    await jobs.submitDetailed({ id: "a", kind: "step", params: {} }, { hold, restartDone: true });
    await jobs.resumeAll();
    await pause();
    expect(await inner.get("a")).toMatchObject({ status: "done", counts: { processed: 9 } });
    await jobs.dispose();
  });
});

describe("a host permission granted for a test that was never saved is given back (class xviii)", () => {
  const embedding = { provider: "openai-compatible" as const, baseUrl: EMB_URL, model: "emb-1", apiKey: "sk-x", dimensions: 4 };

  it("test, then abandon: no permission is left", async () => {
    const w = world();
    const page = w.startPage();
    expect(await page.setup.testModel("embedding", embedding)).toMatchObject({ status: "ok" });
    expect(w.origins.granted.has(EMB)).toBe(false);
    expect(w.origins.removed).toContain(EMB);
    // the same for a failed test
    const failing = world({ fetchRoutes: { [EMB_ORIGIN]: (() => new Response("no", { status: 500 })) as never } });
    expect(await failing.startPage().setup.testModel("embedding", embedding)).toMatchObject({ status: "failed" });
    expect(failing.origins.granted.has(EMB)).toBe(false);
  });

  it("a stored configuration that uses the origin keeps it through a test", async () => {
    const w = world();
    const page = w.startPage();
    expect(await page.setup.saveModel("generative", { ...embedding, model: "g" })).toMatchObject({ status: "saved" });
    expect(await page.setup.testModel("embedding", embedding)).toMatchObject({ status: "ok" });
    expect(w.origins.granted.has(EMB)).toBe(true);
  });

  it("a test that finishes while a save of the same origin is in flight keeps the permission, and the save is stored", async () => {
    const storageGate = gate();
    const w = world();
    const inner = w.storage;
    const gated: SettingsStorage = {
      get: (k) => inner.get(k),
      keys: () => inner.keys(),
      remove: (k) => inner.remove(k),
      set: async (k, v) => {
        if (k === MODEL_SETTINGS_KEYS.embedding) await storageGate.opened;
        return inner.set(k, v);
      },
      setMany: (items) => inner.setMany(items),
    };
    w.startBackground({ settingsStorage: gated });
    const page = w.startPage();
    const test = page.setup.testModel("embedding", embedding);
    const save = page.setup.saveModel("embedding", embedding);
    setTimeout(() => storageGate.open(), 30);
    expect(await save).toMatchObject({ status: "saved" });
    expect(await test).toMatchObject({ status: "ok" });
    expect(w.origins.granted.has(EMB)).toBe(true);
    expect((await inner.get(MODEL_SETTINGS_KEYS.embedding)) as unknown).toMatchObject({ model: "emb-1" });
  });

  it("a save that arrives after the permission was given back stores nothing (permission_needed: the user did not refuse)", async () => {
    const w = world();
    const background = w.startBackground();
    const reply = await background.handleSetupMessage({ type: "tbas.setup.endpoint", op: "model-save", role: "embedding", config: embedding }, true);
    expect(reply).toMatchObject({ ok: true, result: { status: "permission_needed" } });
    expect(await w.storage.get(MODEL_SETTINGS_KEYS.embedding)).toBeUndefined();
  });

  it("Clear all local data gives up an origin that was granted for a test and is used by nothing", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.origins.granted.add(EMB);
    w.origins.granted.add("https://orphan.example.test/*");
    const background = w.startBackground();
    expect(await background.cleaner.run({ force: true })).toMatchObject({ status: "cleared" });
    expect(w.origins.removed).toEqual(expect.arrayContaining([EMB, "https://orphan.example.test/*"]));
    expect([...w.origins.granted]).toEqual([]);
  });
});

describe("an MCP tool selection is bound to the server revision the page displayed (class xviii)", () => {
  const open: MockMcp[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((m) => m.close()));
  });
  const mock = async (tools: Array<{ name: string }>) => {
    const m = await startMockMcp({ tools });
    open.push(m);
    return m;
  };
  const app = () => {
    const clock = new FakeClock();
    return { ...compose({ alarms: new FakeAlarms(new Map(), clock), clock, indexedDB: new IDBFactory(), mailApi: standardMailbox().mailbox, confirmation: new ScriptedConfirmation(true), settingsStorage: new MemorySettingsStorage(), origins: allowAllOrigins, logger: { debug() {}, info() {}, warn() {}, error() {} } }), clock };
  };

  it("another tab changes the endpoint and rediscovers: the stale tab's enable is rejected, nothing is stored, and a current revision is accepted", async () => {
    const [m1, m2] = [await mock([{ name: "send" }, { name: "read" }]), await mock([{ name: "send" }, { name: "delete" }])];
    const a = app();
    await a.mcp.save({ id: "s", name: "S", url: m1.url, auth: { kind: "none" }, enabledTools: [] });
    await a.mcp.discover("s");
    const shown = (await a.mcp.snapshot("s"))!.revision; // what this tab displays (one snapshot: MCP selection authority)
    expect(shown).toMatch(/./);
    // The other tab: another endpoint, rediscovered.
    a.clock.advanceMinutes(1);
    await a.mcp.save({ id: "s", name: "S", url: m2.url, auth: { kind: "none" }, enabledTools: [] });
    await a.mcp.discover("s");
    await expect(a.mcp.setEnabledTools("s", { enable: ["send"], disable: [] }, shown)).rejects.toBeInstanceOf(McpStaleSelectionError);
    expect((await a.mcp.list())[0]?.enabledTools).toEqual([]);
    expect(await a.handleSetupMessage({ type: "tbas.setup.endpoint", op: "mcp-tools", id: "s", enable: ["send"], disable: [], revision: shown }, true)).toMatchObject({ ok: true, result: { status: "stale" } });
    expect(a.registry.list().some((t) => t.name.includes("send"))).toBe(false);
    const current = await a.mcp.revision("s");
    expect(current).not.toBe(shown);
    expect(await a.handleSetupMessage({ type: "tbas.setup.endpoint", op: "mcp-tools", id: "s", enable: ["send"], disable: [], revision: current }, true)).toMatchObject({ ok: true, result: { status: "saved" } });
    // Toggling a tool does not make a selection on the same discovery stale: a delta still carrying the revision from before the toggle is applied.
    expect(await a.handleSetupMessage({ type: "tbas.setup.endpoint", op: "mcp-tools", id: "s", enable: [], disable: ["send"], revision: current }, true)).toMatchObject({ ok: true, result: { status: "saved" } });
    expect((await a.mcp.list())[0]?.enabledTools).toEqual([]);
  });
});

describe("a projection asked for while local data is being cleared does not start (class xviii)", () => {
  it("is refused with nothing tagged and no ledger written; after the clear it runs again", async () => {
    const { ProjectionServiceImpl, ClearLatch: Latch } = await import("../../src/application");
    const { messageBox, projectionHarness, refsFor } = await import("../doubles/projection");
    const { mailbox, uids } = messageBox(3);
    const h = projectionHarness({ mailbox });
    const latch = new Latch();
    const service = new ProjectionServiceImpl({ records: h.records, resolver: h.resolver, permissions: h.permissions, clock: h.clock, latch });
    const refs = await refsFor(h, uids);
    const release = latch.hold("all");
    const refused = await service.project(h.actions, { refs });
    expect(refused).toMatchObject({ status: "failed", message: expect.stringContaining("being cleared") });
    expect(mailbox.effectCount).toBe(0);
    expect(await service.ledger()).toEqual([]);
    release();
    expect(await service.project(h.actions, { refs })).toMatchObject({ status: "projected", tagged: 3 });
  });
});

describe("a job row names the destination its mail text goes to (class xvii)", () => {
  it("the summary of an index job carries provider, model, origin and path", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.mailPermissions.grantRead();
    w.origins.granted.add(EMB);
    const background = w.startBackground();
    const page = w.startPage();
    const flow = page.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "all" });
    await flow.confirm(page.guarded.interactive(), (await flow.review()).snapshot);
    await settle(background);
    const [job] = await background.jobs.list();
    expect(job?.summary?.destination).toContain("https://emb.example.test/v1");
    expect(job?.summary?.destination).toContain('"emb-1"');
  });
});
