// AC-INV-1 (whole flow): index-job checkpoint and resume across event-page suspension. The real background composition: IndexingService and
// JobRunner over the IndexedDB job, vector and record stores (fake-indexeddb), the alarm wake (`jobs.resumeAll`), the embedding client of the
// configured endpoint behind the fetch double. Generated: mailbox contents with duplicates (and out-of-scope mail in another folder), a batch
// size, and any interleaving of batch completions (a waiting embedding request is answered), suspensions (the runner is disposed and a new
// background composition is built over the same stores), alarm wakes, pause, cancel and the user's restart. Asserted: the final set of embedded
// content hashes is exactly the set of unique eligible hashes; no request ever re-sends content whose vector was already stored when it was sent;
// after a cancel at most one batch is sent before the user starts again; a paused job is never resumed but by the user.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { READ_PERMISSIONS, embeddingInput, sha256Hex } from "../../src/application";
import type { Composition } from "../../src/composition";
import type { JobRecord, JobStore } from "../../src/domain";
import { folder, world } from "../application/onboarding-rig";
import { fakeVector } from "../application/index-rig";
import { allowAllOrigins } from "../doubles/origins";
import { flush, settings, suspend } from "./rig";

type Action = "step" | "suspend" | "wake" | "pause" | "cancel" | "restart";
const INBOX = folder("acct", "/Inbox");
const EMB_ORIGIN = "https://emb.example.test";

interface Send {
  texts: string[];
  /** Content hashes whose vectors were stored when the request left. */
  stored: Set<string>;
}

function indexWorld(contents: number[], outOfScope: number[]) {
  const sends: Send[] = [];
  const waiting: Array<() => void> = [];
  let gated = true;
  let current: Composition | undefined;
  // The embedding endpoint: each request waits for a `step` (or the gate to open); an aborted request rejects as a real fetch does.
  const embed = async (request: { body: any }, signal: AbortSignal | undefined): Promise<Response> => {
    const texts = request.body.input as string[];
    const stored = new Set((await current!.vectors.list()).map((v) => v.contentHash));
    sends.push({ texts, stored });
    if (gated) await new Promise<void>((resolve, reject) => {
      waiting.push(resolve);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    signal?.throwIfAborted();
    return new Response(JSON.stringify({ object: "list", data: texts.map((t, i) => ({ object: "embedding", index: i, embedding: fakeVector(t) })) }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const w = world({ inbox: 0, archive: 0, fetchRoutes: { [EMB_ORIGIN]: embed } });
  w.configure(undefined, w.defaultEmbedding);
  for (const p of READ_PERMISSIONS) w.mailPermissions.granted.add(p);
  const message = (n: number, c: number) => ({ headerMessageId: `m${n}@x.test`, date: Date.UTC(2026, 10, 1) + n * 60_000, author: "A <a@x.test>", subject: `S${c}`, size: 100 + n, text: `T${c}` });
  contents.forEach((c, i) => w.mailbox.add("acct", "/Inbox", message(i, c)));
  outOfScope.forEach((c, i) => w.mailbox.add("acct", "/Archive", message(100 + i, c)));
  return {
    w,
    sends,
    waiting,
    open: () => {
      gated = false;
      for (const release of waiting.splice(0)) release();
    },
    boot: (batch: number, wrapJobStore?: (store: JobStore) => JobStore): Composition => (current = w.startBackground({ origins: allowAllOrigins, indexBatchSize: batch, ...(wrapJobStore ? { wrapJobStore } : {}) })),
  };
}

const settle = async (c: Composition) => {
  for (let i = 0; i < 3; i++) {
    await c.jobs.idle();
    await flush();
  }
};

async function expectedHashes(contents: number[]): Promise<Set<string>> {
  return new Set(await Promise.all(contents.map((c) => sha256Hex(embeddingInput(`S${c}`, `T${c}`, Number.MAX_SAFE_INTEGER).input))));
}

describe("AC-INV-1: index-job checkpoint and resume across suspension (whole flow)", () => {
  it("any interleaving of batches, suspension, wake, pause, cancel and restart embeds exactly the unique eligible hashes, re-sends nothing stored, observes a cancel within one batch and never resumes a paused job by itself", async () => {
    const seen = { suspensions: 0, cancelsInFlight: 0, resentInFlight: 0 };
    const actionArb = fc.constantFrom<Action>("step", "step", "step", "suspend", "wake", "pause", "cancel", "restart");
    await fc.assert(
      fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 1, maxLength: 8 }), fc.array(fc.integer({ min: 0, max: 6 }), { maxLength: 2 }), fc.integer({ min: 1, max: 3 }), fc.array(actionArb, { maxLength: 14 }), async (contents, outOfScope, batch, actions) => {
        const r = indexWorld(contents, outOfScope);
        let c = r.boot(batch);
        let id: string | undefined;
        const begin = async () => {
          const out = await c.indexing.start({ scope: { folders: [INBOX] } }, c.guarded.interactive());
          if (out.status === "started") id = out.job.id;
          cancelledAt = undefined;
          paused = false; // a user start resumes a paused job too
        };
        let paused = false; // `paused` is entered only by the user's pause, and left only by the user's start
        let cancelledAt: number | undefined; // the number of requests sent when a cancel took effect
        await begin();
        for (const action of actions) {
          await flush();
          if (action === "step") r.waiting.shift()?.();
          else if (action === "suspend") {
            await suspend(c);
            c = r.boot(batch);
            await c.jobs.resumeAll(); // the new event page resumes at start
            seen.suspensions++;
          } else if (action === "wake") await c.jobs.resumeAll(); // the alarm
          else if (action === "pause" && id) {
            if ((await c.jobs.pause(id))?.status === "paused") paused = true;
          } else if (action === "cancel" && id) {
            if (r.waiting.length > 0) seen.cancelsInFlight++;
            if ((await c.jobs.cancel(id))?.status === "cancelled") {
              cancelledAt ??= r.sends.length;
              paused = false;
            }
          } else if (action === "restart") await begin();
          await flush();
          const state = id ? await c.jobs.get(id) : undefined;
          if (state?.status === "paused") expect(paused, "paused without the user's pause").toBe(true);
          if (paused && state) expect(state.status, "a paused job moved without the user").toBe("paused");
          // A cancel is observed within one batch: at most one request after it took effect.
          if (cancelledAt !== undefined) expect(r.sends.length - cancelledAt, "batches sent after a cancel").toBeLessThanOrEqual(1);
        }
        // The user starts it again and lets every batch through.
        r.open();
        await begin();
        await settle(c);
        expect((await c.jobs.get(id!))?.status).toBe("done");

        const stored = await c.vectors.list();
        const expected = await expectedHashes(contents);
        expect(new Set(stored.map((v) => v.contentHash)), "the embedded hash set").toEqual(expected);
        // Nothing whose vector was stored when the request left was sent in it (a checkpointed batch is never re-sent).
        for (const send of r.sends) {
          const hashes = await Promise.all(send.texts.map((t) => sha256Hex(t)));
          expect(hashes.filter((h) => send.stored.has(h)), "re-sent content that was already stored").toEqual([]);
        }
        const sent = r.sends.flatMap((s) => s.texts);
        if (sent.length > new Set(sent).size) seen.resentInFlight++;
        await c.jobs.dispose();
      }),
      settings(60),
    );
    expect(seen.suspensions).toBeGreaterThan(20);
    expect(seen.cancelsInFlight).toBeGreaterThan(3);
  }, 300_000);
});

/**
 * The job store of a background that dies at its first checkpoint write: `before`, the write never lands (the batch's vectors are stored, the
 * cursor is not); `after`, it lands and the page dies before it hears so. Either way nothing of that background settles any more.
 */
function dyingAtFirstCheckpoint(after: boolean) {
  const state = { died: false };
  const never = () => new Promise<never>(() => {});
  const wrap = (inner: JobStore): JobStore => ({
    put: (job) => (state.died ? never() : inner.put(job)),
    get: (id) => (state.died ? never() : inner.get(id)),
    list: (status) => (state.died ? never() : inner.list(status)),
    delete: (id, ifMatches) => (state.died ? never() : inner.delete(id, ifMatches)),
    clear: () => (state.died ? never() : inner.clear()),
    update: async (id, fn) => {
      if (state.died) return never();
      let hit = false;
      const stored = await inner.update(id, (cur: JobRecord | undefined) => {
        const next = fn(cur);
        if (!hit && cur !== undefined && next !== undefined && next.status === "running" && JSON.stringify(next.checkpoint) !== JSON.stringify(cur.checkpoint) && next.counts.processed > 0) {
          hit = true;
          return after ? next : undefined;
        }
        return next;
      });
      if (hit) {
        state.died = true;
        return never();
      }
      return stored;
    },
  });
  return { state, wrap };
}

// The adversarial pass (S17): split points a bounded random interleaving reaches rarely, encoded as deterministic regressions alongside the property.
describe("AC-INV-1: constructed crash-recovery split points at the first checkpoint", () => {
  for (const after of [false, true]) {
    it(`a background that dies ${after ? "right after" : "right before"} its first checkpoint lands: the next one finishes the job, sending nothing already stored`, async () => {
      const contents = [0, 1, 2, 3];
      const r = indexWorld(contents, []);
      r.open();
      const dying = dyingAtFirstCheckpoint(after);
      const c = r.boot(2, dying.wrap);
      const started = await c.indexing.start({ scope: { folders: [INBOX] } }, c.guarded.interactive());
      if (started.status !== "started") throw new Error(`not started: ${started.status}`);
      for (let i = 0; i < 200 && !dying.state.died; i++) await flush(1);
      expect(dying.state.died).toBe(true);
      expect(r.sends).toHaveLength(1); // the first batch went out and its vectors are stored
      const next = r.boot(2);
      await next.jobs.resumeAll();
      await settle(next);
      expect((await next.jobs.get(started.job.id))?.status).toBe("done");
      expect(new Set((await next.vectors.list()).map((v) => v.contentHash))).toEqual(await expectedHashes(contents));
      for (const send of r.sends) {
        const hashes = await Promise.all(send.texts.map((t) => sha256Hex(t)));
        expect(hashes.filter((h) => send.stored.has(h)), "re-sent content that was already stored").toEqual([]);
      }
      expect(r.sends.flatMap((x) => x.texts).sort()).toEqual(["S0\n\nT0", "S1\n\nT1", "S2\n\nT2", "S3\n\nT3"]);
      await next.jobs.dispose();
    });
  }
});
