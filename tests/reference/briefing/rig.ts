// The briefing over the real stack: the default composition (with the briefing module), the shipping Pi model client fed by a stubbed `fetch`, the
// fixture mailbox. The model double tells the two prompts apart: a summary request is answered with a summary of the email between `<item>` and
// `</item>`; a synthesis request groups the numbered entries by their thread hint (or answers what the test recorded).
import { expect } from "vitest";
import { READ_PERMISSIONS, modelSignature } from "../../../src/application";
import type { Composition } from "../../../src/composition";
import type { FixtureMessage } from "../../doubles/mailbox";
import type { RecordedRequest } from "../../adapters/pi/recorded";
import { sse, streamResponse } from "../../adapters/pi/recorded";
import { world, type World } from "../../application/onboarding-rig";
import { SUMMARIZE_CHUNK } from "../../../src/reference/briefing/briefing";

export const GEN_ORIGIN = "https://gen.example.test";
export const NOW = Date.UTC(2026, 11, 10, 12);
export const DAY = 24 * 60 * 60 * 1000;

export const textReply = (text: string): Response => streamResponse([sse.role(), sse.text(text), sse.finish("stop"), sse.usage(), sse.done()]);

/**
 * A gate for `hold`: every held summary waits until `open()`, or rejects as a real fetch does once its signal aborts. `signals` are the held
 * requests' signals, in arrival order.
 */
export function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const signals: Array<AbortSignal | undefined> = [];
  const hold = (signal: AbortSignal | undefined) => {
    signals.push(signal);
    return new Promise<void>((resolve, reject) => {
      void opened.then(resolve);
      const abort = () => reject(new DOMException("The operation was aborted.", "AbortError"));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  };
  return { hold, open, signals };
}

/** The user content of a request (the data between the item markers). */
export function itemOf(request: RecordedRequest): string {
  const messages = (request.body?.messages ?? []) as Array<{ role: string; content: unknown }>;
  for (const m of messages) {
    const text = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p: { text?: string }) => p.text ?? "").join("") : "";
    const hit = /<item>\n([\s\S]*?)\n<\/item>/.exec(text);
    if (hit) return hit[1]!;
  }
  return "";
}

export const isSynthesis = (request: RecordedRequest): boolean => JSON.stringify(request.body ?? {}).includes("inbox briefing from the numbered emails");

/** The default synthesis: one development per thread hint, one item citing every entry of that thread. */
export function groupByThread(input: string): string {
  const threads = new Map<string, number[]>();
  for (const hit of input.matchAll(/^\[(\d+)\] Thread: (.*)$/gm)) threads.set(hit[2]!, [...(threads.get(hit[2]!) ?? []), Number(hit[1])]);
  return JSON.stringify({ developments: [...threads].map(([thread, sources]) => ({ title: thread, items: [{ text: `What happened in ${thread}.`, sources }] })) });
}

export interface BriefingModel {
  summaries: string[];
  syntheses: string[];
}

/** What a test can change in the model double: `synthesis` overrides the synthesis answer; `hold` is awaited before a summary is answered. */
export interface BriefingModelOptions {
  synthesis?: (input: string) => string;
  hold?: (signal: AbortSignal | undefined) => Promise<void>;
}

/** Summaries name the subject; an email containing "GARBAGE" gets an answer that never validates. */
export function briefingModel(options: BriefingModelOptions = {}) {
  const state: BriefingModel = { summaries: [], syntheses: [] };
  const responder = async (request: RecordedRequest, signal?: AbortSignal): Promise<Response> => {
    const item = itemOf(request);
    if (isSynthesis(request)) {
      state.syntheses.push(item);
      return textReply((options.synthesis ?? groupByThread)(item));
    }
    state.summaries.push(item);
    if (options.hold) await options.hold(signal);
    if (item.includes("GARBAGE")) return textReply("not json");
    const subject = /^Subject: (.*)$/m.exec(item)?.[1] ?? "";
    return textReply(JSON.stringify({ summary: `summary of ${subject}` }));
  };
  return { state, responder };
}

export type BriefingWorld = World & { model: ReturnType<typeof briefingModel>["state"]; add: (message: Partial<FixtureMessage> & { subject: string; date: number }) => number };

/** A world with a generative model configured and granted, the read permissions granted, an empty inbox and the clock at `NOW`. */
export function briefingWorld(options: BriefingModelOptions = {}): BriefingWorld {
  const model = briefingModel(options);
  const w = world({ inbox: 0, archive: 0, fetchRoutes: { [GEN_ORIGIN]: model.responder } });
  w.configure(w.defaultGenerative);
  w.origins.granted.add(`${GEN_ORIGIN}/*`);
  for (const p of READ_PERMISSIONS) w.mailPermissions.granted.add(p);
  w.clock.time = NOW;
  // The world's one message in the other account's inbox: this fixture starts with empty inboxes.
  for (const uid of w.uids.other) w.mailbox.delete(uid);
  let n = 0;
  const add = (message: Partial<FixtureMessage> & { subject: string; date: number }) => {
    n++;
    return w.mailbox.add("acct", "/Inbox", { headerMessageId: `b${n}@x.test`, author: "Ann <ann@x.test>", size: 100 + n, text: `Body of ${message.subject} BODY-SENTINEL`, read: false, ...message });
  };
  return Object.assign(w, { model: model.state, add });
}

export const destination = (w: World) => modelSignature(w.defaultGenerative) as unknown as Record<string, unknown>;

let ids = 0;
export const ask = (c: Composition, type: string, payload: Record<string, unknown> = {}): Promise<any> => c.handleModuleMessage({ ...payload, type: `tbas.module.briefing.${type}`, id: `b-${++ids}` }, true);

/** A whole briefing as the view drives it: plan, summarize in chunks when the plan needs summaries, synthesize, and accept what it drew. */
export async function brief(w: World, c: Composition, scope: Record<string, unknown>, options: { budget?: number; accept?: boolean } = {}): Promise<{ plan: any; steps: any[]; answer: any }> {
  const planned = await ask(c, "plan", { scope, ...(options.budget === undefined ? {} : { budget: options.budget }) });
  if (planned.ok !== true) return { plan: planned, steps: [], answer: planned };
  const { plan } = planned;
  const refs = plan.messages.map((m: { ref: unknown }) => m.ref);
  const steps: any[] = [];
  if (plan.mode === "summaries") for (let i = 0; i < refs.length; i += SUMMARIZE_CHUNK) steps.push(await ask(c, "summarize", { planId: plan.id, refs: refs.slice(i, i + SUMMARIZE_CHUNK), destination: destination(w) }));
  const answer = await ask(c, "synthesize", { planId: plan.id, destination: destination(w) });
  if (answer.ok === true && options.accept !== false) expect(await ask(c, "accept", { planId: plan.id })).toEqual({ ok: true });
  return { plan, steps, answer };
}
