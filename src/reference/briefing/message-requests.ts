// The briefing's per-message requests for the analysis popup (AC-UI-2) and its inline-panel insight (S14). Answered in the background:
// - `message-cached` {ref}: the cached summary of that message (the briefing's own summary cache, keyed by the message text, the summary prompt
//   version and the model configured now, so a summary of another model is never shown as current), and where mail would go;
// - `message-summarize` {ref, destination}: one message summarized on the INTERACTIVE path (the module's prompt executor under this request's
//   actions), bound to the destination the view showed (`changed`, nothing sent: when the request starts and again at the send, AC-HARD-1) and
//   to where the page displayed the message: the ref is page-supplied, so it is resolved again and a message no longer in the ref's account and
//   folder is refused (`moved`, nothing sent; the location check of the briefing's `readOrNull`, without its inbox restriction: the popup
//   summarizes the message the user displays, wherever it is).
// The summary is stored in the summary cache as the briefing's map step stores it (same key, with its `truncated` flag, only while the model is
// still the one the request was bound to), so a briefing reuses it and the popup shows one a briefing made.
import { sameModelSignature, type BackgroundAccess, type GuardedActions, type InsightContribution, type ModelSignature, type ModuleContext, type ModuleMail, type ModuleRequestContext, type SummaryCache } from "../../application";
import type { JsonValue, Logger, MailMessage, MailRef } from "../../domain";
import { BRIEFING_ROLE, bodyCut, renderMessage, summaryInstructions, summarySchema } from "./prompts";
import { parseDestination, parseRef } from "./requests";

/** The view's and the insight's title; a summary made from part of the message (its input cut) says so in the insight's. */
export const MESSAGE_VIEW_TITLE = "Summary";
const PARTIAL_SUMMARY_TITLE = "Summary (made from part of the message)";
/** One summary may take this long (inside the request's 30 s deadline). */
const SUMMARY_TIMEOUT_MS = 25_000;

interface Deps {
  mail: ModuleMail;
  logger: Logger;
  summaries: SummaryCache;
  background: Pick<BackgroundAccess, "modelDestination">;
  prompts: ModuleContext["promptExecutor"];
}

/**
 * The message the ref names where the ref says it is; `moved` when it is now in another account or folder, `missing` when it is gone or ambiguous.
 * Read under the request's interactive `actions` (a user-started read, not limited to a grant's folders: AC-HARD-2).
 */
async function readAt(deps: Pick<Deps, "mail" | "logger">, ref: MailRef, signal: AbortSignal, actions: GuardedActions): Promise<MailMessage | "moved" | "missing"> {
  try {
    const message = await deps.mail.read(ref, { countCopies: false, signal, actions });
    if (message === null) return "missing";
    return message.ref.accountId === ref.accountId && message.ref.folderPath === ref.folderPath ? message : "moved";
  } catch (error) {
    if (signal.aborted) throw error;
    deps.logger.info("the displayed message could not be read for its summary", { errorName: error instanceof Error ? error.name : "error" });
    return "missing";
  }
}

/** The cached summary of `message` by the model `signature`; `truncated` also when `renderMessage` cuts the body (a summary cached without that flag included). */
const cachedSummary = async (summaries: SummaryCache, message: MailMessage, signature: ModelSignature) => {
  const found = await summaries.get(await summaries.key(renderMessage(message), signature));
  return found === undefined ? undefined : { summary: found.summary, truncated: found.truncated || bodyCut(message) };
};
const asJson = (answer: unknown): JsonValue => JSON.parse(JSON.stringify(answer)) as JsonValue;

/** The two request types; any other is the briefing's (`briefingRequests`). */
export const MESSAGE_REQUEST_TYPES: ReadonlySet<string> = new Set(["message-cached", "message-summarize"]);

export function messageRequests(deps: Deps) {
  const cached = async (request: Record<string, unknown>, context: ModuleRequestContext) => {
    const ref = parseRef(request.ref);
    if (ref === undefined) return { ok: false, error: "invalid_request" };
    const now = await deps.background.modelDestination();
    const destination = now === undefined ? null : { signature: now.signature, text: now.text, permitted: now.permitted };
    if (now === undefined) return { ok: true, summary: null, destination };
    const message = await readAt(deps, ref, context.signal, context.actions);
    if (typeof message === "string") return { ok: false, error: message, destination };
    return { ok: true, summary: (await cachedSummary(deps.summaries, message, now.signature)) ?? null, destination };
  };
  const summarize = async (request: Record<string, unknown>, context: ModuleRequestContext) => {
    const ref = parseRef(request.ref);
    const shown = parseDestination(request.destination);
    if (ref === undefined || shown === undefined) return { ok: false, error: "invalid_request" };
    // E2: bound to the model the view showed, when the request starts (the briefing's `bound`) and at the send (`expectedSignature`).
    const now = await deps.background.modelDestination();
    if (now === undefined) return { ok: false, error: "not_configured" };
    if (!sameModelSignature(now.signature, shown)) return { ok: false, error: "changed" };
    if (!now.permitted) return { ok: false, error: "endpoint_permission_denied" };
    const message = await readAt(deps, ref, context.signal, context.actions);
    if (typeof message === "string") return { ok: false, error: message };
    const input = renderMessage(message);
    const key = await deps.summaries.key(input, shown);
    const known = await cachedSummary(deps.summaries, message, shown);
    if (known !== undefined) return { ok: true, summary: known };
    context.signal.throwIfAborted();
    const answer = await deps.prompts.runOne({ instructions: summaryInstructions(), schema: summarySchema, input, role: BRIEFING_ROLE, options: { signal: context.signal, maxRetries: 1, itemTimeoutMs: SUMMARY_TIMEOUT_MS }, actions: context.actions, expectedSignature: shown });
    // A change after the message was sent once (a re-ask or a retry refused) is told apart: something was sent, nothing more was.
    if (answer.status === "error" && answer.error.kind === "destination_changed") return { ok: false, error: answer.sent ? "changed_after_send" : "changed" };
    if (answer.status === "invalid_output") return { ok: false, error: "invalid_output" };
    if (answer.status === "timeout") return { ok: false, error: "timeout" };
    if (answer.status !== "ok") return { ok: false, error: "failed" };
    const after = await deps.background.modelDestination();
    // Once Clear all (or the deadline) aborted the request, nothing is stored; nor is one model's answer filed under another's key.
    context.signal.throwIfAborted();
    const summary = { summary: answer.value.summary, truncated: answer.truncated || bodyCut(message) };
    if (after !== undefined && sameModelSignature(after.signature, shown)) await deps.summaries.put(key, summary.summary, { truncated: summary.truncated });
    return { ok: true, summary };
  };
  return {
    async handle(request: { type: string } & Record<string, unknown>, context: ModuleRequestContext): Promise<JsonValue> {
      try {
        return asJson(request.type === "message-cached" ? await cached(request, context) : await summarize(request, context));
      } catch (error) {
        // A cancellation, the deadline or Clear all: the host answers for it.
        if (context.signal.aborted) throw error;
        deps.logger.warn("a summary request of the popup failed", { type: request.type, errorName: error instanceof Error ? error.name : "error" });
        return asJson({ ok: false, error: "failed" });
      }
    },
  };
}

/**
 * The inline panel's answer: the cached summary of the displayed message for the model configured now, or nothing. Cache only: never a model
 * call, and nothing is written. The message is read because the cache key is its text's hash, through the host's read of exactly the displayed
 * message (`read`): the ref comes from the host (the tab's displayed message), so no location check applies.
 */
export function briefingInsights(deps: Pick<Deps, "summaries" | "background">): InsightContribution {
  return {
    async cached(_ref, { read }) {
      const now = await deps.background.modelDestination();
      if (now === undefined) return undefined;
      const message = await read({ countCopies: false });
      if (message === null) return undefined;
      const found = await cachedSummary(deps.summaries, message, now.signature);
      return found === undefined ? undefined : { title: found.truncated ? PARTIAL_SUMMARY_TITLE : MESSAGE_VIEW_TITLE, text: found.summary };
    },
  };
}
