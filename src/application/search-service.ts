import { ModelNotConfiguredError, sameSpace, untilAborted, type EmbeddingProvider, type EmbeddingSpace, type JsonValue, type MailRef, type MailScope, type VectorStore } from "../domain";
import { consentKey, DestinationChangedError } from "./consent";
import { truncateEmbeddingInput } from "./embedding-input";
import type { JobSpace } from "./indexing-service";

export interface SearchHit {
  id: string;
  /** Exact cosine similarity in [-1, 1]; higher is closer. */
  score: number;
  /** The message the vector was made for, when the record carries one. Open it through the identity resolver, which reconciles it first. */
  ref?: MailRef;
  /** The vector's stored metadata (`date`, `truncated`, `indexedAt`; never text), for a hit whose message cannot be found any more. */
  metadata?: Record<string, JsonValue>;
}

export type SearchOutcome =
  /** `space`: the space the query was embedded in and compared with (the provider's). An answer is about this space and no other. */
  | { status: "ok"; results: SearchHit[]; space: EmbeddingSpace }
  /** The active space holds no vectors (never indexed, or the provider or model changed): the index has to be built, nothing is searched, nothing is faked (AC-EMB-3). */
  | { status: "reindex_required" }
  | { status: "not_configured" }
  /** Only with `space`: the configuration changed between the planned space and the provider built for the query, so the query was not sent. */
  | { status: "space_changed" };

/**
 * Semantic search over the ACTIVE embedding space: the query is embedded by the configured embedding provider and compared
 * only with vectors of that provider's space. The query text goes to that provider's endpoint and nowhere else.
 */
export class SearchService {
  readonly #vectors: VectorStore;
  readonly #provider: (options?: { signal?: AbortSignal; expectedDestination?: string }) => Promise<EmbeddingProvider>;
  readonly #accountIds: (() => Promise<string[]>) | undefined;
  readonly #space: (() => Promise<JobSpace>) | undefined;

  /**
   * `space` (optional) is the active space resolved WITHOUT any request (the composition's `plannedSpace`). With it, a space whose dimensions
   * are not known yet, or that holds no vector, answers `reindex_required` before a provider is built, so a search that cannot find anything
   * sends nothing at all, not even the dimension probe (invariant S2). Without it the provider is built first, as before.
   * With a planned space the provider is asked for with that space's destination (`expectedDestination`, as the indexing path does), so a
   * configuration that changed in between is refused before a client exists and not even the dimension probe goes to the new endpoint.
   */
  constructor(options: { vectors: VectorStore; provider: (options?: { signal?: AbortSignal; expectedDestination?: string }) => Promise<EmbeddingProvider>; space?: () => Promise<JobSpace>; accountIds?: () => Promise<string[]> }) {
    this.#vectors = options.vectors;
    this.#provider = options.provider;
    this.#space = options.space;
    this.#accountIds = options.accountIds;
  }

  /**
   * `space`: the planned space this one search is bound to (the caller read it); it takes the place of the constructor's `space` for this call.
   * `signal` stops the search: every await of it ends with the signal (so the call settles promptly once it fired, whatever a port does), the
   * ranking cursor observes it, and nothing is sent after it fired. `guard` is the caller's own egress check (S11 structural rule: a clear has
   * begun, the request was cancelled): it is called, and throws to refuse, immediately before the provider is built (which may probe the
   * endpoint) and immediately before the query is embedded. The signal is checked at the same two points.
   */
  async search(request: { query: string; limit?: number; scope?: MailScope; signal?: AbortSignal; space?: JobSpace; guard?: () => void }): Promise<SearchOutcome> {
    const { signal } = request;
    const beforeSend = (): void => {
      signal?.throwIfAborted();
      request.guard?.();
    };
    const ids = this.#accountIds ? (await untilAborted(this.#accountIds(), signal)).filter(id => request.scope?.accountIds?.includes(id) ?? true) : undefined;
    if (ids?.length === 0) return { status: "reindex_required" };
    const scope = ids === undefined ? request.scope : { ...request.scope, accountIds: ids };
    let planned: EmbeddingSpace | undefined;
    if (request.space !== undefined || this.#space !== undefined) {
      let space: JobSpace;
      try {
        space = request.space ?? (await untilAborted(this.#space!(), signal));
      } catch (error) {
        if (error instanceof ModelNotConfiguredError) return { status: "not_configured" };
        throw error;
      }
      if (space.dimensions === undefined) return { status: "reindex_required" };
      planned = { providerId: space.providerId, modelId: space.modelId, dimensions: space.dimensions, ...(space.revision === undefined ? {} : { revision: space.revision }) };
      if ((await untilAborted(this.#vectors.count(planned, ids), signal)) === 0) return { status: "reindex_required" };
    }
    let provider: EmbeddingProvider;
    try {
      beforeSend();
      provider = await untilAborted(this.#provider({ ...(request.signal ? { signal: request.signal } : {}), ...(planned === undefined ? {} : { expectedDestination: consentKey(planned.providerId, planned.modelId) }) }), signal);
    } catch (error) {
      if (error instanceof ModelNotConfiguredError) return { status: planned === undefined ? "not_configured" : "space_changed" };
      if (error instanceof DestinationChangedError) return { status: "space_changed" };
      throw error;
    }
    // One destination: the query goes to the endpoint whose vectors it is compared with (the space id names the endpoint and the model).
    if (planned !== undefined && !sameSpace(planned, provider.space)) return { status: "space_changed" };
    if (planned === undefined && (await untilAborted(this.#vectors.count(provider.space, ids), signal)) === 0) return { status: "reindex_required" };
    beforeSend();
    const { input } = truncateEmbeddingInput(request.query, provider.maxInputChars);
    const [query] = await untilAborted(provider.embed([input], signal ? { signal } : {}), signal);
    // One snapshot: the score, the ref and the metadata of a hit all come from the record the store ranked, read in the ranking's own transaction.
    // Nothing is read again by id, so a re-key or a re-embedding that lands after the ranking can neither empty a valid hit (it would read as
    // `missing`) nor pair a score with another record's metadata. A hit whose message moved since is followed by the reconcile (S2), from its ref.
    // The ranking observes the signal itself (its cursor stops and its transaction ends), so it has settled when this call has.
    const hits = await this.#vectors.search({ space: provider.space, query: query!, limit: request.limit ?? 10, ...(scope ? { scope } : {}), ...(signal ? { signal } : {}) });
    const results: SearchHit[] = [];
    for (const { id, score, record } of hits) {
      // The store answers for its query's space only; a record of another space would be a broken store, and is dropped rather than shown.
      if (record.id !== id || !sameSpace(record.space, provider.space)) continue;
      const ref = record.metadata.ref as unknown as MailRef | undefined;
      const { ref: _ref, ...metadata } = record.metadata;
      results.push({ id, score, ...(ref && typeof ref === "object" ? { ref } : {}), metadata });
    }
    return { status: "ok", results, space: provider.space };
  }
}
