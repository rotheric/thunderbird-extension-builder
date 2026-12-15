// What `loadSettingsModel` pairs with what (class xxiii): every displayed token is read together with the content it vouches for.
//  - An MCP server whose snapshot could not be read: the credentials counter is read BEFORE the configuration the form shows, so a counter raised in between
//    is newer than what is shown (a later snapshot differs: fail closed), never older.
//  - The old-index count and the active key it was counted against come from one answer (no claim that anything removes them by itself: xxiv).
import { describe, expect, it } from "vitest";
import { loadSettingsModel, type SettingsDeps } from "../../src/application";
import type { McpServerConfig } from "../../src/domain";

const config = (name: string): McpServerConfig => ({ id: "s", name, url: "https://m.test/mcp", auth: { kind: "bearer" }, enabledTools: [] });

function deps(over: { list: () => Promise<McpServerConfig[]>; credentials?: (id: string) => Promise<number>; mailGranted?: boolean; stats?: { otherSpaceVectors: number; active: string } }): SettingsDeps {
  return {
    models: { get: async () => undefined } as unknown as SettingsDeps["models"],
    capabilitiesOf: () => ({ embeddings: true }) as never,
    mcp: { list: over.list, tools: async () => [], ...(over.credentials ? { credentials: over.credentials } : {}) },
    snapshot: async () => {
      throw new Error("the background did not answer");
    },
    origins: { has: async () => true },
    permissions: { has: async () => over.mailGranted ?? true },
    store: { future: async () => ({ enabled: false, folders: [], epoch: 0 }), state: async () => ({ completed: true }) } as unknown as SettingsDeps["store"],
    link: { listJobs: async () => [], ...(over.stats ? { indexStats: async () => over.stats! } : {}) },
  };
}

describe("an MCP server shown without a snapshot", () => {
  it("the counter is read before the configuration shown: a counter raised in between is not paired with the older configuration's display", async () => {
    let counter = 3;
    const order: string[] = [];
    let lists = 0;
    const model = await loadSettingsModel(
      deps({
        list: async () => {
          order.push(`list ${++lists}`);
          // Another tab gives credentials (counter + 1) and renames the server, after this page's counter read and before its configuration read.
          if (lists === 2) counter++;
          return [config(lists >= 2 ? "S-renamed" : "S")];
        },
        credentials: async () => (order.push("credentials"), counter),
      }),
    );
    expect(order).toEqual(["list 1", "credentials", "list 2"]);
    const server = model.mcp[0]!;
    expect(server.toolsUnavailable).toBe(true);
    expect(server.revision).toBeUndefined();
    // The form shows the configuration read AFTER the counter, with the counter as read: whatever a later snapshot says (S-renamed, 4) differs from it.
    expect(server.name).toBe("S-renamed");
    expect(server.shown).toEqual({ name: "S-renamed", url: "https://m.test/mcp", auth: { kind: "bearer" }, credentials: 3 });
  });

  it("no counter readable: the shown state is unknown (nothing fetched later can be bound to the form)", async () => {
    const model = await loadSettingsModel(deps({ list: async () => [config("S")], credentials: async () => Promise.reject(new Error("storage")) }));
    expect(model.mcp[0]!.shown).toBeUndefined();
  });
});

describe("the old-index line", () => {
  it("carries the count and the active key of the same answer, and nothing that says they are removed by themselves", async () => {
    const indexing = (await loadSettingsModel(deps({ list: async () => [], stats: { otherSpaceVectors: 5, active: "k" }, mailGranted: true }))).indexing;
    expect(indexing).toMatchObject({ otherSpaceVectors: 5, oldIndexActive: "k" });
    expect(Object.keys(indexing).filter((k) => /prun/i.test(k))).toEqual([]);
  });
});
