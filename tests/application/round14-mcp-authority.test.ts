// MCP selection authority (docs/architecture.md): the enabled-tool set changes only through `setEnabledTools`, with the revision of ONE snapshot (configuration,
// cached tools and revision read together under the server's lock). Config saves never write it; no revision means no selection. And class (xx): a setting
// written by more than one path or tab is written only by its authority, from the state that path displayed (model overrides the form does not show, job controls).
import { afterEach, describe, expect, it } from "vitest";
import { MCP_TOOLS_PREFIX, MODEL_SETTINGS_KEYS, McpStaleSelectionError, JobRunner, AlarmScheduler, DefaultExecutionPolicy, createExecutionLog, createGuardedActions, keepStoredOverrides, type JobBatchContext, type JobHandler } from "../../src/application";
import type { McpServerConfig, ModelConfig } from "../../src/domain";
import { createInMemoryJobStore } from "../doubles/job-store";
import { FakeAlarms, FakeClock, RecordingMailActions, RecordingMcpClient, ScriptedConfirmation, rawExtras } from "../doubles/ports";
import { createInMemoryRecordStore } from "../doubles/record-store";
import { startMockMcp, type MockMcp } from "../mock-mcp-server";
import { world } from "./onboarding-rig";

const LOCAL = "http://127.0.0.1/*";
const open: MockMcp[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((m) => m.close()));
});
const mock = async (tools: Array<{ name: string }>) => {
  const m = await startMockMcp({ tools });
  open.push(m);
  return m;
};
const server = (url: string, enabledTools: string[] = []): McpServerConfig => ({ id: "s", name: "S", url, auth: { kind: "none" }, enabledTools });
const endpoint = (op: string, extra: Record<string, unknown>) => ({ type: "tbas.setup.endpoint", op, ...extra });

/** A background with server `s` at a mock that offers `tools`, discovered, and (when `enable`) those tools selected the legal way. */
async function connected(tools: Array<{ name: string }>, enable?: string[]) {
  const w = world();
  w.origins.granted.add(LOCAL);
  const m = await mock(tools);
  const background = w.startBackground();
  expect(await background.handleSetupMessage(endpoint("mcp-discover", { config: server(m.url) }), true)).toMatchObject({ ok: true, result: { status: "ok" } });
  if (enable) {
    const snap = (await background.mcp.snapshot("s"))!;
    expect(await background.handleSetupMessage(endpoint("mcp-tools", { id: "s", enable, disable: [], revision: snap.revision }), true)).toMatchObject({ ok: true, result: { status: "saved" } });
  }
  const enabled = async () => (await background.mcp.list())[0]!.enabledTools;
  return { w, m, tools, background, enabled };
}

describe("fix 1: the tools a page shows and the revision a selection carries are ONE snapshot", () => {
  it("another tab rediscovers between the page's reads: the page never pairs the old tools with the new revision, so its selection is refused, not applied", async () => {
    const tools = [{ name: "send" }, { name: "read" }];
    const { w, background, enabled } = await connected(tools, ["read"]);
    const page = w.startPage();
    // The other tab: the server now offers `delete` instead of `read`, and is rediscovered while this page reads the tool cache.
    tools.splice(1, 1, { name: "delete" });
    let other: Promise<unknown> | undefined;
    const get = w.storage.get.bind(w.storage);
    let armed = true;
    w.storage.get = async (key: string) => {
      const value = await get(key); // what this read saw ...
      if (armed && key === MCP_TOOLS_PREFIX + "s") {
        armed = false;
        w.clock.advanceMinutes(1);
        other = background.mcp.discover("s");
        // ... and the rediscovery gets every chance to land before the page's next read (it cannot while the snapshot holds the server's lock)
        await Promise.race([other.catch(() => undefined), new Promise((r) => setTimeout(r, 50))]);
      }
      return value;
    };
    const model = await page.loadSettings();
    await other;
    w.storage.get = get;
    const shown = model.mcp[0]!;
    expect(shown.tools.map((t) => t.name)).toEqual(["send", "read"]); // what the snapshot saw: before the rediscovery
    expect(shown.revision).toBeDefined();
    // The revision is THAT state's: it is not the current one, so a selection made on those tools is refused and nothing changes.
    expect(shown.revision).not.toBe((await background.mcp.snapshot("s"))!.revision);
    expect(await background.handleSetupMessage(endpoint("mcp-tools", { id: "s", enable: ["send", "read"], disable: [], revision: shown.revision }), true)).toMatchObject({ ok: true, result: { status: "stale" } });
    expect(await enabled()).toEqual([]); // `read` is gone from the server: narrowed by the rediscovery, and nothing the stale page chose was applied
  });

  it("when the snapshot cannot be read the model carries no revision and says the tool list is unavailable", async () => {
    const { w, background } = await connected([{ name: "send" }], ["send"]);
    background.mcp.snapshot = () => Promise.reject(new Error("the background did not answer"));
    const model = await w.startPage().loadSettings();
    expect(model.mcp[0]).toMatchObject({ id: "s", toolsUnavailable: true });
    expect(model.mcp[0]!.revision).toBeUndefined();
  });

  it("there is no selection without a revision: the message boundary refuses one and the service refuses an empty one", async () => {
    const { background, enabled } = await connected([{ name: "send" }]);
    expect(await background.handleSetupMessage(endpoint("mcp-tools", { id: "s", enable: ["send"], disable: [] }), true)).toEqual({ ok: false, error: "invalid_request" });
    await expect(background.mcp.setEnabledTools("s", { enable: ["send"], disable: [] }, "")).rejects.toBeInstanceOf(McpStaleSelectionError);
    await expect(background.mcp.setEnabledTools("s", { enable: ["send"], disable: [] }, undefined as unknown as string)).rejects.toBeInstanceOf(McpStaleSelectionError);
    expect(await enabled()).toEqual([]);
  });
});

describe("fix 2: config saves never write the enabled set", () => {
  it("tab A disables a tool, then a stale tab B clicks Test connection (and Save, Discover): the tool stays disabled", async () => {
    const { background, m, enabled } = await connected([{ name: "send" }, { name: "read" }], ["send", "read"]);
    // Tab B displayed both enabled. Tab A disables `send`.
    const snap = (await background.mcp.snapshot("s"))!;
    expect(await background.handleSetupMessage(endpoint("mcp-tools", { id: "s", enable: [], disable: ["send"], revision: snap.revision }), true)).toMatchObject({ ok: true, result: { status: "saved" } });
    // Tab B's form as a page that still sent its checkboxes would submit it, and as this page submits it (no selection at all).
    for (const stale of [["send", "read"], []]) {
      expect(await background.handleSetupMessage(endpoint("mcp-save-test", { config: server(m.url, stale) }), true)).toMatchObject({ ok: true, result: { status: "ok" } });
      expect(await enabled()).toEqual(["read"]);
      expect(await background.handleSetupMessage(endpoint("mcp-save", { config: server(m.url, stale) }), true)).toMatchObject({ ok: true, result: { status: "saved" } });
      expect(await enabled()).toEqual(["read"]);
      expect(await background.handleSetupMessage(endpoint("mcp-discover", { config: server(m.url, stale), enable: "all" }), true)).toMatchObject({ ok: true, result: { status: "ok" } });
      expect(await enabled()).toEqual(["read"]);
    }
    expect(background.registry.list().map((t) => t.name).filter((n) => n.includes("send"))).toEqual([]);
  });

  it("a discovery only narrows the stored set: a tool the server adds is not enabled, one it drops is no longer enabled", async () => {
    const { background, tools, enabled } = await connected([{ name: "send" }, { name: "read" }], ["send"]);
    tools.push({ name: "write" });
    await background.mcp.discover("s");
    expect(await enabled()).toEqual(["send"]);
    tools.splice(0, 1);
    await background.mcp.discover("s");
    expect(await enabled()).toEqual([]);
  });

  it("an address change resets the selection", async () => {
    const { background, m, enabled } = await connected([{ name: "send" }], ["send"]);
    expect(await background.handleSetupMessage(endpoint("mcp-save", { config: server(`${m.url}/v2`, ["send"]) }), true)).toMatchObject({ ok: true, result: { status: "saved" } });
    expect(await enabled()).toEqual([]);
  });
});

describe("class (xx): the model form writes only what it shows", () => {
  const stored: ModelConfig = { provider: "openai-compatible", baseUrl: "https://gen.example.test/v1", model: "gen-1", apiKey: "k-stored", maxRetries: 0, contextBudget: 4096, capabilities: { toolCalling: false } };

  it("a form save of the same model keeps the stored retries, context budget and capability override it does not show", async () => {
    const w = world();
    w.configure(stored);
    w.origins.granted.add("https://gen.example.test/*");
    const background = w.startBackground();
    const form: ModelConfig = { provider: "openai-compatible", baseUrl: "https://gen.example.test/v1", model: "gen-1" }; // what the page's form submits
    expect(await background.handleSetupMessage(endpoint("model-save", { role: "generative", config: form }), true)).toMatchObject({ ok: true, result: { status: "saved" } });
    expect(await w.storage.get(MODEL_SETTINGS_KEYS.generative)).toEqual(stored);
  });

  it("another model or endpoint does not inherit them; a submitted value wins", () => {
    expect(keepStoredOverrides(stored, { ...stored, model: "gen-2", maxRetries: undefined, contextBudget: undefined, capabilities: undefined })).not.toHaveProperty("contextBudget", 4096);
    const moved = keepStoredOverrides(stored, { provider: "openai-compatible", baseUrl: "https://gen.example.test/v2", model: "gen-1" });
    expect(moved.contextBudget).toBeUndefined();
    expect(keepStoredOverrides(stored, { provider: "openai-compatible", baseUrl: "https://gen.example.test/v1", model: "gen-1", contextBudget: 100 }).contextBudget).toBe(100);
    expect(keepStoredOverrides(undefined, { provider: "ollama", model: "m" })).toEqual({ provider: "ollama", model: "m" });
  });
});

describe("class (xx): a job control applies only to the job in the stage the page displayed", () => {
  class Waiting implements JobHandler {
    kind = "step";
    async runBatch(ctx: JobBatchContext) {
      await new Promise<void>((_, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true }));
      return { checkpoint: null, counts: ctx.job.counts, done: false };
    }
  }
  const runner = () => {
    const clock = new FakeClock();
    const policy = new DefaultExecutionPolicy();
    policy.allowWorkflow("job-x", []);
    const guarded = createGuardedActions({ ...rawExtras(), policy, confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() });
    const jobs = new JobRunner({ store: createInMemoryJobStore(new Map()), scheduler: new AlarmScheduler({ alarms: new FakeAlarms(new Map(), clock), clock }), clock, log: createExecutionLog({ records: createInMemoryRecordStore(new Map()), clock }), authority: () => guarded.workflowScope("job-x") });
    jobs.register(new Waiting());
    return jobs;
  };

  it("tab A pauses; stale tab B (it showed the job running) cancels or pauses: the job stays paused", async () => {
    const jobs = runner();
    await jobs.submit({ id: "j1", kind: "step", params: null });
    expect((await jobs.pause("j1", { expect: "running" }))?.status).toBe("paused");
    await jobs.cancel("j1", { expect: "running" });
    expect((await jobs.get("j1"))?.status).toBe("paused");
    await jobs.rebuild("j1", { expect: "done" });
    expect((await jobs.get("j1"))?.status).toBe("paused");
    // the control made on what IS stored applies
    expect((await jobs.cancel("j1", { expect: "paused" }))?.status).toBe("cancelled");
    await jobs.resume("j1", { expect: "paused" }); // tab B still showed it paused
    expect((await jobs.get("j1"))?.status).toBe("cancelled");
  });
});
