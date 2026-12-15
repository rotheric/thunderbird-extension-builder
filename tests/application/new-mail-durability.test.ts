// New mail is indexed in bounded batches, and what cannot be finished in this event is made durable as an index job over exactly
// those refs: the job is submitted under index-job authority, resumes after a failure, and is subject to E1 (permissions), E2
// (the reviewed destination) and E4 (the clear latch) like any other.
import { describe, expect, it } from "vitest";
import { INDEX_BATCH_SIZE } from "../../src/application";
import { folder, refsOf, settle, world, confirmFlow, type World } from "./onboarding-rig";
import { fakeVector } from "./index-rig";

const EMB = "https://emb.example.test/*";
const embedCalls = (w: World): number => w.fetchDouble.requests.filter((r) => new URL(r.url).pathname.endsWith("/embeddings")).length;
const ok = (r: { body: any }) => new Response(JSON.stringify({ object: "list", data: (r.body.input as string[]).map((t, i) => ({ object: "embedding", index: i, embedding: fakeVector(t) })) }), { status: 200, headers: { "content-type": "application/json" } });

/** An embedding endpoint that answers 200 until `failFrom` calls were made, then `status`, until `heal()`. */
function flaky(status: number) {
  const state = { calls: 0, failFrom: Infinity };
  const route = (r: { body: any }) => (++state.calls >= state.failFrom ? new Response("{}", { status }) : ok(r));
  return { state, route, heal: () => (state.failFrom = Infinity) };
}

async function optedIn(inbox: number, route: (r: { body: any }) => Response, options: { batchSize?: number } = {}) {
  const w = world({ inbox, fetchRoutes: { "https://emb.example.test": route } });
  w.configure(w.defaultGenerative, w.defaultEmbedding);
  w.mailPermissions.grantRead();
  w.origins.granted.add(EMB);
  const c = w.startBackground(options.batchSize ? { indexBatchSize: options.batchSize } : {});
  const flow = c.createOnboarding();
  await flow.loadMail();
  flow.selectFolders([folder("acct", "/Inbox")]);
  flow.setInitial({ kind: "none" });
  flow.setFuture(true);
  expect((await confirmFlow(flow, c.guarded.interactive())).status).toBe("completed");
  return { w, c };
}

const hangUntilAborted = (signal: AbortSignal | undefined) => new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
const waitFor = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 300 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(check()).toBe(true);
};

describe("new mail: batches and durability", () => {
  it("a small delivery is durable before anything is embedded: it is a job when the first request leaves, the page is suspended mid-embed, and after the restart the message is indexed", async () => {
    let calls = 0;
    const route = ((r: { body: any }, signal: AbortSignal | undefined) => (++calls === 1 ? hangUntilAborted(signal) : ok(r))) as unknown as (r: { body: any }) => Response;
    const { w, c } = await optedIn(6, route);
    const [ref] = await refsOf(w, w.uids.inbox.slice(0, 1));
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: [ref!] });
    await c.newMailDispatcher.drain();
    await waitFor(() => embedCalls(w) === 1); // the request is in flight
    const [job] = await c.jobStore.list();
    expect(job).toMatchObject({ kind: "index", status: "running", params: { source: "future" } }); // stored before the request left

    await c.jobs.dispose(); // the event page is suspended: the in-flight request is dropped with it
    expect(await c.vectors.count()).toBe(0);

    const restarted = w.startBackground();
    await restarted.jobs.resumeAll();
    await settle(restarted);
    expect(await restarted.vectors.count()).toBe(1);
    expect((await restarted.jobStore.list())[0]).toMatchObject({ status: "done" });
    expect(embedCalls(w)).toBe(2);
  });

  it("an event of a single message is a job, not a direct call: nothing is embedded outside a stored job", async () => {
    const { w, c } = await optedIn(6, ok);
    const [ref] = await refsOf(w, w.uids.inbox.slice(0, 1));
    const outcome = await c.newMailIndexer.handle({ folder: folder("acct", "/Inbox"), refs: [ref!] });
    expect(outcome).toMatchObject({ status: "queued", job: { kind: "index" } });
    await settle(c);
    expect(await c.jobStore.list()).toHaveLength(1);
  });

  it("an event of 100 messages is embedded in ceil(100 / batch size) calls, as one index job over exactly those refs", async () => {
    const { w, c } = await optedIn(100, ok);
    const refs = await refsOf(w, w.uids.inbox);
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs });
    await c.newMailDispatcher.drain();
    await settle(c);
    expect(INDEX_BATCH_SIZE).toBe(16);
    expect(embedCalls(w)).toBe(Math.ceil(100 / INDEX_BATCH_SIZE));
    const jobs = await c.jobStore.list();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ kind: "index", status: "done" });
    const sent = w.fetchDouble.requests.flatMap((r) => (r.body as { input: string[] }).input);
    expect(sent).toHaveLength(100);
    expect(new Set(sent).size).toBe(100);
  });

  it("a failure half-way leaves a failed job that resumes and finishes the rest, without embedding the done batches again", async () => {
    const flake = flaky(500);
    const { w, c } = await optedIn(40, flake.route);
    flake.state.calls = 0;
    flake.state.failFrom = 2; // the first batch succeeds, the rest fail
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: await refsOf(w, w.uids.inbox.slice(0, 40)) });
    await c.newMailDispatcher.drain();
    await settle(c);
    const [failed] = await c.jobStore.list();
    expect(failed).toMatchObject({ kind: "index", status: "failed" });
    expect(failed!.counts.processed).toBeGreaterThan(0);
    expect(failed!.counts.processed).toBeLessThan(40);
    const callsAtFailure = embedCalls(w);

    flake.heal();
    await c.jobs.resume(failed!.id);
    await settle(c);
    expect((await c.jobs.get(failed!.id))).toMatchObject({ status: "done" });
    const inputs = w.fetchDouble.requests.slice(callsAtFailure).flatMap((r) => (r.body as { input: string[] }).input);
    expect(inputs.length).toBe(40 - failed!.counts.processed);
  });

  it("a small event that fails with a retryable error is queued as a job instead of being dropped", async () => {
    const flake = flaky(503);
    const { w, c } = await optedIn(6, flake.route);
    flake.state.calls = 0;
    flake.state.failFrom = 1;
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: await refsOf(w, w.uids.inbox.slice(0, 3)) });
    await c.newMailDispatcher.drain();
    await settle(c);
    const jobs = await c.jobStore.list();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ kind: "index" });
    flake.heal();
    if (jobs[0]!.status !== "done") await c.jobs.resume(jobs[0]!.id);
    await settle(c);
    expect((await c.jobs.get(jobs[0]!.id))).toMatchObject({ status: "done" });
  });

  it("a queued job still obeys the permissions: with the endpoint's permission gone it fails permission_denied and sends nothing", async () => {
    const flake = flaky(503);
    const { w, c } = await optedIn(6, flake.route);
    flake.state.calls = 0;
    flake.state.failFrom = 1;
    w.newMail.emit({ folder: folder("acct", "/Inbox"), refs: await refsOf(w, w.uids.inbox.slice(0, 3)) });
    await c.newMailDispatcher.drain();
    await settle(c);
    const [job] = await c.jobStore.list();
    const sent = w.fetchDouble.requests.length;
    w.origins.granted.delete(EMB);
    if (job!.status !== "failed") await c.jobs.pause(job!.id);
    await c.jobs.resume(job!.id);
    await settle(c);
    expect(await c.jobs.get(job!.id)).toMatchObject({ status: "failed", failure: { kind: "permission_denied" } });
    expect(w.fetchDouble.requests.length).toBe(sent);
  });
});
