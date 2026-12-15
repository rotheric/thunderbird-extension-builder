// Context-budget truncation (AC-MODEL-6). There is no tokenizer in the extension, so tokens are estimated at
// CHARS_PER_TOKEN characters each, deliberately on the cautious side for English and code. The result of a truncated call
// carries `truncated: true`: input is never cut silently.
import type { ChatMessage } from "../../domain";

export const CHARS_PER_TOKEN = 3.5;
export const TRUNCATION_MARKER = "\n[... truncated to fit the model's context budget ...]";

/** The least body text a cut message must still carry (besides its delimiters and the marker); below it the call is `tooLarge`. */
export const MIN_CONTENT_CHARS = 16;

export const estimateTokens = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN);

interface FitResult {
  systemPrompt: string | undefined;
  messages: ChatMessage[];
  truncated: boolean;
}

/**
 * Fits `systemPrompt` + `messages` into `budgetTokens - reserveTokens - fixedTokens` of prompt. `fixedTokens` is what the
 * request carries besides messages (the serialized tool definitions and the response schema): it is reserved first, and
 * `tooLarge` is the answer when the definitions, the system prompt and the pinned messages alone leave no room.
 *
 * The system prompt is the task and is kept whole. A pinned message is never dropped or cut. The rest go oldest first;
 * the newest unpinned message is always kept, in its `short` form when it has one and the whole does not fit, otherwise
 * with its head kept (after its `opening` delimiter, when it has one) and the tail replaced by a marker (followed by the message's `closing` delimiter, when it has one).
 */
export function fitToBudget(
  input: { systemPrompt?: string; messages: ChatMessage[] },
  budgetTokens: number,
  reserveTokens: number,
  fixedTokens = 0,
): FitResult | { tooLarge: true } {
  // A reserve that leaves no room for the prompt at all is never clamped into a one-token prompt: nothing is sent.
  if (budgetTokens - reserveTokens < 1) return { tooLarge: true };
  const available = budgetTokens - reserveTokens - fixedTokens;
  if (available < 1) return { tooLarge: true };
  const system = input.systemPrompt;
  const systemTokens = system === undefined ? 0 : estimateTokens(system);
  const pinnedTokens = input.messages.reduce((n, m) => n + (m.pinned ? estimateTokens(m.text) : 0), 0);
  const total = systemTokens + input.messages.reduce((n, m) => n + estimateTokens(m.text), 0);
  if (total <= available) return { systemPrompt: system, messages: input.messages, truncated: false };

  const room = available - systemTokens - pinnedTokens;
  if (room < 1) return { tooLarge: true };
  const replaced = new Map<number, ChatMessage>();
  const dropped = new Set<number>();
  let used = 0;
  let newest = true;
  for (let index = input.messages.length - 1; index >= 0; index--) {
    const message = input.messages[index]!;
    if (message.pinned) continue;
    if (dropped.size > 0) {
      dropped.add(index); // history stays contiguous: nothing older than a dropped message is kept
      continue;
    }
    const tokens = estimateTokens(message.text);
    if (used + tokens <= room) {
      used += tokens;
      newest = false;
      continue;
    }
    if (!newest) {
      dropped.add(index);
      continue; // older than a kept message: dropped whole
    }
    newest = false;
    if (message.short !== undefined) {
      const shortTokens = estimateTokens(message.short);
      if (used + shortTokens > room) return { tooLarge: true };
      replaced.set(index, { ...message, text: message.short });
      used += shortTokens;
      continue;
    }
    // The newest message alone is still too long: keep its head.
    // The opening delimiter (`opening`, e.g. `<item>`), the marker and the closing delimiter (`closing`, e.g. `</item>`) are
    // all reserved: the cut never splits a delimiter. When the room cannot hold them and MIN_CONTENT_CHARS of content, the
    // answer is `tooLarge`, never a partial tag.
    const tail = TRUNCATION_MARKER + (message.closing ?? "");
    const tailTokens = estimateTokens(tail);
    if (room <= tailTokens) return { tooLarge: true };
    const opening = message.opening !== undefined && message.text.startsWith(message.opening) ? message.opening : "";
    const withoutClosing = message.closing !== undefined && message.text.endsWith(message.closing) ? message.text.slice(0, message.text.length - message.closing.length) : message.text;
    const content = withoutClosing.slice(opening.length);
    const contentChars = Math.max(0, Math.floor((room - tailTokens) * CHARS_PER_TOKEN) - 1) - opening.length;
    if (contentChars < Math.min(MIN_CONTENT_CHARS, content.length)) return { tooLarge: true };
    replaced.set(index, { ...message, text: opening + content.slice(0, contentChars) + tail });
    used = room;
  }
  const messages = input.messages.flatMap((m, index) => (dropped.has(index) ? [] : [replaced.get(index) ?? m]));
  return { systemPrompt: system, messages, truncated: true };
}

/** Text-only variant for embedding inputs: the head is kept. */
export function fitText(text: string, budgetTokens: number): { text: string; truncated: boolean } {
  if (estimateTokens(text) <= budgetTokens) return { text, truncated: false };
  return { text: text.slice(0, Math.max(0, Math.floor(budgetTokens * CHARS_PER_TOKEN))), truncated: true };
}
