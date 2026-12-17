// The batch run of the prompt filter: choose the messages, read them, ask the model one yes/no question per message
// through the PromptExecutor, and sort the answers into matches, non-matches and per-item errors (AC-FILT-1).
// It never touches `GuardedActions`: a run is a dry run by construction (AC-FILT-2); projecting the matches is a separate,
// explicit step (`view.ts`). It runs only when the user starts it: nothing here schedules a model call.
import { MailUnresolvedError, type BatchProgress, type Logger, type MailAccess, type MailRef, type MailScope, type MailSelection, type MailSummary, type MailUnresolvedReason, type PromptExecutor, type StructuredMode } from "../../domain";
import { FILTER_ROLE, filterInstructions, filterSchema, type FilterVerdict } from "./prompts";

export type ScopeChoice = { kind: "selected" } | { kind: "folder" } | { kind: "unread" } | { kind: "lastDays"; days: number } | PinnedScope;

/**
 * Messages the user picked somewhere else (the message list's context menu), each pinned to where it was picked: one found in another account or
 * folder now (moved since) is never asked about, and is reported as `moved` (the page-ref location check, like the briefing's `readOrNull`).
 */
interface PinnedScope {
  kind: "refs";
  refs: MailRef[];
}

export interface FilterRequest {
  /** The user's condition, in plain language. */
  condition: string;
  scope: ScopeChoice;
  /** Another model id of the configured provider; absent: the configured model. */
  model?: string;
  /** Most messages asked about (newest first). */
  limit?: number;
  signal?: AbortSignal;
  onProgress?: (progress: BatchProgress) => void;
}

interface FilterMatch {
  ref: MailRef;
  subject: string;
  from: string;
  date: string;
  reason: string;
  /** The model saw only part of the message (its text was cut). */
  partial: boolean;
}

/** A message that could not be judged. Listed apart from the verdicts (AC-FILT-1). */
interface FilterError {
  ref: MailRef;
  subject: string;
  kind: string;
  message: string;
  /** A request about it may have reached the model (an answer, no answer in time, a failure other than a refusal before the send). */
  sent?: true;
}

export interface FilterResult {
  /** `empty`: there was nothing to ask about (`message` says why). `invalid`: the request was unusable. */
  status: "completed" | "cancelled" | "empty" | "invalid";
  message?: string;
  /** Messages the model was asked about. */
  total: number;
  matches: FilterMatch[];
  nonMatches: number;
  errors: FilterError[];
  /** Items that never got an answer because the run was cancelled. */
  cancelled: number;
  /** More messages were in scope than `limit`; only the newest were asked about. This is the message-count limit only. */
  truncated: boolean;
  /**
   * Messages the model saw only in part: the body was longer than `MAX_BODY_CHARS`, or the executor cut it to fit the
   * context budget. Separate from `truncated`, which is about how many messages were asked about.
   */
  partlyEvaluated: number;
  /** Pinned scope only: picked messages found elsewhere now (moved since they were picked); never asked about, listed with the errors. */
  moved?: number;
  mode?: StructuredMode;
}

interface FilterDeps {
  executor: PromptExecutor;
  mail: MailAccess;
  selection: MailSelection;
  logger?: Logger;
}

export const DEFAULT_LIMIT = 200;
/** Characters of one message body sent to the model (the executor additionally fits it to the context budget). */
export const MAX_BODY_CHARS = 8000;
const READ_CONCURRENCY = 4;

const empty = (status: FilterResult["status"], message: string): FilterResult => ({ status, message, total: 0, matches: [], nonMatches: 0, errors: [], cancelled: 0, truncated: false, partlyEvaluated: 0 });

const refKey = (r: MailRef): string => JSON.stringify([r.accountId, r.folderPath, r.messageId ?? null, r.fingerprint]);

/** What the scope holds: the summaries (newest first, at most `limit + 1`: the extra one tells `truncated`), and the selected refs that designate no single message. */
interface Scoped {
  summaries: MailSummary[];
  unresolved: Array<{ ref: MailRef; reason: MailUnresolvedReason }>;
  /** Pinned scope: each summary must still be read where it was picked; `moved` are the picked ones found elsewhere already. */
  pinned?: { moved: MailSummary[] };
}

async function inScope(deps: FilterDeps, scope: ScopeChoice, limit: number, signal: AbortSignal | undefined): Promise<Scoped | string> {
  const want = limit + 1;
  const options = signal ? { signal } : {};
  if (scope.kind === "refs") {
    if (scope.refs.length === 0) return "No message was handed over.";
    const planned = new Set(scope.refs.map(refKey));
    const unresolved: Scoped["unresolved"] = [];
    const found = await deps.mail.search({ refs: scope.refs }, undefined, want, { ...options, onUnresolved: (ref, reason) => unresolved.push({ ref, reason }) });
    // The resolver follows a move: a message it found outside the account and folder it was picked in is not the one the user picked there.
    return { summaries: found.filter((s) => planned.has(refKey(s.ref))), unresolved, pinned: { moved: found.filter((s) => !planned.has(refKey(s.ref))) } };
  }
  if (scope.kind === "selected") {
    const refs = await deps.selection.selectedRefs(options);
    if (refs.length === 0) return "No message is selected in the mail tab.";
    // A selected message that is gone or cannot be told from an identical copy is the user's own pick: it is reported, not skipped.
    const unresolved: Scoped["unresolved"] = [];
    const summaries = await deps.mail.search({ refs }, undefined, want, { ...options, onUnresolved: (ref, reason) => unresolved.push({ ref, reason }) });
    return { summaries, unresolved };
  }
  if (scope.kind === "folder") {
    const folders = await deps.selection.displayedFolders();
    if (folders.length === 0) return "No folder is displayed in the mail tab.";
    // Only a folder listed twice is collapsed. Messages are never merged by identity (account, folder, Message-ID,
    // fingerprint): identical copies in one folder are distinct headers and are reported later as ambiguous. The numeric id
    // tells headers apart during this listing only; it is never an identity.
    const seenFolders = new Set<string>();
    const seenHeaders = new Set<number>();
    const all: MailSummary[] = [];
    for (const f of folders) {
      const folderKey = JSON.stringify([f.accountId, f.path]);
      if (seenFolders.has(folderKey)) continue;
      seenFolders.add(folderKey);
      for (const s of await deps.mail.search({ accountIds: [f.accountId], folderPaths: [f.path] }, undefined, want, options)) {
        if (seenHeaders.has(s.ref.lastNumericId)) continue;
        seenHeaders.add(s.ref.lastNumericId);
        all.push(s);
      }
    }
    // The limit applies after the folders are merged and deduplicated.
    return { summaries: all.sort((a, b) => b.date.localeCompare(a.date)).slice(0, want), unresolved: [] };
  }
  const mailScope: MailScope = scope.kind === "unread" ? { unreadOnly: true } : { lastDays: scope.days };
  return { summaries: await deps.mail.search(mailScope, undefined, want, options), unresolved: [] };
}

/** The per-item error of a message that is not one message any more: another identical copy shares its identity, or it is gone. `subject` is unknown for a selected ref that never resolved. */
function unresolvedError(ref: MailRef, subject: string | undefined, reason: MailUnresolvedReason): FilterError {
  return reason === "ambiguous"
    ? { ref, subject: subject ?? "(selected message)", kind: "ambiguous", message: "Another message in the same folder is identical to this one, so the two cannot be told apart and were not judged." }
    : { ref, subject: subject ?? "(selected message)", kind: "gone", message: "The message could not be found any more (moved or deleted)." };
}

/** `text` null: the message is gone (moved or deleted), or `unresolved` says why its ref no longer designates one message; `failed`: reading it threw; `moved`: a pinned message read elsewhere. None is asked about. */
interface ReadItem {
  summary: MailSummary;
  text: string | null;
  failed?: true;
  moved?: true;
  unresolved?: MailUnresolvedReason;
  /** The body was longer than `MAX_BODY_CHARS` and was cut. */
  cut?: true;
}

const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

const sameFolder = (a: MailRef, b: MailRef): boolean => a.accountId === b.accountId && a.folderPath === b.folderPath;

async function readBounded(deps: FilterDeps, summaries: MailSummary[], pinned: boolean, signal: AbortSignal | undefined): Promise<ReadItem[]> {
  const out: ReadItem[] = new Array(summaries.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < summaries.length && signal?.aborted !== true) {
      const i = next++;
      const s = summaries[i]!;
      try {
        // The summary's ref already carries its copy count: only the text is wanted, so no per-message copy probe.
        const message = await deps.mail.read(s.ref, { countCopies: false, throwUnresolved: true, ...(signal ? { signal } : {}) });
        if (message !== null && pinned && !sameFolder(message.ref, s.ref)) out[i] = { summary: s, text: null, moved: true };
        else out[i] = message === null ? { summary: s, text: null } : { summary: s, text: message.text.slice(0, MAX_BODY_CHARS), ...(message.text.length > MAX_BODY_CHARS ? { cut: true as const } : {}) };
      } catch (error) {
        // Stopped by the user: not a failed read. The item gets no entry, so it counts as cancelled and no further read starts.
        if (isAborted(signal)) return;
        // Gone, or now one of several identical copies (also when the other copy lies outside the `limit` window).
        if (error instanceof MailUnresolvedError) {
          out[i] = { summary: s, text: null, unresolved: error.reason };
          continue;
        }
        // One unreadable message must not abort the run or discard the others' verdicts. Only the error's kind is logged:
        // an error message could carry mail text.
        deps.logger?.warn("filter could not read a message", { errorKind: error instanceof Error ? error.name : typeof error });
        out[i] = { summary: s, text: null, failed: true };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, summaries.length) }, worker));
  return out.filter((entry) => entry !== undefined);
}

/** The message the model sees for one item: header lines and body. It is untrusted data; the executor delimits it. */
export const renderItem = (s: MailSummary, text: string): string => `Subject: ${s.subject}\nFrom: ${s.from}\nDate: ${s.date}\n\n${text}`;

export async function runFilter(deps: FilterDeps, request: FilterRequest): Promise<FilterResult> {
  const condition = request.condition.trim();
  if (condition === "") return empty("invalid", "Write the condition a matching email has to satisfy.");
  if (request.scope.kind === "lastDays" && !(Number.isFinite(request.scope.days) && request.scope.days >= 1)) return empty("invalid", "Enter a number of days of at least 1.");
  const limit = Math.max(1, Math.floor(request.limit ?? DEFAULT_LIMIT));

  let scoped: Scoped | string;
  try {
    scoped = await inScope(deps, request.scope, limit, request.signal);
  } catch (error) {
    // Stopped during the listing: a cancellation, never a failure. No further host call was issued after the signal fired.
    if (request.signal?.aborted === true) return empty("cancelled", "Cancelled.");
    throw error;
  }
  if (typeof scoped === "string") return empty("empty", scoped);
  const found = scoped.summaries;
  const movedError = (s: MailSummary): FilterError => ({ ref: s.ref, subject: s.subject, kind: "moved", message: "The message was moved after you selected it, so it was not judged." });
  const unresolvedErrors: FilterError[] = scoped.unresolved.map(({ ref, reason }) => unresolvedError(ref, undefined, reason)).concat((scoped.pinned?.moved ?? []).map(movedError));
  /** Pinned scope only: how many picked messages were found elsewhere (`readMoved` of them at the read). */
  const movedOf = (readMoved: number): { moved?: number } => (scoped.pinned === undefined ? {} : { moved: scoped.pinned.moved.length + readMoved });
  if (found.length === 0 && unresolvedErrors.length > 0) {
    return { ...empty("completed", "None of the selected messages could be judged."), errors: unresolvedErrors, ...movedOf(0) };
  }
  if (found.length === 0) return empty("empty", "No message is in that scope.");
  const truncated = found.length > limit;
  const summaries = found.slice(0, limit);

  // Identical copies in one folder (same Message-ID and fingerprint) cannot be told apart later: a match among them could
  // never be tagged. Each is reported as its own per-item error and none is asked about.
  const copiesOf = new Map<string, number>();
  for (const s of summaries) copiesOf.set(refKey(s.ref), (copiesOf.get(refKey(s.ref)) ?? 0) + 1);
  const isAmbiguous = (s: MailSummary): boolean => (copiesOf.get(refKey(s.ref)) ?? 0) > 1;
  const askable = summaries.filter((s) => !isAmbiguous(s));
  const ambiguousErrors: FilterError[] = summaries
    .filter(isAmbiguous)
    .map((s) => unresolvedError(s.ref, s.subject, "ambiguous"));

  const read = await readBounded(deps, askable, scoped.pinned !== undefined, request.signal);
  const readable = read.filter((r): r is ReadItem & { text: string } => r.text !== null);
  // A message that vanished between the listing and the read, or whose read failed, is reported with the other per-item errors.
  const errors: FilterError[] = ambiguousErrors.concat(read
    .filter((r) => r.text === null)
    .map((r) =>
      r.moved === true
        ? movedError(r.summary)
        : r.failed === true
        ? { ref: r.summary.ref, subject: r.summary.subject, kind: "read_failed", message: "The message could not be read." }
        : r.unresolved === "ambiguous"
          ? unresolvedError(r.summary.ref, r.summary.subject, "ambiguous")
          : { ref: r.summary.ref, subject: r.summary.subject, kind: "gone", message: "The message could not be read any more (moved or deleted)." },
    ));

  // Every summary that ended without a verdict or an error counts as cancelled, the ones the reads never reached included.
  // (The selection's unresolved refs are not summaries: they join the reported errors at the end, outside this count.)
  const unanswered = (verdicts: number): number => summaries.length - verdicts - errors.length;
  const readMoved = read.filter((r) => r.moved === true).length;
  if (request.signal?.aborted === true) return { ...empty("cancelled", "Cancelled."), total: summaries.length, errors: unresolvedErrors.concat(errors), cancelled: unanswered(0), truncated, ...movedOf(readMoved) };

  const batch = await deps.executor.run<{ summary: MailSummary; text: string }, FilterVerdict>({
    instructions: filterInstructions(condition),
    schema: filterSchema,
    items: readable,
    render: (item) => renderItem(item.summary, item.text),
    role: FILTER_ROLE,
    ...(request.model ? { model: request.model } : {}),
    options: { ...(request.signal ? { signal: request.signal } : {}), ...(request.onProgress ? { onProgress: request.onProgress } : {}) },
  }).result;

  const matches: FilterMatch[] = [];
  let nonMatches = 0;
  let partlyEvaluated = 0;
  for (const r of batch.results) {
    const { summary, cut } = readable[r.index]!;
    // Partly evaluated: this tool cut the body, or the executor cut the item to fit the context budget.
    const partial = r.status !== "cancelled" && (cut === true || ("truncated" in r && r.truncated === true));
    if (partial) partlyEvaluated++;
    if (r.status === "ok") {
      if (r.value.matches) matches.push({ ref: summary.ref, subject: summary.subject, from: summary.from, date: summary.date, reason: r.value.reason, partial });
      else nonMatches++;
    } else if (r.status === "cancelled") {
      // counted below with the summaries that never reached the model
    } else if (r.status === "invalid_output") {
      errors.push({ ref: summary.ref, subject: summary.subject, kind: "invalid_output", message: `The model's answer was not usable: ${r.issues.slice(0, 3).join("; ")}`, sent: true });
    } else if (r.status === "timeout") {
      errors.push({ ref: summary.ref, subject: summary.subject, kind: "timeout", message: "The model did not answer in time.", sent: true });
    } else {
      errors.push({ ref: summary.ref, subject: summary.subject, kind: r.error.kind, message: r.error.hint ? `${r.error.message} ${r.error.hint}` : r.error.message, ...(r.sent ? { sent: true as const } : {}) });
    }
  }
  const cancelled = unanswered(matches.length + nonMatches);
  // Counts only: never a subject, address, body or the user's condition.
  deps.logger?.info("filter run", { scope: request.scope.kind, total: readable.length, matches: matches.length, nonMatches, errors: errors.length, cancelled, truncated, partlyEvaluated, mode: batch.mode });
  return { status: batch.status === "cancelled" ? "cancelled" : "completed", total: summaries.length, matches, nonMatches, errors: unresolvedErrors.concat(errors), cancelled, truncated, partlyEvaluated, ...movedOf(readMoved), mode: batch.mode };
}
