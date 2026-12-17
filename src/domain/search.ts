import type { JsonValue } from "./json";
import type { MailRef, MailScope } from "./mail";

export interface EmbeddingSpace {
  providerId: string;
  modelId: string;
  dimensions: number;
  revision?: string;
}

export interface VectorRecord {
  id: string;
  space: EmbeddingSpace;
  values: Float32Array;
  contentHash: string;
  metadata: Record<string, JsonValue>;
}

/** The identity of one embedding space as a string: two spaces hold comparable vectors exactly when their keys are equal. */
export const spaceKey = (space: EmbeddingSpace): string => JSON.stringify([space.providerId, space.modelId, space.dimensions, space.revision ?? ""]);
export const sameSpace = (a: EmbeddingSpace, b: EmbeddingSpace): boolean => spaceKey(a) === spaceKey(b);

/** JSON with the keys of every object in sorted order: two equal JSON values give equal text whatever the order their keys were written in. */
const sortedJson = (value: JsonValue): string =>
  value === null || typeof value !== "object"
    ? JSON.stringify(value)
    : Array.isArray(value)
      ? `[${value.map(sortedJson).join(",")}]`
      : `{${Object.keys(value)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${sortedJson(value[k]!)}`)
          .join(",")}}`;

/**
 * The version of a stored record that a conditional write compares (`VectorStore.replaceIf`): its space, its content hash and its whole metadata
 * (the ref it was written for and `indexedAt`, the time of the write that made it, which is the record's `updatedAt`). Any write that changes what
 * the record means changes one of them: a fresh embedding (new hash or a new `indexedAt`), a refreshed ref, a re-key (new ref). The values are
 * not compared: in one space they are a function of the content hash.
 */
export const vectorVersion = (record: Pick<VectorRecord, "space" | "contentHash" | "metadata">): string => JSON.stringify([spaceKey(record.space), record.contentHash, sortedJson(record.metadata)]);

/**
 * One conditional, atomic change (see `VectorStore.replaceIf`). `expect` lists what the writer READ and decided on: every listed id must still hold
 * exactly that version (`null`: no record) when the change is applied, else nothing of the change is applied. `remove` is deleted first, then `put`
 * is written, so an id in both ends up holding the record.
 */
interface VectorChange {
  expect: ReadonlyArray<{ id: string; version: string | null }>;
  remove?: readonly string[];
  put?: readonly VectorRecord[];
}
export type VectorChangeOutcome = "applied" | "conflict";

/**
 * Exact cosine search over vectors of one space. Contract, pinned by tests/contracts/vector-store.contract.ts and run
 * against every implementation:
 * - `search` ranks by exact cosine similarity (a score in [-1, 1], higher is closer), at most `limit` results, ties
 *   broken by id (ascending), and compares only records of the query's space: an empty space gives `[]`;
 * - a vector whose length differs from `space.dimensions` is a `RangeError`, on `upsert` (nothing of the batch is
 *   written) and as a `search` query; a `limit` that is not a positive integer is a `RangeError`;
 * - `upsert` is atomic per call and replaces a record with the same id; `values` and `metadata` are copied in and out
 *   (a caller's later mutation reaches nothing stored); `metadata` must be JSON (`TypeError` otherwise);
 * - `scope` filters on `metadata.ref` (a `MailRef`): `accountIds`, `folderPaths` and `refs` are honoured; a record without
 *   `metadata.ref` matches only an unscoped search; `unreadOnly` and `lastDays` are not stored properties and are a
 *   `RangeError` rather than silently ignored;
 * - a write that has resolved is durable: a new instance over the same storage reads it;
 * - `search` returns, with each hit, the record it ranked, read in the same transaction as the ranking: a hit's metadata is never read later from a
 *   record that a concurrent write replaced (the search-snapshot rule, docs/architecture.md, "Vector-store writes are conditional");
 * - `search` observes `signal`: one that has fired, before the call or while the records are ranked, stops the ranking (no further record is
 *   read or scored, the read transaction is aborted) and rejects with an `AbortError` (`cause`: the signal's reason).
 *
 * The application writes vectors only with `replaceIf` (every write it makes depends on a read); `upsert` and `delete` are blind writes for
 * tests and housekeeping.
 */
export interface VectorStore {
  upsert(records: VectorRecord[]): Promise<void>;
  get(id: string): Promise<VectorRecord | null>;
  search(request: { space: EmbeddingSpace; query: Float32Array; limit: number; scope?: MailScope; signal?: AbortSignal }): Promise<Array<{ id: string; score: number; record: VectorRecord }>>;
  delete(ids: string[]): Promise<void>;
  /**
   * Applies `changes` in order in ONE read-write transaction. Each change is conditional and atomic: its `expect` is checked against the
   * records as they are inside this transaction (after the changes before it), and only when every expectation holds are its `remove` and
   * `put` applied, both or neither; otherwise it is a no-op and its outcome is `conflict`. No reader or crash sees half of a change. Every
   * record of every change is validated before the transaction opens (a bad record writes nothing of the call). A re-key of a vector that
   * moved is `{ expect: [{id: old, version: read}, {id: new, version: null}], remove: [old], put: [moved] }`.
   */
  replaceIf(changes: readonly VectorChange[]): Promise<VectorChangeOutcome[]>;
  /** Any record of `space` with this content hash (the one with the smallest id), or null. Embedding-layer deduplication by content (Decision 16). */
  findByContentHash(space: EmbeddingSpace, contentHash: string): Promise<VectorRecord | null>;
  /** Records of every space ordered by id, those after `afterId` first, at most `limit` (default 100). A scan pages through it. */
  list(options?: { afterId?: string; limit?: number }): Promise<VectorRecord[]>;
  /** The ids of every record of `space`, read in ONE transaction without reading any vector (an index scan of keys). */
  idsInSpace(space: EmbeddingSpace): Promise<Set<string>>;
  /** Records of `space`, or of every space when omitted. */
  count(space?: EmbeddingSpace, accountIds?: readonly string[]): Promise<number>;
  /** Total and matching records from one snapshot. Omitted dimensions match every length for the same provider, model and revision. */
  countSpaces(space: Omit<EmbeddingSpace, "dimensions"> & { dimensions?: number }, accountIds?: readonly string[]): Promise<{ total: number; active: number }>;
  /** Removes every vector of every space. */
  clear(): Promise<void>;
}

/**
 * Embeddings over one configured endpoint. `space` names the provider endpoint and model and the vector length; a vector
 * from another provider never carries it. `maxInputChars` is the longest input the provider takes; the indexer cuts to it
 * itself and records the cut (`truncated`), so the provider never cuts silently.
 */
export interface EmbeddingProvider {
  readonly space: EmbeddingSpace;
  readonly maxInputChars: number;
  /**
   * `maxRetries: 0` sends once and rejects a 429 as a `ModelError` of kind `rate_limited` (`retryAfterMs` set when the server said): the caller that
   * sends mail text retries by itself, after re-establishing its authority (`IndexingService`).
   */
  embed(texts: string[], options?: { signal?: AbortSignal; maxRetries?: number }): Promise<Float32Array[]>;
  /** How many times a caller that retries by itself may send a batch again after a 429 (the endpoint's configured `maxRetries`); absent: the default of 2. */
  readonly rateLimitRetries?: number;
}

export interface ResultSet {
  runId: string;
  label: string;
  refs: MailRef[];
}

/** Where a workflow's results are shown (native tag-folder projection or extension-owned view). */
export interface ResultView {
  show(results: ResultSet): Promise<void>;
  clear(runId?: string): Promise<void>;
}
