// The context budget for one agent turn. The agent loop appends every assistant message and tool result to its transcript,
// so a long run outgrows the model's window; before each model call the transcript is fitted again.
import { CHARS_PER_TOKEN, TRUNCATION_MARKER, estimateTokens } from "../models";

/** The parts of a pi message this module looks at (user / assistant / toolResult); anything else is kept as is. */
interface Msg {
  role: string;
  content?: unknown;
}

interface Part {
  type?: string;
  text?: string;
  arguments?: unknown;
  name?: string;
  thinking?: string;
  thinkingSignature?: string;
}

/**
 * What a message costs on the wire: text, tool calls (name and arguments) and the thinking blocks an assistant message
 * replays (their content and their signature, or the opaque payload of a redacted one). A thinking block goes back to the
 * provider with the conversation, so leaving it out of the estimate would let a request grow past the budget unseen.
 */
const textOf = (m: Msg): string => {
  if (typeof m.content === "string") return m.content;
  if (!Array.isArray(m.content)) return "";
  return m.content
    .map((c: Part) => (c.type === "text" ? (c.text ?? "") : c.type === "toolCall" ? `${c.name ?? ""}${JSON.stringify(c.arguments ?? {})}` : c.type === "thinking" ? `${c.thinking ?? ""}${c.thinkingSignature ?? ""}` : ""))
    .join("");
};

export const tokensOf = (m: Msg): number => estimateTokens(textOf(m)) + 4;

/** A unit is dropped whole: an assistant message with tool calls always travels with the tool results that answer it. */
function units(messages: Msg[]): Msg[][] {
  const out: Msg[][] = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    if (m.role === "toolResult" && last && (last[0]!.role === "assistant" || last[0]!.role === "toolResult")) last.push(m);
    else out.push([m]);
  }
  return out;
}

/**
 * Earlier turns as question/answer units: a user message with everything that answers it, up to the next user message. A
 * unit always opens with its user message, so dropping whole units from the oldest end never leaves an assistant message
 * in front of a question it did not answer. Messages before the first user message form a unit of their own (the oldest).
 */
function exchanges(messages: Msg[]): Msg[][] {
  const out: Msg[][] = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    if (m.role === "user" || !last) out.push([m]);
    else last.push(m);
  }
  return out;
}

export interface TurnFit<M> {
  messages: M[];
  truncated: boolean;
}

/**
 * How much of a pinned user message (the task of a single-turn run, or the question being answered in a conversation: the
 * latest user message) always survives a fit: its first 2000 characters (about 570 tokens, a few paragraphs: enough for the instruction
 * itself), or the whole message when it is shorter. Everything else gives way first.
 */
export const TASK_HEAD_FLOOR_CHARS = 2_000;

const total = (messages: Msg[]): number => messages.reduce((n, m) => n + tokensOf(m), 0);

/**
 * Fits a transcript into `availableTokens` (the budget less the reserved output, the instructions and the tool definitions,
 * already subtracted by the caller). What is pinned depends on what the transcript is:
 *
 * - A single-turn run (one user message): that message is the task and is pinned, as is everything before it.
 * - A conversation (earlier turns, then the latest user message): only the latest user message, the question being
 *   answered, is pinned. The first user message is just the oldest question and gives way with its answer. Leading system
 *   messages stay.
 *
 * Order of sacrifice: older units go first, oldest first and whole (a conversation's earlier turns as question/answer
 * units, so no answer is left behind without its question and no tool call without its result); then the text of the tool
 * results and of the other user messages is cut to its head, longest first; the task (single-turn) is cut next and the
 * latest user message last, neither below its head of `TASK_HEAD_FLOOR_CHARS` characters. The result is measured again after
 * the cuts: `{ tooLarge: true }` when it still exceeds `availableTokens` (the pinned messages, such as an assistant message
 * whose tool-call arguments are too big, are never cut), so a transcript over the budget is never returned.
 *
 * The newest unit after the latest user message (the tool call the model is waiting on, and its result) is always kept; an
 * earlier turn's units are kept only while they fit, newest first, with no gap: what is kept is a suffix of whole units.
 */
export function fitTurn<M extends Msg>(messages: M[], availableTokens: number, floorChars = TASK_HEAD_FLOOR_CHARS): TurnFit<M> | { tooLarge: true } {
  if (total(messages) <= availableTokens) return { messages, truncated: false };
  const firstUser = messages.findIndex((m) => m.role === "user");
  let lastUser = messages.length - 1;
  while (lastUser >= 0 && messages[lastUser]!.role !== "user") lastUser--;
  const conversation = firstUser >= 0 && lastUser > firstUser;
  let systemEnd = 0;
  while (conversation && systemEnd < lastUser && messages[systemEnd]!.role === "system") systemEnd++;
  // Pinned and kept in front: a single-turn run's task and what precedes it, or a conversation's leading system messages.
  const head = conversation ? messages.slice(0, systemEnd) : messages.slice(0, firstUser < 0 ? 1 : firstUser + 1);
  const latest = conversation ? [messages[lastUser]!] : [];
  const earlier = conversation ? exchanges(messages.slice(systemEnd, lastUser)) : [];
  const current = units(messages.slice(conversation ? lastUser + 1 : head.length));
  let used = total(head) + total(latest);
  const keptCurrent: Msg[][] = [];
  const keptEarlier: Msg[][] = [];
  let gap = false;
  for (let i = current.length - 1; i >= 0 && !gap; i--) {
    const cost = total(current[i]!);
    if (keptCurrent.length > 0 && used + cost > availableTokens) gap = true;
    else {
      keptCurrent.unshift(current[i]!);
      used += cost;
    }
  }
  for (let i = earlier.length - 1; i >= 0 && !gap; i--) {
    const cost = total(earlier[i]!);
    if (used + cost > availableTokens) gap = true;
    else {
      keptEarlier.unshift(earlier[i]!);
      used += cost;
    }
  }
  const before = [...head, ...keptEarlier.flat()];
  const out = cutTexts([...before, ...latest, ...keptCurrent.flat()], availableTokens, conversation || firstUser < 0 ? -1 : firstUser, conversation ? before.length : -1, floorChars);
  if (total(out) > availableTokens) return { tooLarge: true };
  return { messages: out as M[], truncated: true };
}

/**
 * Cuts the plain text parts (user text, tool results) to their heads until the whole fits: the other messages first, longest
 * first, then the task, then the latest user message, the pinned two never below their floor; tool-call arguments are never cut.
 */
function cutTexts(messages: Msg[], availableTokens: number, taskIndex: number, latestIndex: number, floorChars: number): Msg[] {
  const out = [...messages];
  const shrink = (mi: number, minKeep: number): void => {
    const excess = total(out) - availableTokens;
    if (excess <= 0) return;
    const text = textOf(out[mi]!);
    const keep = Math.max(minKeep, text.length - Math.ceil((excess + 1) * CHARS_PER_TOKEN) - TRUNCATION_MARKER.length);
    if (keep + TRUNCATION_MARKER.length >= text.length) return; // cutting would not make it shorter
    const cut = text.slice(0, keep) + TRUNCATION_MARKER;
    out[mi] = { ...out[mi]!, content: typeof out[mi]!.content === "string" ? cut : [{ type: "text", text: cut }] };
  };
  const others = messages.flatMap((m, mi) => ((m.role === "user" || m.role === "toolResult") && mi !== taskIndex && mi !== latestIndex ? [{ mi, len: textOf(m).length }] : []));
  for (const { mi } of others.sort((a, b) => b.len - a.len)) shrink(mi, 0);
  for (const pinned of [taskIndex, latestIndex]) if (pinned >= 0) shrink(pinned, Math.min(textOf(out[pinned]!).length, floorChars));
  return out;
}
