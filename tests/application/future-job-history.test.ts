// The history of finished new-mail jobs is bounded: a delivery makes a job, and the store keeps the newest 25 finished ones and every one that
// finished less than a day ago. Jobs of other kinds of work (the wizard's initial job), unfinished ones and the vectors are never touched.
import { describe, expect, it } from "vitest";
import { INDEX_WORKFLOW_ID, NEW_MAIL_DONE_KEPT } from "../../src/application";
import { emptyCounts, type JobRecord } from "../../src/domain";
import { folder, refsOf, settle, world } from "./onboarding-rig";

const EMB = "https://emb.example.test/*";
const DAY = 86_400_000;

const done = (id: string, updatedAt: number, params: object): JobRecord => ({ id, kind: "index", status: "done", checkpoint: null, params: params as never, counts: emptyCounts(), createdAt: updatedAt, updatedAt });

describe("finished new-mail jobs are pruned when a delivery makes a new one", () => {
  it("keeps the newest 25 and those under a day old; the wizard's finished job and the vectors stay", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.mailPermissions.grantRead();
    w.origins.granted.add(EMB);
    const c = w.startBackground();
    const destination = (await c.createOnboarding().review()).embedding.destination;
    await c.onboarding.complete({ at: 1, future: { enabled: true, folders: [folder("acct", "/Inbox")], enabledAt: 1, ...(destination === undefined ? {} : { destination }) } });
    const future = await c.onboarding.future();
    w.clock.time += 5 * DAY;
    const now = w.clock.now();
    const space = { providerId: "p", modelId: "m", dimensions: 4 };
    const futureParams = { scope: { refs: [] }, space, source: "future", epoch: 1 };
    // 30 finished a few seconds ago (newer than the newest 25, and under a day old), 40 finished four days ago, and the wizard's own finished job.
    for (let i = 0; i < 30; i++) await c.jobStore.put(done(`index:young-${i}`, now - 10_000 + i, futureParams));
    for (let i = 0; i < 40; i++) await c.jobStore.put(done(`index:old-${i}`, now - 4 * DAY + i, futureParams));
    await c.jobStore.put(done("index:wizard", now - 4 * DAY - 5, { scope: { folders: [] }, space }));

    const refs = await refsOf(w, w.uids.inbox.slice(0, 2));
    await c.indexing.submitRefs(refs, { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID), future: { epoch: future.epoch, ...(future.destination === undefined ? {} : { destination: future.destination }) } });
    await settle(c);

    const left = (await c.jobStore.list("done")).map((j) => j.id);
    // Under a day old: all kept, though only 25 are the newest. Older and beyond the newest 25: deleted. Not a new-mail job: untouched.
    expect(left.filter((id) => id.startsWith("index:young-"))).toHaveLength(30);
    expect(left.filter((id) => id.startsWith("index:old-"))).toEqual([]);
    expect(left).toContain("index:wizard");
    expect(NEW_MAIL_DONE_KEPT).toBe(25);
  });

  it("with only old ones, the newest 25 of them stay", async () => {
    const w = world();
    w.configure(w.defaultGenerative, w.defaultEmbedding);
    w.mailPermissions.grantRead();
    w.origins.granted.add(EMB);
    const c = w.startBackground();
    const destination = (await c.createOnboarding().review()).embedding.destination;
    await c.onboarding.complete({ at: 1, future: { enabled: true, folders: [folder("acct", "/Inbox")], enabledAt: 1, ...(destination === undefined ? {} : { destination }) } });
    const future = await c.onboarding.future();
    w.clock.time += 5 * DAY;
    const now = w.clock.now();
    const futureParams = { scope: { refs: [] }, space: { providerId: "p", modelId: "m", dimensions: 4 }, source: "future", epoch: 1 };
    for (let i = 0; i < 40; i++) await c.jobStore.put(done(`index:old-${String(i).padStart(2, "0")}`, now - 4 * DAY + i, futureParams));
    const refs = await refsOf(w, w.uids.inbox.slice(0, 2));
    await c.indexing.submitRefs(refs, { actions: c.guarded.forWorkflow(INDEX_WORKFLOW_ID), future: { epoch: future.epoch, ...(future.destination === undefined ? {} : { destination: future.destination }) } });
    const left = (await c.jobStore.list("done")).map((j) => j.id).filter((id) => id.startsWith("index:old-"));
    expect(left.length).toBeGreaterThanOrEqual(NEW_MAIL_DONE_KEPT - 1);
    expect(left.length).toBeLessThanOrEqual(NEW_MAIL_DONE_KEPT);
    expect(left).toContain("index:old-39");
    expect(left).not.toContain("index:old-00");
    await settle(c);
  });
});
