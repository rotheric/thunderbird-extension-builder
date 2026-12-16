// AC-CONS-18, the Clear-all column of the pre-send reader over the real stack: the default composition, the shipping `PiModelClient` and the
// composition's `guardedSend` (the workflow's pre-send check runs inside it, before the send), all fed by a fetch-level double. For every await of
// the send path, in turn, "Clear all local data" begins while that port is still answering (the port's reply is what held before): no request may
// reach the model endpoint. Begun while the request is in flight, the signal `fetch` was given must abort, for the reason the clear gave: the
// signal chain from the clear latch through `WorkflowModels.run`, the prompt executor and the model client reaches `fetch` (closes the S25
// deferral at workflow-models-epoch.test.ts:106).
import { describe, expect, it } from "vitest";
import { TAG_PERMISSIONS, modelSignature, type ClearOutcome, type GrantOutcome, type GrantSpec, type ModuleContext } from "../../src/application";
import type { RecordedRequest } from "../adapters/pi/recorded";
import { sse, streamResponse } from "../adapters/pi/recorded";
import { folder, refsOf, world } from "./onboarding-rig";

const TAG = "tbas_tagger";
const GEN_ORIGIN = "https://gen.example.test";
const request = { input: "mail", instructions: "classify", schema: { jsonSchema: { type: "object" }, parse: () => ({ ok: true as const, value: true }) }, options: { maxRetries: 0 } };
const reply = () => streamResponse([sse.role(), sse.text("{}"), sse.finish("stop"), sse.usage(), sse.done()]);

/** `at`: the await of the send path during which Clear all begins (0: none); `inFetch`: begin it while the request is at the endpoint. */
async function arrange(options: { at?: number; inFetch?: boolean } = {}) {
  let clearing: Promise<ClearOutcome> | undefined;
  const fetched: AbortSignal[] = [];
  const responder = async (_request: RecordedRequest, signal: AbortSignal | undefined): Promise<Response> => {
    fetched.push(signal!);
    if (options.inFetch && armed) {
      clear();
      await new Promise<void>((resolve) => (signal!.aborted ? resolve() : signal!.addEventListener("abort", () => resolve(), { once: true })));
    }
    return reply();
  };
  const w = world({ fetchRoutes: { [GEN_ORIGIN]: responder } });
  w.configure(w.defaultGenerative);
  for (const p of TAG_PERMISSIONS) w.mailPermissions.granted.add(p);
  w.origins.granted.add(`${GEN_ORIGIN}/*`);
  let ctx!: ModuleContext;
  const c = w.startBackground({
    modules: [(context) => {
      ctx = context;
      return {
        id: "tagger",
        workflows: [{ id: "tagger", allowedActions: ["mail_tag"], run: async () => {} }],
        lifecycle: { tagKeys: [TAG] },
        requests: { handle: async (r, context) => JSON.parse(JSON.stringify(await context.grants.grant("tagger", r.spec as unknown as GrantSpec, { expectedRevision: 0 }))) },
      };
    }],
  });
  const spec: GrantSpec = { folders: [folder("acct", "/Archive")], destination: modelSignature(w.defaultGenerative), tagKey: TAG };
  const granted = (await c.handleModuleMessage({ type: "tbas.module.tagger.grant", id: "g", spec: JSON.parse(JSON.stringify(spec)) }, true)) as GrantOutcome;
  if (!granted.ok) throw new Error(`no grant: ${granted.error}`);
  const refs = await refsOf(w, [w.uids.archive[0]!]);

  // Every port the send path awaits, wrapped: the reply is read when it is called; the `at`-th begins Clear all before it is delivered.
  let armed = false;
  let count = 0;
  const ports: string[] = [];
  const clear = () => void (clearing ??= c.cleaner.run());
  const hook = <O extends object, K extends keyof O & string>(name: string, owner: O, key: K) => {
    const original = (owner[key] as (...args: unknown[]) => Promise<unknown>).bind(owner);
    (owner as Record<string, unknown>)[key] = async (...args: unknown[]) => {
      const k = armed && clearing === undefined ? ++count : 0;
      const value = await original(...args);
      if (k > 0) ports.push(name);
      if (k > 0 && k === options.at) clear();
      return value;
    };
  };
  hook("records.get", c.records, "get");
  hook("settings.get", c.models.settings, "get");
  hook("permissions.has", w.mailPermissions, "has");
  hook("origins.has", w.origins, "has");
  hook("resolver.resolve", c.context.resolver, "resolve");

  const send = () =>
    ctx.background.runModels({ workflowId: "tagger", approvalId: granted.grant.approvalId, refs, signal: new AbortController().signal }, async ({ promptExecutor }) => {
      armed = true;
      return (await promptExecutor.runOne(request)).status;
    }).catch((error: { name?: string }) => `refused:${error.name ?? "error"}`);
  return { w, send, fetched, ports, cleared: () => clearing, awaits: () => count };
}

/** The awaits of the send path, from the work's prompt to the request: `permittedModelFetch`'s origin check, then the pre-send check in `guardedSend`. */
const SEND_PATH_AWAITS = 12;

describe("AC-CONS-18: Clear all against the pre-send check, through the model client and guardedSend", () => {
  it("with no clear, one request goes out, after the send path's awaits", async () => {
    const { w, send, ports, awaits, fetched } = await arrange();
    expect(await send()).toBe("ok");
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(1);
    expect(awaits()).toBe(SEND_PATH_AWAITS);
    // permittedModelFetch's origin check; then guardedSend's check: the grant's status and the configuration, the message, both again.
    const status = ["records.get", "settings.get", "permissions.has", "origins.has"];
    expect(ports).toEqual(["origins.has", "settings.get", ...status, "resolver.resolve", "settings.get", ...status]);
    expect(fetched).toHaveLength(1);
  });

  it.each(Array.from({ length: SEND_PATH_AWAITS }, (_, i) => i + 1))("Clear all begun during await %i of the send path: no request reaches the endpoint", async (at) => {
    const { w, send, cleared } = await arrange({ at });
    const outcome = await send();
    expect(cleared()).toBeDefined();
    expect(await cleared()).toMatchObject({ status: "cleared" });
    expect(outcome).not.toBe("ok");
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
  });

  it("Clear all begun while the request is at the endpoint: fetch's own signal aborts, for the clear's reason, and the answer is not used", async () => {
    const { send, fetched, cleared } = await arrange({ inFetch: true });
    const outcome = await send();
    expect(await cleared()).toMatchObject({ status: "cleared" });
    expect(fetched).toHaveLength(1);
    expect(fetched[0]!.aborted).toBe(true);
    expect((fetched[0]!.reason as Error).name).toBe("ClearInProgressError");
    expect(outcome).not.toBe("ok");
  });
});
