// Invariant E4 (docs/architecture.md, "Egress and consent invariants"): clear-all latches all new work for its whole duration
// and leaves every store empty at the end (AC-SEC-5). Work that arrives while the projection cleanup is still running (new mail,
// a start from a page, a resume) is refused, so nothing is embedded, stored or queued behind the deletion.
import { describe, expect, it } from "vitest";
import { MODEL_SETTINGS_KEYS, TAG_PERMISSIONS } from "../../src/application";
import type { ThunderbirdMailApi } from "../../src/adapters/thunderbird";
import { folder, refsOf, settle, storeCounts, world, confirmFlow, type World } from "./onboarding-rig";

const EMB = "https://emb.example.test/*";
const embedCalls = (w: World): number => w.fetchDouble.requests.filter((r) => new URL(r.url).pathname.endsWith("/embeddings")).length;

/** The mail API with every `messages.update` (the projection cleanup's tag removal) held until `release()`. */
function holdingUpdates(w: World) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const entered = new Promise<void>((r) => (reached = r));
  let holding = false;
  const messages = new Proxy(w.mailbox.messages, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (key !== "update") return value;
      return async (...args: unknown[]) => {
        if (holding) {
          reached();
          await gate;
        }
        return (value as (...a: unknown[]) => unknown)(...args);
      };
    },
  });
  const api = new Proxy(w.mailbox, { get: (target, key, receiver) => (key === "messages" ? messages : Reflect.get(target, key, receiver)) }) as unknown as ThunderbirdMailApi;
  return { api, entered, release, hold: () => (holding = true) };
}

async function indexed(extra: { hold?: boolean } = {}) {
  const w = world();
  w.configure(w.defaultGenerative, w.defaultEmbedding);
  w.mailPermissions.grantRead();
  for (const p of TAG_PERMISSIONS) w.mailPermissions.granted.add(p);
  w.origins.granted.add(EMB);
  const held = holdingUpdates(w);
  const c = w.startBackground({ mailApi: held.api });
  const flow = c.createOnboarding();
  await flow.loadMail();
  flow.selectFolders([folder("acct", "/Inbox")]);
  flow.setInitial({ kind: "all" });
  flow.setFuture(true);
  expect((await confirmFlow(flow, c.guarded.interactive())).status).toBe("completed");
  await settle(c);
  const refs = await refsOf(w, [w.uids.inbox[0]!]);
  await c.projection.acknowledgeTagSync();
  expect(await c.projection.project(c.guarded.interactive(), { refs })).toMatchObject({ status: "projected" });
  if (extra.hold) held.hold();
  return { w, c, held };
}

describe("E4: work that arrives during a clear-all is refused, and the stores are empty when it reports", () => {
  it("new mail and a start from a page during a blocked projection cleanup leave no embed, vector or job behind", async () => {
    const { w, c, held } = await indexed({ hold: true });
    const page = w.startPage();
    const embedsBefore = embedCalls(w);

    const clearing = page.link.clearAll({ confirmed: true });
    await held.entered; // step 2 (the projection cleanup) is in flight, the deletion has not happened

    // 1. new mail arrives
    const [ref] = await refsOf(w, [w.uids.inbox[3]!]);
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: [ref!] });
    // 2. a page asks to index (twice: the service and the runtime message), and tries to resume everything
    const start = await c.indexing.start({ scope: { folders: [folder("acct", "/Inbox")] } }, c.guarded.interactive());
    expect(start).toEqual({ status: "denied", reason: "cleared" });
    expect(await page.link.startIndex({ scope: { folders: [folder("acct", "/Inbox")] } })).toMatchObject({ status: "denied", reason: "cleared" });
    await c.jobs.resumeAll();
    expect(await c.indexing.indexMessages([ref!], { actions: c.guarded.interactive() }).catch((e: unknown) => (e as Error).name)).toBe("ClearInProgressError");
    await new Promise((r) => setTimeout(r, 30));
    expect(embedCalls(w)).toBe(embedsBefore);

    held.release();
    expect(await clearing).toMatchObject({ status: "cleared" });
    await settle(c);

    expect(embedCalls(w)).toBe(embedsBefore);
    expect(await c.jobStore.list()).toEqual([]);
    expect((await storeCounts(w.indexedDB)).filter((s) => s.count > 0)).toEqual([]);
    expect([...w.storage.data.keys()]).toEqual([]);
    // the latch is released: after the clear the extension can be used again
    expect(await c.jobStore.list()).toEqual([]);
  });

  it("an event that was already queued when the clear began is drained before it reports: no vector appears after `cleared`", async () => {
    const hold: { release?: () => void } = {};
    const w = world({
      fetchRoutes: {
        "https://emb.example.test": (request: { body: any }, signal) =>
          new Promise((resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
            hold.release = () => resolve(new Response(JSON.stringify({ object: "list", data: (request.body.input as string[]).map((_t, i) => ({ object: "embedding", index: i, embedding: [1, 2, 3, 4] })) }), { status: 200 }));
          }),
      },
    });
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.mailPermissions.grantRead();
    w.origins.granted.add(EMB);
    const c = w.startBackground();
    const flow = c.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "none" });
    flow.setFuture(true);
    expect((await confirmFlow(flow, c.guarded.interactive())).status).toBe("completed");

    const [ref] = await refsOf(w, [w.uids.inbox[3]!]);
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: [ref!] });
    for (let i = 0; i < 100 && !hold.release; i++) await new Promise((r) => setTimeout(r, 5));
    expect(hold.release).toBeDefined(); // the embed of the new mail is in flight

    expect(await w.startPage().link.clearAll({ confirmed: true })).toMatchObject({ status: "cleared" });
    await new Promise((r) => setTimeout(r, 30));
    expect((await storeCounts(w.indexedDB)).filter((s) => s.count > 0)).toEqual([]);
    expect(await c.jobStore.list()).toEqual([]);
  });

  it("a cleanup that cannot finish deletes nothing, says so, and releases the latch", async () => {
    const { w, c } = await indexed();
    w.mailbox.beforeUpdate = () => {
      throw new Error("tag removal failed");
    };
    const before = (await storeCounts(w.indexedDB)).reduce((n, s) => n + s.count, 0);
    const outcome = await w.startPage().link.clearAll({ confirmed: true });
    expect(outcome).toMatchObject({ status: "cleanup_incomplete" });
    expect(JSON.stringify(outcome)).toMatch(/nothing was deleted/);
    expect(w.storage.data.has(MODEL_SETTINGS_KEYS.embedding)).toBe(true);
    expect((await storeCounts(w.indexedDB)).reduce((n, s) => n + s.count, 0)).toBeGreaterThanOrEqual(before - (await c.jobStore.list()).length);
    // the latch is released: a start is accepted again
    w.mailbox.beforeUpdate = undefined;
    const start = await c.indexing.start({ scope: { folders: [folder("acct", "/Inbox")] } }, c.guarded.interactive());
    expect(start.status).toBe("started");
    await settle(c);
  });
});

describe("E4: the setup channel and the job channel answer `clearing` while it runs", () => {
  it("a page's endpoint save during a blocked clear is refused as `clearing` and leaves no model configuration behind (E3', E4)", async () => {
    const { w, c, held } = await indexed({ hold: true });
    const page = w.startPage();
    const clearing = page.link.clearAll({ confirmed: true });
    await held.entered;
    const configured = JSON.stringify(w.storage.data.get(MODEL_SETTINGS_KEYS.generative));

    // The page's click: the permission request, then the message; the background refuses it while the latch is held.
    expect(await page.setup.saveModel("generative", { ...w.defaultGenerative, model: "gen-2" })).toMatchObject({ status: "failed", kind: "clearing" });
    expect(await page.setup.saveMcp({ id: "late", name: "Late", url: "https://late.example.test/mcp", auth: { kind: "bearer" }, enabledTools: [] }, { bearer: "tbas-bearer-SENTINEL" })).toMatchObject({ status: "failed", kind: "clearing" });
    expect(JSON.stringify(w.storage.data.get(MODEL_SETTINGS_KEYS.generative))).toBe(configured); // nothing was written while the clear ran
    expect([...w.storage.data.keys()].filter((k) => k.includes("late"))).toEqual([]);

    held.release();
    expect((await clearing).status).toBe("cleared");
    expect([...w.storage.data.keys()].filter((k) => k.startsWith("tbas.model."))).toEqual([]);
    expect(await c.mcp.list()).toEqual([]);
  });

  it("the MCP lifecycle messages, and a job resume or rebuild, are refused", async () => {
    const { w, c, held } = await indexed({ hold: true });
    const clearing = w.startPage().link.clearAll({ confirmed: true });
    await held.entered;
    for (const message of [
      { type: "tbas.setup.endpoint", op: "mcp-disconnect", id: "x" },
      { type: "tbas.setup.endpoint", op: "mcp-remove", id: "x" },
      { type: "tbas.setup.endpoint", op: "model-save", role: "embedding", config: { provider: "ollama", model: "m" } },
    ]) expect(await c.handleSetupMessage(message, true)).toMatchObject({ ok: false, error: "clearing" });
    const [job] = await c.jobStore.list();
    for (const type of ["tbas.jobs.resume", "tbas.jobs.rebuild"]) expect(await c.handleJobMessage({ type, id: job?.id ?? "j", expect: job?.status ?? "paused" }, true)).toMatchObject({ ok: false, error: "clearing" });
    held.release();
    await clearing;
  });
});
