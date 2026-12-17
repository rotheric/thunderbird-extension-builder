// AC-CONS-15: the host tracks the guarded mail mutations of workflow and module scopes. Clear all waits for them, with a deadline, before any tag
// cleanup, and counts one that did not settle as left. Shown with a test module that tags through the host (`background.runModels`' restricted
// actions) and keeps no in-flight list of its own.
import { describe, expect, it } from "vitest";
import { InflightMutations, TAG_PERMISSIONS, modelSignature, type GrantOutcome, type ModuleContext } from "../../src/application";
import { folder, refsOf, world, type World } from "./onboarding-rig";

const TAG = "tbas_tagger";
const ARCHIVE = folder("acct", "/Archive");

describe("InflightMutations", () => {
  it("resolves 0 at once when nothing is in flight, and after a fulfilled or a rejected mutation", async () => {
    const inflight = new InflightMutations(1_000);
    expect(await inflight.settled()).toBe(0);
    await inflight.track(2, async () => "done");
    await inflight.track(1, async () => Promise.reject(new Error("refused"))).catch(() => undefined);
    expect(await inflight.settled()).toBe(0);
  });

  it("waits for a mutation that settles before the deadline", async () => {
    const inflight = new InflightMutations(1_000);
    let release!: () => void;
    void inflight.track(3, () => new Promise<void>((r) => (release = r)));
    let settled: number | undefined;
    const waiting = inflight.settled().then((n) => (settled = n));
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBeUndefined();
    release();
    await waiting;
    expect(settled).toBe(0);
  });

  it("at the deadline resolves the number of messages the unsettled mutations concern", async () => {
    const inflight = new InflightMutations(10);
    void inflight.track(3, () => new Promise<void>(() => {}));
    void inflight.track(1, async () => undefined);
    expect(await inflight.settled()).toBe(3);
  });
});

/** The mail API with its first `messages.update` (the tag write) held until `release()`; never released, it never settles. */
function holdFirstUpdate(w: World) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const entered = new Promise<void>((r) => (reached = r));
  let first = true;
  const messages = new Proxy(w.mailbox.messages, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver) as (...a: unknown[]) => Promise<unknown>;
      if (key !== "update") return value;
      return async (...args: unknown[]) => {
        if (first) {
          first = false;
          reached();
          await gate;
        }
        return value.apply(target, args);
      };
    },
  });
  const mailApi = new Proxy(w.mailbox, { get: (t, k, r) => (k === "messages" ? messages : Reflect.get(t, k, r)) }) as never;
  return { mailApi, entered, release };
}

/**
 * A module that tags one message through the host and keeps no list of its writes: its clear-all hook only reports what it saw (a ledger-less
 * module), so whatever Clear all knows about the write in flight comes from the host.
 */
async function arrange(options: { mutationSettleMs: number }) {
  const w = world();
  w.configure(w.defaultGenerative);
  for (const p of TAG_PERMISSIONS) w.mailPermissions.granted.add(p);
  w.origins.granted.add("https://gen.example.test/*");
  const held = holdFirstUpdate(w);
  let ctx!: ModuleContext;
  const cleanupSaw: string[][] = [];
  const uid = w.uids.archive[0]!;
  const c = w.startBackground({
    mailApi: held.mailApi,
    workSettleGraceMs: 10,
    mutationSettleMs: options.mutationSettleMs,
    modules: [(context) => {
      ctx = context;
      return {
        id: "tagger",
        workflows: [{ id: "tagger", allowedActions: ["mail_tag"], run: async () => {} }],
        lifecycle: { tagKeys: [TAG], clearMailEffects: async () => (cleanupSaw.push(w.mailbox.tagsOf(uid)), { removed: 0, remaining: 0 }) },
        requests: { handle: async (r, context) => JSON.parse(JSON.stringify(await context.grants.grant("tagger", r.spec as never, { expectedRevision: 0 }))) },
      };
    }],
  });
  const refs = await refsOf(w, [uid]);
  const granted = (await c.handleModuleMessage({ type: "tbas.module.tagger.grant", id: "g", spec: { folders: [ARCHIVE], destination: modelSignature(w.defaultGenerative), tagKey: TAG } as never }, true)) as GrantOutcome;
  if (!granted.ok) throw new Error(granted.error);
  const run = ctx.background.runModels({ workflowId: "tagger", approvalId: granted.grant.approvalId, refs, signal: new AbortController().signal }, async ({ actions }) => actions.mail.addTag(refs, TAG));
  run.catch(() => undefined);
  await held.entered;
  return { w, c, uid, held, cleanupSaw, run };
}

describe("AC-CONS-15: Clear all waits for the host-tracked mail writes of a module before its tag cleanup", () => {
  it("a write that never settles: an unforced clear stops before removing or deleting anything; a forced one counts it as left", async () => {
    const { w, c, cleanupSaw } = await arrange({ mutationSettleMs: 20 });
    const page = w.startPage();
    const first = await page.link.clearAll({ confirmed: true });
    expect(first).toMatchObject({ status: "cleanup_incomplete", message: expect.stringContaining("1 mail change(s) had not finished") });
    // Nothing was removed (no cleanup ran) and nothing was deleted (the model configuration is still there).
    expect(cleanupSaw).toEqual([]);
    expect(await c.models.settings.get("generative")).toBeDefined();
    expect(await page.link.clearAll({ confirmed: true, force: true })).toMatchObject({ status: "cleared", tagsLeft: 1 });
    expect(cleanupSaw).toHaveLength(1);
  });

  it("a write that settles while Clear all waits: the module's cleanup runs after it landed, and nothing is counted as left", async () => {
    const { w, uid, held, cleanupSaw } = await arrange({ mutationSettleMs: 5_000 });
    let done = false;
    const clearing = w.startPage().link.clearAll({ confirmed: true }).finally(() => (done = true));
    for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 1));
    expect(done).toBe(false);
    held.release();
    expect(await clearing).toMatchObject({ status: "cleared", tagsLeft: 0 });
    // The hook ran after the write landed: it saw the tag the module has to remove.
    expect(cleanupSaw).toEqual([[TAG]]);
    expect(w.mailbox.tagsOf(uid)).toContain(TAG);
  });
});
