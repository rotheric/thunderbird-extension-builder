// AC-HARD-4: Clear all against an in-flight pre-send check of an unattended model run. `WorkflowModels.run` over the shipping Pi model client,
// whose `fetch` is a double that runs the transport's per-send check (as the composition's guarded fetch does) and then records the request. For
// every await of the run, from its first grant read to the last read of the transport's check, "Clear all local data" takes the latch while the
// awaited double is pending: no request may reach `fetch` after it. Fail-closed through the latch's `allSignal`, which the run captures at dispatch
// and hands, through the prompt executor and the client, to `fetch` itself.
import { describe, expect, it } from "vitest";
import { createJsonSchemaValidator, PiModelClient } from "../../src/adapters/pi";
import { ClearLatch, ConsentEpoch, DefaultExecutionPolicy, GRANTS_COLLECTION, ModelCapacity, PROVIDER_WIRE_CONSTRAINTS, ToolRegistryImpl, WorkflowGrants, WorkflowModels, modelSignature, type GrantStatus, type WorkflowGrant } from "../../src/application";
import type { MailRef, ModelConfig } from "../../src/domain";
import { sse, streamResponse } from "../adapters/pi/recorded";
import { hostDeps } from "../doubles/ports";
import { createInMemoryRecordStore } from "../doubles/record-store";

const CONFIG: ModelConfig = { provider: "openai-compatible", baseUrl: "https://gen.example.test/v1", model: "gen-1", apiKey: "k" };
const REF: MailRef = { accountId: "acct", folderPath: "/Inbox", messageId: "m1", fingerprint: "f", lastNumericId: 1 } as MailRef;
const request = { input: "mail", instructions: "classify", schema: { jsonSchema: { type: "object" }, parse: () => ({ ok: true as const, value: true }) }, options: { maxRetries: 0 } };
const reply = () => streamResponse([sse.role(), sse.text("{}"), sse.finish("stop"), sse.usage(), sse.done()]);

/** `clearAt`: the await (counted from the run's start) during which a clear takes the latch; 0: none. `clearInFetch`: a clear once the request reached `fetch`. */
async function arrange(clearAt: number, options: { clearInFetch?: boolean } = {}) {
  const log: string[] = [];
  const epoch = new ConsentEpoch();
  const latch = new ClearLatch();
  const records = createInMemoryRecordStore();
  const grants = new WorkflowGrants({
    records, latch, revoke: latch.revoker(), epoch, config: async () => CONFIG, permissions: { has: async () => true, request: async () => true }, origins: { has: async () => true },
    listFolders: async () => [{ accountId: "acct", path: "/Inbox", name: "Inbox" }],
  });
  const grant: WorkflowGrant = {
    workflowId: "w", approvalId: "a1", revision: 1, state: "active", folders: [{ accountId: "acct", path: "/Inbox" }], destination: modelSignature(CONFIG), tagKey: "tbas_w",
    origin: "https://gen.example.test/*", activation: { session: epoch.session, generation: epoch.generation() },
  };
  await records.put(GRANTS_COLLECTION, "w", JSON.parse(JSON.stringify(grant)));
  let awaited = 0;
  const awaitedDouble = async <T>(name: string, value: () => T): Promise<T> => {
    log.push(name);
    const k = ++awaited;
    await Promise.resolve();
    if (k === clearAt) {
      latch.hold();
      log.push("cleared");
    }
    return value();
  };
  /** Per request that reached `fetch`: whether the signal it carries fired at once when a clear took the latch during the send (`clearInFetch`). */
  const fetchSignals: boolean[] = [];
  const policy = new DefaultExecutionPolicy();
  policy.allowWorkflow("w", ["mail_tag"]);
  const models = new WorkflowModels({
    guarded: hostDeps(policy).guarded,
    registered: () => true,
    grants: {
      // Naive: judges the record when called, then awaits; it never looks at the latch.
      status: async (workflowId: string) => {
        const current = await grants.read(workflowId);
        const active = current?.state === "active" && grants.superseded(current) === undefined;
        return awaitedDouble("grants.status", (): GrantStatus => ({ grant: current, revision: current?.revision ?? 0, active }));
      },
      isRevoked: (given: WorkflowGrant) => grants.isRevoked(given),
      superseded: (given: WorkflowGrant) => grants.superseded(given),
    },
    latch,
    resolver: { resolve: (ref: MailRef) => awaitedDouble("resolver.resolve", () => ({ status: "resolved" as const, ref })) } as never,
    registry: new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS }),
    capacity: new ModelCapacity(1),
    config: () => awaitedDouble("config", () => CONFIG),
    // The fetch-level double: the transport's per-send check, then the request is on the wire.
    client: (config, check) => new PiModelClient(config, {
      fetch: async (_input, init) => {
        await check();
        log.push("fetch");
        if (options.clearInFetch) {
          latch.hold();
          fetchSignals.push(init?.signal?.aborted === true);
        }
        return reply();
      },
      sleep: async () => {},
    }),
    agent: () => Promise.reject(new Error("no agent")) as never,
  });
  const run = () => models.run({ workflowId: "w", approvalId: "a1", refs: [REF], signal: new AbortController().signal }, async ({ promptExecutor }) => (await promptExecutor.runOne(request)).status).then((s) => s, (e: unknown) => e);
  return { log, run, awaits: () => awaited, fetchSignals };
}

describe("AC-HARD-4: Clear all during an unattended run's pre-send check sends nothing", () => {
  it("without a clear one request reaches fetch, carrying a signal that a later clear aborts (PiModelClient passes the signal to fetch)", async () => {
    const { log, run, awaits, fetchSignals } = await arrange(0, { clearInFetch: true });
    await run();
    expect(log.filter((e) => e === "fetch")).toHaveLength(1);
    expect(fetchSignals).toEqual([true]);
    // The run's own checks before the work (grant and configuration, then the first check) and the transport's check before the send.
    expect(awaits()).toBe(12);
  });

  it.each(Array.from({ length: 12 }, (_, i) => i + 1))("a clear during await %i: no request reaches fetch", async (k) => {
    const { log, run } = await arrange(k);
    await run();
    expect(log).toContain("cleared");
    expect(log.slice(log.indexOf("cleared"))).not.toContain("fetch");
  });
});
