import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClearInProgressError, ClearLatch, INSTALL_KEY_STORAGE_KEY, createInstallKey, MODEL_SETTINGS_KEYS, TEST_ORIGIN_RELEASE_GRACE_MS } from "../../src/application";
import { type ModelConfig, type McpServerConfig } from "../../src/domain";
import { MemorySettingsStorage } from "../doubles/settings-storage";
import { world } from "./onboarding-rig";

describe("Startup recovery", () => {
  // A grant whose grace-delayed release died with the background is given back at the next runtime start-up (`Composition.startupSweep`), and the per-install
  // key is never made while a clear holds the latch.

  const embedding: ModelConfig = { provider: "openai-compatible", baseUrl: "https://emb.example.test/v1", model: "emb-1", apiKey: "k", dimensions: 4 };
  const EMB = "https://emb.example.test/*";
  const GEN = "https://gen.example.test/*";

  describe("the start-up orphan sweep", () => {
    beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
    afterEach(() => vi.useRealTimers());

    it("a test grants an origin, the background is disposed before the grace ends, the runtime restarts: the origin is released", async () => {
      const w = world();
      w.startBackground({ releaseGraceMs: 10_000 });
      expect(await w.startPage().setup.testModel("embedding", embedding)).toMatchObject({ status: "ok" });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(w.origins.granted.has(EMB)).toBe(true); // the grace is running
      vi.clearAllTimers(); // the background is disposed: its pending release dies with it
      const next = w.startBackground({ releaseGraceMs: 10_000 });
      await next.startupSweep();
      expect(w.origins.removed).toEqual([EMB]);
      expect(w.origins.granted.has(EMB)).toBe(false);
    });

    it("an update restarts the background like a start-up (S10.6): onInstalled with reason update sweeps the orphans; an install, a browser update or a plain wake does not", async () => {
      const w = world();
      w.configure(w.defaultGenerative);
      w.origins.granted.add(GEN).add("https://orphan.example.test/*");
      const background = w.startBackground();
      await background.handleInstalled({ reason: "browser_update" });
      await background.handleInstalled({});
      await vi.advanceTimersByTimeAsync(0);
      expect(w.origins.removed).toEqual([]);
      expect(await background.handleInstalled({ reason: "update" })).toBe("ignored"); // the answer is the launcher's, unchanged
      await vi.waitFor(() => expect(w.origins.removed).toEqual(["https://orphan.example.test/*"]));
      expect([...w.origins.granted]).toEqual([GEN]);
    });

    it("an origin a stored configuration uses is kept; only the orphan goes", async () => {
      const w = world();
      w.configure(w.defaultGenerative);
      w.origins.granted.add(GEN).add("https://orphan.example.test/*");
      await w.startBackground().startupSweep();
      expect(w.origins.removed).toEqual(["https://orphan.example.test/*"]);
      expect([...w.origins.granted]).toEqual([GEN]);
    });

    it("when the origins in use cannot be read, nothing is released", async () => {
      const w = world();
      w.configure(w.defaultGenerative);
      w.origins.granted.add(GEN).add("https://orphan.example.test/*");
      const background = w.startBackground();
      background.mcp.list = () => Promise.reject(new Error("storage unavailable"));
      await background.startupSweep();
      expect(w.origins.removed).toEqual([]);
    });

    it("the live case keeps its grace: a background that lives on releases after the grace, not at once", async () => {
      const w = world();
      w.startBackground({ releaseGraceMs: 10_000 });
      await w.startPage().setup.testModel("embedding", embedding);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(w.origins.removed).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(w.origins.removed).toEqual([EMB]);
    });
  });

  describe("the install key is not made during a clear", () => {
    it("make() while the latch is held is refused and stores nothing; an existing key is still returned", async () => {
      const storage = new MemorySettingsStorage();
      const latch = new ClearLatch();
      const key = createInstallKey(storage, { latch });
      const release = latch.hold("all");
      await expect(key.key()).rejects.toBeInstanceOf(ClearInProgressError);
      expect(await storage.get(INSTALL_KEY_STORAGE_KEY)).toBeUndefined();
      release();
      const made = await key.key();
      expect(made).toHaveLength(32);
      latch.hold("all");
      expect(await key.key()).toEqual(made); // reading is not making
    });

    it("a clear that starts while make() reads storage stops the write", async () => {
      const storage = new MemorySettingsStorage();
      const latch = new ClearLatch();
      const get = storage.get.bind(storage);
      storage.get = async (k: string) => {
        const v = await get(k);
        latch.hold("all"); // the clear takes the latch while the key is being read
        return v;
      };
      await expect(createInstallKey(storage, { latch }).key()).rejects.toBeInstanceOf(ClearInProgressError);
      expect(await get(INSTALL_KEY_STORAGE_KEY)).toBeUndefined();
    });
  });
});

describe("Temporary grants", () => {
  // A save is made of two steps: the page's click obtains the host permission, then the background receives the message. The release of an UNSAVED test's
  // grant must not land between them, and a save that finds its grant gone says so (`permission_needed`) instead of claiming the user refused.

  const embedding: ModelConfig = { provider: "openai-compatible", baseUrl: "https://emb.example.test/v1", model: "emb-1", apiKey: "k", dimensions: 4 };
  const EMB = "https://emb.example.test/*";
  const mcp: McpServerConfig = { id: "srv", name: "Server", url: "https://tools.example.test/mcp", auth: { kind: "none" }, enabledTools: [] };
  const TOOLS = "https://tools.example.test/*";
  const save = { type: "tbas.setup.endpoint", op: "model-save", role: "embedding", config: embedding };

  describe("the release of an unsaved test's origin waits out a grace, and any operation for the origin cancels it", () => {
    beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
    afterEach(() => vi.useRealTimers());

    it("the composition's grace is 10 s", () => {
      expect(TEST_ORIGIN_RELEASE_GRACE_MS).toBe(10_000);
    });

    it("test, then the save the click was granted for arrives inside the grace: the origin is still granted, the save is stored, and nothing is released afterwards", async () => {
      const w = world();
      const background = w.startBackground({ releaseGraceMs: 1000 });
      const page = w.startPage();
      expect(await page.setup.testModel("embedding", embedding)).toMatchObject({ status: "ok" });
      expect(w.origins.granted.has(EMB)).toBe(true); // not released yet: the grace is running
      await vi.advanceTimersByTimeAsync(900);
      // The page's click for the save was granted (a request on a granted origin) and its message arrives now.
      await w.origins.request(EMB);
      expect(await background.handleSetupMessage(save, true)).toMatchObject({ ok: true, result: { status: "saved" } });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(w.origins.removed).toEqual([]);
      expect(w.origins.granted.has(EMB)).toBe(true);
      expect(await w.storage.get(MODEL_SETTINGS_KEYS.embedding)).toMatchObject({ model: "emb-1" });
    });

    it("a test that is not followed by anything gives its origin back once the grace has passed", async () => {
      const w = world();
      w.startBackground({ releaseGraceMs: 1000 });
      const page = w.startPage();
      await page.setup.testModel("embedding", embedding);
      await vi.advanceTimersByTimeAsync(999);
      expect(w.origins.granted.has(EMB)).toBe(true);
      await vi.advanceTimersByTimeAsync(2);
      expect(w.origins.removed).toEqual([EMB]);
      expect(w.origins.granted.has(EMB)).toBe(false);
    });

    it("another test of the same origin restarts the wait instead of releasing under it", async () => {
      const w = world();
      w.startBackground({ releaseGraceMs: 1000 });
      const page = w.startPage();
      await page.setup.testModel("embedding", embedding);
      await vi.advanceTimersByTimeAsync(800);
      await page.setup.testModel("embedding", embedding);
      await vi.advanceTimersByTimeAsync(800); // 1600 ms after the first test, 800 after the second
      expect(w.origins.removed).toEqual([]);
      await vi.advanceTimersByTimeAsync(300);
      expect(w.origins.removed).toEqual([EMB]);
    });
  });

  describe("a save that finds the grant gone is not a denial", () => {
    it("model save, grant released between the click and the message: permission_needed, nothing stored, the message asks for one more click", async () => {
      const w = world();
      const background = w.startBackground();
      const page = w.startPage();
      await page.setup.testModel("embedding", embedding); // grace 0: its grant is released at once
      expect(w.origins.granted.has(EMB)).toBe(false);
      const reply = (await background.handleSetupMessage(save, true)) as { result: { status: string; message: string } };
      expect(reply.result.status).toBe("permission_needed");
      expect(reply.result.message).toContain("Click Save once more");
      expect(reply.result.message).not.toContain("was not granted");
      expect(await w.storage.get(MODEL_SETTINGS_KEYS.embedding)).toBeUndefined();
    });
  });

  describe("an MCP save re-checks the grant at the write, like a model save", () => {
    const ops = {
      "mcp-save": {},
      "mcp-save-test": {},
      "mcp-discover": {},
      "mcp-authorize": {},
    } as const;

    it.each(Object.keys(ops))("%s without the grant: permission_needed, nothing stored, nothing contacted", async (op) => {
      const w = world();
      const contacted: string[] = [];
      const background = w.startBackground({ mcpFetch: async (input) => (contacted.push(String(input)), Promise.reject(new TypeError("fetch failed"))) });
      const config = op === "mcp-authorize" ? { ...mcp, auth: { kind: "oauth" } } : mcp;
      expect(w.origins.granted.has(TOOLS)).toBe(false);
      const reply = (await background.handleSetupMessage({ type: "tbas.setup.endpoint", op, config }, true)) as { result: { status: string } };
      expect(reply.result.status).toBe("permission_needed");
      expect(await background.mcp.list()).toEqual([]);
      expect(contacted).toEqual([]);
    });

    it("with the grant the same message saves the server (the check does not refuse a granted origin)", async () => {
      const w = world();
      const background = w.startBackground();
      w.origins.granted.add(TOOLS);
      const reply = (await background.handleSetupMessage({ type: "tbas.setup.endpoint", op: "mcp-save", config: mcp }, true)) as { result: { status: string } };
      expect(reply.result.status).toBe("saved");
      expect((await background.mcp.list()).map((s) => s.id)).toEqual(["srv"]);
    });
  });
});
