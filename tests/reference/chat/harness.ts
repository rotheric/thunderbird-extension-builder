// The chat over the real stack: the default composition (registry, policy, guarded actions, modules), the shipping Pi agent
// runtime fed recorded provider streams through a stubbed `fetch`, and the fixture mailbox. Only the network and the
// Thunderbird API are doubles.
import { IDBFactory } from "fake-indexeddb";
import { allowAllOrigins } from "../../doubles/origins";
import { compose, type Composition } from "../../../src/composition";
import { ChatSession, type ChatUpdate } from "../../../src/reference/chat";
import type { AgentEvent, JsonValue, Logger, ModelConfig } from "../../../src/domain";
import { READ_PERMISSIONS, type BackgroundAccess } from "../../../src/application";
import { world } from "../../application/onboarding-rig";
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

interface ChatWorldOptions {
  responses: Responder[];
  config?: ModelConfig | null;
  logger?: Logger;
  confirmation?: ScriptedConfirmation;
  mailbox?: FakeMailbox;
  /** The settings storage the composition is built over (fresh when absent): share one to build a second composition over what a first one stored. */
  settingsStorage?: MemorySettingsStorage;
  /** Likewise the IndexedDB (fresh when absent). */
  indexedDB?: IDBFactory;
}

export async function chatWorld(options: ChatWorldOptions = { responses: [] }): Promise<ChatWorld> {
  const standard = standardMailbox();
  const mailbox = options.mailbox ?? standard.mailbox;
  const confirmation = options.confirmation ?? new ScriptedConfirmation(true);
  const net = countingFetch({ [OLLAMA]: options.responses });
  const storage = options.settingsStorage ?? new MemorySettingsStorage();
  storage.data.set("tbas.accounts.active", (await mailbox.accounts.list(false)).map(account => account.id));
  const c = compose({
    alarms: new FakeAlarms(),
    indexedDB: options.indexedDB ?? new IDBFactory(),
    mailApi: mailbox,
    logger: options.logger ?? quietLogger,
    clock: new FakeClock(NOW),
    confirmation,
    settingsStorage: storage,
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

/** Waits until a mounted chat view's Send is on: its destination is drawn (Send is off before, so a turn always carries a destination the user saw). */
export const sendReady = (root: ParentNode): Promise<void> => until(() => root.querySelector("#chat-send")?.hasAttribute("disabled") === false);

/** The text a session streamed to the user, in order, per assistant message id. */
export const deltasOf = (updates: ChatUpdate[]): string[] => updates.flatMap((u) => (u.type === "assistant_delta" ? [u.text] : []));

/** The destination a scripted background reports for `status`. */
export const SCRIPTED_DESTINATION = { signature: { provider: "ollama", model: "recorded-model", endpoint: `${OLLAMA}/v1` }, text: "Ollama, recorded-model at localhost:11434", permitted: true };

export interface ScriptedTurn {
  payload: Record<string, unknown>;
  signal: AbortSignal | undefined;
  /** Streams one run event to the page, as the background's progress (a terminal one too, which the page must not act on). */
  progress(event: AgentEvent): void;
  /** The authoritative answer of the turn request. */
  answer(answer: JsonValue): void;
  /** Streams `event` as progress, and for a terminal event also answers with the outcome it stands for. */
  push(event: AgentEvent): void;
}

/** A page's `BackgroundAccess` the test drives: `status` answers `destination`; each `turn` waits for the test (`turns`). */
export function scriptedBackground(destination: unknown = SCRIPTED_DESTINATION) {
  const turns: ScriptedTurn[] = [];
  const background: Pick<BackgroundAccess, "request"> = {
    request: (type, payload = {}, options = {}) => {
      if (type === "status") return Promise.resolve({ ok: true, destination } as JsonValue);
      return new Promise<JsonValue>((resolve, reject) => {
        const { signal, onProgress } = options;
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        const turn: ScriptedTurn = {
          payload,
          signal,
          progress: (event) => onProgress?.(structuredClone(event) as unknown as JsonValue),
          answer: (a) => resolve(a),
          push: (event) => {
            turn.progress(event);
            if (event.type === "final") resolve({ ok: true, status: "completed", text: event.text, ...(event.incomplete ? { incomplete: event.incomplete } : {}) });
            else if (event.type === "cancelled") resolve({ ok: true, status: "cancelled" });
            else if (event.type === "error") resolve({ ok: true, status: "error", message: event.message, ...(event.failure ? { failure: event.failure as unknown as JsonValue } : {}) });
          },
        };
        turns.push(turn);
      });
    },
  };
  return { background, turns };
}

/** The Space as it runs: a background composition with the chat module and a page composition whose chat view sends it turns (the onboarding rig). */
export function chatPageWorld(options: { responses: Responder[]; config?: ModelConfig | null }) {
  const w = world({ inbox: 0, archive: 0, fetchRoutes: { [OLLAMA]: options.responses } });
  if (options.config !== null) w.configure(options.config ?? OLLAMA_CONFIG);
  w.origins.granted.add("http://localhost/*");
  for (const p of READ_PERMISSIONS) w.mailPermissions.granted.add(p);
  const hello = w.mailbox.add("acct", "/Inbox", { headerMessageId: "hello@example.test", date: Date.UTC(2026, 11, 10), author: "Alice <alice@example.test>", subject: "Hello", size: 10, text: "Hello there" });
  const background = w.startBackground();
  const page = w.startPage();
  /** Only the model requests (a status request contacts nothing). */
  const modelRequests = () => w.fetchDouble.requests.filter((r) => r.url.startsWith(OLLAMA));
  const mount = (target: Element) => page.modules.views().find((v) => v.id === "chat")!.mount(target) as unknown as () => void;
  return { w, background, page, hello, modelRequests, mount };
}
