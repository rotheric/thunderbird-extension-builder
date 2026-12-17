// AC-INV-3 (whole flow): non-idempotent MCP sends of a workflow, deduplicated by key. The real background composition: a workflow the user granted
// (WorkflowGrants, its MCP server bound to the reviewed fingerprint), its unattended actions (GuardedActions.workflowScope), the MCP dedup store
// in IndexedDB (fake-indexeddb) and the real MCP client, against the mock MCP server. The edge decides each attempt's outcome on the wire (the
// `fetch` the client is given): success, a tool error, a timeout before the call is sent (the session's initialize never answers), a timeout or
// a network error after the server received the call, or a crash after the server received it (the call never settles and the background is
// abandoned). Each attempt is a re-run with the same key, on the same background or after a restart. Asserted: the server receives at most one
// call for the key in every run, none after a success, and exactly one when the first attempt that reached the wire was ambiguous (after-send);
// and a key whose only earlier attempts were refused before sending is still sent (the property is not satisfied by never sending).
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { READ_PERMISSIONS, TAG_PERMISSIONS, createInstallKey, modelSignature } from "../../src/application";
import type { Composition } from "../../src/composition";
import { mcpAction } from "../../src/domain";
import { harness } from "../adapters/mcp/harness";
import { world } from "../application/onboarding-rig";
import { allowAllOrigins } from "../doubles/origins";
import { startMockMcp, type MockMcp } from "../mock-mcp-server";
import { flush, settings } from "./rig";

type Outcome = "success" | "tool_error" | "timeout_before_send" | "timeout_after_send" | "network_after_send" | "crash_after_send";
const AFTER_SEND: readonly Outcome[] = ["timeout_after_send", "network_after_send", "crash_after_send"];
const WORKFLOW = "inv3-sync";
const WORKFLOW_TAG = "tbas_inv3";
const BEARER = "inv3-bearer-token-0001";
const KEY = "inv3-key";

const servers: MockMcp[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((m) => m.close()));
});

/** What the client's `fetch` does with each request, by the attempt's planned outcome. */
function wire(mode: () => Outcome) {
  const rpcOf = (init?: RequestInit): string | undefined => {
    try {
      return (JSON.parse(String(init?.body ?? "")) as { method?: string }).method;
    } catch {
      return undefined;
    }
  };
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rpc = rpcOf(init);
    const m = mode();
    if (m === "timeout_before_send" && rpc === "initialize") throw new DOMException("The operation timed out.", "TimeoutError");
    if (rpc !== "tools/call" || !AFTER_SEND.includes(m)) return fetch(input, init);
    // After send: the server receives and runs the call; the answer is lost.
    const answer = await fetch(input, init);
    await answer.text();
    if (m === "timeout_after_send") throw new DOMException("The operation timed out.", "TimeoutError");
    if (m === "network_after_send") throw new TypeError("NetworkError when attempting to fetch resource.");
    return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true })); // the page died
  }) as typeof fetch;
}

async function dedupWorld() {
  let mode: Outcome = "success";
  const mock = await startMockMcp({ tools: [{ name: "upload", call: () => (mode === "tool_error" ? { text: "rejected", isError: true } : { text: "stored" }) }], bearer: { accept: (t) => t === BEARER } });
  servers.push(mock);
  const w = world({ inbox: 0, archive: 0 });
  w.configure(w.defaultGenerative);
  for (const p of [...READ_PERMISSIONS, ...TAG_PERMISSIONS]) w.mailPermissions.granted.add(p);
  const mcpFetch = wire(() => mode);
  const boot = (): Composition => {
    const c = w.startBackground({ origins: allowAllOrigins, mcpFetch });
    // The workflow's allow-list is declared at every start (a module does it at registration); its grant is durable.
    c.policy.allowWorkflow(WORKFLOW, [mcpAction("files", "upload")]);
    return c;
  };
  const c = boot();
  await c.mcp.save({ id: "files", name: "Files", url: mock.url, auth: { kind: "bearer" }, enabledTools: [] }, { bearer: BEARER });
  // The user reviews the server as the review page shows it (its configuration's fingerprint) and grants the workflow.
  const reviewer = harness({ storage: w.storage, fingerprintKey: createInstallKey(w.storage).key, origins: allowAllOrigins });
  const fingerprint = (await reviewer.connector.bind("files")).fingerprint!;
  const granted = await c.workflowGrants.grant(WORKFLOW, { folders: [{ accountId: "acct", path: "/Inbox" }], destination: modelSignature(w.defaultGenerative), tagKey: WORKFLOW_TAG, mcpServers: [{ server: "files", fingerprint }] }, { expectedRevision: 0, tagKeys: [WORKFLOW_TAG] });
  expect(granted, JSON.stringify(granted)).toMatchObject({ ok: true });
  return { w, mock, boot, first: c, setMode: (m: Outcome) => (mode = m) };
}

const received = (m: MockMcp) => m.calls.filter((call) => call.tool === "upload").length;

/** One re-run of the workflow's send with the same key; a crash after send abandons the background (the caller restarts). */
async function attempt(c: Composition, outcome: Outcome): Promise<unknown> {
  const call = c.guarded.workflowScope(WORKFLOW).actions.mcp.callToolOnce("files", "upload", { file: "report.pdf" }, { dedupKey: KEY }).then((r) => r, (e: unknown) => e);
  if (outcome !== "crash_after_send") return call;
  const settled = await Promise.race([call.then(() => true), (async () => {
    for (let i = 0; i < 400; i++) await flush(1);
    return false;
  })()]);
  return settled ? call : "crashed";
}

describe("AC-INV-3: workflow MCP sends with a dedup key, under any outcome sequence and restarts (whole flow)", () => {
  it("the server receives at most one call per key, none after a success, and one exactly when the first attempt on the wire was ambiguous", async () => {
    const seen = { ambiguousFirst: 0, sentAfterBeforeSend: 0, duplicates: 0 };
    const stepArb = fc.record({ outcome: fc.constantFrom<Outcome>("success", "tool_error", "timeout_before_send", "timeout_after_send", "network_after_send", "crash_after_send"), restart: fc.boolean() });
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 5 }), async (steps) => {
        const d = await dedupWorld();
        let c = d.first;
        let firstOnWire: Outcome | undefined; // the outcome of the first attempt that was not refused before sending
        let succeeded = false;
        for (const step of steps) {
          // A refusal before send needs a new session (a fresh background) to fail at; a crash leaves only a restart.
          if (step.restart || step.outcome === "timeout_before_send") {
            await c.jobs.dispose();
            c = d.boot();
          }
          d.setMode(step.outcome);
          const before = received(d.mock);
          const result = await attempt(c, step.outcome);
          const sent = received(d.mock) - before;
          if (result === "crashed") {
            await c.jobs.dispose();
            c = d.boot();
          }
          if ((result as { status?: string }).status === "duplicate") seen.duplicates++;
          // A re-run after a success sends nothing again.
          if (succeeded) expect(sent, "a re-run after success sent again").toBe(0);
          if (firstOnWire === undefined && step.outcome !== "timeout_before_send") {
            firstOnWire = step.outcome;
            // The first attempt that reaches the wire is sent (never sending would satisfy the bound vacuously).
            expect(sent, `the first attempt on the wire (${step.outcome}) was not sent`).toBe(1);
            if (steps.indexOf(step) > 0) seen.sentAfterBeforeSend++;
          }
          if (step.outcome === "success" && sent === 1) succeeded = true;
        }
        await flush();
        // At most one call for the key, whatever the sequence; exactly one when its first outcome on the wire was ambiguous.
        expect(received(d.mock)).toBeLessThanOrEqual(1);
        if (firstOnWire !== undefined && AFTER_SEND.includes(firstOnWire)) {
          seen.ambiguousFirst++;
          expect(received(d.mock)).toBe(1);
        }
        await c.jobs.dispose();
      }),
      settings(40),
    );
    expect(seen.ambiguousFirst).toBeGreaterThan(5);
    expect(seen.sentAfterBeforeSend).toBeGreaterThan(0);
    expect(seen.duplicates).toBeGreaterThan(5);
  }, 240_000);
});

// The adversarial pass (S17): the property's re-runs are sequential; two event-page instances racing on one key is what a bounded random
// sequence cannot reach. Encoded as deterministic regressions alongside it.
describe("AC-INV-3: constructed races on one key between two background instances", () => {
  for (const outcome of ["success", "timeout_after_send"] as const) {
    it(`two instances send the same key at once (${outcome}): the server receives one call, the other run is a duplicate`, async () => {
      const d = await dedupWorld();
      const second = d.boot();
      d.setMode(outcome);
      const [a, b] = await Promise.all([attempt(d.first, outcome), attempt(second, outcome)]);
      await flush();
      expect(received(d.mock)).toBe(1);
      const statuses = [a, b].map((r) => (r as { status?: string }).status ?? "error");
      expect(statuses.filter((s) => s === "duplicate")).toHaveLength(1);
      // And a third run later, on a fresh instance, sends nothing.
      const third = d.boot();
      d.setMode("success");
      expect(await attempt(third, "success")).toMatchObject({ status: "duplicate" });
      expect(received(d.mock)).toBe(1);
      for (const c of [d.first, second, third]) await c.jobs.dispose();
    });
  }
});
