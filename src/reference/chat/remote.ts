// The page side of a chat turn (S14, E3'): an `AgentAccess` whose runs are the background's `turn` requests. A page composition holds no agent,
// so the run happens in the background under that request's own interactive actions; this side only replays what it streams. The events the
// background sends as progress are replayed in order as the run's events; the request's answer is the run's outcome and is authoritative: its
// terminal event ends the run, and a progress event that arrives after it (or never) changes nothing, so the final text renders once, whole.
// Cancelling the run aborts the request, which asks the background to cancel the turn. The history sent is the newest that fits the request's
// bounds (`fitHistory`), so a long conversation keeps working instead of every turn being refused.
import type { AgentAccess, AgentStart, BackgroundAccess, ModelSignature } from "../../application";
import type { AgentEvent, AgentFailure, AgentHistoryMessage, AgentRun, AgentRunResult, JsonValue } from "../../domain";
import { ChatTurnError, describeError, describeRefusal, type ErrorView } from "./errors";
import { MAX_HISTORY_CHARS, MAX_HISTORY_MESSAGES } from "./requests";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string";

/** A run event the background streamed, checked field by field (it is JSON from another context). */
function parseEvent(data: JsonValue): AgentEvent | undefined {
  if (!isRecord(data)) return undefined;
  switch (data.type) {
    case "delta":
      return str(data.text) ? { type: "delta", text: data.text } : undefined;
    case "tool_start":
      return str(data.toolCallId) && str(data.name) && isRecord(data.args) ? { type: "tool_start", toolCallId: data.toolCallId, name: data.name, args: data.args } : undefined;
    case "tool_end":
      return str(data.toolCallId) && str(data.name) && str(data.text) && typeof data.isError === "boolean" ? { type: "tool_end", toolCallId: data.toolCallId, name: data.name, text: data.text, isError: data.isError } : undefined;
    default:
      // The terminal events come with the answer; one streamed as progress is not acted on.
      return undefined;
  }
}

function parseFailure(v: unknown): AgentFailure | undefined {
  if (!isRecord(v) || !str(v.kind) || !str(v.provider) || !str(v.detail)) return undefined;
  return { kind: v.kind as AgentFailure["kind"], provider: v.provider as AgentFailure["provider"], detail: v.detail, ...(typeof v.status === "number" ? { status: v.status } : {}), ...(str(v.hint) ? { hint: v.hint } : {}) };
}

function parseView(v: unknown): ErrorView | undefined {
  if (!isRecord(v) || !["model", "tool", "setup", "unexpected"].includes(v.source as string) || !str(v.name) || !str(v.cause) || !str(v.hint) || v.hint === "") return undefined;
  return { source: v.source as ErrorView["source"], name: v.name, cause: v.cause, hint: v.hint };
}

/** The answer of a turn: the run's outcome, or why it did not run (thrown as the error the session shows). */
function outcomeOf(answer: JsonValue, provider: ModelSignature["provider"] | undefined): AgentRunResult {
  if (!isRecord(answer)) throw new ChatTurnError(describeRefusal("malformed answer", provider));
  if (answer.ok !== true) {
    const view = answer.error === "start_failed" ? parseView(answer.view) : undefined;
    throw new ChatTurnError(view ?? describeRefusal(str(answer.error) ? answer.error : "malformed answer", provider));
  }
  if (answer.status === "completed" && str(answer.text)) return { status: "completed", text: answer.text, ...(answer.incomplete === "length" ? { incomplete: "length" as const } : {}) };
  if (answer.status === "cancelled") return { status: "cancelled", text: "" };
  if (answer.status === "error") {
    const failure = parseFailure(answer.failure);
    return { status: "error", text: "", errorMessage: str(answer.message) ? answer.message : "error", ...(failure ? { failure } : {}) };
  }
  throw new ChatTurnError(describeRefusal("malformed answer", provider));
}

/**
 * The newest completed turns that fit what one turn request may carry (AC-HARD-7): at most `limits.messages` messages of at most `limits.chars`
 * characters together, the oldest dropped first. A message is never cut, and what is kept starts at a question, so no turn is split. The
 * current question travels apart from the history and is never dropped.
 */
export function fitHistory(history: readonly AgentHistoryMessage[], limits = { messages: MAX_HISTORY_MESSAGES, chars: MAX_HISTORY_CHARS }): AgentHistoryMessage[] {
  let start = history.length;
  let chars = 0;
  while (start > 0 && history.length - start < limits.messages && chars + history[start - 1]!.text.length <= limits.chars) chars += history[--start]!.text.length;
  while (start < history.length && history[start]!.role !== "user") start++;
  return history.slice(start);
}

/** The terminal event of an outcome. */
const terminalOf = (result: AgentRunResult): AgentEvent =>
  result.status === "completed"
    ? { type: "final", text: result.text, ...(result.incomplete ? { incomplete: result.incomplete } : {}) }
    : result.status === "cancelled"
      ? { type: "cancelled" }
      : { type: "error", message: result.errorMessage ?? "error", ...(result.failure ? { failure: result.failure } : {}) };

/** An ordered event stream with one consumer: pushed events wait until read; `end` delivers its event last and closes. */
function eventStream(): { events: AsyncIterable<AgentEvent>; push(event: AgentEvent): void; end(event: AgentEvent): void } {
  const pending: AgentEvent[] = [];
  let waiting: ((step: IteratorResult<AgentEvent>) => void) | undefined;
  let closed = false;
  const deliver = (event: AgentEvent) => {
    if (waiting) {
      const wake = waiting;
      waiting = undefined;
      wake({ value: event, done: false });
    } else pending.push(event);
  };
  return {
    push: (event) => {
      if (!closed) deliver(event);
    },
    end: (event) => {
      if (closed) return;
      deliver(event);
      closed = true;
    },
    events: {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          const event = pending.shift();
          if (event !== undefined) return Promise.resolve({ value: event, done: false });
          if (closed) return Promise.resolve({ value: undefined, done: true });
          return new Promise<IteratorResult<AgentEvent>>((resolve) => (waiting = resolve));
        },
      }),
    },
  };
}

/**
 * The chat's agent in a page: `start` sends the turn (the question, the history that fits and the destination the page showed: `destination`
 * must answer what the page has drawn, never a status read after the click (AC-HARD-1); the background's own
 * instructions are used, not `systemPrompt`). It resolves with the run once the background reports its first event or answers; a turn the
 * background refused or could not start rejects with what to show (`ChatTurnError`). `request.actions` are the page's and are not sent: the
 * background runs every tool call under the request's own interactive actions.
 */
export function remoteAgent(background: Pick<BackgroundAccess, "request">, destination: () => Promise<ModelSignature | null>): AgentAccess {
  return {
    async start(request: AgentStart): Promise<AgentRun> {
      request.signal?.throwIfAborted();
      const shown = await destination();
      request.signal?.throwIfAborted();
      const controller = new AbortController();
      const abort = () => controller.abort();
      request.signal?.addEventListener("abort", abort, { once: true });
      const stream = eventStream();
      let ended = false;
      let started!: () => void;
      const running = new Promise<void>((resolve) => (started = resolve));
      const answer = background.request("turn", { text: request.prompt, history: fitHistory(request.history ?? []).map((m) => ({ role: m.role, text: m.text })), destination: shown === null ? null : { provider: shown.provider, model: shown.model, endpoint: shown.endpoint } }, {
        signal: controller.signal,
        onProgress: (data) => {
          const event = ended ? undefined : parseEvent(data);
          if (event === undefined) return;
          started();
          stream.push(event);
        },
      });
      const result = answer.then(
        (a) => outcomeOf(a, shown?.provider),
        (error: unknown): AgentRunResult => {
          if (controller.signal.aborted) return { status: "cancelled", text: "" };
          throw new ChatTurnError(describeError(error));
        },
      );
      const settled = result.then(
        (r) => ({ ok: true as const, r }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      // Started by its first event, or by its answer: a turn that ends without one never streamed anything.
      const first = await Promise.race([running.then(() => undefined), settled]);
      void settled.then((s) => {
        ended = true;
        request.signal?.removeEventListener("abort", abort);
        stream.end(s.ok ? terminalOf(s.r) : { type: "error", message: s.error instanceof Error ? s.error.message : String(s.error) });
      });
      if (first !== undefined && !first.ok) throw first.error;
      result.catch(() => undefined);
      return { events: stream.events, result, cancel: abort };
    },
  };
}
