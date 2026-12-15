// Check-then-act in the endpoint setup and the clear (class vii) and extension promises awaited while a lock or the latch is held (class vi):
// configuration writes run one at a time, and the permission housekeeping that follows them is bounded.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClearLatch, EndpointOps, LocalDataCleaner } from "../../src/application";
import type { ModelConfig, RecordStore, SettingsStorage } from "../../src/domain";

afterEach(() => vi.useRealTimers());

const config = (model: string): ModelConfig => ({ provider: "openai-compatible", baseUrl: "https://emb.example.test/v1", model, apiKey: `key-${model}`, dimensions: 4 });

function opsOver(log: string[], extra: { remove?: () => Promise<boolean>; gateFirstSet?: Promise<void> } = {}) {
  let sets = 0;
  const models = {
    get: async (role: string) => (log.push(`get ${role}`), undefined),
    set: async (_role: string, c: ModelConfig) => {
      log.push(`set ${c.model} start`);
      if (sets++ === 0) await extra.gateFirstSet;
      log.push(`set ${c.model} end`);
    },
    clear: async () => {},
  };
  return new EndpointOps({ models: models as never, mcp: { list: async () => [] } as never, origins: { remove: extra.remove ?? (async () => true) }, createClient: () => ({}) as never });
}

describe("configuration writes are one at a time", () => {
  it("a second save of the same role reads the store only after the first has written", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const log: string[] = [];
    const ops = opsOver(log, { gateFirstSet: gate });
    const first = ops.saveModel("embedding", config("a"));
    const second = ops.saveModel("embedding", config("b"));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(log).toEqual(["get embedding", "set a start"]); // the second one has not even read: it would have read a record the first is about to replace
    open();
    await Promise.all([first, second]);
    expect(log).toEqual(["get embedding", "set a start", "set a end", "get embedding", "set b start", "set b end"]);
  });
});

describe("the permission housekeeping is bounded", () => {
  it("a save that moves to another origin does not wait forever for `permissions.remove`", async () => {
    vi.useFakeTimers();
    const log: string[] = [];
    let current: ModelConfig | undefined;
    const models = {
      get: async () => current,
      set: async (_role: string, c: ModelConfig) => void (current = c),
      clear: async () => {},
    };
    const ops = new EndpointOps({ models: models as never, mcp: { list: async () => [] } as never, origins: { remove: () => new Promise<boolean>(() => {}) }, createClient: () => ({}) as never, logger: { warn: () => log.push("warned"), info() {}, debug() {}, error() {} } as never });
    await ops.saveModel("embedding", config("a"));
    const moved = ops.saveModel("embedding", { ...config("a"), baseUrl: "https://other.example.test/v1" });
    await vi.advanceTimersByTimeAsync(11_000);
    expect(await moved).toMatchObject({ status: "saved" });
    expect(log).toContain("warned");
  });

  it("the clear gives up on `permissions.remove` that never answers, and still reports cleared", async () => {
    vi.useFakeTimers();
    const cleaner = new LocalDataCleaner({
      indexing: { cancelAll: async () => {}, deleteStores: async () => {} },
      latch: new ClearLatch(),
      newMail: { drain: async () => {} },
      projection: { cleanup: async () => ({ removed: 0, missing: 0, ambiguous: 0, failed: 0, remaining: 0 }) as never },
      actions: () => ({}) as never,
      records: { delete: async () => true, clear: async () => {} } as unknown as RecordStore,
      mcp: { clearAll: async () => {} },
      storage: { keys: async () => [], remove: async () => {} } as unknown as SettingsStorage,
      origins: { used: async () => ["https://a.test/*", "https://b.test/*"], remove: () => new Promise<boolean>(() => {}) },
    });
    const outcome = cleaner.run();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await outcome).toMatchObject({ status: "cleared" });
  });
});
