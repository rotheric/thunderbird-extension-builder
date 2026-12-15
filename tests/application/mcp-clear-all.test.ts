// S10 carry-over: MCP "clear all" removes `tbas.credentials.mcp.*` and `tbas.mcp.*` through McpService, whether or not a server is still configured.
import { describe, expect, it } from "vitest";
import { world } from "./onboarding-rig";

describe("McpService.clearAll", () => {
  it("removes configured servers, their credentials, orphaned credentials and discovery caches, and nothing outside the two namespaces", async () => {
    const w = world();
    const c = w.startBackground();
    await c.mcp.save({ id: "crm", name: "CRM", url: "https://crm.example.test/mcp", auth: { kind: "bearer" }, enabledTools: [] }, { bearer: "tbas-bearer-SENTINEL" });
    w.storage.data.set("tbas.credentials.mcp.ghost", { bearer: "x" }); // a server that is no longer configured
    w.storage.data.set("tbas.mcp.tools.ghost", [{ name: "t" }]);
    w.storage.data.set("tbas.credentials.mcp.Not A Server Id", { bearer: "x" }); // damaged key
    w.storage.data.set("tbas.model.generative", { provider: "ollama", model: "m" });
    w.storage.data.set("unrelated.key", 1);
    const keysBefore = [...w.storage.data.keys()];
    expect(keysBefore.filter((k) => k.startsWith("tbas.credentials.mcp.") || k.startsWith("tbas.mcp.")).length).toBeGreaterThanOrEqual(4);

    await c.mcp.clearAll();

    expect([...w.storage.data.keys()].filter((k) => k.startsWith("tbas.credentials.mcp.") || k.startsWith("tbas.mcp."))).toEqual([]);
    expect([...w.storage.data.keys()].sort()).toEqual(["tbas.model.generative", "unrelated.key"]);
    expect(await c.mcp.list()).toEqual([]);
    expect(c.mcp.registeredTools("crm")).toEqual([]);
  });
});
