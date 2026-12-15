// The message boundary validates an MCP server configuration like it validates a model configuration: a malformed one is INVALID and
// no endpoint operation is reached (so no origin is released, nothing is stored and nothing is contacted).
import { describe, expect, it } from "vitest";
import { handleSetupRequest, type EndpointBackend } from "../../src/application";

const spyBackend = () => {
  const calls: string[] = [];
  const record = (name: string) => async () => {
    calls.push(name);
    return { status: "saved", origin: "o", message: "m" } as never;
  };
  const backend = new Proxy({} as EndpointBackend, { get: (_t, name: string) => record(name) });
  return { backend, calls };
};
const deps = (backend: EndpointBackend) => ({ indexing: { clear: async () => {} }, cleaner: { run: async () => ({}) as never }, endpoint: backend, completeOnboarding: async () => ({ status: "completed" }) as never, interactive: () => ({}) as never });
const good = { id: "srv", name: "Server", url: "https://srv.example.test/mcp", auth: { kind: "none" }, enabledTools: [] };

describe("tbas.setup.endpoint: an MCP configuration is validated at the boundary", () => {
  const ops = ["mcp-save", "mcp-save-test", "mcp-discover", "mcp-authorize"] as const;
  const malformed = [
    { ...good, id: "" },
    { ...good, id: "Not Valid!" },
    { ...good, url: "ftp://srv.example.test/mcp" },
    { ...good, url: 42 },
    { ...good, auth: { kind: "magic" } },
    { ...good, auth: "none" },
    { ...good, enabledTools: [1] },
    { ...good, name: "" },
  ];

  it.each(ops)("%s: every malformed configuration is invalid_request and EndpointOps is not called", async (op) => {
    for (const config of malformed) {
      const { backend, calls } = spyBackend();
      const response = await handleSetupRequest(deps(backend), { type: "tbas.setup.endpoint", op, config }, true);
      expect(response).toMatchObject({ ok: false, error: "invalid_request" });
      expect(calls).toEqual([]);
    }
  });

  it.each(ops)("%s: a valid configuration reaches the operation", async (op) => {
    const { backend, calls } = spyBackend();
    expect(await handleSetupRequest(deps(backend), { type: "tbas.setup.endpoint", op, config: good }, true)).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
  });
});
