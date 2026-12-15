// The chat over the real stack: the default composition (registry, policy, guarded actions, modules), the shipping Pi agent
// runtime fed recorded provider streams through a stubbed `fetch`, and the fixture mailbox. Only the network and the
// Thunderbird API are doubles.
import { IDBFactory } from "fake-indexeddb";
import { allowAllOrigins } from "../../doubles/origins";
import { compose, type Composition } from "../../../src/composition";
import { ChatSession, type ChatUpdate } from "../../../src/reference/chat";
import type { Logger, ModelConfig } from "../../../src/domain";
import { countingFetch, type CountingFetch, type Responder } from "../../adapters/models/fetch-double";
import { sse, streamResponse } from "../../adapters/pi/recorded";
import { FakeMailbox, standardMailbox } from "../../doubles/mailbox";
import { FakeAlarms, FakeClock, ScriptedConfirmation } from "../../doubles/ports";
import { MemorySettingsStorage } from "../../doubles/settings-storage";

/** The day the fixture mailbox lives on: "last N days" is counted from here. */
export const NOW = Date.UTC(2026, 11, 14, 12);
export const OLLAMA = "http://localhost:11434";
export const quietLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
export const OLLAMA_CONFIG: ModelConfig = { provider: "ollama", baseUrl: `${OLLAMA}/v1`, model: "recorded-model", maxRetries: 0 };

/** A model turn that streams `chunks` as text deltas and stops. */
export const textTurn = (chunks: string[]): Responder => () => streamResponse([sse.role(), ...chunks.map((c) => sse.text(c)), sse.finish("stop"), sse.usage(), sse.done()]);
/** A model turn that calls `tool` with `args` (after streaming `chunks` of text, if any). */
export const toolTurn = (tool: string, args: unknown, chunks: string[] = []): Responder => () =>
  streamResponse([sse.role(), ...chunks.map((c) => sse.text(c)), sse.toolCallStart("call_1", tool, JSON.stringify(args)), sse.finish("tool_calls"), sse.usage(), sse.done()]);

export interface ChatWorld {
  c: Composition;
  mailbox: FakeMailbox;
  uids: ReturnType<typeof standardMailbox>["uids"];
  net: CountingFetch;
  confirmation: ScriptedConfirmation;
  /** A session over the composition's agent access and a fresh interactive scope (as a mounted view has). */
  session(logger?: Logger): ChatSession;
  updates(session: ChatSession): ChatUpdate[];
}

export async function chatWorld(options: { responses: Responder[]; config?: ModelConfig | null; logger?: Logger; confirmation?: ScriptedConfirmation; mailbox?: FakeMailbox } = { responses: [] }): Promise<ChatWorld> {
  const standard = standardMailbox();
  const mailbox = options.mailbox ?? standard.mailbox;
  const confirmation = options.confirmation ?? new ScriptedConfirmation(true);
  const net = countingFetch({ [OLLAMA]: options.responses });
  const c = compose({
    alarms: new FakeAlarms(),
    indexedDB: new IDBFactory(),
    mailApi: mailbox,
    logger: options.logger ?? quietLogger,
    clock: new FakeClock(NOW),
    confirmation,
    settingsStorage: new MemorySettingsStorage(),
    fetch: net.fetch,
    origins: allowAllOrigins,
    sleep: async () => {},
  });
  if (options.config !== null) await c.models.settings.set("generative", options.config ?? OLLAMA_CONFIG);
  return {
    c,
    mailbox,
    uids: standard.uids,
    net,
    confirmation,
    session: (logger) => new ChatSession({ agent: c.context.agent, actions: c.guarded.interactive(), ...(logger ? { logger } : {}) }),
    updates: (session) => {
      const out: ChatUpdate[] = [];
      session.subscribe((u) => out.push(u));
      return out;
    },
  };
}

export const settle = (ms = 20) => new Promise<void>((r) => setTimeout(r, ms));

/** Waits until `check` holds (polling), or fails after `ms`. */
export async function until(check: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not reached in time");
    await settle(5);
  }
}

/** The text a session streamed to the user, in order, per assistant message id. */
export const deltasOf = (updates: ChatUpdate[]): string[] => updates.flatMap((u) => (u.type === "assistant_delta" ? [u.text] : []));
