// The feasibility probe against the real mock servers the in-VM smoke uses, driven from Node:
// everything the extension runs except Thunderbird's own APIs. The MCP client picks its Node
// build here (Ajv); the browser build (cfworker) is audited by check:bundle and exercised by the
// in-host smoke (docs/compatibility.md).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockMcp } from "../../../scripts/smoke/mock-mcp.mjs";
import { startMockModel } from "../../../scripts/smoke/mock-model.mjs";
import { evaluateMcpCallResult, runProbe, type ProbeReport } from "../../../src/feasibility/probe";

let model: Awaited<ReturnType<typeof startMockModel>>;
let mcp: Awaited<ReturnType<typeof startMockMcp>>;
let reports: unknown[] = [];
let report: ProbeReport;

beforeAll(async () => {
  model = await startMockModel({ onReport: (b: unknown) => reports.push(b) });
  mcp = await startMockMcp();
  report = await runProbe({
    modelBaseUrl: model.baseUrl,
    mcpUrl: mcp.url,
    reportUrl: `${model.url}/__report`,
    localhostPingUrl: `${model.url}/__ping`,
  });
});
afterAll(async () => {
  await Promise.all([model.close(), mcp.close()]);
});

const step = (name: string) => report.steps.find((s) => s.name === name)!;

describe("feasibility probe against local mock endpoints", () => {
  it("streams a model reply over http://localhost with at least two deltas", () => {
    expect(step("model-stream")).toMatchObject({ ok: true });
    expect((step("model-stream").detail as { deltas: string[] }).deltas).toEqual(["Hello ", "from ", "mock."]);
  });

  it("validates and coerces with the chosen CSP-safe validator", () => {
    const s = step("schema-validate");
    expect(s.ok, JSON.stringify(s.detail)).toBe(true);
    expect(s.detail).toMatchObject({ coerced: { n: 3 } });
  });

  it("runs one tool call through the agent loop and feeds the result back", () => {
    const s = step("agent-tool-call");
    expect(s.ok, JSON.stringify(s.detail)).toBe(true);
    expect(s.detail).toMatchObject({ executed: [{ text: "smoke" }], final: "Tool said done." });
    const withTool = model.requests.filter((r: any) => r.body?.tools);
    expect(withTool).toHaveLength(2);
    expect(JSON.stringify((withTool[1] as any).body.messages)).toContain("echo:smoke");
  });

  it("completes MCP initialize, tools/list and a tool call with structured output", () => {
    const s = step("mcp-initialize-list-call");
    expect(s.ok, JSON.stringify(s.detail)).toBe(true);
    expect(s.detail).toMatchObject({ tools: ["echo"], structured: { echoed: "mcp" } });
    expect(mcp.requests.map((r: any) => r.rpcMethod).filter(Boolean)).toEqual(expect.arrayContaining(["initialize", "tools/list", "tools/call"]));
  });

  it("reaches the plain-HTTP localhost ping and posts the report", () => {
    expect(step("fetch-localhost-ping")).toMatchObject({ ok: true, detail: "200 pong" });
    expect(reports).toHaveLength(1);
    expect((reports[0] as ProbeReport).steps.map((s) => s.name)).toEqual(report.steps.map((s) => s.name));
  });

  it("marks the Thunderbird-only steps skipped (ok: null, skipped: true) outside the host: neither a pass nor a failure", () => {
    for (const name of ["tag-key:$tbas_result", "tag-key:tbas_result", "display-script-registration"]) {
      expect(step(name)).toMatchObject({ ok: null, skipped: true });
      expect(String(step(name).detail)).toMatch(/^no browser\./);
    }
    // Steps that ran are not marked skipped.
    expect(step("model-stream").skipped).toBeUndefined();
    expect(report.steps.filter((s) => s.skipped).map((s) => s.name)).toEqual(expect.arrayContaining(["fetch-127.0.0.1-ping", "fetch-nonloopback-control"]));
  });

  it("never sends a credential-looking value to the mock endpoints beyond the dummy local key", () => {
    for (const r of model.requests as any[]) expect(String(r.authorization ?? "")).toMatch(/^(Bearer ollama)?$/);
  });
});

describe("mcp-initialize-list-call: evaluating the tools/call result", () => {
  const ok = { content: [{ type: "text", text: "echo:mcp" }], structuredContent: { echoed: "mcp" } };

  it("passes a result whose structuredContent.echoed matches, returning the structured content", () => {
    expect(evaluateMcpCallResult(ok, "mcp")).toEqual({ echoed: "mcp" });
    expect(step("mcp-initialize-list-call")).toMatchObject({ ok: true });
  });

  it("fails a tool-level error (isError: true) even when the echo is present", () => {
    expect(() => evaluateMcpCallResult({ ...ok, isError: true }, "mcp")).toThrow(/isError/);
    expect(() => evaluateMcpCallResult({ isError: true, content: [{ type: "text", text: "boom" }] }, "mcp")).toThrow(/isError/);
  });

  it("fails when structuredContent or echoed is missing", () => {
    expect(() => evaluateMcpCallResult({ content: [] }, "mcp")).toThrow(/echoed/);
    expect(() => evaluateMcpCallResult({ structuredContent: {} }, "mcp")).toThrow(/echoed/);
    expect(() => evaluateMcpCallResult({ structuredContent: null }, "mcp")).toThrow(/echoed/);
    expect(() => evaluateMcpCallResult(undefined, "mcp")).toThrow(/echoed/);
  });

  it("fails when echoed is not the text that was sent", () => {
    expect(() => evaluateMcpCallResult({ structuredContent: { echoed: "other" } }, "mcp")).toThrow(/"other"/);
    expect(() => evaluateMcpCallResult({ structuredContent: { echoed: 1 } }, "mcp")).toThrow(/echoed/);
  });
});
