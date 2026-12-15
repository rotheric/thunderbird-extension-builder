import { describe, expect, it } from "vitest";
import { MailUnresolvedError } from "../../src/domain";
import { rig } from "./index-rig";

describe("AC-CONS-6 indexing recovery", () => {
  it("counts each skip once across restarts, including a skip during backfill", async () => {
    const r = rig({ batchSize: 1 });
    r.addMessages(3);
    const read = r.mail.read.bind(r.mail);
    r.mail.read = async (ref, options) => {
      if (ref.messageId === "m3@example.test") throw new Error("unreadable");
      if (ref.messageId === "m5@example.test") throw new MailUnresolvedError("ambiguous");
      return read(ref, options);
    };
    // Stop before sending message 2 on both runs. The second run can send arrival 4 first.
    r.embedder.gate = async () => { throw new Error("offline"); };
    const request = { scope: r.scope() };
    const first = await r.indexing.start(request, r.interactive());
    if (first.status !== "started") throw new Error("not started");
    const id = first.job.id;
    await r.jobs.idle();
    expect(await r.jobs.get(id)).toMatchObject({ status: "failed", counts: { processed: 1, skipped: 1, total: 3 } });

    // Both arrivals sort before the checkpoint. A new runner has only the persisted state.
    await r.jobs.dispose();
    r.addMessages(2, "/Inbox", 4);
    r.mailbox.restart();
    const second = r.build();
    r.embedder.gate = async (call) => {
      if (call === 2) throw new Error("offline again");
    };
    await second.indexing.start(request, r.interactive());
    await second.jobs.idle();
    expect.soft(await second.jobs.get(id)).toMatchObject({ status: "failed", counts: { processed: 3, embedded: 1, skipped: 2, total: 5 } });

    await second.jobs.dispose();
    r.mailbox.restart();
    const third = r.build();
    r.embedder.gate = undefined;
    await third.indexing.start(request, r.interactive());
    await third.jobs.idle();
    expect(await third.jobs.get(id)).toMatchObject({ status: "done", counts: { processed: 5, embedded: 3, skipped: 2, reused: 0, total: 5 } });
    expect(r.embedder.inputs.map((text) => text.split("\n")[0])).toEqual(["Subject 4", "Subject 2", "Subject 1"]);
    expect(await r.vectors.count()).toBe(3);
  });

  it.each([2, undefined])("counts explicit references once per message key before applying limit %s", async (limit) => {
    const r = rig();
    r.addMessages(3);
    const refs = await r.refsOf();
    const newest = refs.find((ref) => ref.messageId === "m3@example.test")!;
    const duplicate = { ...newest, lastNumericId: newest.lastNumericId + 1000 };
    const scope = { refs: [newest, duplicate, ...refs] };
    const start = await r.indexing.start({ scope, limit }, r.interactive());
    if (start.status !== "started") throw new Error("not started");
    await r.jobs.idle();
    const expected = ["Subject 3", "Subject 2", "Subject 1"].slice(0, limit);
    expect(r.embedder.inputs.map((text) => text.split("\n")[0])).toEqual(expected);
    expect(await r.vectors.count()).toBe(expected.length);
    expect(await r.jobs.get(start.job.id)).toMatchObject({
      status: "done",
      counts: { processed: expected.length, total: expected.length, embedded: expected.length, skipped: 0, reused: 0 },
    });
  });

  it("keeps the event page alive while a runner batch awaits a slow embedding response", async () => {
    let active = 0;
    const r = rig({
      keepAlive: async (work) => {
        active++;
        try {
          return await work();
        } finally {
          active--;
        }
      },
    });
    r.addMessages(1);
    let during = 0;
    r.embedder.hold = async () => {
      await r.flush();
      during = active;
    };
    await r.indexing.start({ scope: r.scope() }, r.interactive());
    await r.jobs.idle();
    expect(during).toBeGreaterThan(0);
    expect(active).toBe(0);
    expect(await r.vectors.count()).toBe(1);
  });
});

it("applies the limit after old and current refs resolve to one message", async () => {
  const r = rig();
  const [, newest] = r.addMessages(2);
  const old = (await r.mail.search({}))[0]!.ref;
  r.mailbox.moveUid(newest!, "acct", "/Archive");
  const refs = [old, ...await r.refsOf()];
  const started = await r.indexing.start({ scope: { refs }, limit: 2 }, r.interactive());
  expect(started.status).toBe("started");
  await r.jobs.idle();
  expect(r.embedder.inputs.map((text) => text.split("\n")[0])).toEqual(["Subject 2", "Subject 1"]);
});

it("requires exactly one observed copy before following a move", async () => {
  const r = rig();
  const [uid] = r.addMessages(1);
  const [ref] = await r.refsOf();
  r.mailbox.moveUid(uid!, "acct", "/Archive");
  for (const copies of [-1, 0, 0.5, 2]) {
    expect((await r.resolver.resolve({ ...ref!, copies })).status).toBe("ambiguous");
  }
  expect((await r.resolver.resolve({ ...ref!, copies: 1 })).status).toBe("resolved");
});

it.each([false, true])("retains differing copy evidence until resolution (reversed %s)", async (reverse) => {
  const r = rig();
  r.addMessages(2);
  const [newest, older] = await r.refsOf();
  const pair = [{ ...newest!, copies: 1 }, { ...newest!, copies: 0 }];
  const refs = [...(reverse ? pair.reverse() : pair), older!];
  await r.indexing.start({ scope: { refs }, limit: 1 }, r.interactive());
  await r.jobs.idle();
  expect(r.embedder.inputs.map((text) => text.split("\n")[0])).toEqual(["Subject 2"]);
});
