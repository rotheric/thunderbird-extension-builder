// One chat conversation, without a DOM (the view renders its updates; tests drive it directly). A turn is one agent run:
// the earlier turns travel as the run's history, so the model sees them, and `fitTurn` keeps the newest question when the
// transcript outgrows the context budget. Only a turn that completed enters the history: an answer the model cut off at its output limit (S7.1)
// is shown as cut off and does not, so the next turn never builds on it as if it were whole.
//
// Stop (AC-CHAT-2): `stop()` takes effect at once and on its own authority. It flips the turn's `stopped` flag before anything
// else; from that moment no update from the run is delivered, whether the runtime has already queued it or is still producing
// it, and the status is `stopped`. It also cancels the run, which aborts the model request and any running tool.
import type { AgentAccess, GuardedActions } from "../../application";
import type { AgentEvent, AgentHistoryMessage, AgentRun, Logger } from "../../domain";
import { describeError, describeModelFailure, describeToolFailure, type ErrorView } from "./errors";
import { chatInstructions } from "./prompts";

export type ChatStatus = "idle" | "working" | "done" | "incomplete" | "stopped" | "failed";

/** What the chat says of an answer the model cut off at its output limit. */
export const CUT_OFF_TEXT = "The reply was cut off (the model hit its output limit).";

export type ChatUpdate =
  | { type: "status"; status: ChatStatus; detail: string }
  | { type: "user"; text: string }
  | { type: "assistant_start"; id: number }
  | { type: "assistant_delta"; id: number; text: string }
  | { type: "assistant_end"; id: number; text: string; outcome: AssistantOutcome }
  | { type: "tool_start"; id: number; name: string; args: Record<string, unknown> }
  | { type: "tool_end"; id: number; name: string; text: string; ok: boolean; failure?: ErrorView }
  | { type: "error"; error: ErrorView }
  | { type: "reset" };

type AssistantOutcome = "complete" | "incomplete" | "stopped" | "failed";

export interface ChatSessionDeps {
  agent: AgentAccess;
  /** The caller's own (interactive) actions: every tool call of every turn runs under them. */
  actions: GuardedActions;
  logger?: Logger;
}

const STATUS_TEXT: Readonly<Record<ChatStatus, string>> = Object.freeze({ idle: "Ready.", working: "Working...", done: "Done.", incomplete: CUT_OFF_TEXT, stopped: "Stopped.", failed: "Failed." });

interface Turn {
  stopped: boolean;
  run?: AgentRun;
  /** Resolves when `stop()` is called, so a wait on the run's next event never outlives the stop. */
  stopSignal: Promise<"stopped">;
  stop: () => void;
  /** Aborted by `stop()`: reaches `AgentAccess.start`, so a stop during the model binding sends nothing to the model. */
  abort: AbortController;
}

export class ChatSession {
  readonly #deps: ChatSessionDeps;
  readonly #history: AgentHistoryMessage[] = [];
  readonly #listeners = new Set<(update: ChatUpdate) => void>();
  #status: ChatStatus = "idle";
  #turn: Turn | undefined;
  #nextId = 1;
  /** The assistant message being streamed (its text so far), if one is open. */
  #open: { id: number; text: string } | undefined;

  constructor(deps: ChatSessionDeps) {
    this.#deps = deps;
  }

  get status(): ChatStatus {
    return this.#status;
  }

  get busy(): boolean {
    return this.#turn !== undefined;
  }

  /** The completed turns the next request will carry (a copy). */
  get history(): AgentHistoryMessage[] {
    return this.#history.map((m) => ({ ...m }));
  }

  subscribe(listener: (update: ChatUpdate) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Starts a new conversation. Ignored while a turn is running (stop it first). */
  reset(): void {
    if (this.#turn) return;
    this.#history.length = 0;
    this.#open = undefined;
    this.#emit({ type: "reset" });
    this.#setStatus("idle", STATUS_TEXT.idle);
  }

  /** Stops the running turn. Idempotent; a no-op when none runs. */
  stop(): void {
    const turn = this.#turn;
    if (!turn || turn.stopped) return;
    turn.stopped = true;
    turn.abort.abort();
    turn.stop();
    // Cancelling aborts the model request and every running tool (the signal the registry passes a handler).
    try {
      turn.run?.cancel();
    } catch (error) {
      this.#deps.logger?.warn("cancelling the chat run failed", { error });
    }
    this.#closeOpen("stopped");
    this.#setStatus("stopped", STATUS_TEXT.stopped);
    // The turn is over for the user: a new one may start at once. What is left of the old run is ignored (its flag is set) and
    // cannot touch the new turn: every update below checks its own turn's flag first.
    this.#turn = undefined;
  }

  /** Runs one turn; resolves when it has ended (completed, stopped or failed). Ignored while a turn is running or for empty text. */
  async send(raw: string): Promise<void> {
    const text = raw.trim();
    if (text === "" || this.#turn) return;
    let stop!: () => void;
    const stopSignal = new Promise<"stopped">((resolve) => {
      stop = () => resolve("stopped");
    });
    const turn: Turn = { stopped: false, stopSignal, stop, abort: new AbortController() };
    this.#turn = turn;
    const { logger } = this.#deps;
    // Counts and outcomes only: the question, the answer and the mail text never reach the log.
    logger?.info("chat turn started", { historyMessages: this.#history.length });
    this.#emit({ type: "user", text });
    this.#setStatus("working", "Thinking...", turn);
    /** The entry id of each tool call still running, by the model's call id: parallel calls finish in any order. */
    const running = new Map<string, number>();
    try {
      let run: AgentRun;
      try {
        run = await this.#deps.agent.start({ systemPrompt: chatInstructions(), history: this.history, prompt: text, actions: this.#deps.actions, signal: turn.abort.signal });
      } catch (error) {
        this.#fail(describeError(error), turn);
        return;
      }
      turn.run = run;
      if (turn.stopped) {
        run.cancel(); // stopped while the run was starting: nothing of it is shown
        return;
      }
      const iterator = run.events[Symbol.asyncIterator]();
      for (;;) {
        const step = await Promise.race([iterator.next(), turn.stopSignal]);
        if (turn.stopped || step === "stopped" || step.done) break;
        if (this.#handle(turn, step.value, text, running)) break;
      }
      if (this.#live(turn) && this.#status === "working") this.#fail({ source: "unexpected", name: "Chat", cause: "The run ended without an answer.", hint: "Send the message again." }, turn);
    } finally {
      if (this.#turn === turn) this.#turn = undefined;
      logger?.info("chat turn ended", { status: turn.stopped ? "stopped" : this.#status });
    }
  }

  /** Whether `turn` is still the running one: a stop (or a newer turn) ends a turn's right to touch the transcript. */
  #live(turn: Turn): boolean {
    return this.#turn === turn && !turn.stopped;
  }

  /**
   * Applies one run event; returns true when it was the run's terminal one or the turn is no longer live. A listener may call
   * `stop()` from inside any update this emits, so every step re-checks that the turn is still live before it changes anything.
   */
  #handle(turn: Turn, event: AgentEvent, question: string, running: Map<string, number>): boolean {
    switch (event.type) {
      case "delta": {
        if (!this.#open) {
          this.#open = { id: this.#nextId++, text: "" };
          this.#emit({ type: "assistant_start", id: this.#open.id }, turn);
        }
        if (!this.#open) return true;
        this.#open.text += event.text;
        this.#emit({ type: "assistant_delta", id: this.#open.id, text: event.text }, turn);
        this.#setStatus("working", "Answering...", turn);
        return !this.#live(turn);
      }
      case "tool_start": {
        this.#closeOpen("complete", undefined, turn);
        const id = this.#nextId++;
        running.set(event.toolCallId, id);
        this.#emit({ type: "tool_start", id, name: event.name, args: event.args }, turn);
        this.#setStatus("working", `Running ${event.name}...`, turn);
        return !this.#live(turn);
      }
      case "tool_end": {
        const id = running.get(event.toolCallId) ?? this.#nextId++;
        running.delete(event.toolCallId);
        this.#emit({ type: "tool_end", id, name: event.name, text: event.text, ok: !event.isError, ...(event.isError ? { failure: describeToolFailure(event.name, event.text) } : {}) }, turn);
        this.#setStatus("working", "Thinking...", turn);
        return !this.#live(turn);
      }
      case "final": {
        // The final answer is what the model's last message said; the streamed deltas should add up to it, and when they
        // do not the answer is shown as it was finally given.
        const outcome = event.incomplete === undefined ? "complete" : "incomplete";
        if (this.#open) this.#closeOpen(outcome, event.text, turn);
        else if ((event.text !== "" || outcome === "incomplete") && this.#live(turn)) {
          const id = this.#nextId++;
          this.#emit({ type: "assistant_start", id }, turn);
          this.#emit({ type: "assistant_end", id, text: event.text, outcome }, turn);
        }
        if (!this.#live(turn)) return true;
        if (outcome === "incomplete") {
          this.#setStatus("incomplete", STATUS_TEXT.incomplete, turn);
          return true;
        }
        if (event.text.trim() !== "") this.#history.push({ role: "user", text: question }, { role: "assistant", text: event.text });
        this.#setStatus("done", STATUS_TEXT.done, turn);
        return true;
      }
      case "cancelled":
        this.#closeOpen("stopped", undefined, turn);
        this.#setStatus("stopped", STATUS_TEXT.stopped, turn);
        return true;
      case "error": {
        const view = event.failure ? describeModelFailure(event.failure) : { source: "unexpected" as const, name: "Chat", cause: event.message, hint: "Send the message again. If it keeps failing, check the model settings." };
        if (event.failure) this.#deps.logger?.warn("chat run failed", { kind: event.failure.kind, provider: event.failure.provider, ...(event.failure.status === undefined ? {} : { status: event.failure.status }) });
        this.#fail(view, turn);
        return true;
      }
    }
  }

  /** Shows a failure and ends the turn as failed. With `turn`, only while that turn is still live. */
  #fail(error: ErrorView, turn: Turn): void {
    this.#closeOpen("failed", undefined, turn);
    this.#emit({ type: "error", error }, turn);
    this.#setStatus("failed", STATUS_TEXT.failed, turn);
  }

  #closeOpen(outcome: AssistantOutcome, text?: string, turn?: Turn): void {
    const open = this.#open;
    if (!open || (turn && !this.#live(turn))) return;
    this.#open = undefined;
    this.#emit({ type: "assistant_end", id: open.id, text: text ?? open.text, outcome }, turn);
  }

  #setStatus(status: ChatStatus, detail: string, turn?: Turn): void {
    if (turn && !this.#live(turn)) return;
    this.#status = status;
    this.#emit({ type: "status", status, detail }, turn);
  }

  /** With `turn`, delivered only while that turn is live. */
  #emit(update: ChatUpdate, turn?: Turn): void {
    if (turn && !this.#live(turn)) return;
    for (const listener of [...this.#listeners]) {
      try {
        listener(update);
      } catch (error) {
        this.#deps.logger?.error("a chat listener failed", { error });
      }
    }
  }
}
