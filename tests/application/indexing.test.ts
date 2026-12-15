import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { INDEX_JOB_KIND, INDEX_WORKFLOW_ID, embeddingInput, vectorId } from "../../src/application";
import { sameSpace, type MailRef } from "../../src/domain";
import { createInMemoryJobStore } from "../doubles/job-store";
import { BODY_SENTINEL, fakeVector, rig } from "./index-rig";

const waitDone = async (r: ReturnType<typeof rig>, jobs = r.jobs) => {
  await jobs.idle();
  await r.flush();
};

describe("AC-EMB-1: the embedding input", () => {
  it("is exactly subject + blank line + plain-text body, the body coming from the HTML text of an HTML-only message", async () => {
    const r = rig();
    r.mailbox.add("acct", "/Inbox", r.message(1, { subject: "Hello", text: "Plain body." }));
    r.mailbox.add("acct", "/Inbox", r.message(2, { subject: "Report", text: undefined, html: "<p>Quarterly &amp; yearly</p><script>x()</script>" }));
    const start = await r.indexing.start({ scope: r.scope() }, r.interactive());
    expect(start.status).toBe("started");
    await waitDone(r);
    expect(r.embedder.inputs.sort()).toEqual(["Hello\n\nPlain body.", "Report\n\nQuarterly & yearly"].sort());
  });

  it("is cut to the provider's maxInputChars and the record says so (truncated: true), and only then", async () => {
    const r = rig();
    r.embedder.maxInputChars = 30;
    r.mailbox.add("acct", "/Inbox", r.message(1, { subject: "Short", text: "tiny" }));
    r.mailbox.add("acct", "/Inbox", r.message(2, { subject: "Long one", text: "x".repeat(500) }));
    await r.indexing.start({ scope: r.scope() }, r.interactive());
    await waitDone(r);
    expect(r.embedder.inputs.every((t) => t.length <= 30)).toBe(true);
    const all = await r.vectors.list();
    const byTruncated = Object.fromEntries(all.map((v) => [v.metadata.truncated as boolean, 1]));
    expect(all.filter((v) => v.metadata.truncated === true)).toHaveLength(1);
    expect(all.filter((v) => v.metadata.truncated === false)).toHaveLength(1);
    expect(byTruncated).toEqual({ true: 1, false: 1 });
  });

  it("property: the input is the head of subject + blank line + body, within the limit, never ending on half a surrogate pair", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary" }), fc.string({ unit: "binary" }), fc.integer({ min: 1, max: 60 }), (subject, text, max) => {
        const { input, truncated } = embeddingInput(subject, text, max);
        const full = `${subject}\n\n${text}`;
        expect(input.length).toBeLessThanOrEqual(max);
        expect(full.startsWith(input)).toBe(true);
        expect(truncated).toBe(full.length > max);
        if (!truncated) expect(input).toBe(full);
        const last = input.charCodeAt(input.length - 1);
        if (truncated) expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
      }),
    );
  });
});

describe("AC-EMB-4: re-indexing", () => {
  it("an unchanged message (same content hash, same space) makes zero provider calls; a changed one is re-embedded", async () => {
    const r = rig();
    r.addMessages(3);
    const params = { scope: r.scope() };
    await r.indexing.start(params, r.interactive());
    await waitDone(r);
    expect(r.embedder.calls).toHaveLength(1);
    const before = r.embedder.inputs.length;
    expect(before).toBe(3);

    // Re-index the same messages: the job is done, so rebuild it from scratch; nothing changed, so nothing is sent.
    const [job] = await r.jobs.list();
    await r.jobs.rebuild(job!.id);
    await waitDone(r);
    expect(r.embedder.inputs.length).toBe(before);
    expect((await r.jobs.get(job!.id))!.counts).toMatchObject({ processed: 3, embedded: 0, reused: 3 });

    // A message whose text changed (same Message-ID, date, sender, subject and size, so the same vector id) is embedded again, alone.
    const [uid] = r.mailbox.uids();
    const old = r.mailbox.folderOf(uid!)!;
    r.mailbox.delete(uid!);
    r.mailbox.add(old.accountId, old.path, r.message(1, { text: "Rewritten body." }));
    await r.jobs.rebuild(job!.id);
    await waitDone(r);
    expect(r.embedder.inputs.slice(before)).toEqual(["Subject 1\n\nRewritten body."]);
  });

  it("a vector in another space does not count as unchanged: a new provider space re-embeds", async () => {
    const r = rig();
    r.addMessages(2);
    await r.indexing.start({ scope: r.scope() }, r.interactive());
    await waitDone(r);
    r.embedder.space = { ...r.embedder.space, modelId: "fake-2" };
    await r.indexing.start({ scope: r.scope() }, r.interactive());
    await waitDone(r);
    expect(r.embedder.inputs).toHaveLength(4);
    expect(await r.vectors.count(r.embedder.space)).toBe(2);
    expect(await r.vectors.count()).toBe(4); // ids name their space: the new space's vectors sit beside the old ones and replace none of them
  });

  it("property: indexing the same mailbox twice embeds each distinct input once (idempotent re-index)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 1, maxLength: 9 }), fc.integer({ min: 1, max: 4 }), async (texts, batchSize) => {
        const r = rig({ batchSize });
        // Messages with the same text number (content) are copies of equal content; each has its own id.
        texts.forEach((t, i) => r.mailbox.add("acct", "/Inbox", r.message(i + 1, { subject: `S${t}`, text: `T${t}` })));
        await r.indexing.start({ scope: r.scope() }, r.interactive());
        await waitDone(r);
        const unique = new Set(texts).size;
        expect(r.embedder.inputs).toHaveLength(unique);
        expect(new Set(r.embedder.inputs).size).toBe(unique);
        const [job] = await r.jobs.list();
        await r.jobs.rebuild(job!.id);
        await waitDone(r);
        expect(r.embedder.inputs).toHaveLength(unique);
        expect(await r.vectors.count()).toBe(texts.length);
      }),
      { numRuns: 25 },
    );
  });
});

describe("AC-EMB-5: the scan", () => {
  const indexed = async () => {
    const r = rig();
    const uids = r.addMessages(3);
    await r.indexing.start({ scope: r.scope(["/Inbox", "/Archive"]) }, r.interactive());
    await waitDone(r);
    return { r, uids };
  };

  it("deletes the vectors of messages that are gone and re-keys the ones that moved (the copy evidence was recorded by a real index job)", async () => {
    const { r, uids } = await indexed();
    expect(await r.vectors.count()).toBe(3);
    expect((await r.vectors.list()).every((v) => (v.metadata.ref as unknown as MailRef).copies === 1)).toBe(true);
    r.mailbox.delete(uids[0]!);
    r.mailbox.moveUid(uids[1]!, "acct", "/Archive");
    const report = await r.indexing.scan({ actions: r.interactive() });
    expect(report).toEqual({ checked: 3, deleted: 1, moved: 1, ambiguous: 0, unresolved: 0 });
    const left = await r.vectors.list();
    expect(left).toHaveLength(2);
    const moved = left.find((v) => (v.metadata.ref as unknown as MailRef).folderPath === "/Archive")!;
    expect(moved.id).toBe(vectorId(moved.space, moved.metadata.ref as unknown as MailRef));
    expect(await r.indexing.scan({ actions: r.interactive() })).toEqual({ checked: 2, deleted: 0, moved: 0, ambiguous: 0, unresolved: 0 });
  });

  it("a message WITHOUT a Message-ID that is moved resolves ambiguous: the scan keeps its vector and lists no folder outside the message's own (spec Amendments, 2026-12-15)", async () => {
    const r = rig();
    const uid = r.mailbox.add("acct", "/Inbox", { headerMessageId: "", date: Date.UTC(2026, 10, 2), author: "a@x.test", subject: "no id", size: 12, text: "body without an id" });
    await r.indexing.start({ scope: r.scope(["/Inbox"]) }, r.interactive());
    await waitDone(r);
    expect(await r.vectors.count()).toBe(1);
    const [before] = await r.vectors.list();
    expect((before!.metadata.ref as unknown as MailRef).copies).toBeUndefined();
    r.mailbox.moveUid(uid, "acct", "/Archive");
    const listed: string[] = [];
    const list = r.mailbox.messages.list.bind(r.mailbox.messages);
    r.mailbox.messages.list = async (folderId) => (listed.push(folderId), list(folderId));
    expect(await r.indexing.scan({ actions: r.interactive() })).toEqual({ checked: 1, deleted: 0, moved: 0, ambiguous: 1, unresolved: 0 });
    expect((await r.vectors.list()).map((v) => v.id)).toEqual([before!.id]); // vector kept, vector id unchanged
    expect(listed.every((id) => id === "fid:acct|/Inbox")).toBe(true);
  });

  it("leaves a vector alone when its ref is ambiguous (the known copy limitation): nothing is deleted on a guess", async () => {
    const r = rig();
    const [uid] = r.addMessages(1);
    r.mailbox.copy(uid!, "acct", "/Archive");
    await r.indexing.start({ scope: r.scope(["/Inbox", "/Archive"]) }, r.interactive());
    await waitDone(r);
    expect(await r.vectors.count()).toBe(2); // copies in distinct folders are distinct messages
    r.mailbox.delete(uid!); // the original goes; the copy stays: the original's ref cannot be told from a move of it
    const report = await r.indexing.scan({ actions: r.interactive() });
    expect(report.deleted).toBe(0);
    expect(report.checked).toBe(2);
    expect(await r.vectors.count()).toBe(2);
  });

  it("is refused without live actions that may read, and reads no message text", async () => {
    const { r } = await indexed();
    const reads = r.mailbox.calls;
    await expect(r.indexing.scan({ actions: r.guarded.forWorkflow("not-declared") })).rejects.toMatchObject({ failure: { kind: "policy_denied" } });
    expect(reads).toBe(r.mailbox.calls);
  });
});

describe("AC-EMB-6: persistence, clear and the body-sentinel check", () => {
  it("vectors persist across a new runner and service over the same stores; clear() removes the vectors and the job state", async () => {
    const r = rig();
    r.addMessages(3);
    await r.indexing.start({ scope: r.scope() }, r.interactive());
    await waitDone(r);
    await r.jobs.dispose();
    const second = r.build();
    expect(await r.vectors.count()).toBe(3);
    expect((await second.jobs.list()).map((j) => j.status)).toEqual(["done"]);
    await second.indexing.clear();
    expect(await r.vectors.count()).toBe(0);
    expect(await second.jobs.list()).toEqual([]);
  });

  it("vector metadata and job records never hold the message body, the subject or the embedding input", async () => {
    const r = rig();
    r.addMessages(4);
    await r.indexing.start({ scope: r.scope() }, r.interactive());
    await waitDone(r);
    const dump = JSON.stringify({ vectors: (await r.vectors.list()).map((v) => ({ ...v, values: Array.from(v.values) })), jobs: [...r.jobBacking.values()], log: await r.log.list(), records: [...r.recordBacking.entries()] });
    expect(r.embedder.inputs.join("")).toContain(BODY_SENTINEL); // the sentinel did reach the provider (it is mail text)...
    expect(dump).not.toContain(BODY_SENTINEL); // ...and nothing that is stored
    expect(dump).not.toContain("Subject 1");
    expect(dump).not.toContain("Body of message");
  });
});

describe("AC-JOB-1: checkpoints and resume", () => {
  it("writes a checkpoint after each batch; a new runner resumes from it and the embedded inputs equal the unique content hashes", async () => {
    const r = rig({ batchSize: 2 });
    r.addMessages(5);
    // Two copies and two equal-content messages: 9 eligible messages, 5 + 1 distinct contents... compute from the mailbox below.
    const [first] = r.mailbox.uids();
    r.mailbox.copy(first!, "acct", "/Archive");
    r.mailbox.add("acct", "/Inbox", r.message(99, { subject: "Subject 1", text: `Body of message 1. ${BODY_SENTINEL}`, headerMessageId: "other@example.test" }));
    const eligible = 7;
    const params = { scope: r.scope(["/Inbox", "/Archive"]) };
    // The page is suspended between batch 1 and the send of batch 2.
    r.embedder.gate = async (call, signal) => {
      if (call === 2) await new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    const started = await r.indexing.start(params, r.interactive());
    if (started.status !== "started") throw new Error("not started");
    const id = started.job.id;
    for (let i = 0; i < 50 && r.embedder.reached < 2; i++) await r.flush();
    const mid = (await r.jobs.get(id))!;
    expect(mid.status).toBe("running");
    expect(mid.counts.processed).toBe(2); // the first batch's checkpoint is durable
    await r.jobs.dispose(); // the event page is suspended

    const next = r.build();
    r.embedder.gate = undefined;
    await next.jobs.resumeAll(); // a fresh background start: no user action
    await waitDone(r, next.jobs);
    const done = (await next.jobs.get(id))!;
    expect(done.status).toBe("done");
    expect(done.counts.processed).toBe(eligible);
    // Every unique content hash was embedded exactly once: the checkpointed batch was not sent again.
    const contents = new Set((await r.vectors.list()).map((v) => v.contentHash));
    expect(r.embedder.inputs).toHaveLength(contents.size);
    expect(new Set(r.embedder.inputs).size).toBe(contents.size);
    expect(await r.vectors.count()).toBe(eligible);
  });

  it("a batch that was in flight when the page was suspended is sent again (at-least-once for that one batch); earlier batches are not", async () => {
    const r = rig({ batchSize: 2 });
    r.addMessages(5);
    r.embedder.hold = async (call, signal) => {
      if (call === 2) await new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    const started = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (started.status !== "started") throw new Error("not started");
    for (let i = 0; i < 50 && r.embedder.calls.length < 2; i++) await r.flush();
    await r.jobs.dispose();
    const next = r.build();
    r.embedder.hold = undefined;
    await next.jobs.resumeAll();
    await waitDone(r, next.jobs);
    expect((await next.jobs.get(started.job.id))!.status).toBe("done");
    const inFlight = r.embedder.calls[1]!;
    const resent = r.embedder.inputs.filter((t, i, all) => all.indexOf(t) !== i);
    expect(resent.sort()).toEqual([...inFlight].sort());
    expect(r.embedder.calls[0]!.every((t) => !resent.includes(t))).toBe(true);
  });

  it("property (AC-INV-1): any interleaving of batch completions, suspension, cancel, pause and restart ends with exactly the unique eligible hashes embedded, none sent twice, and a paused job never resumed by itself", async () => {
    type Action = "step" | "suspend" | "cancel" | "restart" | "pause" | "wake";
    await fc.assert(
      fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 5 }), { minLength: 1, maxLength: 9 }), fc.integer({ min: 1, max: 3 }), fc.array(fc.constantFrom<Action>("step", "step", "step", "suspend", "cancel", "restart", "pause", "wake"), { maxLength: 16 }), async (contents, batchSize, actions) => {
        const r = rig({ batchSize });
        contents.forEach((c, i) => r.mailbox.add("acct", "/Inbox", r.message(i + 1, { subject: `S${c}`, text: `T${c}` })));
        const params = { scope: r.scope() };
        // Each batch's send waits for a token: `step` hands one out, so the other actions land while a batch is waiting to be sent.
        const waiting: Array<() => void> = [];
        r.embedder.gate = (_call, signal) =>
          new Promise<void>((resolve, reject) => {
            waiting.push(resolve);
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        let current = r.build();
        let id: string | undefined;
        const begin = async () => {
          const out = await current.indexing.start(params, r.interactive());
          if (out.status === "started") id = out.job.id;
        };
        await begin();
        // `paused` is entered only by the user's pause: the model of when a pause may be in force.
        let paused = false;
        for (const action of actions) {
          await r.flush();
          if (action === "step") waiting.shift()?.();
          else if (action === "suspend") {
            await current.jobs.dispose();
            current = r.build();
            await current.jobs.resumeAll();
          } else if (action === "wake") await current.jobs.resumeAll(); // the alarm
          else if (action === "cancel" && id) {
            if ((await current.jobs.cancel(id))?.status === "cancelled") paused = false;
          } else if (action === "pause" && id) {
            const view = await current.jobs.pause(id);
            if (view?.status === "paused") paused = true;
          } else if (action === "restart") {
            await begin(); // a user start resumes a paused job too
            paused = false;
          }
          await r.flush();
          const state = id ? await current.jobs.get(id) : undefined;
          if (state?.status === "paused") expect(paused).toBe(true);
          if (paused && state) expect(state.status).toBe("paused"); // nothing but the user moves it
        }
        // The user starts it again and lets every batch through.
        r.embedder.gate = undefined;
        for (const release of waiting.splice(0)) release();
        await begin();
        await waitDone(r, current.jobs);
        expect((await current.jobs.get(id!))?.status).toBe("done");
        const unique = new Set(contents).size;
        expect(new Set((await r.vectors.list()).map((v) => v.contentHash)).size).toBe(unique);
        // The sends were all unique inputs: nothing already checkpointed (or already stored) was sent again.
        expect(r.embedder.inputs).toHaveLength(unique);
        expect(new Set(r.embedder.inputs).size).toBe(unique);
        expect(await r.vectors.count()).toBe(contents.length);
      }),
      { numRuns: 40 },
    );
  });
});

describe("AC-JOB-2: cancel", () => {
  it("takes effect within one batch and a later start resumes from the checkpoint instead of restarting", async () => {
    const r = rig({ batchSize: 2 });
    r.addMessages(6);
    const hold = { release: () => {} };
    r.embedder.hold = async (call, signal) => {
      if (call === 2) await new Promise<void>((resolve, reject) => { hold.release = resolve; signal?.addEventListener("abort", () => reject(signal.reason), { once: true }); });
    };
    const started = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (started.status !== "started") throw new Error("not started");
    const id = started.job.id;
    for (let i = 0; i < 50 && r.embedder.calls.length < 2; i++) await r.flush();
    expect(r.embedder.calls).toHaveLength(2); // batch 2 is in flight
    const view = await r.jobs.cancel(id);
    expect(view!.status).toBe("cancelled");
    await waitDone(r);
    expect(r.embedder.calls).toHaveLength(2); // no third batch ever started
    const stopped = (await r.jobs.get(id))!;
    expect(stopped.status).toBe("cancelled");
    expect(stopped.counts.processed).toBe(2); // batch 2 was not checkpointed

    r.embedder.hold = undefined;
    const again = await r.indexing.start({ scope: r.scope() }, r.interactive());
    expect(again.status === "started" && again.job.id).toBe(id);
    await waitDone(r);
    const done = (await r.jobs.get(id))!;
    expect(done.status).toBe("done");
    expect(done.counts.processed).toBe(6);
    // Batch 1 (2 inputs) was never sent again; batch 2's two inputs went out twice (it was in flight when cancelled).
    expect(r.embedder.inputs).toHaveLength(2 + 2 + 4);
    expect(new Set(r.embedder.inputs).size).toBe(6);
  });
});

describe("start needs the user's explicit activation and a defined scope (spec 11.1)", () => {
  it("refuses background actions, an empty scope and a bad limit; nothing is read or embedded", async () => {
    const r = rig();
    r.addMessages(2);
    expect(await r.indexing.start({ scope: r.scope() }, r.guarded.forWorkflow("index-job"))).toEqual({ status: "denied", reason: "needs_user_action" });
    expect((await r.indexing.start({ scope: {} }, r.interactive())).status).toBe("invalid");
    expect((await r.indexing.start({ scope: { accountIds: [] } }, r.interactive())).status).toBe("invalid");
    expect((await r.indexing.start({ scope: r.scope(), limit: 0 }, r.interactive())).status).toBe("invalid");
    expect((await r.indexing.start({ scope: r.scope(), limit: 100_001 }, r.interactive())).status).toBe("invalid");
    expect((await r.indexing.start({ scope: r.scope(), limit: 1.5 }, r.interactive())).status).toBe("invalid");
    const scope = r.guarded.interactiveScope();
    scope.revoke();
    expect(await r.indexing.start({ scope: r.scope() }, scope.actions)).toEqual({ status: "denied", reason: "revoked" });
    expect(r.embedder.calls).toHaveLength(0);
    expect(await r.jobs.list()).toEqual([]);
  });

  it("`recent N` indexes the N newest of the scope", async () => {
    const r = rig();
    r.addMessages(5);
    await r.indexing.start({ scope: r.scope(), limit: 2 }, r.interactive());
    await waitDone(r);
    expect(r.embedder.inputs.sort()).toEqual(["Subject 4\n\nBody of message 4. " + BODY_SENTINEL, "Subject 5\n\nBody of message 5. " + BODY_SENTINEL]);
  });
});

describe("the gates: policy, permission, revocation, space", () => {
  it("embedding egress needs the index_embed policy action: without it the job fails policy_denied and nothing is sent", async () => {
    const r = rig({ allow: ["mail_search", "mail_read"] });
    r.addMessages(2);
    const out = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (out.status !== "started") throw new Error("not started");
    await waitDone(r);
    const job = (await r.jobs.get(out.job.id))!;
    expect(job).toMatchObject({ status: "failed", failure: { kind: "policy_denied" } });
    expect(r.embedder.calls).toHaveLength(0);
  });

  it("mail reads need mail_search and mail_read on the allow-list", async () => {
    for (const allow of [["index_embed", "mail_read"], ["index_embed", "mail_search"]]) {
      const r = rig({ allow });
      r.addMessages(2);
      const out = await r.indexing.start({ scope: r.scope() }, r.interactive());
      if (out.status !== "started") throw new Error("not started");
      await waitDone(r);
      expect((await r.jobs.get(out.job.id))!.failure).toEqual({ kind: "policy_denied" });
      expect(r.mailbox.calls.continueList).toBe(0);
    }
  });

  it("a revoked mail permission fails the job permission_denied before any mail is read", async () => {
    let granted = true;
    const r = rig({ permissions: { has: async () => granted, request: async () => granted } });
    r.addMessages(3);
    granted = false;
    const out = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (out.status !== "started") throw new Error("not started");
    await waitDone(r);
    expect((await r.jobs.get(out.job.id))!.failure).toEqual({ kind: "permission_denied" });
    expect(r.embedder.calls).toHaveLength(0);
  });

  // The runner aborts a revoked run's signal, which stops it too; these call the batch directly with a signal that is never
  // aborted, so what they show is the batch's own check of its authority at the point of the effect.

  it("a batch whose scope is revoked while it reads mail reads no further message and sends nothing", async () => {
    const r = rig({ batchSize: 3 });
    r.addMessages(3);
    const started = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (started.status !== "started") throw new Error("not started");
    await waitDone(r);
    const job = (await createInMemoryJobStore(r.jobBacking).get(started.job.id))!;
    await r.vectors.clear();
    r.embedder.calls.length = 0;
    const scope = r.guarded.workflowScope(INDEX_WORKFLOW_ID);
    let reads = 0;
    const getFull = r.mailbox.messages.getFull;
    r.mailbox.messages.getFull = async (id: number) => {
      reads++;
      if (reads === 1) scope.revoke(); // withdrawn while the first message of the batch is being read
      return getFull(id);
    };
    await expect(r.indexing.runBatch({ job: { ...job, status: "running", checkpoint: null }, signal: new AbortController().signal, actions: scope.actions, bindParams: async () => undefined })).rejects.toMatchObject({ failure: { kind: "revoked" } });
    expect(reads).toBe(1);
    expect(r.embedder.calls).toHaveLength(0);
  });

  it("a batch whose scope is revoked after its last read, before the provider call, sends nothing", async () => {
    const r = rig({ batchSize: 2 });
    r.addMessages(2);
    const started = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (started.status !== "started") throw new Error("not started");
    await waitDone(r);
    const job = (await createInMemoryJobStore(r.jobBacking).get(started.job.id))!;
    await r.vectors.clear();
    r.embedder.calls.length = 0;
    const scope = r.guarded.workflowScope(INDEX_WORKFLOW_ID);
    let reads = 0;
    const getFull = r.mailbox.messages.getFull;
    r.mailbox.messages.getFull = async (id: number) => {
      const result = await getFull(id);
      if (++reads === 2) scope.revoke(); // after the final read of the batch
      return result;
    };
    await expect(r.indexing.runBatch({ job: { ...job, status: "running", checkpoint: null }, signal: new AbortController().signal, actions: scope.actions, bindParams: async () => undefined })).rejects.toMatchObject({ failure: { kind: "revoked" } });
    expect(r.embedder.calls).toHaveLength(0);
  });

  it("a batch handed an already revoked scope reads nothing and sends nothing", async () => {
    const r = rig({ batchSize: 2 });
    r.addMessages(2);
    const out = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (out.status !== "started") throw new Error("not started");
    await waitDone(r);
    const job = (await createInMemoryJobStore(r.jobBacking).get(out.job.id))!;
    const dead = r.guarded.workflowScope(INDEX_WORKFLOW_ID);
    dead.revoke();
    const calls = r.embedder.calls.length;
    await expect(r.indexing.runBatch({ job: { ...job, status: "running", checkpoint: null }, signal: new AbortController().signal, actions: dead.actions, bindParams: async () => undefined })).rejects.toMatchObject({ failure: { kind: "revoked" } });
    expect(r.embedder.calls.length).toBe(calls);
  });

  it("revoking the job's scope stops it within one batch and fails it `revoked`; the checkpoint stays", async () => {
    const r = rig({ batchSize: 2 });
    r.addMessages(6);
    r.embedder.hold = async (call) => {
      if (call === 2) r.scopes.at(-1)!.revoke(); // the authority is withdrawn while batch 2 is in flight
    };
    const out = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (out.status !== "started") throw new Error("not started");
    await waitDone(r);
    const job = (await r.jobs.get(out.job.id))!;
    expect(job).toMatchObject({ status: "failed", failure: { kind: "revoked" } });
    expect(r.embedder.calls.length).toBeLessThanOrEqual(2);
    expect(job.counts.processed).toBe(2);
    // The user can start it again: it resumes from the checkpoint.
    r.embedder.hold = undefined;
    await r.indexing.start({ scope: r.scope() }, r.interactive());
    await waitDone(r);
    expect((await r.jobs.get(out.job.id))!).toMatchObject({ status: "done", counts: { processed: 6 } });
  });

  it("a provider whose space changed since the job started cannot continue it (space_changed): vectors of two spaces are never mixed", async () => {
    const r = rig();
    r.addMessages(2);
    const out = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (out.status !== "started") throw new Error("not started");
    await r.jobs.pause(out.job.id);
    await waitDone(r);
    r.embedder.space = { ...r.embedder.space, modelId: "other" };
    await r.jobs.resume(out.job.id);
    await waitDone(r);
    expect(sameSpace(r.embedder.space, { providerId: "fake:embedder", modelId: "fake-1", dimensions: 4 })).toBe(false);
    expect((await r.jobs.get(out.job.id))!.failure).toEqual({ kind: "space_changed" });
  });

  it("a provider failure fails the job with its code and status only; the batch's checkpoint is not written", async () => {
    const r = rig({ batchSize: 2 });
    r.addMessages(4);
    const { ModelError } = await import("../../src/domain");
    r.embedder.hold = async (call) => {
      if (call === 2) throw new ModelError({ kind: "provider_error", provider: "ollama", status: 503, message: `upstream said: ${BODY_SENTINEL}` });
    };
    const out = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (out.status !== "started") throw new Error("not started");
    await waitDone(r);
    const job = (await r.jobs.get(out.job.id))!;
    expect(job).toMatchObject({ status: "failed", failure: { kind: "model_provider_error", status: 503 }, counts: { processed: 2 } });
    expect(JSON.stringify([...r.jobBacking.values()])).not.toContain(BODY_SENTINEL);
  });
});

describe("the content hash is the only thing identical messages share", () => {
  it("two copies of one message in distinct folders are two vectors from one embedding call input", async () => {
    const r = rig();
    const [uid] = r.addMessages(1);
    r.mailbox.copy(uid!, "acct", "/Archive");
    await r.indexing.start({ scope: r.scope(["/Inbox", "/Archive"]) }, r.interactive());
    await waitDone(r);
    expect(r.embedder.inputs).toHaveLength(1);
    const all = await r.vectors.list();
    expect(all).toHaveLength(2);
    expect(new Set(all.map((v) => v.contentHash)).size).toBe(1);
    expect(Array.from(all[0]!.values)).toEqual(fakeVector(r.embedder.inputs[0]!).map((x) => Math.fround(x)));
    expect(INDEX_JOB_KIND).toBe("index");
  });
});
