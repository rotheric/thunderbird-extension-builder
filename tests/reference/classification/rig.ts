// The classifier over the real stack: the default composition (with the classification module), the shipping Pi model client fed by a
// stubbed `fetch`, the fixture mailbox, the S10 world's permission and new-mail doubles. A model double reads the email between `<item>`
// and `</item>` and answers the classifier's schema the way a model told "does this need attention?" would.
import { modelSignature, TAG_PERMISSIONS } from "../../../src/application";
import type { Composition, CompositionOverrides } from "../../../src/composition";
import type { MailFolderRef, MailRef } from "../../../src/domain";
import type { RecordedRequest } from "../../adapters/pi/recorded";
import { sse, streamResponse } from "../../adapters/pi/recorded";
import { folder, refsOf, world, type World, type WorldOptions } from "../../application/onboarding-rig";

export const GEN_ORIGIN = "https://gen.example.test";

/** The email the classifier sent (between the item markers), or undefined for a request that carries none. */
export function itemOf(request: RecordedRequest): string | undefined {
  const messages = (request.body?.messages ?? []) as Array<{ role: string; content: unknown }>;
  for (const m of messages) {
    const text = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p: { text?: string }) => p.text ?? "").join("") : "";
    const hit = /<item>\n([\s\S]*?)\n<\/item>/.exec(text);
    if (hit) return hit[1];
  }
  return undefined;
}

export const textReply = (text: string): Response => streamResponse([sse.role(), sse.text(text), sse.finish("stop"), sse.usage(), sse.done()]);

/**
 * Answers `matches: true` when the email contains "URGENT", an invalid reply when it contains "GARBAGE", `false` otherwise. `delayMs`
 * keeps each call in flight a while; `inFlight`/`maxInFlight` count the model calls being answered at once.
 */
export function attentionModel(options: { delayMs?: number } = {}) {
  const state = { inFlight: 0, maxInFlight: 0, calls: 0, items: [] as string[] };
  const responder = async (request: RecordedRequest, signal: AbortSignal | undefined): Promise<Response> => {
    state.calls++;
    state.inFlight++;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    try {
      if (options.delayMs) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, options.delayMs);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new DOMException("aborted", "AbortError"));
          }, { once: true });
        });
      }
      const item = itemOf(request) ?? "";
      state.items.push(item);
      if (item.includes("GARBAGE")) return textReply("I would rather not say.");
      const attention = item.includes("URGENT");
      return textReply(JSON.stringify({ matches: attention, reason: attention ? "asks for an urgent reply" : "only informs" }));
    } finally {
      state.inFlight--;
    }
  };
  return { state, responder };
}

export type ClassifierWorld = World & { model: ReturnType<typeof attentionModel> };

/** A world with a generative model configured and granted, read and tag permissions granted, and an Archive full of mail. */
export function classifierWorld(options: WorldOptions & { delayMs?: number; responder?: (request: RecordedRequest, signal: AbortSignal | undefined) => Response | Promise<Response> } = {}): ClassifierWorld {
  const model = attentionModel(options.delayMs === undefined ? {} : { delayMs: options.delayMs });
  const w = world({ ...options, fetchRoutes: { [GEN_ORIGIN]: options.responder ?? model.responder, ...(options.fetchRoutes ?? {}) } });
  w.configure(w.defaultGenerative);
  w.origins.granted.add(`${GEN_ORIGIN}/*`);
  for (const p of TAG_PERMISSIONS) w.mailPermissions.granted.add(p);
  return Object.assign(w, { model });
}

export const ARCHIVE = folder("acct", "/Archive");
export const INBOX = folder("acct", "/Inbox");

export function testAccounts(folders: MailFolderRef[]) {
  return [...new Set(folders.map(f => f.accountId))].map(accountId => ({
    accountId, folders: folders.filter(f => f.accountId === accountId), enabled: true,
    rules: [{ tagKey: "tbas_attention", prompt: "Match urgent requests", enabled: true }],
  }));
}

/** The page's Enable, without the page: the trusted request the settings section sends after the tag permissions were granted. */
export async function enable(w: World, c: Composition, folders: MailFolderRef[], revision?: number): Promise<any> {
  const status = (await c.handleModuleMessage({ type: "tbas.module.classification.status", id: "s" }, true)) as any;
  return c.handleModuleMessage({ type: "tbas.module.classification.enable", id: "e", accounts: testAccounts(folders), destination: modelSignature(w.defaultGenerative), revision: revision ?? status.settings.revision }, true);
}

export async function status(c: Composition): Promise<any> {
  return c.handleModuleMessage({ type: "tbas.module.classification.status", id: "s" }, true);
}

/** Thunderbird delivers new mail: one event per folder with the refs of the given messages. */
export async function deliver(w: World, uids: number[]): Promise<MailRef[]> {
  const refs = await refsOf(w, uids);
  const byFolder = new Map<string, MailRef[]>();
  for (const r of refs) byFolder.set(JSON.stringify([r.accountId, r.folderPath]), [...(byFolder.get(JSON.stringify([r.accountId, r.folderPath])) ?? []), r]);
  for (const [key, list] of byFolder) {
    const [accountId, path] = JSON.parse(key) as [string, string];
    // The event's refs carry no copy count (the adapter issues them from the event's headers).
    w.newMail.emit({ folder: { accountId, path }, refs: list.map(({ copies: _uncounted, ...r }) => r) });
  }
  return refs;
}

/** Waits for the dispatcher, the runner and the stores to come to rest. */
export async function quiesce(c: Composition, rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await c.newMailDispatcher.drain();
    await c.jobs.idle();
    for (let j = 0; j < 10; j++) await new Promise((r) => setTimeout(r, 0));
  }
}

export const start = (w: World, extra: CompositionOverrides = {}): Composition => w.startBackground(extra);

/** The tags of a fixture message now. */
export const tagsOf = (w: World, uid: number): string[] => w.mailbox.tagsOf(uid);
