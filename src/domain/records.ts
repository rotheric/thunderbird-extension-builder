import type { JsonValue } from "./json";

export interface RecordEntry<T extends JsonValue = JsonValue> {
  key: string;
  value: T;
}

/**
 * Small keyed JSON records in named collections (ledger, dedup keys, caches, acknowledgements,
 * watermarks). Contract, pinned by tests/contracts/record-store.contract.ts and run against every
 * implementation:
 * - values are stored and returned as deep JSON copies; `undefined` and other non-JSON values reject with `TypeError`;
 * - a collection and a key are non-empty strings; collections are independent namespaces;
 * - `list` is ordered by key (UTF-16 code-unit order), optionally by `prefix` and `limit`;
 * - `putIfAbsent` is atomic: of concurrent calls for one key exactly one returns true. A deduplication
 *   key is persisted with it BEFORE the side effect it guards;
 * - `update` is an atomic read-modify-write; `fn` is synchronous and its result must be JSON;
 * - once a write has resolved it is durable: a new instance over the same storage reads it.
 */
export interface RecordStore {
  get<T extends JsonValue = JsonValue>(collection: string, key: string): Promise<T | undefined>;
  put(collection: string, key: string, value: JsonValue): Promise<void>;
  putIfAbsent(collection: string, key: string, value: JsonValue): Promise<boolean>;
  update<T extends JsonValue = JsonValue>(collection: string, key: string, fn: (current: T | undefined) => T): Promise<T>;
  delete(collection: string, key: string): Promise<boolean>;
  list<T extends JsonValue = JsonValue>(collection: string, options?: { prefix?: string; limit?: number }): Promise<RecordEntry<T>[]>;
  /** The keys of `list`, in its order, without reading any value (a large value is never transferred just to learn that its key exists). */
  listKeys(collection: string, options?: { prefix?: string; limit?: number }): Promise<string[]>;
  /**
   * Compare-and-delete: removes the record when `keep` returns false for its current value, atomically (nothing can replace the
   * record between the check and the removal). `keep` is synchronous. Resolves true when a record was removed; an absent key is false.
   */
  deleteIf(collection: string, key: string, keep: (current: JsonValue) => boolean): Promise<boolean>;
  /** Removes one collection, or every collection when omitted. */
  clear(collection?: string): Promise<void>;
}
