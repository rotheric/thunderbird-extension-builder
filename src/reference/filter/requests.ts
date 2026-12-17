// The filter's page requests (`tbas.module.filter.*`), answered in the background under `BackgroundModuleHost`: fresh interactive authority per
// request, cancellation by the page's signal and on Clear all. The view only sends these, after the user's click (E3'): the model calls, the mail
// reads and the projection all run here. A run carries the destination the page showed and is refused (`changed`, nothing sent) when another model
// is configured when it starts (as the briefing's `bound`), or is saved before a send: the executor compares it before every fetch (AC-HARD-1),
// and a run any of whose sends was refused so is `changed` as a whole (nothing of it is kept; `sent` counts the messages that may have reached
// the model before the change, one refused at a re-ask or a retry after its first send included, when there are any). Its result is kept in the
// module's records under an id (message refs only, never mail text), so it outlives the event page: Thunderbird suspends an idle event page after
// about 30 s even while the Space is open, and the next request wakes a new background over the same records. Tag matches tags the background's
// own matches of that result, never refs a page names (an unknown id, one a newer run pushed out of the newest `MAX_RESULTS`, or one made before
// a Clear all, is `result_expired`). A result does not expire by age: mail content does not change, a moved message is reconciled when it is
// tagged, and tagging asks no model.
// The context menu (AC-UI-2) leaves a handoff here: the refs the shell collected, kept in the records (the latest click only, for a few minutes). A run
// over it checks each ref's location (a message found elsewhere is `moved`, never sent); a completed run uses it up. Each handoff has an opaque id that
// `status` reports and a run must name: a run naming another handoff than the live one (a newer click replaced it) is `selection_changed`, nothing
// sent, never run over the newer selection; with no live handoff (expired, cleared, used up) it is `handoff_expired`.
import { MODULE_REQUEST_MAX_MS, mailActingFor, sameModelSignature, type BackgroundAccess, type MenuClick, type ModelSignature, type ModuleContext, type ModuleMail, type ModuleRequestContext, type ProjectionService, type RequestContribution } from "../../application";
import type { Clock, JsonValue, Logger, MailRef, MailSelection, ProviderKind, PromptExecutor, RecordStore } from "../../domain";
import { runFilter, type FilterResult, type ScopeChoice } from "./filter";

type Refusal = "invalid_request" | "not_configured" | "changed" | "endpoint_permission_denied" | "handoff_expired" | "selection_changed" | "result_expired" | "projection_disabled" | "notice_required" | "failed";

/** How long a context-menu handoff waits for its run, and how many messages one carries at most (the rest of a larger selection is left out). */
const HANDOFF_LIFETIME_MS = 10 * 60 * 1000;
export const MAX_HANDOFF_REFS = 1000;
/** How many runs' results are kept at once (the oldest is dropped first). */
const MAX_RESULTS = 4;
const MAX_CONDITION_CHARS = 10_000;
/** The records the handoff and results are bound to: Clear all removes them, so nothing held before a clear is used after it. */
const STATE_COLLECTION = "filter-state";
const EPOCH_KEY = "epoch";
/** In `STATE_COLLECTION`: the live handoff (one record). */
const HANDOFF_KEY = "handoff";
/** The kept results, by id: `StoredResult`. */
const RESULTS_COLLECTION = "filter-results";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const short = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
const asJson = (answer: unknown): JsonValue => JSON.parse(JSON.stringify(answer)) as JsonValue;
const refKey = (r: MailRef): string => JSON.stringify([r.accountId, r.folderPath, r.messageId ?? null, r.fingerprint]);
const PROVIDERS: readonly string[] = ["ollama", "openai-compatible", "openai", "anthropic"];
/** How many of a run's messages may have reached the model: the verdicts, and the failures of a message a request about it may have reached (a re-ask or a retry refused after a first send included). */
const sentOf = (result: FilterResult): number => result.matches.length + result.nonMatches + result.errors.filter((e) => e.sent === true).length;

/** The scope the page asks for: one of the view's choices, or the context-menu handoff it was offered (by id). A days value that is not a number reaches `runFilter` as NaN (it says why). */
type RequestedScope = Exclude<ScopeChoice, { kind: "refs" }> | { kind: "handoff"; id: string };

function parseScope(value: unknown): RequestedScope | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind === "selected" || value.kind === "folder" || value.kind === "unread") return { kind: value.kind };
  if (value.kind === "handoff") return short(value.id, 100) && value.id !== "" ? { kind: "handoff", id: value.id } : undefined;
  if (value.kind === "lastDays") return { kind: "lastDays", days: typeof value.days === "number" ? value.days : Number.NaN };
  return undefined;
}

function parseDestination(value: unknown): ModelSignature | undefined {
  if (!isRecord(value) || typeof value.provider !== "string" || !PROVIDERS.includes(value.provider) || !short(value.model, 500) || !(value.endpoint === null || short(value.endpoint, 2000))) return undefined;
  return { provider: value.provider as ProviderKind, model: value.model, endpoint: value.endpoint };
}

/** What the page is shown of a result: the texts, never a ref (Tag matches names the result by its id). */
function publicResult(result: FilterResult) {
  return {
    ...result,
    matches: result.matches.map(({ subject, from, date, reason, partial }) => ({ subject, from, date, reason, partial })),
    errors: result.errors.map(({ subject, kind, message }) => ({ subject, kind, message })),
  };
}

interface Handoff {
  /** Opaque, per click: the page names the handoff it showed, so a newer click is never run in its place. */
  id: string;
  refs: MailRef[];
  folder?: string;
  /** More messages were selected than `MAX_HANDOFF_REFS`. */
  capped: boolean;
  at: number;
  epoch: string;
}

/** A kept result: the refs of its matches, the Clear all epoch it was made in, and when (the oldest is dropped first). */
interface StoredResult {
  refs: MailRef[];
  epoch: string;
  at: number;
}

const isHandoff = (v: unknown): v is Handoff => isRecord(v) && typeof v.id === "string" && Array.isArray(v.refs) && typeof v.capped === "boolean" && typeof v.at === "number" && typeof v.epoch === "string";
const isStoredResult = (v: unknown): v is StoredResult => isRecord(v) && Array.isArray(v.refs) && typeof v.epoch === "string" && typeof v.at === "number";

interface FilterBackgroundDeps {
  mail: ModuleMail;
  selection: MailSelection;
  projection: ProjectionService;
  prompts: ModuleContext["promptExecutor"];
  records: RecordStore;
  clock: Clock;
  logger: Logger;
  background: Pick<BackgroundAccess, "modelDestination">;
}

/** The filter's background: its request handler and its context-menu click, over the handoff and the kept results in the module's records. */
export function filterBackground(deps: FilterBackgroundDeps): { requests: RequestContribution; menuClick: (click: MenuClick) => Promise<void> } {
  const epoch = async (): Promise<string> => {
    const fresh = crypto.randomUUID();
    const held = await deps.records.update(STATE_COLLECTION, EPOCH_KEY, (current: JsonValue | undefined) => (isRecord(current) && typeof current.epoch === "string" ? current : { epoch: fresh }));
    return (held as { epoch: string }).epoch;
  };
  /** The handoff while it lives (not expired, not from before a Clear all); a dead one is removed (unless a newer click replaced it meanwhile). */
  const liveHandoff = async (): Promise<Handoff | undefined> => {
    const held = await deps.records.get(STATE_COLLECTION, HANDOFF_KEY);
    if (held === undefined) return undefined;
    if (isHandoff(held) && held.at + HANDOFF_LIFETIME_MS >= deps.clock.now() && held.epoch === (await epoch())) return held;
    await dropHandoff(isHandoff(held) ? held.id : undefined);
    return undefined;
  };
  /** Removes the handoff `id` (any unreadable one for `undefined`), never a newer click's. */
  const dropHandoff = (id: string | undefined) => deps.records.deleteIf(STATE_COLLECTION, HANDOFF_KEY, (current) => isHandoff(current) && current.id !== id);
  const bound = async (shown: ModelSignature): Promise<Refusal | undefined> => {
    const now = await deps.background.modelDestination();
    if (now === undefined) return "not_configured";
    if (!sameModelSignature(now.signature, shown)) return "changed";
    return now.permitted ? undefined : "endpoint_permission_denied";
  };

  const menuClick = async (click: MenuClick): Promise<void> => {
    const seen = new Set<string>();
    const refs = click.refs.filter((r) => !seen.has(refKey(r)) && (seen.add(refKey(r)), true));
    // The latest click replaces any earlier handoff, an empty one included (nothing is then offered).
    if (refs.length === 0) return void (await deps.records.delete(STATE_COLLECTION, HANDOFF_KEY));
    const folder = short(click.folder, 500) && click.folder !== "" ? click.folder : undefined;
    const handoff: Handoff = { id: crypto.randomUUID(), refs: refs.slice(0, MAX_HANDOFF_REFS), ...(folder === undefined ? {} : { folder }), capped: refs.length > MAX_HANDOFF_REFS, at: deps.clock.now(), epoch: await epoch() };
    await deps.records.put(STATE_COLLECTION, HANDOFF_KEY, asJson(handoff));
  };
  /** Keeps a run's matches under a fresh id, then drops the oldest results beyond `MAX_RESULTS` (never the one just kept). */
  const keepResult = async (refs: MailRef[], bornIn: string): Promise<string> => {
    const id = crypto.randomUUID();
    const stored: StoredResult = { refs, epoch: bornIn, at: deps.clock.now() };
    await deps.records.put(RESULTS_COLLECTION, id, asJson(stored));
    const others = (await deps.records.list(RESULTS_COLLECTION)).filter((e) => e.key !== id);
    others.sort((a, b) => (isStoredResult(a.value) ? a.value.at : 0) - (isStoredResult(b.value) ? b.value.at : 0));
    for (const old of others.slice(0, Math.max(0, others.length - (MAX_RESULTS - 1)))) await deps.records.delete(RESULTS_COLLECTION, old.key);
    return id;
  };

  const status = async () => {
    // Whether tagging is enabled and the notice acknowledged is asked at Tag matches (`project`), when it matters, not here.
    const [now, offered] = await Promise.all([deps.background.modelDestination(), liveHandoff()]);
    return {
      ok: true,
      destination: now === undefined ? null : { signature: now.signature, text: now.text, permitted: now.permitted },
      handoff: offered === undefined ? null : { id: offered.id, count: offered.refs.length, folder: offered.folder ?? null, capped: offered.capped },
    };
  };

  const run = async (request: Record<string, unknown>, context: ModuleRequestContext) => {
    const scope = parseScope(request.scope);
    const shown = parseDestination(request.destination);
    const model = request.model === undefined ? undefined : request.model;
    if (scope === undefined || shown === undefined || !short(request.condition, MAX_CONDITION_CHARS) || !(model === undefined || (short(model, 200) && model.trim() !== ""))) return { ok: false, error: "invalid_request" };
    const refused = await bound(shown);
    if (refused !== undefined) return { ok: false, error: refused };
    const used = scope.kind === "handoff" ? await liveHandoff() : undefined;
    if (scope.kind === "handoff" && used === undefined) return { ok: false, error: "handoff_expired" };
    if (scope.kind === "handoff" && used?.id !== scope.id) return { ok: false, error: "selection_changed" };
    const choice: ScopeChoice = used !== undefined ? { kind: "refs", refs: used.refs } : (scope as Exclude<RequestedScope, { kind: "handoff" }>);
    // Which mail tab the selection comes from, for the view to say when it is not the active one (S6.1).
    const source = scope.kind === "selected" ? await deps.selection.source({ signal: context.signal }) : undefined;
    const bornIn = await epoch();
    const { actions, signal } = context;
    const executor: PromptExecutor = { run: (r) => deps.prompts.run({ ...r, actions, expectedSignature: shown }), runOne: (r) => deps.prompts.runOne({ ...r, actions, expectedSignature: shown }) };
    const result = await runFilter(
      // The user's run reads under this request's interactive actions, wherever the scope lies (AC-HARD-2: only background reads are limited).
      { executor, mail: mailActingFor(deps.mail, actions), selection: deps.selection, logger: deps.logger },
      { condition: request.condition as string, scope: choice, ...(model === undefined ? {} : { model: model.trim() }), signal, onProgress: (p) => context.progress({ done: p.done + p.failed + p.cancelled, total: p.total }) },
    );
    // Cancelled by the page, the deadline or Clear all: the host answers for it, and nothing of this run is kept.
    signal.throwIfAborted();
    if (result.errors.some((e) => e.kind === "destination_changed")) {
      const sent = sentOf(result);
      return sent === 0 ? { ok: false, error: "changed" } : { ok: false, error: "changed", sent };
    }
    const resultId = result.matches.length > 0 ? await keepResult(result.matches.map((m) => m.ref), bornIn) : null;
    // A completed run uses its handoff up, unless a newer click replaced it meanwhile.
    if (used !== undefined && result.status === "completed") await dropHandoff(used.id);
    return { ok: true, resultId, result: publicResult(result), source: source === undefined ? null : { active: source.active, folder: source.folder ?? null } };
  };

  /** The refs of the result the page names, while it is kept: `undefined` for a malformed id, `null` for an unknown or dropped one, or one from before a clear. */
  const resultOf = async (id: unknown) => {
    if (!short(id, 100)) return undefined;
    if (id === "") return null;
    const held = await deps.records.get(RESULTS_COLLECTION, id);
    if (isStoredResult(held) && held.epoch === (await epoch())) return held;
    if (held !== undefined) await deps.records.delete(RESULTS_COLLECTION, id);
    return null;
  };
  const project = async (request: Record<string, unknown>, context: ModuleRequestContext) => {
    const held = await resultOf(request.resultId);
    if (held === undefined) return { ok: false, error: "invalid_request" };
    if (held === null) return { ok: false, error: "result_expired" };
    if (!(await deps.projection.isEnabled().catch(() => false))) return { ok: false, error: "projection_disabled" };
    // The tag-sync notice comes before the first projection (AC-TAG-2): the page shows it, and `acknowledge` records the user's answer.
    if (!(await deps.projection.tagSyncAcknowledged())) return { ok: false, error: "notice_required" };
    // The tag confirmation is asked on the requesting page (the confirmation relay): nothing to do here but act under this request's actions.
    return { ok: true, outcome: await deps.projection.project(context.actions, { refs: held.refs, signal: context.signal }) };
  };

  return {
    menuClick,
    requests: {
      // A run asks the model once per message; a projection waits for the user's confirmation.
      deadlines: { run: MODULE_REQUEST_MAX_MS, project: MODULE_REQUEST_MAX_MS, cleanup: MODULE_REQUEST_MAX_MS },
      async handle(request, context) {
        try {
          switch (request.type) {
            case "selection": {
              const refs = await deps.selection.selectedRefs({ signal: context.signal });
              const folders = new Set(refs.map((ref) => ref.folderPath));
              return asJson({ count: refs.length, folder: folders.size === 1 ? refs[0]?.folderPath ?? null : null });
            }
            case "status":
              return asJson(await status());
            case "run":
              return asJson(await run(request, context));
            case "project":
              return asJson(await project(request, context));
            case "cleanup":
              return asJson({ ok: true, report: await deps.projection.cleanup(context.actions, { signal: context.signal }) });
            case "acknowledge":
              await deps.projection.acknowledgeTagSync();
              return asJson({ ok: true });
            default:
              return asJson({ ok: false, error: "invalid_request" });
          }
        } catch (error) {
          // A cancellation, the deadline or Clear all: the host answers for it (`cancelled`, `timeout`, `clearing`).
          if (context.signal.aborted) throw error;
          deps.logger.warn("a filter request failed", { type: request.type, errorName: error instanceof Error ? error.name : "error" });
          return asJson({ ok: false, error: "failed" });
        }
      },
    },
  };
}
