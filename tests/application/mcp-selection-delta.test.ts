import { afterEach, describe, expect, it } from "vitest";
import { modelSignature, MCP_TOOLS_PREFIX, MODEL_SETTINGS_KEYS, McpStaleSelectionError, JobRunner, AlarmScheduler, DefaultExecutionPolicy, createExecutionLog, createGuardedActions, keepStoredOverrides, type JobBatchContext, type JobHandler } from "../../src/application";
import { type McpServerConfig, type ModelConfig } from "../../src/domain";
import { startMockMcp, type MockMcp } from "../mock-mcp-server";
import { GEN_KEY, GEN_URL, world } from "./onboarding-rig";
import { createInMemoryJobStore } from "../doubles/job-store";
import { FakeAlarms, FakeClock, RecordingMailActions, RecordingMcpClient, ScriptedConfirmation, rawExtras } from "../doubles/ports";
import { createInMemoryRecordStore } from "../doubles/record-store";

describe("Concurrent edits and removal", () => {
  // MCP selection authority (docs/architecture.md): tool enablement is changed per tool, as an atomic delta applied under the per-server `#serial` against the
  // CURRENT stored set; the revision guards that the tools named exist in the displayed discovery, and the answer carries the persisted set and the new revision.
  // And the destructive controls of the settings page (Remove model, Remove server, Disconnect) are bound to what the page displayed: a stale tab is refused.

  const LOCAL = "http://127.0.0.1/*";
  const open: MockMcp[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((m) => m.close()));
  });
  const endpoint = (op: string, extra: Record<string, unknown>) => ({ type: "tbas.setup.endpoint", op, ...extra });
  const server = (url: string): McpServerConfig => ({ id: "s", name: "S", url, auth: { kind: "bearer" }, enabledTools: [] });
  const credentialKeys = (w: ReturnType<typeof world>): string[] => [...w.storage.data.keys()].filter((k) => k.startsWith("tbas.credentials.mcp."));

  async function connected(tools: Array<{ name: string }>) {
    const w = world();
    w.origins.granted.add(LOCAL);
    const m = await startMockMcp({ tools });
    open.push(m);
    const background = w.startBackground();
    expect(await background.handleSetupMessage(endpoint("mcp-save", { config: server(m.url), secrets: { bearer: "tbas-bearer-SENTINEL" } }), true)).toMatchObject({ ok: true, result: { status: "saved" } });
    expect(await background.handleSetupMessage(endpoint("mcp-discover", { config: server(m.url) }), true)).toMatchObject({ ok: true, result: { status: "ok" } });
    const enabled = async () => (await background.mcp.list())[0]?.enabledTools;
    const select = (enable: string[], disable: string[], revision: string) => background.handleSetupMessage(endpoint("mcp-tools", { id: "s", enable, disable, revision }), true);
    return { w, m, background, enabled, select };
  }

  describe("a tool selection is a per-tool delta on the stored set", () => {
    it("two stale tabs: tab 1 disables A, tab 2 enables B, both on the revision they displayed: A is disabled AND B is enabled", async () => {
      const { background, enabled, select } = await connected([{ name: "A" }, { name: "B" }, { name: "C" }]);
      const start = (await background.mcp.snapshot("s"))!;
      expect((await select(["A", "C"], [], start.revision)) as unknown).toMatchObject({ ok: true, result: { status: "saved" } });
      // Both tabs display the server as it is now: A and C on.
      const shown = (await background.mcp.snapshot("s"))!.revision;
      const tab1 = await select([], ["A"], shown);
      const tab2 = await select(["B"], [], shown); // tab 2 never saw tab 1's change
      expect(tab1).toMatchObject({ ok: true, result: { status: "saved", enabled: ["C"] } });
      expect(tab2).toMatchObject({ ok: true, result: { status: "saved", enabled: ["B", "C"] } });
      expect(await enabled()).toEqual(["B", "C"]);
      // The answer carries the new revision, which is the current one: a page that adopts it is current.
      expect((tab2 as { result: { revision: string } }).result.revision).toBe((await background.mcp.snapshot("s"))!.revision);
      expect(background.registry.list().map((t) => t.name).sort()).toEqual(expect.arrayContaining([expect.stringContaining("B"), expect.stringContaining("C")]));
      expect(background.registry.list().some((t) => t.name.endsWith("A"))).toBe(false);
    });

    it("a delta naming a tool that is not in the current discovery is refused as stale and stores nothing", async () => {
      const { background, enabled, select } = await connected([{ name: "A" }, { name: "B" }]);
      const shown = (await background.mcp.snapshot("s"))!.revision;
      expect(await select(["ghost"], [], shown)).toMatchObject({ ok: true, result: { status: "stale" } });
      expect(await select(["A"], ["ghost"], shown)).toMatchObject({ ok: true, result: { status: "stale" } });
      expect(await enabled()).toEqual([]);
    });

    it("a delta made on another discovery is refused as stale, even when the tools it names are still offered", async () => {
      const { w, background, enabled, select } = await connected([{ name: "A" }, { name: "B" }]);
      const shown = (await background.mcp.snapshot("s"))!.revision;
      w.clock.advanceMinutes(1);
      await background.mcp.discover("s"); // another tab rediscovered
      expect(await select(["A"], [], shown)).toMatchObject({ ok: true, result: { status: "stale" } });
      expect(await enabled()).toEqual([]);
    });

    it("the message boundary takes deltas only: a whole set (`enabled`) is invalid", async () => {
      const { background, enabled } = await connected([{ name: "A" }]);
      const shown = (await background.mcp.snapshot("s"))!.revision;
      expect(await background.handleSetupMessage(endpoint("mcp-tools", { id: "s", enabled: ["A"], revision: shown }), true)).toEqual({ ok: false, error: "invalid_request" });
      expect(await background.handleSetupMessage(endpoint("mcp-tools", { id: "s", enable: ["A"], disable: [], enabled: ["A"], revision: shown }), true)).toEqual({ ok: false, error: "invalid_request" });
      expect(await enabled()).toEqual([]);
    });
  });

  describe("Remove server and Disconnect are bound to the displayed revision", () => {
    it("Remove server from a tab that displayed the server before another tab changed its tools: stale, the server stays", async () => {
      const { background, select } = await connected([{ name: "A" }]);
      const shown = (await background.mcp.snapshot("s"))!.revision;
      expect(await select(["A"], [], shown)).toMatchObject({ ok: true, result: { status: "saved" } }); // the other tab
      expect(await background.handleSetupMessage(endpoint("mcp-remove", { id: "s", revision: shown }), true)).toMatchObject({ ok: true, result: { status: "stale" } });
      expect((await background.mcp.list()).map((s) => s.id)).toEqual(["s"]);
      const current = (await background.mcp.snapshot("s"))!.revision;
      expect(await background.handleSetupMessage(endpoint("mcp-remove", { id: "s", revision: current }), true)).toMatchObject({ ok: true, result: { status: "removed" } });
      expect(await background.mcp.list()).toEqual([]);
    });

    it("Disconnect from a tab that displayed the server before another tab gave it new credentials: stale, the newer credentials stay", async () => {
      const { w, m, background } = await connected([{ name: "A" }]);
      const shown = (await background.mcp.snapshot("s"))!.revision;
      // The other tab saves the server with a new token: nothing it shows differs except the credentials.
      expect(await background.handleSetupMessage(endpoint("mcp-save", { config: server(m.url), secrets: { bearer: "tbas-bearer-NEWER" } }), true)).toMatchObject({ ok: true, result: { status: "saved" } });
      expect(await background.handleSetupMessage(endpoint("mcp-disconnect", { id: "s", revision: shown }), true)).toMatchObject({ ok: true, result: { status: "stale" } });
      expect(credentialKeys(w).map((k) => w.storage.data.get(k))).toEqual([{ bearer: "tbas-bearer-NEWER", identity: expect.any(String) }]); // plus the host-minted credential identity, nothing else
      const current = (await background.mcp.snapshot("s"))!.revision;
      expect(await background.handleSetupMessage(endpoint("mcp-disconnect", { id: "s", revision: current }), true)).toMatchObject({ ok: true, result: { status: "removed" } });
      expect(credentialKeys(w)).toEqual([]);
    });

    it("there is no Disconnect or Remove without a revision", async () => {
      const { background } = await connected([{ name: "A" }]);
      for (const op of ["mcp-disconnect", "mcp-remove"]) expect(await background.handleSetupMessage(endpoint(op, { id: "s" }), true)).toEqual({ ok: false, error: "invalid_request" });
      expect((await background.mcp.list()).map((s) => s.id)).toEqual(["s"]);
    });
  });

  describe("Remove model is bound to the displayed signature (provider, model, endpoint)", () => {
    const generative: ModelConfig = { provider: "openai-compatible", baseUrl: GEN_URL, model: "gen-1", apiKey: GEN_KEY };

    it("a tab that displayed gen-1 removes nothing after another tab saved gen-2; with the current signature it removes", async () => {
      const w = world();
      w.startBackground();
      const page = w.startPage();
      expect(await page.setup.saveModel("generative", generative)).toMatchObject({ status: "saved" });
      const shown = modelSignature(generative);
      expect(await page.setup.saveModel("generative", { ...generative, model: "gen-2" })).toMatchObject({ status: "saved" }); // the other tab
      expect(await page.setup.removeModel("generative", shown)).toMatchObject({ status: "stale" });
      expect(await w.background()!.models.settings.get("generative")).toMatchObject({ model: "gen-2" });
      expect(w.origins.removed).toEqual([]);
      // Another endpoint is another signature too.
      expect(await page.setup.removeModel("generative", { ...modelSignature({ ...generative, model: "gen-2" }), endpoint: "https://other.example.test/v1" })).toMatchObject({ status: "stale" });
      expect(await page.setup.removeModel("generative", modelSignature({ ...generative, model: "gen-2" }))).toMatchObject({ status: "removed" });
      expect(await w.background()!.models.settings.get("generative")).toBeUndefined();
    });

    it("the message boundary refuses a Remove without a signature", async () => {
      const w = world();
      const background = w.startBackground();
      expect(await background.handleSetupMessage(endpoint("model-remove", { role: "generative" }), true)).toEqual({ ok: false, error: "invalid_request" });
      expect(await background.handleSetupMessage(endpoint("model-remove", { role: "generative", expected: { provider: "nope", model: "m", endpoint: null } }), true)).toEqual({ ok: false, error: "invalid_request" });
    });
  });
});

describe("Tool discovery and displayed revisions", () => {
  // MCP selection authority (docs/architecture.md): the enabled-tool set changes only through `setEnabledTools`, with the revision of ONE snapshot (configuration,
  // cached tools and revision read together under the server's lock). Config saves never write it; no revision means no selection. And class (xx): a setting
  // written by more than one path or tab is written only by its authority, from the state that path displayed (model overrides the form does not show, job controls).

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

  describe("the tools a page shows and the revision a selection carries are ONE snapshot", () => {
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

  describe("config saves never write the enabled set", () => {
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
});
