// Feasibility probe (S2, throwaway). Runs inside the event page when the in-VM smoke dispatches
// the `tbas-feasibility` event on the background global. It is built only by the smoke build
// (`vite build --mode smoke`, entry src/feasibility/entry.ts) and added, with a dispatching
// script, to a smoke-only copy of the XPI by scripts/smoke/run-smoke.mjs. The production bundle
// never contains it (`check:bundle` fails on any src/feasibility module there). It proves, from inside the extension context, that
// Pi streaming + tool calls and the MCP client run under the default MV3 CSP, and it answers
// the host questions that static inspection cannot (see docs/compatibility.md).
//
// Output is one line, `TBAS_SMOKE_RESULT <json>`, on the console (the smoke reads Thunderbird's
// stdout) and best-effort POSTed to `reportUrl`.
import { Client, StreamableHTTPClientTransport } from "../adapters/mcp/client";
import { PiAgentRuntime, PiModelClient, createJsonSchemaValidator } from "../adapters/pi";
import type { ToolDefinition } from "../domain";
import { cspViolations, type CspViolation } from "./csp-watch";

export interface ProbeConfig {
  /** Mock OpenAI-compatible root, e.g. http://localhost:18080/v1 */
  modelBaseUrl: string;
  /** Mock MCP endpoint, e.g. http://localhost:18081/mcp */
  mcpUrl: string;
  /** Optional: POST target for the JSON report. */
  reportUrl?: string;
  /** Also probe http://127.0.0.1 (does upgrade-insecure-requests spare loopback IPs?). */
  loopbackPingUrl?: string;
  /** http://localhost ping, used to observe upgrade-insecure-requests. */
  localhostPingUrl?: string;
  /**
   * Positive control for upgrade-insecure-requests: a plain-HTTP URL on a non-loopback address of
   * this machine. If the policy is in force it rewrites this one to https (the mock then sees a TLS
   * ClientHello and the fetch fails), which proves that the localhost exemption is real.
   */
  controlPingUrl?: string;
}

/**
 * One probe step. `ok` is true (passed), false (failed) or null (skipped: the step could not run
 * here, e.g. a Thunderbird API outside the host, so it neither passed nor failed). A skipped step
 * has `skipped: true`; consumers must not count it as a pass.
 */
export interface StepResult {
  name: string;
  ok: boolean | null;
  skipped?: true;
  detail: unknown;
}

export interface ProbeReport {
  startedAt: string;
  userAgent: string;
  manifestCsp: unknown;
  /** `securitypolicyviolation` events seen in the event page since it started. */
  cspViolations: CspViolation[];
  steps: StepResult[];
}

/** Returned from a step body to record it as skipped (ok: null) with the reason as its detail. */
class Skip {
  constructor(readonly reason: string) {}
}
const skip = (reason: string) => new Skip(reason);

/** The feasibility probe talks to its own local mock servers only; it is not part of the shipped extension's egress (the probe build is separate). */
const probeFetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init);

async function step(name: string, fn: () => Promise<unknown>): Promise<StepResult> {
  try {
    const detail = await fn();
    if (detail instanceof Skip) return { name, ok: null, skipped: true, detail: detail.reason };
    return { name, ok: true, detail };
  } catch (error) {
    return { name, ok: false, detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

/**
 * Evaluates the MCP `tools/call` result of the echo tool: a tool-level error (`isError: true`) is
 * a failed step even though the transport worked, and so is a missing or wrong `structuredContent.echoed`.
 * Returns the structured content on success; throws on failure.
 */
export function evaluateMcpCallResult(called: unknown, expectedEcho: string): unknown {
  const result = (called ?? {}) as { isError?: unknown; structuredContent?: { echoed?: unknown } | null; content?: unknown };
  if (result.isError === true) throw new Error(`tools/call returned isError: true (${JSON.stringify(result.content ?? null)})`);
  const echoed = result.structuredContent?.echoed;
  if (echoed !== expectedEcho) throw new Error(`tools/call structuredContent.echoed is ${JSON.stringify(echoed)}, expected ${JSON.stringify(expectedEcho)}`);
  return result.structuredContent;
}

const g = globalThis as unknown as { browser?: any };

export async function runProbe(config: ProbeConfig): Promise<ProbeReport> {
  const steps: StepResult[] = [];
  const br = g.browser;
  steps.push({ name: "event-page-start", ok: true, detail: "probe running in the background context" });

  steps.push(
    await step("fetch-localhost-ping", async () => {
      if (!config.localhostPingUrl) return skip("no localhostPingUrl configured");
      const r = await fetch(config.localhostPingUrl);
      return `${r.status} ${await r.text()}`;
    }),
  );
  steps.push(
    await step("fetch-127.0.0.1-ping", async () => {
      if (!config.loopbackPingUrl) return skip("no loopbackPingUrl configured");
      const r = await fetch(config.loopbackPingUrl);
      return `${r.status} ${await r.text()}`;
    }),
  );

  steps.push(
    await step("fetch-nonloopback-control", async () => {
      if (!config.controlPingUrl) return skip("no controlPingUrl configured");
      // Observation, not a pass/fail: both outcomes are informative.
      try {
        const r = await fetch(config.controlPingUrl);
        return `fetched over the given URL: ${r.status} ${await r.text()}`;
      } catch (error) {
        return `fetch rejected: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
      }
    }),
  );

  steps.push(
    await step("schema-validate", async () => {
      const v = createJsonSchemaValidator();
      const schema = { type: "object", properties: { n: { type: "integer", minimum: 1 }, tag: { type: "string" } }, required: ["n"], additionalProperties: false };
      const good = v.validate(schema, { n: "3" }); // coerced
      const bad = v.validate(schema, { n: 0, extra: true });
      if (!good.ok || (good.value as { n: number }).n !== 3) throw new Error(`coercion failed: ${JSON.stringify(good)}`);
      if (bad.ok) throw new Error("invalid value accepted");
      return { coerced: good.value, errors: bad.errors.map((e) => `${e.path || "/"}:${e.keyword}`) };
    }),
  );

  steps.push(
    await step("model-stream", async () => {
      const client = new PiModelClient({ provider: "ollama", baseUrl: config.modelBaseUrl, model: "mock" }, { fetch: probeFetch });
      const deltas: string[] = [];
      let done = "";
      for await (const e of client.stream({ messages: [{ role: "user", text: "hello" }] })) {
        if (e.type === "delta") deltas.push(e.text);
        else if (e.type === "done") done = e.text;
      }
      if (deltas.length < 2) throw new Error(`expected >=2 deltas, got ${deltas.length}`);
      return { deltas, done };
    }),
  );

  steps.push(
    await step("agent-tool-call", async () => {
      const executed: unknown[] = [];
      const tool: ToolDefinition = {
        name: "echo",
        description: "Echo text back",
        inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
        execute: async (args) => {
          executed.push(args);
          return { text: `echo:${String(args.text)}` };
        },
      };
      const run = new PiAgentRuntime({ provider: "ollama", baseUrl: config.modelBaseUrl, model: "mock" }, { fetch: probeFetch }).run({ prompt: "use the tool", tools: [tool] });
      const types: string[] = [];
      for await (const e of run.events) types.push(e.type);
      const result = await run.result;
      if (result.status !== "completed" || executed.length !== 1) throw new Error(`status=${result.status} executed=${executed.length} ${result.errorMessage ?? ""}`);
      return { events: types, executed, final: result.text };
    }),
  );

  steps.push(
    await step("mcp-initialize-list-call", async () => {
      const client = new Client({ name: "tbas-feasibility", version: "0.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(config.mcpUrl)));
      const server = client.getServerVersion();
      const tools = await client.listTools();
      const called = await client.callTool({ name: "echo", arguments: { text: "mcp" } });
      await client.close();
      const structured = evaluateMcpCallResult(called, "mcp");
      return { server, tools: tools.tools.map((t) => t.name), structured };
    }),
  );

  // Thunderbird-only questions. Skipped (ok: null, skipped: true; neither pass nor fail) outside the host.
  const tagsApi = br?.messages?.tags;
  for (const key of ["$tbas_result", "tbas_result"]) {
    steps.push(
      await step(`tag-key:${key}`, async () => {
        if (!tagsApi) return skip("no browser.messages.tags");
        await tagsApi.create(key, "TBAS probe", "#336699");
        const listed = (await tagsApi.list()).map((t: { key: string }) => t.key);
        await tagsApi.delete(key);
        return { accepted: true, listedKeys: listed };
      }),
    );
  }

  steps.push(
    await step("display-script-registration", async () => {
      const api = br?.scripting?.messageDisplay;
      if (!api) return skip(`no browser.scripting.messageDisplay (browser.scripting is ${typeof br?.scripting}; namespaces: ${Object.keys(br ?? {}).filter((k) => /script|display/i.test(k)).join(",") || "none"})`);
      await api.registerScripts([{ id: "tbas-probe", js: ["smoke/display-script.js"] }]);
      const registered = (await api.getRegisteredScripts()).map((s: { id: string }) => s.id);
      await api.unregisterScripts({ ids: ["tbas-probe"] });
      return { registered, grantedPermissions: (await br.permissions.getAll()).permissions };
    }),
  );

  const report: ProbeReport = {
    startedAt: new Date().toISOString(),
    userAgent: typeof navigator === "undefined" ? "node" : navigator.userAgent,
    manifestCsp: br?.runtime?.getManifest?.().content_security_policy ?? null,
    cspViolations: [...cspViolations],
    steps,
  };
  console.log(`TBAS_SMOKE_RESULT ${JSON.stringify(report)}`);
  if (config.reportUrl) {
    try {
      await fetch(config.reportUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(report) });
    } catch {
      /* the console line is the primary channel */
    }
  }
  return report;
}

/** Wires the probe to the `tbas-feasibility` event on the background global. */
export function installFeasibilityProbe(): void {
  globalThis.addEventListener("tbas-feasibility", (event) => {
    const detail = (event as CustomEvent<ProbeConfig>).detail;
    console.log("TBAS_SMOKE event received");
    void runProbe(detail)
      .catch((error) => console.log(`TBAS_SMOKE_FATAL ${String(error)}`))
      // The explicit completion signal the smoke trigger waits for before it provokes its CSP control.
      .finally(() => globalThis.dispatchEvent(new CustomEvent("tbas-feasibility-done")));
  });
  g.browser?.runtime?.onSuspend?.addListener(() => console.log(`TBAS_SMOKE onSuspend t=${Date.now()}`));
  console.log(`TBAS_SMOKE event-page-start t=${Date.now()}`);
}
