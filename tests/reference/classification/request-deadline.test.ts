import { testAccounts } from "./rig";
// AC-HARD-7: Enable and Disable bound their post-commit wait (the new-mail listener following the grant) by the time left on the request's deadline,
// so a committed change never turns into a timed-out answer. The host tells a request handler its deadline (`ModuleRequestContext.deadline`).
import { describe, expect, it } from "vitest";
import { ModuleRequests, MODULE_REQUEST_DEFAULT_MS, MODULE_REQUEST_MAX_MS, modelSignature, type ModuleRequestContext } from "../../../src/application";
import { classificationModule } from "../../../src/reference/classification";
import type { ModelConfig } from "../../../src/domain";
import { classificationRequests } from "../../../src/reference/classification/requests";
import { hostDeps } from "../../doubles/ports";
import { DefaultExecutionPolicy } from "../../../src/application";

const CONFIG: ModelConfig = { provider: "openai-compatible", baseUrl: "https://gen.example.test/v1", model: "gen-1", apiKey: "k" };
const FOLDER = { accountId: "acct", path: "/Archive" };
const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never;

function handler() {
  const grant = { workflowId: "classification", approvalId: "a", revision: 2, state: "active", folders: [FOLDER], destination: modelSignature(CONFIG), tagKey: "tbas_attention" };
  return classificationRequests({
    mail: { listFolders: async () => [{ ...FOLDER, name: "Archive" }] } as never,
    projection: { isEnabled: async () => true },
    background: {
      modelDestination: async () => ({ signature: modelSignature(CONFIG), text: "gen", permitted: true }),
      // The listener never follows: the wait for it must end before the request's deadline.
      newMailChanged: () => new Promise<void>(() => {}),
      grants: { status: async () => ({ revision: 1, active: false }), revoke: async () => ({ ok: true, changed: true, grant }) },
    } as never,
    logger: silent,
  }).handle;
}

const context = (deadline: number): ModuleRequestContext => ({
  actions: { isLive: () => true } as never,
  signal: new AbortController().signal,
  grants: { grant: async () => ({ ok: true, grant: { workflowId: "classification", approvalId: "a", revision: 2, state: "active", folders: [FOLDER], destination: modelSignature(CONFIG), tagKey: "tbas_attention" } }) } as never,
  progress: () => {},
  deadline,
});

describe("AC-HARD-7: the post-commit wait is bounded by the request's deadline", () => {
  it.each(["enable", "disable"] as const)("%s answers with the committed change before the deadline when the listener stalls", async (type) => {
    const handle = handler();
    const started = Date.now();
    const request = type === "enable" ? { type, accounts: testAccounts([FOLDER]), destination: modelSignature(CONFIG), revision: 1 } : { type, revision: 1 };
    const answer = await handle(request as never, context(started + 150));
    expect(Date.now() - started).toBeLessThan(150);
    expect(answer).toMatchObject({ ok: true, changed: true });
  });

  it("the host gives each request handler its absolute deadline: the default, or the type's declared one", async () => {
    const seen: Record<string, number> = {};
    const requests = new ModuleRequests((id) => (id === "m" ? { deadlines: { long: 120_000 }, handle: async (req, ctx) => ((seen[req.type] = ctx.deadline), { ok: true }) } : undefined), { authority: () => hostDeps(new DefaultExecutionPolicy()).guarded.interactiveScope() });
    const before = Date.now();
    await requests.handle({ type: "tbas.module.m.short", id: "1" }, true);
    await requests.handle({ type: "tbas.module.m.long", id: "2" }, true);
    const after = Date.now();
    expect(seen.short).toBeGreaterThanOrEqual(before + MODULE_REQUEST_DEFAULT_MS);
    expect(seen.short).toBeLessThanOrEqual(after + MODULE_REQUEST_DEFAULT_MS);
    expect(seen.long).toBeGreaterThanOrEqual(before + 120_000);
    expect(seen.long).toBeLessThanOrEqual(after + 120_000);
  });
});

describe("the popup's Classify runs one model call per uncached rule", () => {
  it("declares the longest request deadline for message-classify, so several rules do not time out at the 30 s default", () => {
    const context = { mail: {}, records: {}, projection: {}, background: {}, logger: silent, clock: { now: () => 0 }, promptExecutor: {} } as never;
    const deadlines = classificationModule(context).requests?.deadlines;
    expect(deadlines?.["message-classify"]).toBe(MODULE_REQUEST_MAX_MS);
    expect(deadlines?.["message-cached"]).toBeUndefined();
  });
});
