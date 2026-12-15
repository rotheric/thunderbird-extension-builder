// `EmbeddingProvider` over a `ModelClient`'s embedding endpoint (HTTP: Ollama and OpenAI-compatible `/embeddings`, see
// adapters/models/embeddings.ts). One provider serves one configured endpoint and model; it never talks to another.
import { ModelError, keyedFingerprint, type EmbeddingProvider, type EmbeddingSpace, type ModelClient, type ModelConfig, type RecordStore } from "../../domain";
import { CHARS_PER_TOKEN, DEFAULT_MAX_RETRIES, embeddingsUrl, resolveCapabilities } from "../models";

/** Collection of the dimension cache: the length an endpoint's model answered with, so a start-up needs no probe request. */
export const EMBEDDING_DIMENSIONS_COLLECTION = "embedding-dimensions";
/** The one request that discovers a model's vector length when the configuration does not state it. It carries no mail text. */
export const DIMENSION_PROBE_INPUT = "dimension probe";

/**
 * The query of the endpoint in canonical form (pairs stably sorted by NAME only, then re-serialised), or "" when there is none.
 * A gateway may select the deployment or API version by query (`?api-version=...`, `?deployment=...`), so the query is part of
 * what an endpoint is; the order of different parameters is not. The order of the values of one REPEATED parameter is kept
 * (`?d=A&d=B` and `?d=B&d=A` are different endpoints: a server may treat the first, the last or the list order as meaningful),
 * which is what a sort by name alone, being stable, gives.
 */
function canonicalQuery(url: URL): string {
  const pairs = [...url.searchParams.entries()].map((pair, index) => ({ pair, index }));
  pairs.sort((a, b) => (a.pair[0] < b.pair[0] ? -1 : a.pair[0] > b.pair[0] ? 1 : a.index - b.index));
  return new URLSearchParams(pairs.map((p) => p.pair)).toString();
}

/**
 * The space of a configuration: `providerId` names the provider kind and the endpoint, `modelId` the model. A different
 * endpoint or model is a different space, so vectors of two providers are never compared.
 *
 * The endpoint is its origin and path (the endpoint rule keeps userinfo out of the URL) plus, when the URL has a query, a
 * non-reversible keyed digest of the canonical query (`#query-sha256=` and 32 hex characters: 128 bits of HMAC-SHA-256 under the per-install `key`, so a short secret in the query cannot be guessed offline from the id): deployments
 * a gateway selects by query are distinct spaces. The query itself never appears: it may carry a key.
 *
 * Upgrade note: an endpoint with a query used to be named by origin and path alone, so a stored index of such an endpoint is
 * in a space no provider reports any more. It is not found by search and not reused by indexing: the index has to be built
 * again (`reindex_required`). That is accepted: nothing had shipped when the identity changed. Endpoints without a query
 * keep their identity.
 */
export async function embeddingProviderId(config: ModelConfig, key: Uint8Array): Promise<string> {
  const url = new URL(embeddingsUrl(config));
  const query = canonicalQuery(url);
  const endpoint = `${config.provider}:${url.origin}${url.pathname.replace(/\/embeddings$/, "")}`;
  return query === "" ? endpoint : `${endpoint}#query-sha256=${await keyedFingerprint(query, key, 32)}`;
}

/**
 * The space a configuration names, resolved WITHOUT a request: the dimensions are the configured ones or the cached ones, and are
 * absent when only a probe could tell. Used to persist work (new-mail jobs) before any network-dependent step.
 */
export async function plannedEmbeddingSpace(config: ModelConfig, records: Pick<RecordStore, "get">, key: Uint8Array): Promise<Omit<EmbeddingSpace, "dimensions"> & { dimensions?: number; discovered?: true }> {
  const providerId = await embeddingProviderId(config, key);
  let dimensions = config.dimensions;
  if (dimensions === undefined) {
    const cached = await records.get<number>(EMBEDDING_DIMENSIONS_COLLECTION, `${providerId}\u0000${config.model}`);
    if (typeof cached === "number" && Number.isInteger(cached) && cached > 0) dimensions = cached;
  }
  // `discovered`: the configuration does not STATE the dimensions (cached, or still unknown): a job's identity never contains them (`jobIdentity`).
  return { providerId, modelId: config.model, ...(dimensions === undefined ? {} : { dimensions }), ...(config.dimensions === undefined ? { discovered: true as const } : {}) };
}

interface EmbeddingProviderOptions {
  /** The client of the embedding role: every request goes to ITS endpoint. */
  client: ModelClient;
  config: ModelConfig;
  records: RecordStore;
  /** The per-install fingerprint key (`FingerprintKey`) the space id's query digest is keyed with. */
  key: Uint8Array;
  /** Cancels the dimension probe (the one request building a provider may make): the build then rejects as `aborted`. */
  signal?: AbortSignal;
}

/**
 * Builds the provider. The vector length comes from `config.dimensions`, else from the cache, else from one probe request
 * (cached afterwards per endpoint, query digest included, so an unchanged re-index makes zero requests, AC-EMB-4). A provider without an embedding API
 * (`embeddings: false`) is refused before any request.
 */
export async function createEmbeddingProvider(options: EmbeddingProviderOptions): Promise<EmbeddingProvider> {
  const { client, config, records, signal, key } = options;
  const capabilities = resolveCapabilities(config);
  if (!capabilities.embeddings || capabilities.embeddingInputLimit < 1) throw new ModelError({ kind: "unsupported_capability", provider: config.provider, message: `${config.provider} has no embedding API` });
  const providerId = await embeddingProviderId(config, key);
  const maxInputChars = Math.max(1, Math.floor(capabilities.embeddingInputLimit * CHARS_PER_TOKEN));

  const cacheKey = `${providerId}\u0000${config.model}`;
  let dimensions = config.dimensions;
  if (dimensions === undefined) {
    const cached = await records.get<number>(EMBEDDING_DIMENSIONS_COLLECTION, cacheKey);
    if (typeof cached === "number" && Number.isInteger(cached) && cached > 0) dimensions = cached;
  }
  if (dimensions === undefined) {
    const probe = await client.embed({ input: [DIMENSION_PROBE_INPUT], ...(signal ? { signal } : {}) });
    dimensions = probe.dimensions;
    await records.put(EMBEDDING_DIMENSIONS_COLLECTION, cacheKey, dimensions);
  }
  const space: EmbeddingSpace = { providerId, modelId: config.model, dimensions };

  return {
    space,
    maxInputChars,
    rateLimitRetries: Math.max(0, Math.floor(config.maxRetries ?? DEFAULT_MAX_RETRIES)),
    async embed(texts, embedOptions = {}) {
      if (texts.length === 0) return [];
      const response = await client.embed({ input: texts, ...(embedOptions.signal ? { signal: embedOptions.signal } : {}), ...(embedOptions.maxRetries === undefined ? {} : { maxRetries: embedOptions.maxRetries }) });
      if (response.dimensions !== space.dimensions && config.dimensions === undefined) {
        // The endpoint now answers with another length than the one that was DISCOVERED (and cached): the cached value is stale. Drop it (only while
        // it still is that stale value), so the next provider built for this endpoint probes again and binds what the endpoint says now. A
        // CONFIGURED length is the user's statement: it is never rewritten and the mismatch stays an error.
        await records.deleteIf(EMBEDDING_DIMENSIONS_COLLECTION, cacheKey, (current) => current !== space.dimensions).catch(() => false);
      }
      if (response.vectors.length !== texts.length || response.dimensions !== space.dimensions) {
        throw new ModelError({ kind: "provider_error", provider: config.provider, message: `expected ${texts.length} vector(s) of length ${space.dimensions}, got ${response.vectors.length} of length ${response.dimensions}` });
      }
      return response.vectors.map((candidate) => Float32Array.from(candidate));
    },
  };
}
