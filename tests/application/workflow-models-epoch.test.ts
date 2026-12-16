// S25: each send's pre-send check reads the consent epoch after its last await. `WorkflowModels.run` over doubles that append to one ordered log;
// for every await of the pre-send check in turn, the awaited double logs a tag-permission removal in a real ConsentEpoch before it resolves, and
// no model call may follow. The grant double is the naive kind (it reads the epoch when it is called, before it awaits), so only the check that
// `WorkflowModels` makes itself after its awaits can see a removal logged during the last of them. The same walk commits a user revoke, and a
// replacing grant, of a real `WorkflowGrants` during each await: only the record changes, never the epoch, so it is the primitive's synchronous
// dead-identity check after the last await that refuses.
import { describe, expect, it } from "vitest";
import { DEFAULT_CAPABILITIES } from "../../src/adapters/models/capabilities";
import { createJsonSchemaValidator } from "../../src/adapters/pi";
import { ClearLatch, ConsentEpoch, DefaultExecutionPolicy, GRANTS_COLLECTION, ModelCapacity, PROVIDER_WIRE_CONSTRAINTS, ToolRegistryImpl, WorkflowGrants, WorkflowModels, modelSignature, type GrantStatus, type WorkflowGrant } from "../../src/application";
import type { MailRef, ModelConfig, ModelResponse } from "../../src/domain";
import { hostDeps } from "../doubles/ports";
import { createInMemoryRecordStore } from "../doubles/record-store";

const CONFIG: ModelConfig = { provider: "openai-compatible", baseUrl: "https://gen.example.test/v1", model: "gen-1", apiKey: "k" };
const REF: MailRef = { accountId: "acct", folderPath: "/Inbox", messageId: "m1", fingerprint: "f", lastNumericId: 1 } as MailRef;
const request = { input: "mail", instructions: "classify", schema: { jsonSchema: { type: "object" }, parse: () => ({ ok: true as const, value: true }) }, options: { maxRetries: 0 } };

/** What lands during the chosen await: a tag-permission removal (epoch only), a user revoke or a replacing grant (record only). */
type Change = "removed" | "revoked" | "replaced";

async function arrange(removeAt: number, change: Change = "removed") {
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
  // Counts the awaits of the pre-send check (armed when the work starts); the `removeAt`-th logs the removal before it resolves.
  let armed = false;
  let awaited = 0;
  const awaitedDouble = async <T>(name: string, value: () => T): Promise<T> => {
    log.push(name);
    const k = armed ? ++awaited : 0;
    await Promise.resolve();
    if (k > 0 && k === removeAt) {
      if (change === "removed") epoch.permissionsRemoved(["messagesTags"], []);
      else if (change === "revoked") expect(await grants.revoke("w", { expectedRevision: 1 })).toMatchObject({ ok: true, changed: true });
      else expect(await grants.grant("w", { folders: grant.folders, destination: grant.destination, tagKey: grant.tagKey }, { expectedRevision: 1, tagKeys: [grant.tagKey] })).toMatchObject({ ok: true });
      log.push(change);
    }
    return value();
  };
  const policy = new DefaultExecutionPolicy();
  policy.allowWorkflow("w", ["mail_tag"]);
  const reply: ModelResponse = { message: { role: "assistant", content: [{ type: "text", text: "{}" }] }, stopReason: "stop" } as unknown as ModelResponse;
  const models = new WorkflowModels({
    guarded: hostDeps(policy).guarded,
    registered: () => true,
    grants: {
      // Naive: judges the record and the epoch when called, then awaits.
      status: async (workflowId: string) => {
        const current = await grants.read(workflowId);
        const active = current?.state === "active" && grants.superseded(current) === undefined;
        return awaitedDouble("grants.status", (): GrantStatus => ({ grant: current, revision: current?.revision ?? 0, active }));
      },
      // The primitive's own synchronous checks.
      isRevoked: (given: WorkflowGrant) => grants.isRevoked(given),
      superseded: (given: WorkflowGrant) => {
        log.push("grants.superseded");
        return grants.superseded(given);
      },
    },
    latch,
    resolver: { resolve: (ref: MailRef) => awaitedDouble("resolver.resolve", () => ({ status: "resolved" as const, ref })) } as never,
    registry: new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: PROVIDER_WIRE_CONSTRAINTS }),
    capacity: new ModelCapacity(1),
    config: () => awaitedDouble("config", () => CONFIG),
    client: (_config, check) => ({
      capabilities: () => DEFAULT_CAPABILITIES["openai-compatible"],
      stream: () => (async function* () {})(),
      embed: async () => Promise.reject(new Error("no")),
      complete: async () => {
        // The transport's per-send check, then the send.
        await check();
        log.push("client.complete");
        return reply;
      },
    }),
    agent: () => Promise.reject(new Error("no agent")) as never,
  });
  const run = () => models.run({ workflowId: "w", approvalId: "a1", refs: [REF], signal: new AbortController().signal }, async ({ promptExecutor }) => {
    armed = true;
    return (await promptExecutor.runOne(request)).status;
  });
  return { log, run, awaits: () => awaited };
}

describe("WorkflowModels: the pre-send check reads the epoch after its last await", () => {
  it("with no removal one send goes out, and the epoch is read last before it", async () => {
    const { log, run, awaits } = await arrange(0);
    await run();
    expect(log.filter((e) => e === "client.complete")).toHaveLength(1);
    expect(log[log.indexOf("client.complete") - 1]).toBe("grants.superseded");
    // The awaits of the pre-send check that the loop below walks through.
    expect(awaits()).toBe(5);
  });

  const walk = ([1, 2, 3, 4, 5] as const).flatMap((k) => (["removed", "revoked", "replaced"] as const).map((change) => [k, change] as const));
  it.each(walk)("during await %i of the pre-send check, %s: no send follows", async (k, change) => {
    const { log, run } = await arrange(k, change);
    await run();
    expect(log).toContain(change);
    expect(log.slice(log.indexOf(change))).not.toContain("client.complete");
    for (const [i, entry] of log.entries()) if (entry === "client.complete") expect(log[i - 1]).toBe("grants.superseded");
  });
});
