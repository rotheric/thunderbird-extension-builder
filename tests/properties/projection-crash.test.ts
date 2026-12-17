// AC-INV-2 (whole flow): projection ledger and tag cleanup under a crash at any point. The real background composition: the prompt filter's
// run and Tag matches requests when the filter is installed (its matches are what gets projected), else the projection service directly; the
// ProjectionService with its IndexedDB ledger (fake-indexeddb); GuardedActions, the identity resolver and MailActions over the fixture mail API.
// Generated: arbitrary pre-existing tag sets (the result tag and other extension tags included), one or two projection runs with arbitrary
// match sets, each with a crash at any of its mail API calls (before or after its effect; the index is drawn from the call count the same
// run makes uncrashed, measured on a replica world, so the last call is reachable too) or none, a restart after each, then a cleanup that may crash
// too and a final cleanup on a fresh background. Asserted: the result tag remains on no message any ledger named, no message outside the
// ledgers had its tags changed, and no non-result tag changed on any message.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CONFIRM_MESSAGE, READ_PERMISSIONS, TAG_PERMISSIONS, modelSignature } from "../../src/application";
import type { Composition } from "../../src/composition";
import { DEFAULT_RESULT_TAG_KEY, type MailRef } from "../../src/domain";
import { sse, streamResponse, type RecordedRequest } from "../adapters/pi/recorded";
import { GEN_URL, world, type World } from "../application/onboarding-rig";
import { issueRefs } from "../doubles/mailbox";
import { installed } from "../installed-modules";
import { crashableMail, settings, untilSettledOrCrashed, type CrashPlan } from "./rig";

const TAG = DEFAULT_RESULT_TAG_KEY;
const N = 5;
const POOL = ["$label1", "$label2", "work", TAG, "tbas_other"];
const GEN_ORIGIN = new URL(GEN_URL).origin;
const HAS_FILTER = installed("filter");

/**
 * Where a step crashes, as a fraction (per mille) of the mail calls the same step makes uncrashed: `point` 1000 is its last call. The index is
 * drawn from the call count measured on a replica world that replayed the same earlier steps, so every call of every step is a crash point.
 */
interface CrashSpec {
  point: number;
  after: boolean;
}
const crashArb: fc.Arbitrary<CrashSpec | undefined> = fc.option(fc.record({ point: fc.oneof(fc.constant(1000), fc.nat({ max: 1000 })), after: fc.boolean() }), { nil: undefined, freq: 4 });
const crashIndex = (spec: CrashSpec, calls: number): number | undefined => (calls === 0 ? undefined : Math.min(calls - 1, Math.floor((spec.point * calls) / 1000)));
const roundArb = fc.record({ matches: fc.array(fc.boolean(), { minLength: N, maxLength: N }), crash: crashArb });

/** The user approves every tag confirmation the background relays to the requesting page (the page and its dialog are the edge). */
const approvingPage = async (message: unknown) => ((message as { type?: string }).type === CONFIRM_MESSAGE ? { approved: true } : undefined);

const textReply = (text: string): Response => streamResponse([sse.role(), sse.text(text), sse.finish("stop"), sse.usage(), sse.done()]);
const contentOf = (m: { content?: unknown }): string => (typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p: { text?: string }) => p.text ?? "").join("") : "");

function projectionWorld(preTags: string[][]) {
  let matching = new Set<number>();
  // The filter's model: a message matches when the current round's match set names it (its body carries `item-<i>`).
  const responder = (request: RecordedRequest): Response => {
    const text = ((request.body?.messages ?? []) as Array<{ content?: unknown }>).map(contentOf).join("\n");
    const i = Number(/item-(\d+)/.exec(text)?.[1] ?? -1);
    return textReply(JSON.stringify({ matches: matching.has(i), reason: "generated" }));
  };
  const w = world({ inbox: 0, archive: 0, fetchRoutes: { [GEN_ORIGIN]: responder } });
  w.configure(w.defaultGenerative);
  w.origins.granted.add(`${GEN_ORIGIN}/*`);
  for (const p of [...READ_PERMISSIONS, ...TAG_PERMISSIONS]) w.mailPermissions.granted.add(p);
  const uids = preTags.map((tags, i) => w.mailbox.add("acct", "/Inbox", { headerMessageId: `item${i}@x.test`, date: Date.UTC(2026, 11, 1 + i), author: "A <a@x.test>", subject: `Item ${i}`, size: 100 + i, text: `item-${i}`, read: false, tags }));
  // The world's message in the other account is a message no run matches: it is outside every ledger.
  const idOf = new Map<number, string>([...uids.map((u, i) => [u, `item${i}@x.test`] as const), ...w.uids.other.map((u, i) => [u, `other${i + 1}@x.test`] as const)]);
  return { w, uids, idOf, setMatches: (flags: boolean[]) => (matching = new Set(flags.flatMap((f, i) => (f ? [i] : [])))) };
}

/** A fresh background over the world (a restart), with its own crash switch. */
function boot(w: World) {
  const mail = crashableMail(w.mailbox);
  const c = w.startBackground({ mailApi: mail.api, send: approvingPage });
  return { c, mail };
}

let requestId = 0;
const moduleRequest = (c: Composition, type: string, payload: Record<string, unknown> = {}) => c.handleModuleMessage({ ...payload, type: `tbas.module.filter.${type}`, id: `inv2-${++requestId}` }, true);

/** One projection of the round's matches: through the filter (run, then Tag matches) when it is installed, else the service with the user's actions. */
async function project(w: World, uids: number[], flags: boolean[], crash: CrashPlan | undefined): Promise<{ crashed: boolean; calls: number }> {
  const { c, mail } = boot(w);
  if (HAS_FILTER) {
    const run = (await moduleRequest(c, "run", { condition: "generated", scope: { kind: "unread" }, destination: modelSignature(w.defaultGenerative) })) as { ok: boolean; resultId?: string | null };
    expect(run.ok).toBe(true);
    if (!run.resultId) return { crashed: false, calls: 0 }; // no match: nothing to tag
    mail.arm(crash);
    await untilSettledOrCrashed(moduleRequest(c, "project", { resultId: run.resultId }), mail.crashed).catch(() => undefined);
  } else {
    const all = await issueRefs(w.mailbox);
    const refs: MailRef[] = uids.filter((_, i) => flags[i]).map((u) => all.get(u)!);
    mail.arm(crash);
    await untilSettledOrCrashed(c.projection.project(c.guarded.interactive(), { refs }), mail.crashed).catch(() => undefined);
  }
  const result = { crashed: mail.crashed(), calls: mail.calls() };
  mail.arm(undefined);
  await c.jobs.dispose();
  return result;
}

/** A cleanup on a fresh background: through the filter's Cleanup request when it is installed, else the service. */
async function cleanup(w: World, crash: CrashPlan | undefined) {
  const { c, mail } = boot(w);
  mail.arm(crash);
  const work = HAS_FILTER ? moduleRequest(c, "cleanup").then((r) => (r as { report: Awaited<ReturnType<Composition["projection"]["cleanup"]>> }).report) : c.projection.cleanup(c.guarded.interactive());
  const report = await untilSettledOrCrashed(work, mail.crashed).catch(() => "crashed" as const);
  const calls = mail.calls();
  mail.arm(undefined);
  await c.jobs.dispose();
  return { report, calls, crashed: mail.crashed() };
}

/** The ledger a restarted background reads, as the fixture Message-IDs it names. */
async function ledgerIds(w: World): Promise<string[]> {
  const { c } = boot(w);
  const refs = await c.projection.ledger();
  await c.jobs.dispose();
  return refs.map((r) => r.messageId ?? "");
}

type Step = { kind: "project"; matches: boolean[]; crash: CrashSpec | undefined } | { kind: "cleanup"; crash: CrashSpec | undefined };

/**
 * Runs the steps on a fresh world, each on a fresh background and with its resolved crash plan: every ledger state a restarted background can
 * read is collected (after each step, crashed or not), and how many calls each step made (counted from its arming).
 */
async function replay(preTags: string[][], steps: Step[], plans: Array<CrashPlan | undefined>) {
  const { w, uids, idOf, setMatches } = projectionWorld(preTags);
  const ack = boot(w).c;
  await ack.projection.acknowledgeTagSync();
  await ack.jobs.dispose();
  const initial = snapshot(w);
  const ledgers = new Set<string>();
  const calls: number[] = [];
  const crashed: boolean[] = [];
  let partway = 0;
  for (const [i, step] of steps.entries()) {
    const plan = plans[i];
    if (step.kind === "project") {
      setMatches(step.matches);
      const out = await project(w, uids, step.matches, plan);
      calls.push(out.calls);
      crashed.push(out.crashed);
      // Non-vacuity: how often a crash left the result tag on part of the run's messages.
      if (out.crashed && [...snapshot(w)].some(([u, tags]) => tags.includes(TAG) && !initial.get(u)!.includes(TAG))) partway++;
    } else {
      const out = await cleanup(w, plan);
      calls.push(out.calls);
      crashed.push(out.crashed);
    }
    for (const id of await ledgerIds(w)) ledgers.add(id);
  }
  return { w, uids, idOf, initial, ledgers, calls, crashed, partway };
}

const snapshot = (w: World) => new Map(w.mailbox.uids().map((u) => [u, w.mailbox.tagsOf(u)] as const));
const nonResult = (tags: readonly string[] | undefined) => (tags ?? []).filter((t) => t !== TAG);

describe(`AC-INV-2: projection ledger and cleanup under a crash at any point (whole flow${HAS_FILTER ? ", through the prompt filter" : ""})`, () => {
  it("after any crash and a restart, cleanup leaves the result tag on no ledger message, changes no message outside the ledger and no non-result tag", async () => {
    const seen = { crashes: 0, crashedPartway: 0, lastOfSecond: 0 };
    await fc.assert(
      fc.asyncProperty(fc.array(fc.subarray(POOL), { minLength: N, maxLength: N }), fc.array(roundArb, { minLength: 1, maxLength: 2 }), crashArb, async (preTags, rounds, cleanupCrash) => {
        const steps: Step[] = [...rounds.map((r): Step => ({ kind: "project", matches: r.matches, crash: r.crash })), ...(cleanupCrash === undefined ? [] : [{ kind: "cleanup", crash: cleanupCrash } as Step])];
        // Resolve each step's crash index from the call count of the same step run uncrashed after the same (resolved) earlier steps.
        const plans: Array<CrashPlan | undefined> = [];
        for (const [i, step] of steps.entries()) {
          if (step.crash === undefined) {
            plans.push(undefined);
            continue;
          }
          const replica = await replay(preTags, steps.slice(0, i + 1), [...plans, undefined]);
          const at = crashIndex(step.crash, replica.calls.at(-1)!);
          plans.push(at === undefined ? undefined : { at, after: step.crash.after });
          if (i === 1 && step.kind === "project" && step.crash.point === 1000 && at !== undefined) seen.lastOfSecond++;
        }
        const run = await replay(preTags, steps, plans);
        // The replica was faithful: every resolved crash point was reached.
        plans.forEach((plan, i) => expect(run.crashed[i], `step ${i} did not reach its crash point ${plan?.at}`).toBe(plan !== undefined));
        seen.crashes += run.crashed.filter(Boolean).length;
        seen.crashedPartway += run.partway;
        const { w, uids, idOf, initial, ledgers } = run;

        const report = (await cleanup(w, undefined)).report;
        expect(report).not.toBe("crashed");
        expect(report).toMatchObject({ failed: 0, remaining: 0 });
        expect(await ledgerIds(w)).toEqual([]);

        const after = snapshot(w);
        for (const [uid, before] of initial) {
          const id = idOf.get(uid)!;
          if (ledgers.has(id)) expect(after.get(uid), `${id} is in a ledger and still has the result tag`).not.toContain(TAG);
          else expect(after.get(uid), `${id} is outside every ledger and its tags changed`).toEqual(before);
          expect(nonResult(after.get(uid)), `${id} lost or gained a non-result tag`).toEqual(nonResult(before));
        }
        void uids;
      }),
      settings(100),
    );
    expect(seen.crashes).toBeGreaterThan(20);
    expect(seen.crashedPartway).toBeGreaterThan(5);
    // The last call of a second run (its tag folder shown, after its prior cleanup and tagging) is a crash point that is reached.
    expect(seen.lastOfSecond).toBeGreaterThan(0);
  }, 240_000);
});

// The adversarial pass (S17): Clear all runs the cleanup before it deletes the ledger (AC-SEC-5); a page killed at any point of that sequence is a
// split point the property above never generates. Every crash point of one Clear all, exhaustively.
describe("AC-INV-2: constructed: Clear all killed at any mail call of its cleanup", () => {
  it("leaves every message the run tagged either untagged or still named by the ledger, and the next cleanup finishes", async () => {
    let crashedRuns = 0;
    for (let at = 0; at < 40; at++) {
      const { w, uids, idOf } = projectionWorld([[], ["$label1"], [TAG], [], ["work"]]);
      const initial = snapshot(w);
      const first = boot(w).c;
      await first.projection.acknowledgeTagSync();
      const all = await issueRefs(w.mailbox);
      expect(await first.projection.project(first.guarded.interactive(), { refs: [uids[0]!, uids[1]!, uids[3]!].map((u) => all.get(u)!) })).toMatchObject({ status: "projected", tagged: 3 });
      await first.jobs.dispose();

      const { c, mail } = boot(w);
      mail.arm({ at, after: at % 2 === 1 });
      const cleared = await untilSettledOrCrashed(c.handleSetupMessage({ type: "tbas.setup.clear-all", confirmed: true }, true), mail.crashed).catch(() => "crashed" as const);
      if (cleared === "crashed") crashedRuns++;
      mail.arm(undefined);
      await c.jobs.dispose();

      const ledger = new Set(await ledgerIds(w));
      for (const [uid, tags] of snapshot(w)) {
        const added = tags.includes(TAG) && !initial.get(uid)!.includes(TAG);
        if (added) expect(ledger.has(idOf.get(uid)!), `crash at ${at}: ${idOf.get(uid)} keeps the result tag outside the ledger`).toBe(true);
        expect(nonResult(tags)).toEqual(nonResult(initial.get(uid)));
      }
      const { c: last } = boot(w);
      expect(await last.projection.cleanup(last.guarded.interactive())).toMatchObject({ failed: 0, remaining: 0 });
      await last.jobs.dispose();
      for (const [uid, tags] of snapshot(w)) if (!initial.get(uid)!.includes(TAG)) expect(tags, `crash at ${at}`).not.toContain(TAG);
    }
    expect(crashedRuns).toBeGreaterThan(3);
  }, 120_000);
});
