// A send that is repeated (a rate-limit retry, a resume, a redelivery) is a NEW send: it re-establishes the authority the first one had (the mail permission,
// the consent epoch and destination, the folders a message may be sent from) instead of repeating the old body. And a job is the same job for as long as it
// lives: its identity holds nothing the job itself learns (the dimensions a probe answers with), and what it learns it is bound to.
import { describe, expect, it } from "vitest";
import { INDEX_WORKFLOW_ID } from "../../src/application";
import { fakeVector, rig } from "./index-rig";
import { confirmFlow, folder, refsOf, settle, world, type World } from "./onboarding-rig";

const EMB = "https://emb.example.test/*";
const EMB_ORIGIN = "https://emb.example.test";
type Route = (r: { body: any }) => Response;
const ok: Route = (r) => new Response(JSON.stringify({ object: "list", data: (r.body.input as string[]).map((t, i) => ({ object: "embedding", index: i, embedding: fakeVector(t) })) }), { status: 200, headers: { "content-type": "application/json" } });
const rateLimited = () => new Response("{}", { status: 429, headers: { "retry-after": "1" } });
const embeds = (w: World) => w.fetchDouble.requests.filter((r) => new URL(r.url).pathname.endsWith("/embeddings"));
const inputsOf = (w: World): string[][] => embeds(w).map((r) => r.body.input as string[]);
const route = (handler: Route) => ({ fetchRoutes: { [EMB_ORIGIN]: handler as never } });

function ready(w: World) {
  w.configure(w.defaultGenerative, w.defaultEmbedding);
  w.mailPermissions.grantRead();
  w.origins.granted.add(EMB);
}

describe("a rate-limit retry is a new gated send of the messages that may still be sent", () => {
  it("a 429, and the message leaves the chosen folder during the wait: the retry carries the others only", async () => {
    let calls = 0;
    const w = world({ inbox: 4, archive: 0, ...route((r) => (++calls === 1 ? rateLimited() : ok(r))) });
    ready(w);
    const moved = w.uids.inbox[3]!;
    const c = w.startBackground({ sleep: async () => w.mailbox.moveUid(moved, "acct", "/Archive") });
    const started = await c.indexing.start({ scope: { folders: [folder("acct", "/Inbox")] } }, c.guarded.interactive());
    expect(started.status).toBe("started");
    await settle(c);

    const sent = inputsOf(w);
    expect(sent).toHaveLength(2); // the first send and ONE retry
    expect(sent[0]).toHaveLength(4);
    expect(sent[1]).toHaveLength(3);
    expect(sent[1]!.some((text) => text.includes("inbox 4"))).toBe(false); // the message that is no longer in the folder is not in the retry
    expect(sent[0]!.some((text) => text.includes("inbox 4"))).toBe(true);
    expect(await c.vectors.count()).toBe(3);
    expect((await c.jobStore.list())[0]).toMatchObject({ status: "done", counts: { skipped: 1 } });
  });

  it("a 429, and the opt-in is withdrawn during the wait: there is no retry send", async () => {
    let calls = 0;
    const w = world({ ...route((r) => (++calls === 1 ? rateLimited() : ok(r))) });
    ready(w);
    let withdraw: () => Promise<unknown> = async () => undefined;
    const c = w.startBackground({ sleep: () => withdraw() as Promise<void> });
    const destination = (await c.createOnboarding().review()).embedding.destination;
    await c.onboarding.complete({ at: 1, future: { enabled: true, folders: [folder("acct", "/Inbox")], enabledAt: 1, ...(destination === undefined ? {} : { destination }) } });
    const future = await c.onboarding.future();
    withdraw = async () => c.onboarding.disableFuture("embedding_changed", 5, future.epoch);
    const refs = await refsOf(w, w.uids.inbox.slice(0, 2));

    await expect(c.indexing.indexMessages(refs, { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID), future: { epoch: future.epoch, ...(future.destination === undefined ? {} : { destination: future.destination }) } })).rejects.toMatchObject({ failure: { kind: expect.stringMatching(/^future_/) } });
    expect(embeds(w)).toHaveLength(1); // the request that was rate limited; nothing after the withdrawal
  });

  it("the mail permission is withdrawn during the wait: there is no retry send", async () => {
    let calls = 0;
    const w = world({ ...route((r) => (++calls === 1 ? rateLimited() : ok(r))) });
    ready(w);
    const c = w.startBackground({ sleep: async () => w.mailPermissions.granted.clear() });
    await c.indexing.start({ scope: { folders: [folder("acct", "/Inbox")] } }, c.guarded.interactive());
    await settle(c);
    expect(embeds(w)).toHaveLength(1);
    expect((await c.jobStore.list())[0]).toMatchObject({ status: "failed", failure: { kind: "permission_denied" } });
  });

  it("retries are bounded by the endpoint's maxRetries: a send that is always rate limited is made 1 + maxRetries times, then the job fails", async () => {
    const w = world({ ...route(() => rateLimited()) });
    w.configure(w.defaultGenerative, { ...w.defaultEmbedding, maxRetries: 1 });
    w.mailPermissions.grantRead();
    w.origins.granted.add(EMB);
    const c = w.startBackground();
    await c.indexing.start({ scope: { folders: [folder("acct", "/Inbox")] } }, c.guarded.interactive());
    await settle(c);
    expect(embeds(w)).toHaveLength(2);
    expect((await c.jobStore.list())[0]).toMatchObject({ status: "failed" });
  });
});

describe("a job is bound to the dimensions it learns", () => {
  it("the configuration changes its dimensions after batch 1: batch 2 sends nothing and the job ends space_changed", async () => {
    let calls = 0;
    let w!: World;
    const { dimensions: _dimensions, ...unstated } = { provider: "openai-compatible" as const, baseUrl: "https://emb.example.test/v1", model: "emb-1", apiKey: "k", dimensions: 4 };
    void _dimensions;
    w = world({
      ...route((r) => {
        const response = ok(r);
        // call 1 is the dimension probe, call 2 is batch 1: right after it the user states other dimensions
        if (++calls === 2) w.configure(undefined, { ...unstated, dimensions: 8 });
        return response;
      }),
    });
    w.configure(w.defaultGenerative, unstated);
    w.mailPermissions.grantRead();
    w.origins.granted.add(EMB);
    const c = w.startBackground({ indexBatchSize: 2 });
    const page = w.startPage();
    const flow = page.createOnboarding();
    await flow.loadMail();
    flow.selectFolders([folder("acct", "/Inbox")]);
    flow.setInitial({ kind: "all" });
    flow.setFuture(false);
    expect((await confirmFlow(flow, page.guarded.interactive())).status).toBe("completed");
    await settle(c);

    expect(embeds(w)).toHaveLength(2); // the probe and batch 1: batch 2 sent nothing
    const [job] = await c.jobStore.list();
    expect(job).toMatchObject({ status: "failed", failure: { kind: "space_changed" }, params: { space: { dimensions: 4 } } });
  });
});

describe("a job keeps its identity while it learns", () => {
  /** An embedding endpoint whose dimensions the configuration does not state, a wizard that chooses indexing existing mail. */
  async function wizardWithoutDimensions(options: { future?: boolean; initial?: "all" | "none" } = {}) {
    const w = world({ ...route(ok) });
    const { dimensions: _dimensions, ...unstated } = w.defaultEmbedding;
    void _dimensions;
    w.configure(w.defaultGenerative, unstated);
    w.mailPermissions.grantRead();
    w.origins.granted.add(EMB);
    const c = w.startBackground();
    const confirm = async () => {
      const page = w.startPage();
      const flow = page.createOnboarding();
      await flow.loadMail();
      flow.selectFolders([folder("acct", "/Inbox")]);
      flow.setInitial({ kind: options.initial ?? "all" });
      flow.setFuture(options.future === true);
      return confirmFlow(flow, page.guarded.interactive());
    };
    return { w, c, confirm };
  }

  it("confirming the same onboarding scope again after the dimensions were learned is the same job, not a second one", async () => {
    const { c, confirm } = await wizardWithoutDimensions();
    expect((await confirm()).status).toBe("completed");
    await settle(c);
    const [first] = await c.jobStore.list();
    expect(first).toMatchObject({ status: "done", params: { space: { dimensions: 4 } } });

    expect((await confirm()).status).toBe("completed");
    await settle(c);
    const jobs = await c.jobStore.list();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.id).toBe(first!.id);
  });

  it("the same new-mail event delivered again after the probe finds the original job", async () => {
    // No initial indexing: nothing has probed the endpoint when the first delivery arrives, so its job is stored with dimensions unknown.
    const { w, c, confirm } = await wizardWithoutDimensions({ future: true, initial: "none" });
    expect((await confirm()).status).toBe("completed");
    await settle(c);
    expect(embeds(w)).toHaveLength(0);
    const [ref] = await refsOf(w, w.uids.inbox.slice(0, 1));
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: [ref!] });
    await c.newMailDispatcher.drain();
    await settle(c);
    const before = (await c.jobStore.list()).filter((j) => (j.params as { source?: string }).source === "future");
    expect(before).toHaveLength(1);

    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: [ref!] }); // redelivery: the endpoint's dimensions are cached by now
    await c.newMailDispatcher.drain();
    await settle(c);
    const after = (await c.jobStore.list()).filter((j) => (j.params as { source?: string }).source === "future");
    expect(after.map((j) => j.id)).toEqual(before.map((j) => j.id));
  });
});

describe("an unchanged message keeps the evidence of its stored vector current", () => {
  it("the copy count goes 1 to 2: the vector is reused with no provider call, its ref is refreshed, and a scan after the original is deleted says ambiguous, not moved", async () => {
    const r = rig();
    const [uid] = r.addMessages(1);
    await r.indexing.start({ scope: { folders: [{ accountId: "acct", path: "/Inbox" }] } }, r.interactive());
    await r.jobs.idle();
    await r.flush();
    expect((await r.vectors.list())[0]!.metadata.ref).toMatchObject({ copies: 1 });
    const calls = r.embedder.calls.length;

    r.mailbox.copy(uid!, "acct", "/Archive"); // a second copy of the same message appears
    const [ref] = await r.refsOf().then((all) => all.filter((x) => x.folderPath === "/Inbox"));
    const outcome = await r.indexing.indexMessages([ref!], { actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID) });
    expect(outcome).toMatchObject({ embedded: 0, reused: 1 });
    expect(r.embedder.calls.length).toBe(calls); // reused: no provider call
    expect((await r.vectors.list())[0]!.metadata.ref).toMatchObject({ copies: 2 });

    r.mailbox.delete(uid!); // the original goes: one candidate is left, but two copies were there when it was indexed
    const report = await r.indexing.scan({ actions: r.interactive() });
    expect(report).toMatchObject({ ambiguous: 1, moved: 0 });
    expect(await r.vectors.count()).toBe(1);
  });
});
