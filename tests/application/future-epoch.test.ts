// E2' (docs/architecture.md, "Egress and consent invariants"): future-indexing consent is ONE persisted record {epoch, destination, folders}.
// Every future-sourced egress (a queued or resumed job, a direct small batch) carries the epoch it was created under and is checked, at the
// egress gate right before each embed, against the opt-in, the epoch, the destination and the folder scope. Any change of the opt-in bumps the epoch.
import { describe, expect, it } from "vitest";
import { INDEX_WORKFLOW_ID } from "../../src/application";
import type { ThunderbirdMailApi } from "../../src/adapters/thunderbird";
import { fakeVector } from "./index-rig";
import { EMB_KEY, folder, refsOf, settle, world, type World } from "./onboarding-rig";

const EMB = "https://emb.example.test/*";
const embedCalls = (w: World): number => w.fetchDouble.requests.filter((r) => new URL(r.url).pathname.endsWith("/embeddings")).length;
const embedReply = (request: { body: any }) =>
  new Response(JSON.stringify({ object: "list", data: (request.body.input as string[]).map((t, i) => ({ object: "embedding", index: i, embedding: fakeVector(t) })) }), { status: 200, headers: { "content-type": "application/json" } });
const hangUntilAborted = (_r: unknown, signal: AbortSignal | undefined) => new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
const waitFor = async (check: () => boolean | Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 300 && !(await check()); i++) await new Promise((r) => setTimeout(r, 10));
  expect(await check()).toBe(true);
};
void EMB_KEY;

/** The opt-in as the wizard leaves it: the Inbox of `acct`, bound to the reviewed destination. */
async function optedIn(w: World, options: { mailApi?: ThunderbirdMailApi; batchSize?: number } = {}) {
  w.configure(w.defaultGenerative, w.defaultEmbedding);
  w.mailPermissions.grantRead();
  w.origins.granted.add(EMB);
  const c = w.startBackground({ ...(options.mailApi ? { mailApi: options.mailApi } : {}), ...(options.batchSize ? { indexBatchSize: options.batchSize } : {}) });
  const destination = (await c.createOnboarding().review()).embedding.destination;
  const enable = (folders: Array<ReturnType<typeof folder>>) => c.onboarding.complete({ at: 1, future: { enabled: true, folders, enabledAt: 1, ...(destination === undefined ? {} : { destination }) } });
  await enable([folder("acct", "/Inbox")]);
  return { c, enable, destination };
}
const originOf = async (c: Awaited<ReturnType<typeof optedIn>>["c"]) => {
  const f = await c.onboarding.future();
  return { epoch: f.epoch, ...(f.destination === undefined ? {} : { destination: f.destination }) };
};

describe("E2': the same messages under another epoch are another job", () => {
  it("a scope change that still contains the messages does not let the old job be found again by its id", async () => {
    const w = world({ fetchRoutes: { "https://emb.example.test": [hangUntilAborted] } });
    const { c, enable } = await optedIn(w);
    const refs = await refsOf(w, w.uids.inbox.slice(0, 2));
    const before = await c.indexing.submitRefs(refs, { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID), future: await originOf(c) });
    await enable([folder("acct", "/Inbox"), folder("acct", "/Archive")]); // the Inbox is still chosen, the epoch moved
    const after = await c.indexing.submitRefs(refs, { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID), future: await originOf(c) });
    expect(after.id).not.toBe(before.id);
    await waitFor(async () => (await c.jobs.get(before.id))?.status === "cancelled");
  });
});

describe("E2': the epoch moves with every change of the opt-in", () => {
  it("enabling, a folder change, a destination change and a disable each bump it; the same record again does not", async () => {
    const w = world();
    const { c, enable, destination } = await optedIn(w);
    const epoch = async () => (await c.onboarding.future()).epoch;
    const first = await epoch();
    expect(first).toBeGreaterThan(0);
    await enable([folder("acct", "/Inbox")]);
    expect(await epoch()).toBe(first); // nothing changed
    await enable([folder("acct", "/Archive")]);
    expect(await epoch()).toBe(first + 1);
    await c.onboarding.complete({ at: 2, future: { enabled: true, folders: [folder("acct", "/Archive")], enabledAt: 2, destination: `${destination}-other` } });
    expect(await epoch()).toBe(first + 2);
    expect(await c.onboarding.disableFuture("embedding_changed", 3, await epoch())).toBe(true);
    expect(await epoch()).toBe(first + 3);
  });
});

describe("E2' (Codex P1): rerunning setup with folder A changed to B (future still on) leaves the old A jobs sending nothing", () => {
  it("a queued and an in-flight A job are cancelled, and resuming either ends future_consent_changed with no embed call", async () => {
    const w = world({ fetchRoutes: { "https://emb.example.test": [hangUntilAborted] } });
    const { c, enable } = await optedIn(w);
    const running = await c.indexing.submitRefs(await refsOf(w, w.uids.inbox.slice(0, 2)), { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID), future: await originOf(c) });
    await waitFor(() => embedCalls(w) === 1); // its first batch is at the endpoint, which never answers
    const queued = await c.indexing.submitRefs(await refsOf(w, w.uids.inbox.slice(2, 4)), { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID), future: await originOf(c) });
    expect((await c.jobs.get(queued.id))?.status).toBe("queued"); // one job runs at a time

    await enable([folder("acct", "/Archive")]); // setup run again: A (Inbox) becomes B (Archive), future still on

    await waitFor(async () => (await c.jobs.get(running.id))?.status === "cancelled");
    expect((await c.jobs.get(queued.id))?.status).toBe("cancelled");
    for (const id of [running.id, queued.id]) {
      await c.jobs.resume(id);
      await settle(c);
      expect(await c.jobs.get(id)).toMatchObject({ status: "failed", failure: { kind: "future_consent_changed" } });
    }
    expect(embedCalls(w)).toBe(1); // only the request that was already at the endpoint before the change
  });

  it("the egress gate alone stops it: a batch under the old epoch whose job was neither cancelled nor refused at its start sends nothing", async () => {
    const w = world();
    const { c, enable } = await optedIn(w);
    const stale = await originOf(c);
    await enable([folder("acct", "/Archive")]);
    // The direct path (no job, no cancellation hook, no abort in flight) with a stale epoch and refs that are not in the new scope.
    const refs = await refsOf(w, w.uids.inbox.slice(0, 2));
    await expect(c.indexing.indexMessages(refs, { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID), future: stale })).rejects.toMatchObject({ failure: { kind: "future_consent_changed" } });
    // The current epoch with a ref outside the current folders: refused by the scope check.
    await expect(c.indexing.indexMessages(refs, { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID), future: await originOf(c) })).rejects.toMatchObject({ failure: { kind: "future_out_of_scope" } });
    expect(embedCalls(w)).toBe(0);
  });

  it("a different destination under the same epoch is refused too", async () => {
    const w = world();
    const { c } = await optedIn(w);
    const origin = await originOf(c);
    const refs = await refsOf(w, w.uids.inbox.slice(0, 2));
    await expect(c.indexing.indexMessages(refs, { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID), future: { ...origin, destination: "someone-else" } })).rejects.toMatchObject({ failure: { kind: "future_consent_changed" } });
    expect(embedCalls(w)).toBe(0);
  });
});

/** The mail API with every `messages.getFull` (the read of a message's text) held until `release()`. */
function holdingReads(w: World) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const entered = new Promise<void>((r) => (reached = r));
  const messages = new Proxy(w.mailbox.messages, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (key !== "getFull") return value;
      return async (...args: unknown[]) => {
        reached();
        await gate;
        return (value as (...a: unknown[]) => unknown)(...args);
      };
    },
  });
  const api = new Proxy(w.mailbox, { get: (target, key, receiver) => (key === "messages" ? messages : Reflect.get(target, key, receiver)) }) as unknown as ThunderbirdMailApi;
  return { api, entered, release };
}

describe("E2' (Codex P1): a new-mail job and a direct indexMessages are tracked, aborted on withdrawal and epoch-checked", () => {
  it.each([
    ["the opt-in is switched off", async (c: Awaited<ReturnType<typeof optedIn>>["c"]) => c.onboarding.disableFuture("embedding_changed", 5, (await c.onboarding.future()).epoch)],
    ["the wizard is completed again without it", (c: Awaited<ReturnType<typeof optedIn>>["c"]) => c.onboarding.complete({ at: 5 })],
    ["the folders are changed", (c: Awaited<ReturnType<typeof optedIn>>["c"]) => c.onboarding.complete({ at: 5, future: { enabled: true, folders: [folder("acct", "/Archive")], enabledAt: 5, destination: "x" } })],
  ])("withdrawn while the batch is reading (%s): zero embed calls", async (_name, withdraw) => {
    const w = world();
    const held = holdingReads(w);
    const { c } = await optedIn(w, { mailApi: held.api });
    const refs = await refsOf(w, w.uids.inbox.slice(0, 2));

    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs });
    await held.entered; // the new-mail job's batch is reading the first message
    await withdraw(c);
    held.release();
    await c.newMailDispatcher.drain();
    await settle(c);

    expect(embedCalls(w)).toBe(0);
    expect(await c.vectors.count()).toBe(0);
    // The delivery was a job from the start; withdrawing the consent cancelled it (it keeps its refs for the record) and it did not run again.
    expect((await c.jobStore.list()).map((j) => j.status)).toEqual(["cancelled"]);
  });

  it("the abort is a layer of its own: with the consent record untouched, aborting the tracked direct operation stops it before its embed", async () => {
    const w = world();
    const held = holdingReads(w);
    const { c } = await optedIn(w, { mailApi: held.api });
    const refs = await refsOf(w, w.uids.inbox.slice(0, 2));
    const running = c.indexing.indexMessages(refs, { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID), future: await originOf(c) });
    const result = running.then(() => "indexed", (e: { failure?: { kind: string } }) => e.failure?.kind);
    await held.entered;
    c.indexing.abortFutureOperations();
    held.release();
    expect(await result).toBe("future_consent_changed");
    expect(embedCalls(w)).toBe(0);
  });

  it("an operation that is not sourced from the opt-in is not touched by the abort", async () => {
    const w = world();
    const held = holdingReads(w);
    const { c } = await optedIn(w, { mailApi: held.api });
    const refs = await refsOf(w, w.uids.inbox.slice(0, 2));
    const running = c.indexing.indexMessages(refs, { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID) });
    await held.entered;
    c.indexing.abortFutureOperations();
    held.release();
    expect(await running).toMatchObject({ embedded: 2 });
  });

  it("the batch that is NOT withdrawn embeds normally (the control)", async () => {
    const w = world();
    const { c } = await optedIn(w);
    const refs = await refsOf(w, w.uids.inbox.slice(0, 2));
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs });
    await c.newMailDispatcher.drain();
    await settle(c);
    expect(embedCalls(w)).toBeGreaterThan(0);
    expect(await c.vectors.count()).toBe(2);
  });
});

describe("E2' (Codex P2): withdrawing an epoch cancels the jobs of THAT epoch and older, never a job of the new one", () => {
  it("cancelFutureJobs(e) cancels a job of epoch e and keeps a job of epoch e + 1", async () => {
    const w = world({ fetchRoutes: { "https://emb.example.test": [hangUntilAborted] } });
    const { c } = await optedIn(w);
    const current = await originOf(c);
    const old = await c.indexing.submitRefs(await refsOf(w, w.uids.inbox.slice(0, 1)), { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID), future: current });
    const newer = await c.indexing.submitRefs(await refsOf(w, w.uids.inbox.slice(1, 2)), { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID), future: current });
    // Make the second job a job of the NEXT epoch without moving the consent: it is the shape of a job submitted after the change was written.
    const record = (await c.jobStore.get(newer.id))!;
    await c.jobStore.update(newer.id, () => ({ ...record, params: { ...(record.params as object), epoch: current.epoch + 1 } as never }));

    expect(await c.indexing.cancelFutureJobs(current.epoch)).toBe(1);

    await waitFor(async () => (await c.jobs.get(old.id))?.status === "cancelled");
    expect((await c.jobs.get(newer.id))?.status).not.toBe("cancelled");
  });

  it("a new-epoch job submitted between the consent write and the cancellation survives the withdrawal of the old epoch", async () => {
    const w = world({ fetchRoutes: { "https://emb.example.test": [hangUntilAborted] } });
    let afterWrite: (() => Promise<void>) | undefined;
    const storage = {
      get: (k: string) => w.storage.get(k),
      set: (k: string, v: unknown) => w.storage.set(k, v),
      remove: (k: string) => w.storage.remove(k),
      keys: () => w.storage.keys(),
      // The write lands, and before `complete` goes on to cancel the old epoch's jobs a new-epoch job is submitted (the interval of the finding).
      setMany: async (items: Record<string, unknown>) => {
        await w.storage.setMany(items);
        await afterWrite?.();
      },
    };
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.mailPermissions.grantRead();
    w.origins.granted.add(EMB);
    const c = w.startBackground({ settingsStorage: storage });
    const destination = (await c.createOnboarding().review()).embedding.destination;
    const enable = (folders: Array<ReturnType<typeof folder>>) => c.onboarding.complete({ at: 1, future: { enabled: true, folders, enabledAt: 1, ...(destination === undefined ? {} : { destination }) } });
    await enable([folder("acct", "/Inbox")]);
    const oldJob = await c.indexing.submitRefs(await refsOf(w, w.uids.inbox.slice(0, 1)), { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID), future: await originOf(c) });
    let newJobId: string | undefined;
    afterWrite = async () => {
      afterWrite = undefined;
      newJobId = (await c.indexing.submitRefs(await refsOf(w, w.uids.archive.slice(0, 1)), { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID), future: await originOf(c) })).id;
    };

    await enable([folder("acct", "/Archive")]); // a new epoch: the Inbox job's epoch is withdrawn

    // The old epoch's job is stopped: cancelled by the withdrawal, or (when its batch met the new consent record first) failed `future_consent_changed`.
    await waitFor(async () => ["cancelled", "failed"].includes((await c.jobs.get(oldJob.id))?.status ?? ""));
    expect(newJobId).toBeDefined();
    expect((await c.jobs.get(newJobId!))?.status).not.toBe("cancelled");
  });
});

describe("E2' folder semantics (Opus): a message is embedded where it is when it is embedded", () => {
  it("a message that moved out of the chosen folder after its ref was issued is skipped, not embedded; one that stayed is embedded", async () => {
    const w = world();
    const { c } = await optedIn(w);
    const refs = await refsOf(w, w.uids.inbox.slice(0, 2)); // refs carry their counted copies, so the move below is a resolvable move
    w.mailbox.moveUid(w.uids.inbox[0]!, "acct", "/Archive"); // the Archive is not chosen

    const outcome = await c.indexing.indexMessages(refs, { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID), future: await originOf(c) });

    expect(outcome).toMatchObject({ embedded: 1, skipped: 1 });
    expect(await c.vectors.count()).toBe(1);
    const [stored] = await c.vectors.list();
    expect((stored!.metadata.ref as { folderPath: string }).folderPath).toBe("/Inbox");
  });
});
