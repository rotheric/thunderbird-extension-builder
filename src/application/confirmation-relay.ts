import type { ConfirmationRequest, JsonValue, UserConfirmation } from "../domain";
import { untilAborted } from "../domain";

// A confirm-class action inside a page's module request (tagging a filter's matches, an MCP tool in a chat turn) runs in the background, which has no
// window to ask in. The background composition's own confirmation stays `declineAllConfirmation`; a module request's interactive scope instead asks the
// page that sent the request (S14): the background sends `tbas.confirm` naming the request id, and only the page that has that request in flight answers,
// with its own dialog, which closes when the request settles. So every confirm-class action still asks the user at the moment it acts, with the real details.

/** The runtime message the background sends to ask the page whose request is acting. */
export const CONFIRM_MESSAGE = "tbas.confirm";
/** The runtime message that carries an interim result of a page's request (`ModuleRequestContext.progress`); it is not answered. */
export const PROGRESS_MESSAGE = "tbas.progress";

/** The background's sender of one request's interim results, to the page that has it in flight: best effort, a failed send is dropped. */
export function relayProgress(send: (message: unknown) => Promise<unknown>, requestId: string): (data: JsonValue) => void {
  return (data) => void send({ type: PROGRESS_MESSAGE, request: requestId, data }).catch(() => undefined);
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The confirmation of one page request: asks the page that has `requestId` in flight; anything but an explicit approval is a decline. */
export function relayConfirmation(send: (message: unknown) => Promise<unknown>, requestId: string): UserConfirmation {
  return {
    async confirm(request: ConfirmationRequest, options?: { signal?: AbortSignal }): Promise<boolean> {
      const signal = options?.signal;
      if (signal?.aborted) return false;
      try {
        const answer = await untilAborted(send({ type: CONFIRM_MESSAGE, request: requestId, ask: structuredClone(request) }), signal);
        return !signal?.aborted && isRecord(answer) && answer.approved === true;
      } catch {
        return false;
      }
    },
  };
}

const KINDS: readonly string[] = ["tag", "move", "createFolder", "open", "mcp"];

/**
 * The page side: the module requests this page has in flight (by request id), the answer to a `tbas.confirm` that names one of them, and the delivery
 * of a `tbas.progress` for one of them to the listener its request passed. A message for another request, or of another type, is not this page's:
 * `answer` returns `undefined` synchronously, so another page (or listener) can answer it; a progress message is delivered and never answered. The
 * dialog is shown with the request's own signal, aborted when the request settles, so it never outlives the request, and no progress arrives after.
 */
export class PageRelay {
  readonly #pending = new Map<string, { controller: AbortController; onProgress?: (data: JsonValue) => void }>();

  /** Registers a request id as in flight; the returned function ends it (and closes a dialog it still has open). An id already in flight is refused. */
  track(id: string, onProgress?: (data: JsonValue) => void): () => void {
    if (this.#pending.has(id)) throw new Error(`request id already in flight: ${id}`);
    const entry = { controller: new AbortController(), ...(onProgress === undefined ? {} : { onProgress }) };
    this.#pending.set(id, entry);
    return () => {
      if (this.#pending.get(id) === entry) this.#pending.delete(id);
      entry.controller.abort();
    };
  }

  answer(message: unknown, confirmation: UserConfirmation): Promise<{ approved: boolean }> | undefined {
    if (!isRecord(message) || typeof message.request !== "string") return undefined;
    const entry = this.#pending.get(message.request);
    if (entry === undefined) return undefined;
    if (message.type === PROGRESS_MESSAGE) {
      try {
        if ("data" in message) entry.onProgress?.(structuredClone(message.data) as JsonValue);
      } catch {
        // A listener's failure is the view's; the request goes on.
      }
      return undefined;
    }
    if (message.type !== CONFIRM_MESSAGE) return undefined;
    const controller = entry.controller;
    const ask = message.ask;
    if (!isRecord(ask) || typeof ask.kind !== "string" || !KINDS.includes(ask.kind)) return Promise.resolve({ approved: false });
    return confirmation.confirm(ask as unknown as ConfirmationRequest, { signal: controller.signal }).then(
      (approved) => ({ approved: approved === true && !controller.signal.aborted }),
      () => ({ approved: false }),
    );
  }

  /** A send that registers every module request (a message with a string `id`) for as long as its answer is pending, with its progress listener. */
  tracking(send: (message: unknown) => Promise<unknown>): (message: unknown, options?: { onProgress?: (data: JsonValue) => void }) => Promise<unknown> {
    return (message, options) => {
      const id = isRecord(message) && typeof message.id === "string" ? message.id : undefined;
      if (id === undefined) return send(message);
      let end: () => void;
      try {
        end = this.track(id, options?.onProgress);
      } catch (error) {
        return Promise.reject(error);
      }
      return send(message).finally(end);
    };
  }
}
