// The classifier's per-message requests for the analysis popup (AC-UI-2) and its inline-panel insight (S14). Answered in the background:
// - `message-cached` {ref}: the cached verdict of that message for the model configured now (the cache key holds the content hash, the prompt
//   version and the model, so a verdict of another model or an older prompt is never shown as current), and where mail would go;
// - `message-classify` {ref, destination}: one message classified on the INTERACTIVE path (the module's prompt executor under this request's
//   actions), never under the workflow grant and never tagged: a verdict asked for in the popup is a dry verdict. It is bound to the destination
//   the view showed (`changed`, nothing sent: when the request starts and again at the send, AC-HARD-1) and to where the page displayed the
//   message: the ref is page-supplied, so it is resolved again and a message that is no longer in the ref's account and folder is refused
//   (`moved`, nothing sent).
// The verdict is stored in the classifier's own cache under the same key the job uses: the same content, prompt and model give the same answer,
// so the job reuses it (and tags only under its own grant), and the popup shows a verdict the job made. Only the boolean is stored (the cache
// keeps no mail or model text), and only while the model is still the one the request was bound to.
import { sameModelSignature, sha256Hex, type BackgroundAccess, type GuardedActions, type InsightContribution, type ModelSignature, type ModuleContext, type ModuleMail, type ModuleRequestContext } from "../../application";
import type { Clock, JsonValue, Logger, MailMessage, MailRef, RecordStore } from "../../domain";
import { CACHE_COLLECTION, cacheKey, readVerdict } from "./classifier";
import { CLASSIFIER_ROLE, classifierInstructions, classifierSchema, renderClassifierInput } from "./prompts";
import { parseDestination } from "./settings";

/** The view's and the insight's title. */
export const MESSAGE_VIEW_TITLE = "Requires attention?";
export const verdictText = (attention: boolean): string => (attention ? "Requires attention" : "Does not require attention");

type MessageRefusal = "invalid_request" | "not_configured" | "changed" | "changed_after_send" | "endpoint_permission_denied" | "moved" | "missing" | "invalid_output" | "failed";

interface Deps {
  mail: ModuleMail;
  records: RecordStore;
  clock: Clock;
  logger: Logger;
  background: Pick<BackgroundAccess, "modelDestination">;
  prompts: ModuleContext["promptExecutor"];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const short = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;

/** A page-supplied ref: shape only (the background resolves it again before reading). */
function parseRef(value: unknown): MailRef | undefined {
  if (!isRecord(value) || !short(value.accountId, 200) || value.accountId === "" || !short(value.folderPath, 1000) || !value.folderPath.startsWith("/") || !short(value.fingerprint, 200) || !Number.isSafeInteger(value.lastNumericId)) return undefined;
  if (value.messageId !== undefined && !short(value.messageId, 1000)) return undefined;
  if (value.copies !== undefined && !(Number.isSafeInteger(value.copies) && (value.copies as number) >= 0)) return undefined;
  return { accountId: value.accountId, folderPath: value.folderPath, fingerprint: value.fingerprint, lastNumericId: value.lastNumericId as number, ...(value.messageId === undefined ? {} : { messageId: value.messageId }), ...(value.copies === undefined ? {} : { copies: value.copies as number }) };
}

/**
 * The message the ref names where the ref says it is; `moved` when it is now in another account or folder, `missing` when it is gone or ambiguous.
 * Read under the request's interactive `actions` (a user-started read, not limited to the grant's folders: AC-HARD-2).
 */
async function readAt(deps: Pick<Deps, "mail" | "logger">, ref: MailRef, signal: AbortSignal, actions: GuardedActions): Promise<MailMessage | "moved" | "missing"> {
  try {
    const message = await deps.mail.read(ref, { countCopies: false, signal, actions });
    if (message === null) return "missing";
    return message.ref.accountId === ref.accountId && message.ref.folderPath === ref.folderPath ? message : "moved";
  } catch (error) {
    if (signal.aborted) throw error;
    deps.logger.info("the displayed message could not be read for its classification", { errorName: error instanceof Error ? error.name : "error" });
    return "missing";
  }
}

const keyOf = async (message: MailMessage, signature: ModelSignature): Promise<string> => cacheKey(await sha256Hex(renderClassifierInput(message)), signature);

async function cachedVerdict(deps: Pick<Deps, "records" | "clock">, message: MailMessage, signature: ModelSignature): Promise<boolean | undefined> {
  return readVerdict(await deps.records.get(CACHE_COLLECTION, await keyOf(message, signature)), deps.clock.now());
}

const asJson = (answer: unknown): JsonValue => JSON.parse(JSON.stringify(answer)) as JsonValue;

/** The two request types; any other is the settings section's (`classificationRequests`). */
export const MESSAGE_REQUEST_TYPES: ReadonlySet<string> = new Set(["message-cached", "message-classify"]);

export function messageRequests(deps: Deps) {
  const cached = async (request: Record<string, unknown>, context: ModuleRequestContext) => {
    const ref = parseRef(request.ref);
    if (ref === undefined) return { ok: false, error: "invalid_request" };
    const now = await deps.background.modelDestination();
    const destination = now === undefined ? null : { signature: now.signature, text: now.text, permitted: now.permitted };
    if (now === undefined) return { ok: true, verdict: null, destination };
    const message = await readAt(deps, ref, context.signal, context.actions);
    if (typeof message === "string") return { ok: false, error: message, destination };
    return { ok: true, verdict: (await cachedVerdict(deps, message, now.signature)) ?? null, destination };
  };
  const classify = async (request: Record<string, unknown>, context: ModuleRequestContext): Promise<{ ok: true; verdict: boolean } | { ok: false; error: MessageRefusal }> => {
    const ref = parseRef(request.ref);
    const shown = parseDestination(request.destination);
    if (ref === undefined || shown === undefined) return { ok: false, error: "invalid_request" };
    // E2: bound to the model the view showed, when the request starts and at the send (`expectedSignature`).
    const now = await deps.background.modelDestination();
    if (now === undefined) return { ok: false, error: "not_configured" };
    if (!sameModelSignature(now.signature, shown)) return { ok: false, error: "changed" };
    if (!now.permitted) return { ok: false, error: "endpoint_permission_denied" };
    const message = await readAt(deps, ref, context.signal, context.actions);
    if (typeof message === "string") return { ok: false, error: message };
    const key = await keyOf(message, shown);
    const known = readVerdict(await deps.records.get(CACHE_COLLECTION, key), deps.clock.now());
    if (known !== undefined) return { ok: true, verdict: known };
    context.signal.throwIfAborted();
    const answer = await deps.prompts.runOne({ instructions: classifierInstructions(), schema: classifierSchema, input: renderClassifierInput(message), role: CLASSIFIER_ROLE, options: { signal: context.signal, maxRetries: 1 }, actions: context.actions, expectedSignature: shown });
    // A change after the message was sent once (a re-ask or a retry refused) is told apart: something was sent, nothing more was.
    if (answer.status === "error" && answer.error.kind === "destination_changed") return { ok: false, error: answer.sent ? "changed_after_send" : "changed" };
    if (answer.status === "invalid_output") return { ok: false, error: "invalid_output" };
    if (answer.status !== "ok") return { ok: false, error: "failed" };
    const after = await deps.background.modelDestination();
    // Once Clear all (or the deadline) aborted the request, nothing is stored; nor is one model's answer filed under another's key.
    context.signal.throwIfAborted();
    if (after !== undefined && sameModelSignature(after.signature, shown)) await deps.records.put(CACHE_COLLECTION, key, { requiresAttention: answer.value.requiresAttention, at: deps.clock.now() });
    return { ok: true, verdict: answer.value.requiresAttention };
  };
  return {
    async handle(request: { type: string } & Record<string, unknown>, context: ModuleRequestContext): Promise<JsonValue> {
      try {
        if (request.type === "message-cached") return asJson(await cached(request, context));
        return asJson(await classify(request, context));
      } catch (error) {
        // A cancellation, the deadline or Clear all: the host answers for it.
        if (context.signal.aborted) throw error;
        deps.logger.warn("a classification request of the popup failed", { type: request.type, errorName: error instanceof Error ? error.name : "error" });
        return asJson({ ok: false, error: "failed" });
      }
    },
  };
}

/**
 * The inline panel's answer: the cached verdict of the displayed message for the model configured now, or nothing. Cache only: never a model
 * call, and nothing is written. The message is read because the cache key is its content hash, through the host's read of exactly the displayed
 * message (`read`: the displayed message may lie outside the grant's folders): the ref comes from the host, so no location check applies.
 */
export function classificationInsights(deps: Pick<Deps, "mail" | "records" | "clock" | "logger" | "background">): InsightContribution {
  return {
    async cached(_ref, { read }) {
      const now = await deps.background.modelDestination();
      if (now === undefined) return undefined;
      const message = await read({ countCopies: false });
      if (message === null) return undefined;
      const verdict = await cachedVerdict(deps, message, now.signature);
      return verdict === undefined ? undefined : { title: MESSAGE_VIEW_TITLE, text: verdictText(verdict) };
    },
  };
}
