// The chat's page requests (`tbas.module.chat.*`), answered in the background (S14, E3'): a page composition holds no agent, so the Space's chat
// view asks the background to run each turn. `turn` runs one agent turn under the request's fresh interactive actions (every tool call is gated
// under them; a confirm-class tool asks the requesting page) and streams each run event to the page as progress, in order; the answer is the
// run's outcome and is authoritative. The turn carries the destination the page showed, and is refused before anything is sent when another
// model is configured now (`changed`), none is (`not_configured`), or its endpoint may not be contacted (`endpoint_permission_denied`). The run
// is bound to it at every model request too (AC-HARD-1, `AgentStart.expectedSignature`): another model saved before the run starts is `changed`;
// saved during the run, it ends the run with the `destination_changed` failure, nothing more sent, which the page shows as the changed settings.
import { MODULE_REQUEST_MAX_MS, sameModelSignature, type AgentAccess, type BackgroundAccess, type ModelSignature, type ModuleRequestContext, type RequestContribution } from "../../application";
import { ModelError, type AgentHistoryMessage, type AgentRunResult, type JsonValue, type Logger, type ProviderKind } from "../../domain";
import { describeError } from "./errors";
import { chatInstructions } from "./prompts";

/** Bounds of what a page may send for one turn: the question, and the completed turns it holds. */
export const MAX_TURN_CHARS = 20_000;
export const MAX_HISTORY_MESSAGES = 200;
export const MAX_HISTORY_CHARS = 400_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const short = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
const PROVIDERS: readonly string[] = ["ollama", "openai-compatible", "openai", "anthropic"];
const asJson = (answer: unknown): JsonValue => JSON.parse(JSON.stringify(answer)) as JsonValue;

/** The destination the page showed: a signature, or `null` when it showed that none is configured. `undefined`: malformed. */
function parseDestination(value: unknown): ModelSignature | null | undefined {
  if (value === null) return null;
  if (!isRecord(value) || typeof value.provider !== "string" || !PROVIDERS.includes(value.provider) || !short(value.model, 500) || !(value.endpoint === null || short(value.endpoint, 2000))) return undefined;
  return { provider: value.provider as ProviderKind, model: value.model, endpoint: value.endpoint };
}

/** The completed turns the page holds, oldest first: text only, alternating roles is not required (a turn whose answer was empty is left out). */
function parseHistory(value: unknown): AgentHistoryMessage[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_HISTORY_MESSAGES) return undefined;
  let total = 0;
  const out: AgentHistoryMessage[] = [];
  for (const m of value) {
    if (!isRecord(m) || (m.role !== "user" && m.role !== "assistant") || typeof m.text !== "string") return undefined;
    total += m.text.length;
    if (total > MAX_HISTORY_CHARS) return undefined;
    out.push({ role: m.role, text: m.text });
  }
  return out;
}

/** The run's outcome as the page receives it. */
function outcomeOf(result: AgentRunResult): Record<string, unknown> {
  if (result.status === "completed") return { ok: true, status: "completed", text: result.text, ...(result.incomplete ? { incomplete: result.incomplete } : {}) };
  if (result.status === "cancelled") return { ok: true, status: "cancelled" };
  return { ok: true, status: "error", message: result.errorMessage ?? "error", ...(result.failure ? { failure: result.failure } : {}) };
}

export function chatRequests(deps: { agent: AgentAccess; background: Pick<BackgroundAccess, "modelDestination">; logger: Logger }): RequestContribution {
  const { agent, background, logger } = deps;
  /** When the turn starts: the model the page showed is the one configured, and its endpoint may be contacted. */
  const bound = async (shown: ModelSignature | null): Promise<"not_configured" | "changed" | "endpoint_permission_denied" | undefined> => {
    const now = await background.modelDestination();
    if (now === undefined) return "not_configured";
    if (shown === null || !sameModelSignature(now.signature, shown)) return "changed";
    return now.permitted ? undefined : "endpoint_permission_denied";
  };
  const status = async () => {
    const now = await background.modelDestination();
    return { ok: true, destination: now === undefined ? null : { signature: now.signature, text: now.text, permitted: now.permitted } };
  };
  const turn = async (request: Record<string, unknown>, context: ModuleRequestContext) => {
    const shown = parseDestination(request.destination);
    const history = parseHistory(request.history);
    const text = short(request.text, MAX_TURN_CHARS) ? request.text.trim() : "";
    if (shown === undefined || history === undefined || text === "") return { ok: false, error: "invalid_request" };
    const refused = await bound(shown);
    if (refused !== undefined || shown === null) return { ok: false, error: refused ?? "changed" };
    let run;
    try {
      run = await agent.start({ systemPrompt: chatInstructions(), history, prompt: text, actions: context.actions, signal: context.signal, expectedSignature: shown });
    } catch (error) {
      if (context.signal.aborted) throw error;
      if (error instanceof ModelError && error.kind === "destination_changed") return { ok: false, error: "changed" };
      // Refused before anything was sent (no model, a model without tool calling, a context budget the instructions fill): the page shows why.
      return { ok: false, error: "start_failed", view: describeError(error) };
    }
    const cancel = () => run.cancel();
    if (context.signal.aborted) cancel();
    else context.signal.addEventListener("abort", cancel, { once: true });
    try {
      // Every event, in order, as it comes: deltas, tool calls and their results, and the terminal one (the answer below is what counts).
      for await (const event of run.events) context.progress(asJson(event));
      return outcomeOf(await run.result);
    } finally {
      context.signal.removeEventListener("abort", cancel);
    }
  };
  return {
    // A turn may run several model calls and tools: up to the longest deadline a module request may have (the event page is kept alive).
    deadlines: { turn: MODULE_REQUEST_MAX_MS },
    async handle(request, context) {
      try {
        switch (request.type) {
          case "status":
            return asJson(await status());
          case "turn":
            return asJson(await turn(request, context));
          default:
            return asJson({ ok: false, error: "invalid_request" });
        }
      } catch (error) {
        // A cancellation (Stop), the deadline or Clear all: the host answers for it.
        if (context.signal.aborted) throw error;
        logger.warn("a chat request failed", { type: request.type, errorName: error instanceof Error ? error.name : "error" });
        return asJson({ ok: false, error: "failed" });
      }
    },
  };
}
