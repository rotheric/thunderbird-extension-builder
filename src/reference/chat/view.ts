// Only assistant replies use Markdown. Tool output and user input remain plain text.
// A page holds no agent (E3'): each turn, started by the user's Send, is the background's `turn` request
// (`remoteAgent`), which runs every tool call under that request's own interactive actions and streams the run back. The model the turn may use is
// the one the view shows (`status`): the turn carries the signature the view has drawn (never one a refresh still reads, AC-HARD-1), and the
// background refuses it when another one is configured by then, or is saved before any of its model requests.
import { renderReply } from "./markdown";
import { listedSources } from "./tools";
import { bindReadPermission, actionBar, button, disclosure, field, h, settingsLink } from "../../presentation/dom";
import type { BackgroundAccess, GuardedActions, ModelSignature } from "../../application";
import type { JsonValue, Logger } from "../../domain";
import type { ErrorView } from "./errors";
import { remoteAgent } from "./remote";
import { CUT_OFF_TEXT, ChatSession, type ChatUpdate } from "./session";

export interface ChatViewDeps {
  /** The module's background: `status` (the destination) and `turn` (one agent turn) requests. */
  background: Pick<BackgroundAccess, "request">;
  /** Whether `READ_PERMISSIONS` are already granted; asks for nothing. Optional: without it a page keeps its grant control visible. */
  hasReadAccess?: () => Promise<boolean>;
  /** Requests `READ_PERMISSIONS` (the read tools need them; the user grants them with a click, so the gesture is live). */
  requestReadAccess: () => Promise<{ granted: boolean; message: string }>;
  logger?: Logger;
}

type El = HTMLElement;

function el<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, attrs: Record<string, string> = {}, text?: string): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

/** What a tool call's arguments and result show of themselves: enough to follow the run, not a dump of a whole message. */
const MAX_SHOWN_CHARS = 1_500;
const shown = (text: string): string => (text.length > MAX_SHOWN_CHARS ? `${text.slice(0, MAX_SHOWN_CHARS)}...` : text);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The destination a `status` answer names: its signature (sent with each turn) and its line; `null` when none is configured or it is unreadable. */
function destinationOf(answer: JsonValue): { signature: ModelSignature; text: string; permitted: boolean } | null {
  const d = isRecord(answer) && answer.ok === true ? answer.destination : undefined;
  if (!isRecord(d) || !isRecord(d.signature) || typeof d.text !== "string") return null;
  return { signature: d.signature as unknown as ModelSignature, text: d.text, permitted: d.permitted === true };
}

export function renderChatView(target: Element, deps: ChatViewDeps, actions: GuardedActions): () => void {
  const doc = target.ownerDocument;
  const lifetime = new AbortController();
  const destinationLine = el(doc, "p", { id: "chat-destination" }, "Checking the model settings...");
  /**
   * The signature of the destination line as drawn, set with the line: a turn sent while a refresh is pending carries what the user sees, never
   * what the refresh will draw. Send is off while there is none (before the first line is drawn, and while the line says no model is configured
   * or the settings could not be read), so a turn always carries a destination the user saw.
   */
  let rendered: ModelSignature | null = null;
  /** The latest read: an older one that answers after it draws nothing, so the line and `rendered` are never set back to what it read. */
  let generation = 0;
  /** Reads the destination again (at mount, after every turn, and when the message box is focused while none is drawn, so the user can recover). */
  const refreshDestination = (): void => {
    const mine = ++generation;
    const draw = (line: string, signature: ModelSignature | null, permitted = false): void => {
      if (mine !== generation || lifetime.signal.aborted) return;
      destinationLine.textContent = line;
      if (!signature || !permitted) destinationLine.append(" ", settingsLink(doc, "models", "Configure model"));
      rendered = permitted ? signature : null;
      setControls();
    };
    void deps.background.request("status", {}, { signal: lifetime.signal }).then(
      (answer) => {
        const d = destinationOf(answer);
        draw(d === null ? "No model is configured. Open the model settings to choose one." : `Model: ${d.text}${d.permitted ? "" : " (the extension may not contact its endpoint yet)"}`, d?.signature ?? null, d?.permitted);
      },
      () => draw("The model settings could not be read.", null),
    );
  };
  const session = new ChatSession({ agent: remoteAgent(deps.background, async () => rendered), actions, ...(deps.logger ? { logger: deps.logger } : {}) });

  const root = h(doc, "div", { class: "chat-task" });
  const status = el(doc, "p", { id: "chat-status", role: "status", "aria-live": "polite", "data-status": "idle" });
  const log = el(doc, "div", { id: "chat-log", role: "log", "aria-label": "Conversation" });
  const input = el(doc, "textarea", { id: "chat-input", rows: "3", "data-draft": "", placeholder: "Ask a question about your email" });
  const send = el(doc, "button", { id: "chat-send", type: "button", disabled: "" }, "Send");
  const stop = el(doc, "button", { id: "chat-stop", type: "button" }, "Stop");
  stop.setAttribute("disabled", "");
  const fresh = el(doc, "button", { id: "chat-new", type: "button" }, "New chat");
  const allowRead = el(doc, "button", { id: "chat-allow-read", type: "button" }, "Allow reading mail");
  const readStatus = el(doc, "p", { id: "chat-read-status", role: "status", "aria-live": "polite" });
  const examples = actionBar(doc, ...["Summarize selected messages", "Find outstanding invoices", "What needs my attention today?"].map((question) =>
    button(doc, question, () => {
      if (!input.value) input.value = question;
      input.focus();
    })));
  const syncExamples = () => { examples.hidden = !!input.value || !!log.childElementCount; };
  input.addEventListener("input", syncExamples);
  input.addEventListener("draftrestore", syncExamples);
  send.className = "primary";
  root.append(
    actionBar(doc, destinationLine, fresh),
    h(doc, "p", { class: "hint", text: "With mail access, the assistant can search all folders and send unselected messages to this model during your turn. Switching views ends this conversation." }),
    examples, log,
    h(doc, "div", { class: "chat-composer" }, status, field(doc, "Message (Ctrl+Enter sends)", input),
      actionBar(doc, send, stop, allowRead), readStatus),
  );
  target.replaceChildren(root);

  let alive = true;
  // Batch deltas so split Markdown constructs can be reparsed without rebuilding on every token.
  const streaming = new Map<number, { entry: El; body: El; text: string; timer?: ReturnType<typeof setTimeout> }>();
  function clearStreams() {
    for (const open of streaming.values()) clearTimeout(open.timer);
    streaming.clear();
  }
  const nearEnd = () => log.scrollHeight - log.clientHeight - log.scrollTop < 32;
  /** The tool entries still waiting for a result, by the session's entry id (which the session derives from the model's tool call id). */
  const tools = new Map<number, { entry: El; result: El }>();

  /** A turn that ends as stopped or failed leaves no tool entry "running": each is closed with the turn's outcome and forgotten, so the next turn starts clean. */
  const closeTools = (outcome: "stopped" | "failed"): void => {
    for (const open of tools.values()) {
      open.entry.setAttribute("data-state", outcome);
      open.result.textContent = outcome === "stopped" ? "Stopped before it finished." : "Failed: the turn ended before it finished.";
    }
    tools.clear();
  };

  const entry = (role: string, who: string, state?: string): { node: El; body: El } => {
    const node = el(doc, "div", { class: `chat-entry chat-${role}`, "data-role": role, ...(state ? { "data-state": state } : {}) });
    const body = el(doc, "div", { class: "chat-text" });
    node.append(el(doc, "strong", { class: "chat-who" }, who), doc.createTextNode(" "), body);
    log.append(node);
    return { node, body };
  };

  const renderError = (error: ErrorView): void => {
    const node = el(doc, "div", { class: "chat-entry chat-error", "data-role": "error", role: "alert" });
    node.append(
      el(doc, "strong", { class: "chat-who" }, `${error.source === "tool" ? "Tool" : error.source === "model" ? "Model provider" : "Problem"}: ${error.name}`),
      el(doc, "div", { class: "chat-cause" }, `What went wrong: ${error.cause}`),
      el(doc, "div", { class: "chat-hint" }, `What to do: ${error.hint}`),
    );
    log.append(node);
  };

  /** A turn may start: none is running and a destination is drawn. */
  const canSend = (): boolean => !session.busy && rendered !== null;
  function setControls(): void {
    const busy = session.busy;
    if (canSend()) send.removeAttribute("disabled");
    else send.setAttribute("disabled", "");
    if (busy) {
      stop.removeAttribute("disabled");
      fresh.setAttribute("disabled", "");
    } else {
      stop.setAttribute("disabled", "");
      fresh.removeAttribute("disabled");
    }
    root.setAttribute("data-running", String(busy));
    if (status.dataset.status === "idle") status.textContent = rendered ? "Ready." : "";
    syncExamples();
  }

  const apply = (update: ChatUpdate): void => {
    if (!alive) return;
    const atEnd = nearEnd();
    switch (update.type) {
      case "status":
        status.setAttribute("data-status", update.status);
        status.textContent = update.detail;
        if (update.status === "stopped" || update.status === "failed") closeTools(update.status);
        break;
      case "user":
        entry("user", "You").body.textContent = update.text;
        break;
      case "assistant_start": {
        const { node, body } = entry("assistant", "Assistant", "streaming");
        streaming.set(update.id, { entry: node, body, text: "" });
        break;
      }
      case "assistant_delta": {
        const open = streaming.get(update.id);
        if (!open) break;
        open.text += update.text;
        open.timer ??= setTimeout(() => {
          delete open.timer;
          const follow = nearEnd();
          renderReply(open.body, open.text);
          if (follow) log.scrollTop = log.scrollHeight;
        }, 60);
        break;
      }
      case "assistant_end": {
        const open = streaming.get(update.id);
        if (open) {
          clearTimeout(open.timer);
          renderReply(open.body, update.text);
          open.entry.setAttribute("data-state", update.outcome);
          if (update.outcome === "incomplete") open.entry.append(el(doc, "div", { class: "chat-note" }, CUT_OFF_TEXT));
          streaming.delete(update.id);
        }
        break;
      }
      case "tool_start": {
        const { node, body } = entry("tool", `Tool ${update.name}`, "running");
        const args = el(doc, "div", { class: "chat-args" }, `Arguments: ${shown(JSON.stringify(update.args))}`);
        const result = el(doc, "div", { class: "chat-result" }, "Running...");
        body.append(disclosure(doc, "Tool details", args, result));
        tools.set(update.id, { entry: node, result });
        break;
      }
      case "tool_end": {
        const open = tools.get(update.id);
        if (open) {
          open.entry.setAttribute("data-state", update.ok ? "ok" : "error");
          open.result.textContent = `${update.ok ? "Result" : "Failed"}: ${shown(update.text)}`;
          if (update.ok) {
            const tool = open.entry;
            for (const source of listedSources(update.name, update.text)) {
              const outcome = h(doc, "span", { attrs: { role: "status" } });
              const open = button(doc, `${source.subject || "(no subject)"} · ${source.from}`, async () => {
                open.disabled = true;
                const answer = await actions.mail.open(source.ref, { signal: lifetime.signal }).catch(() => undefined);
                if (!alive || !root.contains(open)) return;
                open.disabled = false;
                outcome.textContent = answer?.status === "ok" ? "Opened." : "Could not open this message. Try searching again.";
              });
              open.className = "chat-source";
              tool.append(open, outcome);
            }
          }
          tools.delete(update.id);
        }
        // A failed tool says which tool, why and what to do, like a failed model call.
        if (update.failure) renderError(update.failure);
        break;
      }
      case "error":
        renderError(update.error);
        break;
      case "reset":
        log.replaceChildren();
        clearStreams();
        tools.clear();
        break;
    }
    setControls();
    if (atEnd || update.type === "user") log.scrollTop = log.scrollHeight;
  };
  const unsubscribe = session.subscribe(apply);
  refreshDestination();

  const submit = (): void => {
    const text = (input as HTMLTextAreaElement).value;
    if (text.trim() === "" || !canSend()) return;
    (input as HTMLTextAreaElement).value = "";
    const ended = (): void => {
      setControls();
      if (alive) refreshDestination();
    };
    void session.send(text).then(ended, (error: unknown) => {
      deps.logger?.error("chat turn failed unexpectedly", { error });
      ended();
    });
    setControls();
  };
  send.addEventListener("click", submit);
  const onFocus = () => {
    if (alive && !session.busy && (rendered === null || destinationLine.querySelector("a"))) refreshDestination();
  };
  doc.defaultView?.addEventListener("focus", onFocus);
  input.addEventListener("focus", onFocus);
  input.addEventListener("keydown", (e) => {
    const k = e as KeyboardEvent;
    if (k.key === "Enter" && (k.ctrlKey || k.metaKey)) {
      k.preventDefault();
      submit();
    }
  });
  stop.addEventListener("click", () => {
    session.stop();
    setControls();
  });
  fresh.addEventListener("click", () => session.reset());
  // The permission request is the first thing the click does: it needs the user gesture. An unavailable permissions API is
  // an answer the user is told about, never a throw out of the click.
  const releaseRead = bindReadPermission(allowRead, deps, (text) => { readStatus.textContent = text; }, "Reading mail could not be requested here, so the mail tools cannot work.");

  return () => {
    alive = false;
    clearStreams();
    releaseRead();
    doc.defaultView?.removeEventListener("focus", onFocus);
    lifetime.abort();
    unsubscribe();
    session.stop();
    target.replaceChildren();
  };
}
