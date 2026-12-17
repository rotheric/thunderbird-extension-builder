// The briefing's page requests (`tbas.module.briefing.*`), answered in the background under `BackgroundModuleHost`: fresh interactive authority per
// request, the 30 s deadline, cancellation on Clear all. A briefing is user-started: the page sends these after the user's click, and every model
// call runs on the interactive path under that request's actions. No grant, no job, no tag: nothing here is unattended. Each request that sends
// mail to the model carries the destination the page showed, and is refused (`changed`, nothing sent) when another model is configured when the
// request starts (E2), and again at every send: the executor compares the signature before each fetch, a retry included (AC-HARD-1).
// A plan is the background's: the page echoes its id, and only the plan's own messages, total and time are used (an unknown or expired id, or
// one made before a Clear all, is `plan_expired`). Only `accept`, which the page sends for a briefing it drew, moves "since last briefing" on.
// Plans are kept in the module's records (message refs, counts and times, never mail text), not in the event page's memory: Thunderbird
// suspends an idle event page after about 30 s, and the next request wakes a new background over the same records.
import { mailActingFor, sameModelSignature, type BackgroundAccess, type ModelSignature, type ModuleMail, type ModuleRequestContext, type RequestContribution } from "../../application";
import type { JsonValue, MailRef, ProviderKind, RecordStore } from "../../domain";
import { DEFAULT_BUDGET, FULL_BODY_LIMIT, MAX_BUDGET, MAX_RECENT_DAYS, PLANS_KEY, STATE_COLLECTION, SUMMARIZE_CHUNK, acceptBriefing, planBriefing, readWatermark, summarizeMessages, synthesizeBriefing, type BriefingDeps, type BriefingPlan, type BriefingScope } from "./briefing";

type Refusal = "invalid_request" | "not_configured" | "changed" | "endpoint_permission_denied" | "failed";

/** How long a plan can be summarized and synthesized, and how many are kept at once (the oldest is dropped first). */
export const PLAN_LIFETIME_MS = 15 * 60 * 1000;
const MAX_PLANS = 8;
/** The kept plans, by id: `StoredPlan`. Clear all removes them. */
const PLANS_COLLECTION = "briefing-plans";
const refKey = (r: MailRef): string => JSON.stringify([r.accountId, r.folderPath, r.messageId ?? null, r.fingerprint]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const PROVIDERS: readonly string[] = ["ollama", "openai-compatible", "openai", "anthropic"];
const asJson = (answer: unknown): JsonValue => JSON.parse(JSON.stringify(answer)) as JsonValue;
const short = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;

function parseScope(value: unknown): BriefingScope | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind === "unread" || value.kind === "since_last") return { kind: value.kind };
  if (value.kind === "recent" && Number.isSafeInteger(value.days) && (value.days as number) >= 1 && (value.days as number) <= MAX_RECENT_DAYS) return { kind: "recent", days: value.days as number };
  return undefined;
}

export function parseDestination(value: unknown): ModelSignature | undefined {
  if (!isRecord(value) || typeof value.provider !== "string" || !PROVIDERS.includes(value.provider) || !short(value.model, 500) || !(value.endpoint === null || short(value.endpoint, 2000))) return undefined;
  return { provider: value.provider as ProviderKind, model: value.model, endpoint: value.endpoint };
}

/** A page-supplied ref (from a plan, or the popup's displayed message): shape only (the background reconciles it again before reading). */
export function parseRef(value: unknown): MailRef | undefined {
  if (!isRecord(value) || !short(value.accountId, 200) || value.accountId === "" || !short(value.folderPath, 1000) || !value.folderPath.startsWith("/") || !short(value.fingerprint, 200) || !Number.isSafeInteger(value.lastNumericId)) return undefined;
  if (value.messageId !== undefined && !short(value.messageId, 1000)) return undefined;
  if (value.copies !== undefined && !(Number.isSafeInteger(value.copies) && (value.copies as number) >= 0)) return undefined;
  return { accountId: value.accountId, folderPath: value.folderPath, fingerprint: value.fingerprint, lastNumericId: value.lastNumericId as number, ...(value.messageId === undefined ? {} : { messageId: value.messageId }), ...(value.copies === undefined ? {} : { copies: value.copies as number }) };
}

function parseRefs(value: unknown, max: number): MailRef[] | undefined {
  if (!Array.isArray(value) || value.length > max) return undefined;
  const refs = value.map(parseRef);
  if (!refs.every((r): r is MailRef => r !== undefined)) return undefined;
  // A message named twice is one message: a repeat is malformed, not a second source.
  const keys = new Set(refs.map(refKey));
  return keys.size === refs.length ? refs : undefined;
}

/** What a request after `plan` needs of a plan: its scope and time (for `accept`), its counts and its messages' refs (the only ones it may send). */
interface StoredPlan {
  scope: BriefingPlan["scope"];
  asOf: number;
  total: number;
  ambiguous: number;
  refs: MailRef[];
  expires: number;
  epoch: string;
  /** The latest synthesis of the plan succeeded over its whole input: only then may it be accepted. */
  synthesized: boolean;
}

const isStoredPlan = (v: unknown): v is StoredPlan =>
  isRecord(v) && isRecord(v.scope) && typeof v.asOf === "number" && typeof v.total === "number" && typeof v.ambiguous === "number" && Array.isArray(v.refs) && typeof v.expires === "number" && typeof v.epoch === "string" && typeof v.synthesized === "boolean";

/** Keeps a plan under `id`, then drops the oldest plans beyond `MAX_PLANS` (never the one just kept). */
async function keepPlan(records: RecordStore, id: string, plan: StoredPlan): Promise<void> {
  await records.put(PLANS_COLLECTION, id, asJson(plan));
  const others = (await records.list(PLANS_COLLECTION)).filter((e) => e.key !== id);
  others.sort((a, b) => (isStoredPlan(a.value) ? a.value.expires : 0) - (isStoredPlan(b.value) ? b.value.expires : 0));
  for (const old of others.slice(0, Math.max(0, others.length - (MAX_PLANS - 1)))) await records.delete(PLANS_COLLECTION, old.key);
}

export function briefingRequests(deps: Omit<BriefingDeps, "mail"> & { mail: ModuleMail; background: Pick<BackgroundAccess, "modelDestination"> }): RequestContribution {
  // A user-started request reads under its own interactive actions: the host does not limit it to a grant's folders (AC-HARD-2).
  const acting = (context: ModuleRequestContext): BriefingDeps => ({ ...deps, mail: mailActingFor(deps.mail, context.actions) });
  /** The id the plans are bound to, from the owned records: Clear all removes it, so a plan made before a clear never matches the next one. */
  const epoch = async (): Promise<string> => {
    const fresh = crypto.randomUUID();
    const held = await deps.records.update(STATE_COLLECTION, PLANS_KEY, (current: JsonValue | undefined) => (isRecord(current) && typeof current.epoch === "string" ? current : { epoch: fresh }));
    return (held as { epoch: string }).epoch;
  };
  /** The plan the page names, while it lives; `undefined` for a malformed id, `null` for an unknown or expired one, or one from before a clear. */
  const planOf = async (id: unknown): Promise<(StoredPlan & { id: string; byKey: Map<string, MailRef> }) | null | undefined> => {
    if (!short(id, 100)) return undefined;
    if (id === "") return null;
    const held: unknown = await deps.records.get(PLANS_COLLECTION, id);
    if (isStoredPlan(held) && held.expires >= deps.clock.now()) {
      const current = await epoch();
      if (held.epoch === current) return { ...held, id, byKey: new Map(held.refs.map((r) => [refKey(r), r])) };
      // Only the plans of an obsolete epoch: one made after the clear stays valid (AC-HARD-5).
      for (const { key } of await deps.records.list(PLANS_COLLECTION)) await deps.records.deleteIf(PLANS_COLLECTION, key, (other) => isStoredPlan(other) && other.epoch === current);
    }
    // Expired, of an obsolete epoch, or the marker a late synthesis leaves for a plan used up meanwhile (`synthesize`): gone.
    if (held !== undefined) await deps.records.delete(PLANS_COLLECTION, id);
    return null;
  };
  const destination = async () => (await deps.background.modelDestination())?.signature;
  /** When the request starts: the model the page showed is the one configured, and its endpoint may be contacted (each send is compared again, see above). */
  const bound = async (shown: ModelSignature): Promise<Refusal | undefined> => {
    const now = await deps.background.modelDestination();
    if (now === undefined) return "not_configured";
    if (!sameModelSignature(now.signature, shown)) return "changed";
    return now.permitted ? undefined : "endpoint_permission_denied";
  };
  const status = async () => {
    const [now, watermark] = await Promise.all([deps.background.modelDestination(), readWatermark(deps.records)]);
    return { ok: true, destination: now === undefined ? null : { signature: now.signature, text: now.text, permitted: now.permitted }, watermark, budget: DEFAULT_BUDGET, maxBudget: MAX_BUDGET, fullBodyLimit: FULL_BODY_LIMIT, chunk: SUMMARIZE_CHUNK };
  };
  const plan = async (request: Record<string, unknown>, context: ModuleRequestContext) => {
    const scope = parseScope(request.scope);
    const budget = request.budget === undefined ? DEFAULT_BUDGET : request.budget;
    if (scope === undefined || !Number.isSafeInteger(budget) || (budget as number) < 1 || (budget as number) > MAX_BUDGET) return { ok: false, error: "invalid_request" };
    const bornIn = await epoch();
    const planned = await planBriefing(acting(context), scope, budget as number, context.signal);
    const id = crypto.randomUUID();
    const { asOf, total, ambiguous } = planned;
    await keepPlan(deps.records, id, { scope: planned.scope, asOf, total, ambiguous, refs: planned.messages.map((m) => m.ref), expires: deps.clock.now() + PLAN_LIFETIME_MS, epoch: bornIn, synthesized: false });
    return { ok: true, plan: { ...planned, id } };
  };
  const summarize = async (request: Record<string, unknown>, context: ModuleRequestContext) => {
    const refs = parseRefs(request.refs, SUMMARIZE_CHUNK);
    const shown = parseDestination(request.destination);
    const held = await planOf(request.planId);
    if (refs === undefined || shown === undefined || held === undefined) return { ok: false, error: "invalid_request" };
    if (held === null) return { ok: false, error: "plan_expired" };
    // Only the plan's own messages, as the plan holds them: a ref the plan did not hand out is not the briefing's to send, and the page's copy of
    // one (its copy count or numeric id altered) is never read in place of the plan's.
    const own = refs.map((r) => held.byKey.get(refKey(r)));
    if (!own.every((r): r is MailRef => r !== undefined)) return { ok: false, error: "invalid_request" };
    const refused = await bound(shown);
    if (refused !== undefined) return { ok: false, error: refused };
    const outcomes = await summarizeMessages({ ...acting(context), destination }, own, shown, context.actions, context.signal);
    return outcomes === "changed" ? { ok: false, error: "changed" } : { ok: true, outcomes };
  };
  const synthesize = async (request: Record<string, unknown>, context: ModuleRequestContext) => {
    const shown = parseDestination(request.destination);
    const held = await planOf(request.planId);
    if (shown === undefined || held === undefined) return { ok: false, error: "invalid_request" };
    if (held === null) return { ok: false, error: "plan_expired" };
    const refused = await bound(shown);
    if (refused !== undefined) return { ok: false, error: refused };
    const { total, ambiguous, refs } = held;
    const outcome = await synthesizeBriefing(acting(context), { total, ambiguous, refs }, shown, context.actions, context.signal);
    // A briefing over a cut input may miss messages: it is shown, but it does not move "since last briefing" on.
    // Only the latest synthesis counts: one over a cut input after a clean one leaves the plan unaccepted.
    const synthesized = outcome.ok && !outcome.briefing.truncated;
    // In one atomic step, and never for a plan accepted, dropped or cleared meanwhile: `update` writes even for an absent key, so it then leaves a
    // marker that is not a plan (`planOf` answers `plan_expired` for it and removes it), never a live plan again.
    await deps.records.update(PLANS_COLLECTION, held.id, (current: JsonValue | undefined) => (isStoredPlan(current) ? asJson({ ...(current as StoredPlan), synthesized }) : { gone: true }));
    return outcome;
  };
  /** The page drew the synthesized briefing (not cancelled, not unmounted): the plan is used up, and "since last briefing" moves on. */
  const accept = async (request: Record<string, unknown>, context: ModuleRequestContext) => {
    const held = await planOf(request.planId);
    if (held === undefined) return { ok: false, error: "invalid_request" };
    if (held === null) return { ok: false, error: "plan_expired" };
    if (!held.synthesized) return { ok: false, error: "invalid_request" };
    // Used up once, atomically: removed only while it is still this epoch's plan with a whole synthesis (a later synthesis over a cut input, or
    // another accept, may have come in since it was read). Of two accepts only the one that removed it moves "since last briefing" on.
    const stillAcceptable = (current: JsonValue) => isStoredPlan(current) && current.synthesized && current.epoch === held.epoch;
    if (!(await deps.records.deleteIf(PLANS_COLLECTION, held.id, (current) => !stillAcceptable(current)))) {
      const now: unknown = await deps.records.get(PLANS_COLLECTION, held.id);
      return { ok: false, error: isStoredPlan(now) && now.epoch === held.epoch ? "invalid_request" : "plan_expired" };
    }
    await acceptBriefing(deps, held, context.signal);
    return { ok: true };
  };
  return {
    async handle(request, context) {
      try {
        switch (request.type) {
          case "status":
            return asJson(await status());
          case "plan":
            return asJson(await plan(request, context));
          case "summarize":
            return asJson(await summarize(request, context));
          case "synthesize":
            return asJson(await synthesize(request, context));
          case "accept":
            return asJson(await accept(request, context));
          default:
            return asJson({ ok: false, error: "invalid_request" });
        }
      } catch (error) {
        // A cancellation, the deadline or Clear all: the host answers for it (`cancelled`, `timeout`, `clearing`).
        if (context.signal.aborted) throw error;
        deps.logger.warn("a briefing request failed", { type: request.type, errorName: error instanceof Error ? error.name : "error" });
        return asJson({ ok: false, error: "failed" });
      }
    },
  };
}
