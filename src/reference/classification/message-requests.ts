// The popup shows cached matches for the displayed account's enabled rules and can test those rules interactively.
// Every model call is bound to the destination the popup showed. The background resolves the page's message ref
// and refuses a message that has moved. The popup never applies tags. The inline panel uses the cache only.
import { sameModelSignature, sha256Hex, type BackgroundAccess, type GuardedActions, type InsightContribution, type ModelSignature, type ModuleContext, type ModuleMail, type ModuleRequestContext } from "../../application";
import type { Clock, JsonValue, Logger, MailMessage, MailRef, RecordStore } from "../../domain";
import { CACHE_COLLECTION, cacheKey, readVerdict } from "./classifier";
import { CLASSIFIER_ROLE, classifierInstructions, classifierSchema, renderClassifierInput } from "./prompts";
import { parseAccounts, parseDestination, readGrant } from "./settings";

/** The view's and the insight's title. */
export const MESSAGE_VIEW_TITLE = "Classification";
export const verdictText = (tags: string[]): string => (tags.length === 0 ? "No rules matched." : `Matching tags: ${tags.join(", ")}`);

type MessageRefusal = "invalid_request" | "no_rules" | "not_configured" | "changed" | "changed_after_send" | "endpoint_permission_denied" | "moved" | "missing" | "invalid_output" | "failed";

interface Deps {
  mail: ModuleMail;
  records: RecordStore;
  clock: Clock;
  logger: Logger;
  background: Pick<BackgroundAccess, "modelDestination" | "grants">;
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

async function enabledRules(background: Deps["background"], ref: MailRef) {
  const { grant } = await readGrant(background);
  return parseAccounts(grant?.configuration)?.find((account) => account.accountId === ref.accountId)?.rules.filter((rule) => rule.enabled) ?? [];
}

type Rules = Awaited<ReturnType<typeof enabledRules>>;

async function cachedMatches(deps: Pick<Deps, "records" | "clock">, input: string, signature: ModelSignature, rules: Rules): Promise<string[] | null> {
  const hash = await sha256Hex(input);
  const tags = new Set<string>();
  for (const rule of rules) {
    const verdict = readVerdict(await deps.records.get(CACHE_COLLECTION, await cacheKey(hash, signature, rule.prompt)), deps.clock.now());
    if (verdict === undefined) return null;
    if (verdict) tags.add(rule.tagKey);
  }
  return [...tags];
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
    const rules = await enabledRules(deps.background, ref);
    if (rules.length === 0) return { ok: false, error: "no_rules", destination };
    if (now === undefined) return { ok: true, matches: null, destination };
    const message = await readAt(deps, ref, context.signal, context.actions);
    if (typeof message === "string") return { ok: false, error: message, destination };
    return { ok: true, matches: await cachedMatches(deps, renderClassifierInput(message), now.signature, rules), destination };
  };
  const classify = async (request: Record<string, unknown>, context: ModuleRequestContext): Promise<{ ok: true; matches: string[] } | { ok: false; error: MessageRefusal }> => {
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
    const rules = await enabledRules(deps.background, ref);
    if (rules.length === 0) return { ok: false, error: "no_rules" };
    const input = renderClassifierInput(message);
    const hash = await sha256Hex(input);
    const tags = new Set<string>();
    let sent = false;
    for (const rule of rules) {
      context.signal.throwIfAborted();
      const key = await cacheKey(hash, shown, rule.prompt);
      const known = readVerdict(await deps.records.get(CACHE_COLLECTION, key), deps.clock.now());
      if (known !== undefined) {
        if (known) tags.add(rule.tagKey);
        continue;
      }
      // Each additional rule is a new send. Check both the account and location again.
      if (sent) {
        const current = await readAt(deps, ref, context.signal, context.actions);
        if (typeof current === "string" || renderClassifierInput(current) !== input) return { ok: false, error: "changed_after_send" };
      }
      if (deps.mail.isAccountActive && !(await deps.mail.isAccountActive(ref.accountId))) return { ok: false, error: "missing" };
      context.signal.throwIfAborted();
      const answer = await deps.prompts.runOne({ instructions: classifierInstructions(rule.prompt), schema: classifierSchema, input, role: CLASSIFIER_ROLE, options: { signal: context.signal, maxRetries: 1 }, actions: context.actions, expectedSignature: shown });
      if (answer.status === "error" && answer.error.kind === "destination_changed") return { ok: false, error: sent || answer.sent ? "changed_after_send" : "changed" };
      if (answer.status === "invalid_output") return { ok: false, error: "invalid_output" };
      if (answer.status !== "ok") return { ok: false, error: "failed" };
      sent = true;
      const after = await deps.background.modelDestination();
      context.signal.throwIfAborted();
      if (after !== undefined && sameModelSignature(after.signature, shown)) await deps.records.put(CACHE_COLLECTION, key, { matches: answer.value.matches, at: deps.clock.now() });
      if (answer.value.matches) tags.add(rule.tagKey);
    }
    return { ok: true, matches: [...tags] };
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

/** Show matches once all enabled rules have cached answers. The host supplies the displayed message's ref and read. */
export function classificationInsights(deps: Pick<Deps, "mail" | "records" | "clock" | "logger" | "background">): InsightContribution {
  return {
    async cached(ref, { read }) {
      const now = await deps.background.modelDestination();
      if (now === undefined) return undefined;
      const rules = await enabledRules(deps.background, ref);
      if (rules.length === 0) return undefined;
      const message = await read({ countCopies: false });
      if (message === null) return undefined;
      const matches = await cachedMatches(deps, renderClassifierInput(message), now.signature, rules);
      return matches === null ? undefined : { title: MESSAGE_VIEW_TITLE, text: verdictText(matches) };
    },
  };
}
