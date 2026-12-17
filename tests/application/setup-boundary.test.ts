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

// D3 (b): Clear all deletes everything, so the background runs it only for a request that says the user confirmed it on the page
// (`confirmed: true`, set by the settings page from its ticked box). A request without it (a page that skipped its confirmation) is refused.
describe("tbas.setup.clear-all: only a confirmed request clears", () => {
  const cleaning = () => {
    const runs: unknown[] = [];
    const d = { ...deps(spyBackend().backend), cleaner: { run: async (o: unknown) => (runs.push(o), { status: "cleared" }) as never } };
    return { d, runs };
  };

  it.each([{}, { force: true }, { confirmed: false }, { confirmed: "yes" }, { confirmed: 1, force: false }, { confirmed: true, leaveTags: "yes" }, { leaveTags: true }])("%o is invalid_request and nothing is cleared", async (fields) => {
    const { d, runs } = cleaning();
    expect(await handleSetupRequest(d, { type: "tbas.setup.clear-all", ...fields }, true)).toMatchObject({ ok: false, error: "invalid_request" });
    expect(runs).toEqual([]);
  });

  it.each([[{ confirmed: true }, { force: false }], [{ confirmed: true, force: true }, { force: true }], [{ confirmed: true, force: true, leaveTags: false }, { force: true }], [{ confirmed: true, force: true, leaveTags: true }, { force: true, leaveTags: true }]] as const)("%o clears (%o)", async (fields, options) => {
    const { d, runs } = cleaning();
    expect(await handleSetupRequest(d, { type: "tbas.setup.clear-all", ...fields }, true)).toMatchObject({ ok: true });
    expect(runs).toEqual([options]);
  });
});
