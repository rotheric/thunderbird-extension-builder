import { ModelError, ModelNotConfiguredError, untilAborted, type EmbeddingSpace, type JobRecord, type Logger, type MailAccess, type MailIdentityResolver, type MailRef, type MailUnresolvedReason, type PermissionGate, type VectorStore } from "../domain";
import { BackgroundModuleHost, BackgroundRequests, matchesModule } from "./background-module-host";
import { refuseIfCleared, type ClearGate } from "./clear-latch";
import { consentKey } from "./consent";
import { summarizeDestination } from "./destination-text";
import type { ActionsScope } from "./guarded-actions";
import { INDEX_JOB_KIND, asParams, parseIndexScope } from "./index-contracts";
import { fitsJobSpace, indexCoverage, jobSpaceKey, type IndexCoverage, type JobSpace } from "./indexing-service";
import { READ_PERMISSIONS } from "./permission-requests";
import { SEARCH_SEMANTIC } from "./policy";
import type { SearchHit, SearchOutcome, SearchService } from "./search-service";

// Semantic search for modules (docs/architecture.md, "Semantic search and the index scan (S11)"):
//  S1  a module searches through `ModuleContext.search` (`SearchAccess`) and nothing else: no vector store, no provider, no job store. A page
//      composition gets `createRemoteSearch` (a trusted `tbas.search.*` message per call, answered by `SearchHost`) and `pageModuleServices`
//      requires it, so a page module has no store and no egress (E3'). In the background a module's search is `denied` and sends nothing.
//  S2  the background host re-establishes authority per request (trusted page, latch, validated input, a fresh interactive scope whose policy
//      allows `search_semantic`, the mail permission), sends the query only to the destination of the space it searches (no request at all when
//      that space holds nothing), bounds and cancels the embedding (timeout, the page's cancel; `untilAborted`), and reconciles every hit before
//      it is shown: a `missing` or `ambiguous` hit carries its reason and NO ref.
//      A search is bound to ONE space from request to answer: the page sends the space key it displayed (`space`), the host answers `changed`
//      with nothing sent when the planned space is another, the service returns the space it embedded in, the answer's destination and coverage
//      are derived from that space, and the answer is `changed` when the configuration no longer matches it when the answer is assembled.
//      OperationScope: every in-flight search is registered with the clear lifecycle (`ClearGate.onHold`), so a clear (index or
//      all) aborts its controller synchronously when the hold is taken; every egress inside it (the provider build, `embed()`) checks the
//      signal and the clear observation immediately before sending; every asynchronous unit it starts (the ranking cursor, the reconcile
//      workers) observes the same signal and has settled before the search releases its scope and its timer.
// Pinned by tests/application/search-access.test.ts, tests/application/search-clear-egress.test.ts and the semantic search module's
// binding test (binding.test.ts in its tests directory).

const SEARCH_MAX_QUERY_CHARS = 2_000;
const SEARCH_MAX_LIMIT = 50;
const SEARCH_DEFAULT_LIMIT = 10;
/** The longest a query's embedding and vector search may take before the answer is `timeout`. */
const SEARCH_TIMEOUT_MS = 30_000;
/** Hits reconciled at once. */
const RECONCILE_CONCURRENCY = 4;

/** A hit as the view shows it: an openable message (with the ref the resolver returned), or the reason it cannot be opened (and no ref). */
export type SearchResultItem =
  | { id: string; score: number; status: "resolved"; ref: MailRef; subject: string; from: string; date: string }
  | { id: string; score: number; status: MailUnresolvedReason; date?: string };

export type SearchViewOutcome =
  /** `destination`: where the query was sent, in words. `space`: the key of the space searched, to send with the next query. */
  | { status: "ok"; results: SearchResultItem[]; coverage: IndexCoverage; destination: string; space: string }
  /** Nothing can be found (AC-SRCH-2): no results; the view offers indexing setup unless an index job is running. */
  | { status: "no_index"; coverage: IndexCoverage; destination?: string; space?: string }
  | { status: "not_configured" }
  | { status: "permission_denied"; what: "mail" | "embedding" }
  | { status: "clearing" }
  /** The embedding settings are not the ones the page displayed (`space`), or changed while the query was answered: the answer is dropped. */
  | { status: "changed" }
  | { status: "cancelled" }
  | { status: "timeout" }
  | { status: "invalid"; message: string }
  | { status: "denied" }
  | { status: "failed"; message: string };

export type CoverageOutcome = { status: "ok"; coverage: IndexCoverage; destination: string; space: string } | { status: "not_configured" } | { status: "clearing" } | { status: "failed"; message: string };

/** What a module gets for search (`ModuleContext.search`). Every call is answered by the background (S1). */
export interface SearchAccess {
  /**
   * Embeds `query` in the active space, ranks, reconciles each hit. `space` is the key of the space the caller displayed (from `coverage()` or
   * the last answer): any other active space answers `changed` and nothing is sent. A fired `signal` answers `cancelled` and tells the
   * background to stop.
   */
  search(request: { query: string; limit?: number; space: string }, options?: { signal?: AbortSignal }): Promise<SearchViewOutcome>;
  /** The index state of the active space, where a query would go, and the key of that space, with no request to any endpoint. */
  coverage(): Promise<CoverageOutcome>;
  /** Opens the setup wizard, where indexing is chosen (the AC-SRCH-2 offer). */
  openSetup(): Promise<void>;
}

export interface SearchHostDeps {
  search: SearchService;
  vectors: Pick<VectorStore, "count" | "countSpaces">;
  accountIds?: () => Promise<string[]>;
  accountSignal?: () => AbortSignal;
  /** The stored jobs (the job store's `list`): coverage reads their counts and spaces. */
  jobs: () => Promise<JobRecord[]>;
  /** The active space with no request (the composition's `plannedSpace`); rejects `ModelNotConfiguredError` when none is configured. */
  plannedSpace: () => Promise<JobSpace>;
  mail: MailAccess;
  resolver: MailIdentityResolver;
  permissions: PermissionGate;
  /** A fresh interactive scope per request; revoked when the request ends. */
  authority: () => ActionsScope;
  latch?: ClearGate;
  openSetup: () => Promise<void>;
  logger?: Logger;
  timeoutMs?: number;
}

const destinationOf = (space: JobSpace): string => summarizeDestination(consentKey(space.providerId, space.modelId));
/** The key a page sends back with a query (`SearchAccess.search`'s `space`): the identity of the planned space (`jobSpaceKey`). */
export const searchSpaceKey = (space: JobSpace): string => jobSpaceKey(space);
/** The planned-space shape of a space a provider reported. */
const asJobSpace = (space: EmbeddingSpace): JobSpace => ({ providerId: space.providerId, modelId: space.modelId, dimensions: space.dimensions, ...(space.revision === undefined ? {} : { revision: space.revision }) });
/** The longest a space key may be at the message boundary. */
const MAX_SPACE_KEY_CHARS = 4_000;
const errorName = (error: unknown): string => (error instanceof Error ? error.name : "error");

/** Validates a query at the boundary; `undefined` when it is fine. */
function validateSearchRequest(request: { query?: unknown; limit?: unknown }): string | undefined {
  if (typeof request.query !== "string" || request.query.trim() === "") return "Enter something to search for.";
  if (request.query.length > SEARCH_MAX_QUERY_CHARS) return `A query can be at most ${SEARCH_MAX_QUERY_CHARS} characters long.`;
  if (request.limit !== undefined && (typeof request.limit !== "number" || !Number.isInteger(request.limit) || request.limit < 1 || request.limit > SEARCH_MAX_LIMIT)) return `The number of results must be a whole number from 1 to ${SEARCH_MAX_LIMIT}.`;
  return undefined;
}

/**
 * Runs `fn` over `items` with at most `limit` in flight, keeping the order. `fn` gets a signal that fires on `signal` AND on the first failure
 * (a per-call child controller): no new item is started once either fired, the items in flight are told to stop, and the call settles only
 * after EVERY worker has settled (`Promise.allSettled`), then rejects with the first failure. So nothing it started is still running when it
 * returns or throws, provided `fn` ends with its signal.
 */
export async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T, signal: AbortSignal) => Promise<R>, signal?: AbortSignal): Promise<R[]> {
  const out = new Array<R>(items.length);
  const child = new AbortController();
  const stop = signal ? AbortSignal.any([signal, child.signal]) : child.signal;
  let next = 0;
  let failure: { error: unknown } | undefined;
  const worker = async () => {
    while (next < items.length && !stop.aborted) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!, stop);
      } catch (error) {
        failure ??= { error };
        child.abort(error);
        return;
      }
    }
  };
  await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure !== undefined) throw failure.error;
  signal?.throwIfAborted();
  return out;
}

/** The background side of `SearchAccess` (S2). */
export class SearchHost implements SearchAccess {
  readonly #d: SearchHostDeps;
  readonly #host: BackgroundModuleHost;
  constructor(deps: SearchHostDeps) {
    this.#host = new BackgroundModuleHost({ authority: deps.authority, latch: deps.latch, index: true, timeoutMs: deps.timeoutMs ?? SEARCH_TIMEOUT_MS });
    this.#d = deps;
  }

  openSetup(): Promise<void> {
    return this.#d.openSetup();
  }

  async coverage(): Promise<CoverageOutcome> {
    return this.#host.run<CoverageOutcome>(undefined,
      (reason) => reason === "clearing" ? { status: "clearing" } : { status: "failed", message: "Reading the index state timed out." },
      async ({ operation }) => {
        try {
          const space = await untilAborted(this.#d.plannedSpace(), operation.signal);
          const coverage = await this.#coverageOf(space, operation.signal);
          return { status: "ok", coverage, destination: destinationOf(space), space: searchSpaceKey(space) };
        } catch (error) {
          operation.signal.throwIfAborted();
          if (error instanceof ModelNotConfiguredError) return { status: "not_configured" };
          this.#d.logger?.warn("search coverage failed", { errorName: errorName(error) });
          return { status: "failed", message: "The index state could not be read." };
        }
      });
  }

  async #coverageOf(space: JobSpace, signal: AbortSignal): Promise<IndexCoverage> {
    // Search needs a known length before any stored vector can be compared with the query.
    const ids = await this.#d.accountIds?.();
    const { total, active } = space.dimensions === undefined ? { total: await this.#d.vectors.count(undefined, ids), active: 0 } : await this.#d.vectors.countSpaces(space, ids);
    signal.throwIfAborted();
    const jobs = await this.#d.jobs();
    const available = ids === undefined ? jobs : jobs.filter(job => {
      if (job.kind !== INDEX_JOB_KIND) return false;
      const parsed = parseIndexScope(asParams(job.params)?.scope);
      if (!parsed.ok) return false;
      const { scope } = parsed;
      const scopedAccounts = [...(scope.accountIds ?? []), ...(scope.folders ?? []).map(f => f.accountId), ...(scope.refs ?? []).map(ref => ref.accountId)];
      return scopedAccounts.length > 0 && scopedAccounts.every(id => ids.includes(id));
    });
    const coverage = indexCoverage({ space, activeVectors: active, allVectors: total, jobs: available });
    const comparableHistory = available.length === jobs.filter(job => job.kind === INDEX_JOB_KIND).length;
    return !comparableHistory && coverage.state === "new_mail_only" ? { ...coverage, state: "account_scope" } : coverage;
  }

  async search(request: { query: string; limit?: number; space: string }, options: { signal?: AbortSignal } = {}): Promise<SearchViewOutcome> {
    const invalid = validateSearchRequest(request);
    if (invalid !== undefined) return { status: "invalid", message: invalid };
    const accounts = this.#d.accountSignal?.();
    const requestSignal = accounts && options.signal ? AbortSignal.any([accounts, options.signal]) : accounts ?? options.signal;
    return this.#host.run<SearchViewOutcome>(requestSignal, (status) => ({ status }), async ({ actions, operation, cleared }) => {
      const { signal } = operation;
      const ended = (): SearchViewOutcome => (cleared() ? { status: "clearing" } : requestSignal?.aborted ? { status: "cancelled" } : { status: "timeout" });
      // The egress check of this request, called by the service immediately before the provider build and before `embed()`.
      const guard = (): void => {
        signal.throwIfAborted();
        refuseIfCleared(cleared, this.#d.latch, "the search");
      };
      try {
        // authority now, for this request: the policy of a fresh interactive scope, then the mail permission (reconciling reads headers).
        // every await below is raced against the request's signal (the page's cancel, the timeout): a late result is dropped.
        if (actions.decide(SEARCH_SEMANTIC) !== "allow") return { status: "denied" };
        if (!(await untilAborted(this.#d.permissions.has([...READ_PERMISSIONS]).catch(() => false), signal))) return { status: "permission_denied", what: "mail" };
        // One space from request to answer: the one the page displayed, or nothing is sent.
        let planned: JobSpace;
        try {
          planned = await untilAborted(this.#d.plannedSpace(), signal);
        } catch (error) {
          if (error instanceof ModelNotConfiguredError) return { status: "not_configured" };
          throw error;
        }
        if (searchSpaceKey(planned) !== request.space) return { status: "changed" };
        let found: SearchOutcome;
        try {
          found = await untilAborted(operation.track(this.#d.search.search({ query: request.query, limit: request.limit ?? SEARCH_DEFAULT_LIMIT, signal, space: planned, guard })), signal);
        } catch (error) {
          if (signal.aborted || cleared()) return ended();
          if (error instanceof ModelError && error.kind === "permission_denied") return { status: "permission_denied", what: "embedding" };
          if (error instanceof ModelError && error.kind === "aborted") return ended();
          if (error instanceof ModelNotConfiguredError) return { status: "not_configured" };
          this.#d.logger?.warn("semantic search failed", { errorName: errorName(error), ...(error instanceof ModelError ? { kind: error.kind } : {}) });
          return { status: "failed", message: error instanceof ModelError ? `The embedding endpoint failed (${error.kind}).` : "The search failed." };
        }
        if (cleared()) return { status: "clearing" };
        if (signal.aborted) return ended();
        if (found.status === "not_configured") return { status: "not_configured" };
        if (found.status === "space_changed") return { status: "changed" };
        // reconciling reads headers: the mail permission is asked again after the embedding, which took a network round trip.
        if (found.status === "ok" && !(await untilAborted(this.#d.permissions.has([...READ_PERMISSIONS]).catch(() => false), signal))) return { status: "permission_denied", what: "mail" };
        // The answer is about the space searched: the one the service embedded in (`found.space`), or, with nothing searched, the planned one.
        const searched = found.status === "ok" ? asJobSpace(found.space) : planned;
        // The reconcile is awaited, not raced: it ends with the signal (each of its awaits does) and settles only when every worker has (`mapBounded`).
        const results = found.status === "ok" ? await operation.track(mapBounded(found.results, RECONCILE_CONCURRENCY, (hit, stop) => this.#present(hit, stop), signal)) : [];
        const coverage = await untilAborted(this.#coverageOf(searched, signal), signal);
        // the configuration is read once more as the answer is assembled: a save since the planned space makes it `changed`.
        const current = await untilAborted(this.#d.plannedSpace(), signal).catch((error: unknown) => {
          if (error instanceof ModelNotConfiguredError) return undefined;
          throw error;
        });
        const active = this.#d.mail.isAccountActive;
        let visible = results;
        if (active && found.status === "ok") {
          const enabled = await untilAborted(Promise.all(found.results.map(hit => hit.ref ? active(hit.ref.accountId) : false)), signal);
          visible = results.filter((_, index) => enabled[index]);
        }
        if (signal.aborted) return ended();
        if (cleared()) return { status: "clearing" };
        const stillCurrent = current !== undefined && searchSpaceKey(current) === request.space && (found.status !== "ok" || fitsJobSpace(found.space, current));
        if (!stillCurrent) return { status: "changed" };
        if (found.status === "reindex_required") return { status: "no_index", coverage, destination: destinationOf(searched), space: request.space };
        return { status: "ok", results: visible, coverage, destination: destinationOf(searched), space: request.space };
      } catch (error) {
        if (signal.aborted || cleared()) return ended();
        if (error instanceof ModelNotConfiguredError) return { status: "not_configured" };
        this.#d.logger?.warn("semantic search failed", { errorName: errorName(error) });
        return { status: "failed", message: "The search failed." };
      }
    });
  }

  /** Reconciles one hit (S2): the resolver on the stored ref, then the header of the message it resolved to. Only a resolved hit carries a ref. */
  async #present(hit: SearchHit, signal: AbortSignal): Promise<SearchResultItem> {
    const storedDate = typeof hit.metadata?.date === "string" ? { date: hit.metadata.date } : {};
    if (hit.ref === undefined) return { id: hit.id, score: hit.score, status: "missing", ...storedDate };
    // each await ends with the signal even when the port ignores it, so a worker settles promptly once the reconcile is stopped.
    const resolution = await untilAborted(this.#d.resolver.resolve(hit.ref, { signal }), signal);
    if (resolution.status !== "resolved") return { id: hit.id, score: hit.score, status: resolution.status, ...storedDate };
    let unresolved: MailUnresolvedReason | undefined;
    signal.throwIfAborted();
    const [summary] = await untilAborted(this.#d.mail.search({ refs: [resolution.ref] }, undefined, 1, { signal, countCopies: false, onUnresolved: (_ref, reason) => (unresolved = reason) }), signal);
    if (summary === undefined) return { id: hit.id, score: hit.score, status: unresolved ?? "missing", ...storedDate };
    // The ref is the resolver's (it keeps the copy count the identity rules rely on); the header is the message's as it is now.
    return { id: hit.id, score: hit.score, status: "resolved", ref: resolution.ref, subject: summary.subject, from: summary.from, date: summary.date };
  }
}

// ---- the runtime messages ---------------------------------------------------------------------------------------

export type SearchRequest =
  | { type: "tbas.search.query"; queryId: string; query: string; limit?: number; space: string }
  | { type: "tbas.search.cancel"; queryId: string }
  | { type: "tbas.search.coverage" }
  | { type: "tbas.search.open-setup" };

export type SearchResponse = { ok: true; outcome: SearchViewOutcome } | { ok: true; coverage: CoverageOutcome } | { ok: true } | { ok: false; error: "forbidden" | "invalid_request"; message?: string };

const SEARCH_PREFIX = "tbas.search.";
export const isSearchMessage = (message: unknown): boolean => matchesModule(message, SEARCH_PREFIX);

export class SearchRequests extends BackgroundRequests<SearchResponse> {
  constructor(private readonly host: SearchAccess) {
    super(SEARCH_PREFIX, () => ({ ok: false, error: "forbidden" }));
  }

  protected async route(request: { type: string } & Record<string, unknown>): Promise<SearchResponse | undefined> {
    switch (request.type) {
      case "tbas.search.query": {
        const queryId = request.queryId;
        if (typeof queryId !== "string" || queryId === "" || queryId.length > 100) return { ok: false, error: "invalid_request", message: "queryId must be text." };
        if (typeof request.space !== "string" || request.space.length > MAX_SPACE_KEY_CHARS) return { ok: false, error: "invalid_request", message: "space must be the key the page displayed." };
        const invalid = validateSearchRequest({ query: request.query, limit: request.limit });
        if (invalid !== undefined) return { ok: true, outcome: { status: "invalid", message: invalid } };
        const input = { query: request.query as string, space: request.space, ...(request.limit === undefined ? {} : { limit: request.limit as number }) };
        return this.dispatch(queryId, () => ({ ok: false, error: "invalid_request", message: "too many searches at once" }),
          async (signal) => ({ ok: true, outcome: await this.host.search(input, { signal }) }));
      }
      case "tbas.search.cancel": {
        if (typeof request.queryId !== "string") return { ok: false, error: "invalid_request" };
        this.cancel(request.queryId);
        return { ok: true };
      }
      case "tbas.search.coverage":
        return { ok: true, coverage: await this.host.coverage() };
      case "tbas.search.open-setup":
        await this.host.openSetup();
        return { ok: true };
      default:
        return undefined;
    }
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const newQueryId = (): string => (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

/**
 * `SearchAccess` for a page (S1): every call is a `tbas.search.*` message the background answers. A fired signal answers `cancelled` at once
 * (the reply, whenever it comes, is dropped) and sends `tbas.search.cancel` for the query, so the background stops embedding it.
 */
export function createRemoteSearch(send: (message: unknown) => Promise<unknown>): SearchAccess {
  return {
    async search(request, options = {}) {
      const { signal } = options;
      if (signal?.aborted) return { status: "cancelled" };
      const queryId = newQueryId();
      const onAbort = () => void send({ type: "tbas.search.cancel", queryId }).catch(() => undefined);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const reply = await untilAborted(send({ type: "tbas.search.query", queryId, query: request.query, space: request.space, ...(request.limit === undefined ? {} : { limit: request.limit }) }), signal);
        if (isRecord(reply) && reply.ok === true && isRecord(reply.outcome) && typeof reply.outcome.status === "string") return reply.outcome as unknown as SearchViewOutcome;
        return { status: "failed", message: isRecord(reply) && reply.ok === false ? `The background refused the search (${String(reply.error)}).` : "The background did not answer." };
      } catch {
        if (signal?.aborted) return { status: "cancelled" };
        return { status: "failed", message: "The background did not answer." };
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    },
    async coverage() {
      try {
        const reply = await send({ type: "tbas.search.coverage" });
        if (isRecord(reply) && reply.ok === true && isRecord(reply.coverage) && typeof reply.coverage.status === "string") return reply.coverage as unknown as CoverageOutcome;
      } catch {
        // falls through
      }
      return { status: "failed", message: "The background did not answer." };
    },
    async openSetup() {
      const reply = await send({ type: "tbas.search.open-setup" });
      if (!isRecord(reply) || reply.ok !== true) throw new Error("the setup could not be opened");
    },
  };
}
