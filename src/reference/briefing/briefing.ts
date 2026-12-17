// The briefing's three steps, each run in the background for one trusted page request (AC-BRF-*): `planBriefing` picks the newest B messages of the
// scope and counts the rest; `summarizeMessages` is the map step (one cached summary per message, seam result-cache); `synthesizeBriefing` is the
// reduce step (one model call over numbered entries) and keeps only source references that name a processed message; `acceptBriefing` is the
// page's confirmation that it drew the result (only then does "since last briefing" move on). Read-only: nothing here
// takes a `GuardedActions` method (AC-BRF-4); the request's interactive actions only authorize the model calls (`ModuleContext.promptExecutor`).
import { DEFAULT_CONCURRENCY, type GuardedActions, type ModelSignature, type ModuleContext, type SummaryCache } from "../../application";
import { isInboxFolder, type Clock, type JsonValue, type Logger, type MailAccess, type MailMessage, type MailRef, type RecordStore } from "../../domain";
import { BRIEFING_ROLE, bodyCut, renderMessage, renderSynthesisInput, summaryInstructions, summarySchema, synthesisInstructions, synthesisSchema } from "./prompts";

/** B: messages one briefing processes by default (the newest), and its bounds. */
export const DEFAULT_BUDGET = 25;
export const MAX_BUDGET = 50;
/** B_full: up to this many messages in scope the synthesis reads them whole; above it, it reads their cached summaries (AC-BRF-3). */
export const FULL_BODY_LIMIT = 10;
/**
 * Messages one summarize request takes: as many as the executor runs at once (and the request asks for that concurrency), so every summary of
 * the chunk starts at once and none waits for a slot. Each request runs under the 30 s request deadline.
 */
export const SUMMARIZE_CHUNK = DEFAULT_CONCURRENCY;
/** One summary may take this long: all of the chunk run together, so a slower one fails alone and the request still ends inside its deadline. */
const SUMMARY_TIMEOUT_MS = 25_000;
/** "Since last briefing" before the first one: the last day. A `recent` window is 1 to `MAX_RECENT_DAYS` days. */
const FIRST_SINCE_LAST_DAYS = 1;
export const MAX_RECENT_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Owned data: the summary cache, and the watermark of "since last briefing". */
export const SUMMARY_COLLECTION = "briefing-summaries";
export const STATE_COLLECTION = "briefing-state";
export const WATERMARK_KEY = "watermark";
/** In `STATE_COLLECTION`: a random id the plans are bound to. Clear all removes it, and with it every plan made before (no mail data). */
export const PLANS_KEY = "plans";

export type BriefingScope = { kind: "unread" } | { kind: "recent"; days: number } | { kind: "since_last" };

/** What a briefing would cover. `since`: the start of the recent window (null for `unread`); `asOf`: when it was planned. */
export interface BriefingPlan {
  scope: BriefingScope;
  since: number | null;
  asOf: number;
  /** Messages in scope; `messages` are the newest `budget` of them, `omitted` the rest. */
  total: number;
  omitted: number;
  /** Planned messages whose copies share one folder and one identity: the background cannot tell them apart, so they are failed, not sent. */
  ambiguous: number;
  messages: Array<{ ref: MailRef; subject: string; from: string; date: string; unread: boolean }>;
  /** Whether the synthesis reads summaries (the map step is needed) or the messages themselves. */
  mode: "summaries" | "bodies";
}

/** A source of the briefing: a processed message, with a ref counted for opening it. */
interface Source {
  ref: MailRef;
  subject: string;
  from: string;
  date: string;
}

export interface Briefing {
  developments: Array<{ title: string; items: Array<{ text: string; sources: number[] }> }>;
  /** `sources` above index this list: every one is a processed message (AC-BRF-3). */
  messages: Source[];
  counts: { total: number; processed: number; omitted: number; failed: number };
  /** True only when every message in scope was processed and the model saw all of it (AC-BRF-2: never claimed otherwise). */
  fullCoverage: boolean;
  /** The synthesis input was cut to fit the model's context (the oldest entries first): the briefing may miss messages it counts as processed. */
  truncated: boolean;
  mode: BriefingPlan["mode"];
}

type SynthesisOutcome = { ok: true; briefing: Briefing } | { ok: false; error: "invalid_output" | "model_failed" | "cancelled" | "changed" };

export interface BriefingDeps {
  mail: MailAccess;
  records: RecordStore;
  clock: Clock;
  logger: Logger;
  summaries: SummaryCache;
  prompts: ModuleContext["promptExecutor"];
}

const placeKey = (r: MailRef): string => JSON.stringify([r.accountId, r.folderPath, r.messageId ?? null, r.fingerprint]);
const modeOf = (total: number): BriefingPlan["mode"] => (total > FULL_BODY_LIMIT ? "summaries" : "bodies");
const timeOf = (date: string): number => {
  const t = Date.parse(date);
  return Number.isFinite(t) ? t : Number.NEGATIVE_INFINITY;
};

/** The watermark of "since last briefing" (ms), or null before the first completed one. */
export async function readWatermark(records: RecordStore): Promise<number | null> {
  const value = await records.get(STATE_COLLECTION, WATERMARK_KEY);
  return typeof value === "object" && value !== null && !Array.isArray(value) && typeof value.at === "number" && Number.isFinite(value.at) ? value.at : null;
}

/**
 * The scope (AC-BRF-1) over the inbox folders, newest first: `unread` is every unread message, however old; `recent` every message, read or not,
 * dated within the window (the last `days` days, or since the watermark). The newest `budget` are processed, the rest counted as omitted (AC-BRF-2).
 */
export async function planBriefing(deps: Pick<BriefingDeps, "mail" | "records" | "clock">, scope: BriefingScope, budget: number, signal: AbortSignal): Promise<BriefingPlan> {
  const asOf = deps.clock.now();
  const since = scope.kind === "unread" ? null : scope.kind === "recent" ? asOf - scope.days * DAY_MS : ((await readWatermark(deps.records)) ?? asOf - FIRST_SINCE_LAST_DAYS * DAY_MS);
  signal.throwIfAborted();
  const folders = (await deps.mail.listFolders()).filter(isInboxFolder).map((f) => ({ accountId: f.accountId, path: f.path }));
  signal.throwIfAborted();
  // The search counts whole days back from its own clock reading, taken after the folder scan: it is asked for a day more, and the window itself
  // is applied below against `asOf` (a message dated before `since`, or after `asOf`, is not in it).
  const found = folders.length === 0 ? [] : await deps.mail.search({ folders, ...(scope.kind === "unread" ? { unreadOnly: true } : { lastDays: Math.max(1, Math.ceil((asOf - since!) / DAY_MS)) + 1 }) }, undefined, undefined, { signal, countCopies: false });
  const inScope = since === null ? found : found.filter((m) => timeOf(m.date) >= since && timeOf(m.date) <= asOf);
  const newest = inScope.slice(0, budget);
  // Copies in one folder with one identity are one key to the background (and ambiguous to the resolver): none of them is planned.
  const seen = new Map<string, number>();
  for (const m of newest) seen.set(placeKey(m.ref), (seen.get(placeKey(m.ref)) ?? 0) + 1);
  const distinct = newest.filter((m) => seen.get(placeKey(m.ref)) === 1);
  // The processed messages' refs with their copies counted (a bounded probe of at most `budget` messages, not of the whole scope): such a ref
  // follows a move, so the location check at each read is what keeps a moved message out. One that vanished keeps its listing ref and fails then.
  const counted = new Map((distinct.length === 0 ? [] : await deps.mail.search({ refs: distinct.map((m) => m.ref) }, undefined, undefined, { signal })).map((m) => [placeKey(m.ref), m.ref]));
  const messages = distinct.map((m) => ({ ref: counted.get(placeKey(m.ref)) ?? m.ref, subject: m.subject, from: m.from, date: m.date, unread: m.unread }));
  return { scope, since, asOf, total: inScope.length, omitted: inScope.length - newest.length, ambiguous: newest.length - distinct.length, messages, mode: modeOf(inScope.length) };
}

type Summarized = "cached" | "summarized" | "failed";

/**
 * The map step for a chunk of planned messages: each is read and its summary taken from the cache, or asked of the model (the misses run together,
 * bounded by the executor). Identical messages (one cache key) share one model call, and each gets its outcome. A message that cannot be read, or
 * whose summary did not validate, is `failed`. The send is bound to `destination` (the executor compares it before every send): another model
 * saved meanwhile makes the chunk `changed`. A summary is stored only while the configured model is still `destination`, so the cache never files
 * one model's answer under another's key.
 */
export async function summarizeMessages(deps: BriefingDeps & { destination: () => Promise<ModelSignature | undefined> }, refs: readonly MailRef[], destination: ModelSignature, actions: GuardedActions, signal: AbortSignal): Promise<Summarized[] | "changed"> {
  const outcomes: Summarized[] = refs.map(() => "failed");
  /** One per distinct key, with the positions of every message of the chunk that has it. */
  const misses = new Map<string, { indexes: number[]; input: string; cut: boolean }>();
  for (const [index, ref] of refs.entries()) {
    const message = await readOrNull(deps, ref, false, signal);
    if (message === null) continue;
    const input = renderMessage(message);
    const key = await deps.summaries.key(input, destination);
    const shared = misses.get(key);
    if (shared !== undefined) shared.indexes.push(index);
    else if ((await deps.summaries.get(key)) !== undefined) outcomes[index] = "cached";
    else misses.set(key, { indexes: [index], input, cut: bodyCut(message) });
  }
  if (misses.size === 0) return outcomes;
  signal.throwIfAborted();
  const items = [...misses].map(([key, miss]) => ({ key, ...miss }));
  const run = deps.prompts.run({ instructions: summaryInstructions(), schema: summarySchema, items, render: (m) => m.input, role: BRIEFING_ROLE, options: { signal, maxRetries: 1, itemTimeoutMs: SUMMARY_TIMEOUT_MS, concurrency: SUMMARIZE_CHUNK }, actions, expectedSignature: destination });
  const result = await run.result;
  const now = await deps.destination();
  signal.throwIfAborted();
  if (result.results.some((item) => item.status === "error" && item.error.kind === "destination_changed")) return "changed";
  const sameModel = now !== undefined && now.provider === destination.provider && now.model === destination.model && now.endpoint === destination.endpoint;
  for (const item of result.results) {
    const miss = items[item.index];
    if (miss === undefined || item.status !== "ok") continue;
    // Each write after its own check: once Clear all (or the deadline) aborted the request, nothing more is stored.
    signal.throwIfAborted();
    // Kept with its flag: a summary of a message cut to fit the model (by the client, or by `renderMessage`) makes every briefing that uses it `truncated`.
    if (sameModel) await deps.summaries.put(miss.key, item.value.summary, { truncated: item.truncated || miss.cut });
    for (const index of miss.indexes) outcomes[index] = "summarized";
  }
  return outcomes;
}

/**
 * Reads one planned message; null when it cannot be read (gone, ambiguous, failed) or is no longer where the plan found it: the resolver follows a
 * move, but a message moved to another account or folder, or out of the inboxes, is not the briefing's to send (as `WorkflowModels.run` refuses a
 * delivery whose message left its approved folder). A cancellation propagates.
 */
async function readOrNull(deps: Pick<BriefingDeps, "mail" | "logger">, ref: MailRef, countCopies: boolean, signal: AbortSignal): Promise<MailMessage | null> {
  try {
    const message = await deps.mail.read(ref, { countCopies, signal });
    if (message === null) return null;
    const at = message.ref;
    return at.accountId === ref.accountId && at.folderPath === ref.folderPath && isInboxFolder({ path: at.folderPath }) ? message : null;
  } catch (error) {
    if (signal.aborted) throw error;
    deps.logger.info("a message of the briefing could not be read", { errorName: error instanceof Error ? error.name : "error" });
    return null;
  }
}

/** A thread hint for the synthesis: the subject without reply and forward prefixes. */
const threadOf = (subject: string): string => subject.replace(/^\s*((re|fwd?|aw|wg|sv|vs)\s*(\[\d+\])?\s*:\s*)+/i, "").trim().toLowerCase() || "(no subject)";

/**
 * The reduce step over the planned messages `refs` (newest first) of a plan with `total` messages in scope: each is read again (with a counted ref,
 * so its source link can open it) and given to the model numbered, as its cached summary (`summaries` mode) or whole (`bodies`). A message that
 * cannot be read, or has no cached summary, is `failed` (as are the plan's `ambiguous` ones). The answer's sources are kept only when they name a
 * processed message; an item left without one, and a development left without items, is dropped. An input the client cut to fit the model, or a summary made
 * from a message it cut, is `truncated`: never full coverage, and never accepted. The watermark is not moved here: a result the
 * page discarded must not count (`acceptBriefing`).
 */
export async function synthesizeBriefing(deps: BriefingDeps, plan: { total: number; ambiguous: number; refs: readonly MailRef[] }, destination: ModelSignature, actions: GuardedActions, signal: AbortSignal): Promise<SynthesisOutcome> {
  const mode = modeOf(plan.total);
  const processed: Array<Source & { content: string; thread: string }> = [];
  let cutSummary = false;
  for (const ref of plan.refs) {
    const message = await readOrNull(deps, ref, true, signal);
    if (message === null) continue;
    const input = renderMessage(message);
    const cached = mode === "bodies" ? { summary: input, truncated: false } : await deps.summaries.get(await deps.summaries.key(input, destination));
    if (cached === undefined) continue;
    // A body `renderMessage` cut is part of the message, whether read whole or through a summary (one cached before its flag recorded the cut, too).
    cutSummary ||= cached.truncated || bodyCut(message);
    const content = cached.summary;
    const header = `Subject: ${message.subject}\nFrom: ${message.from}\nDate: ${message.date}\n`;
    processed.push({ ref: message.ref, subject: message.subject, from: message.from, date: message.date, thread: threadOf(message.subject), content: mode === "bodies" ? content : `${header}Summary: ${content}` });
  }
  const counts = { total: plan.total, processed: processed.length, omitted: plan.total - plan.refs.length - plan.ambiguous, failed: plan.ambiguous + plan.refs.length - processed.length };
  let developments: Briefing["developments"] = [];
  let truncated = cutSummary;
  if (processed.length > 0) {
    signal.throwIfAborted();
    const input = renderSynthesisInput(processed.map((p, i) => ({ n: i + 1, thread: p.thread, content: p.content })));
    const answer = await deps.prompts.runOne({ instructions: synthesisInstructions(), schema: synthesisSchema, input, role: BRIEFING_ROLE, options: { signal, maxRetries: 1 }, actions, expectedSignature: destination });
    if (answer.status === "error" && answer.error.kind === "destination_changed") return { ok: false, error: "changed" };
    if (answer.status !== "ok") return { ok: false, error: answer.status === "cancelled" ? "cancelled" : answer.status === "invalid_output" ? "invalid_output" : "model_failed" };
    developments = keepProcessedSources(answer.value.developments, processed.length);
    truncated ||= answer.truncated;
  } else if (counts.failed > 0) {
    // Nothing could be briefed: not a completed briefing (the watermark stays).
    return { ok: false, error: "model_failed" };
  }
  const messages = processed.map(({ ref, subject, from, date }) => ({ ref, subject, from, date }));
  return { ok: true, briefing: { developments, messages, counts, fullCoverage: counts.omitted === 0 && counts.failed === 0 && !truncated, truncated, mode } };
}

/** Sources as indexes into the processed list: only numbers 1..count, each once; items and developments left empty are dropped. */
function keepProcessedSources(developments: Briefing["developments"], count: number): Briefing["developments"] {
  return developments
    .map((d) => ({ title: d.title, items: d.items.map((item) => ({ text: item.text, sources: [...new Set(item.sources.filter((n) => Number.isSafeInteger(n) && n >= 1 && n <= count))].map((n) => n - 1) })).filter((item) => item.sources.length > 0) }))
    .filter((d) => d.items.length > 0);
}

/** The page drew a synthesized briefing: for `since_last` the watermark moves to the plan's `asOf` (a window briefing leaves it). */
export async function acceptBriefing(deps: Pick<BriefingDeps, "records" | "clock">, plan: Pick<BriefingPlan, "scope" | "asOf">, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (plan.scope.kind === "since_last") await advanceWatermark(deps.records, Math.min(plan.asOf, deps.clock.now()));
}

/** Moves the watermark forward to `at`, never back (a slower, older briefing completing later leaves a newer watermark in place). */
async function advanceWatermark(records: RecordStore, at: number): Promise<void> {
  await records.update(STATE_COLLECTION, WATERMARK_KEY, (current: JsonValue | undefined) => {
    const was = typeof current === "object" && current !== null && !Array.isArray(current) && typeof current.at === "number" && Number.isFinite(current.at) ? current.at : Number.NEGATIVE_INFINITY;
    return { at: Math.max(was, at) };
  });
}
