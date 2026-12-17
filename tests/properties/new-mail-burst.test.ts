// AC-INV-4 (whole flow): new-mail bursts into the bounded queue. The real background composition: the host listener and the new-mail dispatcher,
// the JobRunner queue with its shared background model concurrency, and the classification module (enabled by its settings request for the
// Archive only), the shipping model client behind the fetch double. Generated: event batches over in-scope (Archive) and out-of-scope (Inbox,
// another account) messages with duplicates within and across deliveries, runner restarts at any delivery (with model calls in flight: the old
// runner is disposed, its page stops receiving events, a new background resumes the queue) and a concurrency c. Asserted: in-flight model calls
// never exceed c; no out-of-scope message is ever asked about; every in-scope message is classified exactly once. "Classified" is the
// classifier completing for the message (its verdict stored, its tag written once when it needs attention), not a model call: a call that a
// restart cuts short classifies nothing, so the message may be asked again, once per restart that found its call in flight and never
// otherwise, and a later redelivery asks nothing (spec.md Amendments, 2026-12-17; AC-INV-4).
// The classifier is a removable module: it is driven only through its page requests and the shared listener, and only when installed.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { TAG_PERMISSIONS, modelSignature } from "../../src/application";
import type { Composition } from "../../src/composition";
import type { MailRef } from "../../src/domain";
import { sse, streamResponse, type RecordedRequest } from "../adapters/pi/recorded";
import { GEN_URL, folder, refsOf, world, type World } from "../application/onboarding-rig";
import { installed } from "../installed-modules";
import type { ThunderbirdMailApi } from "../../src/adapters/thunderbird/api";
import { crashableMail, flush, settings, suspend } from "./rig";

const GEN_ORIGIN = new URL(GEN_URL).origin;
/** The classifier's tag (documented in AGENTS.md); a message whose body says URGENT needs attention. */
const ATTENTION = "tbas_attention";
const ARCHIVE = folder("acct", "/Archive");
const approvedAccounts = [{ accountId: "acct", enabled: true, folders: [ARCHIVE], rules: [{ tagKey: ATTENTION, prompt: "Match urgent requests", enabled: true }] }];

const contentOf = (m: { content?: unknown }): string => (typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p: { text?: string }) => p.text ?? "").join("") : "");
const textReply = (text: string): Response => streamResponse([sse.role(), sse.text(text), sse.finish("stop"), sse.usage(), sse.done()]);

/**
 * The model: answers whether the asked message (its body is `message <uid>`) needs attention, after `latencyMs` in flight. With `gate`, the first call
 * is held open until the gate opens (or its signal fires): a restart then finds that call in flight, whatever the timing.
 */
function burstModel(latencyMs: number, gate?: Promise<void>) {
  const state = { inFlight: new Map<number, number>(), maxInFlight: 0, asked: [] as number[], answered: [] as number[] };
  const total = () => [...state.inFlight.values()].reduce((a, b) => a + b, 0);
  const responder = async (request: RecordedRequest, signal: AbortSignal | undefined): Promise<Response> => {
    const text = ((request.body?.messages ?? []) as Array<{ content?: unknown }>).map(contentOf).join("\n");
    const uid = Number(/message (\d+)/.exec(text)?.[1] ?? Number.NaN);
    state.asked.push(uid);
    state.inFlight.set(uid, (state.inFlight.get(uid) ?? 0) + 1);
    state.maxInFlight = Math.max(state.maxInFlight, total());
    const held = gate !== undefined && state.asked.length === 1;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = held ? undefined : setTimeout(resolve, latencyMs);
        if (held) void gate.then(() => resolve());
        signal?.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason)), { once: true });
      });
      state.answered.push(uid);
      const attention = text.includes("URGENT");
      return textReply(JSON.stringify({ matches: attention, reason: attention ? "asks for an urgent reply" : "only informs" }));
    } finally {
      state.inFlight.set(uid, state.inFlight.get(uid)! - 1);
    }
  };
  return { state, responder };
}

function burstWorld(latencyMs: number, gate?: Promise<void>) {
  const model = burstModel(latencyMs, gate);
  const w = world({ inbox: 4, archive: 8, fetchRoutes: { [GEN_ORIGIN]: model.responder } });
  w.configure(w.defaultGenerative);
  w.origins.granted.add(`${GEN_ORIGIN}/*`);
  for (const p of TAG_PERMISSIONS) w.mailPermissions.granted.add(p);
  const pool = [...w.uids.archive, ...w.uids.inbox, ...w.uids.other];
  pool.forEach((uid, i) => w.mailbox.setText(uid, `${i % 3 === 0 ? "URGENT " : ""}message ${uid}`));
  return { w, model, pool, urgent: (uid: number) => pool.indexOf(uid) % 3 === 0 };
}

/** Thunderbird delivers new mail: one event per folder, with refs as the host issues them (no copy count). */
async function deliver(w: World, uids: number[]): Promise<void> {
  const byFolder = new Map<string, MailRef[]>();
  for (const r of await refsOf(w, uids)) byFolder.set(JSON.stringify([r.accountId, r.folderPath]), [...(byFolder.get(JSON.stringify([r.accountId, r.folderPath])) ?? []), r]);
  for (const [key, list] of byFolder) {
    const [accountId, path] = JSON.parse(key) as [string, string];
    w.newMail.emit({ folder: { accountId, path }, refs: list.map(({ copies: _uncounted, ...r }) => r) });
  }
}

async function quiesce(c: Composition): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await c.newMailDispatcher.drain();
    await c.jobs.idle();
    await flush();
  }
}

const tagWrites = (w: World, uid: number) => w.mailbox.calls.update.filter((u) => w.mailbox.uidOfNumeric(u.messageId) === uid && u.tags.includes(ATTENTION)).length;

describe.skipIf(!installed("classification"))("AC-INV-4: new-mail bursts into the bounded queue (whole flow, through the classifier)", () => {
  it("never more than c model calls in flight, every in-scope message classified exactly once across restarts, no out-of-scope one asked", async () => {
    // The restart that cuts a call short is covered deterministically by the fixed case below; here restarts land wherever the timing puts them.
    const seen = { restarts: 0 };
    await fc.assert(
      fc.asyncProperty(fc.array(fc.array(fc.nat({ max: 12 }), { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 10 }), fc.array(fc.record({ at: fc.nat({ max: 9 }), waitMs: fc.nat({ max: 6 }) }), { maxLength: 3 }), fc.integer({ min: 1, max: 3 }), fc.integer({ min: 0, max: 4 }), async (events, restarts, concurrency, latencyMs) => {
        const { w, model, pool, urgent } = burstWorld(latencyMs);
        const boot = () => w.startBackground({ backgroundModelConcurrency: concurrency, workSettleGraceMs: 20 });
        let c = boot();
        const status = (await c.handleModuleMessage({ type: "tbas.module.classification.status", id: "s" }, true)) as { settings: { revision: number } };
        const enabled = (await c.handleModuleMessage({ type: "tbas.module.classification.enable", id: "e", accounts: approvedAccounts, destination: modelSignature(w.defaultGenerative), revision: status.settings.revision }, true)) as { ok?: boolean };
        expect(enabled.ok).toBe(true);
        // A restart may cut a call short: that message may be asked once more for each restart that found it in flight.
        const allowance = new Map<number, number>();
        for (const [i, event] of events.entries()) {
          await deliver(w, event.map((n) => pool[n % pool.length]!));
          const restart = restarts.find((r) => r.at === i);
          if (restart !== undefined) {
            await new Promise((r) => setTimeout(r, restart.waitMs)); // the queue runs a while before the page idles out
            await c.newMailDispatcher.drain(); // the event page idles out only once the listener handed its events over
            for (const [uid, n] of model.state.inFlight) if (n > 0) allowance.set(uid, (allowance.get(uid) ?? 0) + n);
            await suspend(c);
            w.newMail.subscriptions.splice(0); // the old page receives nothing any more
            c = boot();
            await c.jobs.resumeAll();
            seen.restarts++;
          }
        }
        await quiesce(c);
        await c.jobs.resumeAll();
        await quiesce(c);

        const delivered = new Set(events.flat().map((n) => pool[n % pool.length]!));
        const inScope = [...delivered].filter((uid) => w.uids.archive.includes(uid));
        expect(model.state.maxInFlight, "model calls in flight").toBeLessThanOrEqual(concurrency);
        // No out-of-scope message is ever asked about.
        expect(model.state.asked.filter((uid) => !w.uids.archive.includes(uid)), "out-of-scope messages asked").toEqual([]);
        for (const uid of inScope) {
          const asked = model.state.asked.filter((u) => u === uid).length;
          expect(asked, `message ${uid} asked`).toBeGreaterThanOrEqual(1);
          expect(asked, `message ${uid} asked again without a restart cutting it short`).toBeLessThanOrEqual(1 + (allowance.get(uid) ?? 0));
          expect(tagWrites(w, uid), `message ${uid} tag writes`).toBe(urgent(uid) ? 1 : 0);
          expect(w.mailbox.tagsOf(uid).includes(ATTENTION)).toBe(urgent(uid));
        }
        // Classified durably: a redelivery of every in-scope message, to a fresh background, asks the model nothing.
        const before = model.state.asked.length;
        await suspend(c);
        w.newMail.subscriptions.splice(0);
        c = boot();
        await c.jobs.resumeAll();
        if (inScope.length > 0) await deliver(w, inScope);
        await quiesce(c);
        expect(model.state.asked.length - before, "a redelivery asked the model again").toBe(0);
        await c.jobs.dispose();
      }),
      settings(50),
    );
    expect(seen.restarts).toBeGreaterThan(10);
  }, 300_000);

  it("a restart that finds a model call in flight: the message is asked at most once more, classified once, and tagged once", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const { w, model, urgent } = burstWorld(0, gate);
    const boot = () => w.startBackground({ backgroundModelConcurrency: 1, workSettleGraceMs: 20 });
    let c = boot();
    const status = (await c.handleModuleMessage({ type: "tbas.module.classification.status", id: "s" }, true)) as { settings: { revision: number } };
    expect(await c.handleModuleMessage({ type: "tbas.module.classification.enable", id: "e", accounts: approvedAccounts, destination: modelSignature(w.defaultGenerative), revision: status.settings.revision }, true)).toMatchObject({ ok: true });
    const uid = w.uids.archive.find((u) => urgent(u))!;
    await deliver(w, [uid]);
    // The first call is held open: wait until it is in flight, then restart.
    for (let i = 0; i < 400 && (model.state.inFlight.get(uid) ?? 0) === 0; i++) await flush(1);
    expect(model.state.inFlight.get(uid)).toBe(1);
    await c.newMailDispatcher.drain();
    const allowance = model.state.inFlight.get(uid)!;
    await suspend(c);
    w.newMail.subscriptions.splice(0);
    c = boot();
    await c.jobs.resumeAll();
    open();
    await quiesce(c);
    await c.jobs.resumeAll();
    await quiesce(c);

    const asked = model.state.asked.filter((u) => u === uid).length;
    expect(allowance).toBe(1);
    expect(asked).toBeGreaterThanOrEqual(1);
    expect(asked, "asked again without a restart cutting it short").toBeLessThanOrEqual(1 + allowance);
    expect(model.state.maxInFlight).toBeLessThanOrEqual(1);
    expect(tagWrites(w, uid)).toBe(1);
    expect(w.mailbox.tagsOf(uid)).toContain(ATTENTION);
    await c.jobs.dispose();
  });
});

// The adversarial pass (S17): a page killed exactly at the tag write of a message whose verdict is already stored, a split point the property's
// restarts (between deliveries) rarely hit. Encoded as deterministic regressions alongside it.
describe.skipIf(!installed("classification"))("AC-INV-4: constructed: the page dies at the tag write", () => {
  for (const after of [false, true]) {
    it(`a restart after a kill ${after ? "right after" : "right before"} the tag write tags the message without asking the model again`, async () => {
      const { w, model, urgent } = burstWorld(0);
      const uid = w.uids.archive.find((u) => urgent(u))!;
      const mail = crashableMail(w.mailbox);
      const boot = (api?: ThunderbirdMailApi) => w.startBackground({ backgroundModelConcurrency: 1, workSettleGraceMs: 20, ...(api ? { mailApi: api } : {}) });
      const c = boot(mail.api);
      const status = (await c.handleModuleMessage({ type: "tbas.module.classification.status", id: "s" }, true)) as { settings: { revision: number } };
      expect(await c.handleModuleMessage({ type: "tbas.module.classification.enable", id: "e", accounts: approvedAccounts, destination: modelSignature(w.defaultGenerative), revision: status.settings.revision }, true)).toMatchObject({ ok: true });
      // Die at the first tag write of the classifier's tag.
      mail.arm({ when: (method, args) => method === "messages.update" && ((args[1] as { tags?: string[] } | undefined)?.tags ?? []).includes(ATTENTION), after });
      await deliver(w, [uid]);
      for (let i = 0; i < 400 && !mail.crashed(); i++) await flush(1);
      expect(mail.crashed()).toBe(true);
      w.newMail.subscriptions.splice(0);
      await c.jobs.dispose().catch(() => undefined);
      const next = boot();
      await next.jobs.resumeAll();
      await quiesce(next);
      expect(model.state.asked).toEqual([uid]);
      expect(w.mailbox.tagsOf(uid)).toContain(ATTENTION);
      await next.jobs.dispose();
    });
  }
});
