import type { EmbeddingSpace, JsonValue, MailScope, VectorChangeOutcome, VectorRecord, VectorStore } from "../../domain";
import { abortError, untilAborted, assertJson, assertSearchRequest, assertVectorRecord, cloneJson, cosineScore, inScope, spaceKey, topK, vectorNorm, vectorVersion } from "../../domain";
import { createConnection, runTransaction, type IndexedDbOptions } from "./connection";
import { VECTORS_BY_ACCOUNT_SPACE, VECTORS_BY_HASH, VECTORS_BY_SPACE, VECTORS_STORE, vectorAccountId } from "./database";

/** What one object of the `vectors` store holds. `spaceKey`, `norm` and `accountId` are derived; the rest is the `VectorRecord`. */
interface StoredVector {
  id: string;
  spaceKey: string;
  /** The account of `metadata.ref`, absent when it names none: the key of the `byAccountSpace` index. */
  accountId?: string;
  space: EmbeddingSpace;
  values: Float32Array;
  norm: number;
  contentHash: string;
  metadata: Record<string, JsonValue>;
}

const toRecord = (s: StoredVector): VectorRecord => ({ id: s.id, space: { ...s.space }, values: new Float32Array(s.values), contentHash: s.contentHash, metadata: cloneJson(s.metadata) });

/** Checks and copies a record before any transaction opens, so a bad record writes nothing of its call. */
const toStored = (r: VectorRecord): StoredVector => {
  assertVectorRecord(r);
  assertJson(r.metadata);
  const accountId = vectorAccountId(r.metadata);
  return { id: r.id, spaceKey: spaceKey(r.space), ...(accountId === undefined ? {} : { accountId }), space: { ...r.space }, values: new Float32Array(r.values), norm: vectorNorm(r.values), contentHash: r.contentHash, metadata: cloneJson(r.metadata) };
};

/**
 * `VectorStore` over the `vectors` object store of the `tbas` database: exact cosine over a space's records, by a cursor
 * on the `bySpace` index (so only the query's space is read). Vectors are stored as `Float32Array`s (structured clone keeps
 * them typed) with their norm, so a query costs one dot product per record. Every write is one read-write transaction with
 * strict durability (see `runTransaction`); a batch is atomic.
 */
export function createIndexedDbVectorStore(options: IndexedDbOptions = {}): VectorStore {
  const connection = createConnection(options);
  const tx = <T>(mode: IDBTransactionMode, body: (store: IDBObjectStore, resolve: (value: T) => void, fail: (error: unknown) => void) => void) =>
    runTransaction<T>(connection, [VECTORS_STORE], mode, ([store], resolve, fail) => body(store!, resolve, fail));

  // Counts over the accounts given, by the `byAccountSpace` index: keys only, no vector is loaded. `space` undefined: every space; with no
  // dimensions: each distinct space key of the account is inspected once. `includeTotal`: `total` counts every space, `active` the one asked for.
  const scopedCounts = (accountIds: readonly string[], space?: { providerId: string; modelId: string; dimensions?: number; revision?: string }, includeTotal = false) =>
    tx<{ total: number; active: number }>("readonly", (store, done, fail) => {
      const counts = { total: 0, active: 0 };
      done(counts);
      const index = store.index(VECTORS_BY_ACCOUNT_SPACE);
      const count = (key: IDBValidKey | IDBKeyRange, into: "total" | "active") => {
        const request = index.count(key);
        request.onsuccess = () => { counts[into] += request.result; };
      };
      for (const id of new Set(accountIds)) {
        // `[id]` sorts before every `[id, spaceKey]` and `[id, []]` after it (strings sort before arrays): the account's whole range.
        const all = connection.keyRange().bound([id], [id, []]);
        if (space === undefined) {
          count(all, "total");
          continue;
        }
        if (includeTotal) count(all, "total");
        const into = includeTotal ? "active" : "total";
        if (space.dimensions !== undefined) {
          count([id, spaceKey({ ...space, dimensions: space.dimensions })], into);
          continue;
        }
        const cursor = index.openKeyCursor(all, "nextunique");
        cursor.onsuccess = () => {
          const at = cursor.result;
          if (!at) return;
          try {
            const key = (at.key as [string, string])[1];
            const [, , dimensions] = JSON.parse(key) as [string, string, number, string];
            if (key === spaceKey({ ...space, dimensions })) count(at.key, into);
            at.continue();
          } catch (error) {
            fail(error);
          }
        };
      }
    });

  return {
    async upsert(records) {
      // Everything is checked and copied before a transaction opens: a bad record writes nothing of its batch.
      const stored: StoredVector[] = records.map(toStored);
      if (stored.length === 0) return;
      await tx<void>("readwrite", (store) => {
        for (const s of stored) store.put(s, s.id);
      });
    },

    get: (id) =>
      tx<VectorRecord | null>("readonly", (store, done) => {
        const request = store.get(id);
        request.onsuccess = () => done(request.result === undefined ? null : toRecord(request.result as StoredVector));
      }),

    async search(request) {
      assertSearchRequest(request);
      const { space, query, limit, scope, signal } = request;
      if (signal?.aborted) throw abortError(signal);
      const queryNorm = vectorNorm(query);
      const wanted: MailScope | undefined = scope;
      // The hits carry the records they were ranked from, read by this one cursor: nothing about a hit is read again later (search-snapshot rule).
      // The cursor observes `signal`: once it fires the read transaction is aborted at once (no further record is read or scored) and the
      // search rejects with an AbortError, also while the connection is still being opened (the wait for it ends with the signal; a transaction
      // that opens after the abort stops before its first read).
      let stop: (() => void) | undefined;
      const onAbort = () => stop?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        return await untilAborted(tx<Array<{ id: string; score: number; record: VectorRecord }>>("readonly", (store, done, fail) => {
          let settled = false;
          stop = () => {
            if (settled) return;
            settled = true;
            fail(abortError(signal!));
          };
          if (signal?.aborted) {
            stop();
            return;
          }
          const best = topK<{ id: string; score: number; stored: StoredVector }>(limit);
          done([]);
          const cursor = store.index(VECTORS_BY_SPACE).openCursor(spaceKey(space));
          cursor.onsuccess = () => {
            if (settled) return;
            const at = cursor.result;
            if (!at) {
              settled = true; // the ranking is complete: a later abort has nothing to stop
              done(best.result().map((h) => ({ id: h.id, score: h.score, record: toRecord(h.stored) })));
              return;
            }
            const s = at.value as StoredVector;
            if (s.values.length !== query.length) {
              settled = true;
              fail(new RangeError(`the vector ${s.id} has length ${s.values.length} in a space of dimension ${query.length}`));
              return;
            }
            if (inScope(s.metadata, wanted)) best.add({ id: s.id, score: cosineScore(query, queryNorm, s.values, s.norm), stored: s });
            if (signal?.aborted) {
              stop!();
              return;
            }
            at.continue();
          };
        }), signal);
      } catch (error) {
        if (signal?.aborted) throw abortError(signal);
        throw error;
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    },

    async replaceIf(changes) {
      // Validated and copied before the transaction opens, like `upsert`: a bad record changes nothing of the call.
      const prepared = changes.map((c) => ({ expect: c.expect.map((e) => ({ ...e })), remove: [...(c.remove ?? [])], put: (c.put ?? []).map(toStored) }));
      if (prepared.length === 0) return [];
      // ONE read-write transaction. The changes run one after the other: each reads the records it expects (seeing the changes before it), and
      // only when every one is as expected deletes, then puts. Requests of one transaction run in order, so nothing else can write in between.
      return tx<VectorChangeOutcome[]>("readwrite", (store, done) => {
        const outcomes: VectorChangeOutcome[] = [];
        done(outcomes);
        const next = (i: number): void => {
          if (i === prepared.length) return;
          const change = prepared[i]!;
          const seen: Array<string | null> = new Array<string | null>(change.expect.length);
          let pending = change.expect.length;
          const decide = () => {
            const holds = change.expect.every((e, k) => seen[k] === e.version);
            outcomes.push(holds ? "applied" : "conflict");
            if (holds) {
              for (const id of change.remove) store.delete(id);
              for (const s of change.put) store.put(s, s.id);
            }
            next(i + 1);
          };
          if (pending === 0) {
            decide();
            return;
          }
          change.expect.forEach((e, k) => {
            const request = store.get(e.id);
            request.onsuccess = () => {
              const found = request.result as StoredVector | undefined;
              seen[k] = found === undefined ? null : vectorVersion(found);
              if (--pending === 0) decide();
            };
          });
        };
        next(0);
      });
    },

    async delete(ids) {
      if (ids.length === 0) return;
      await tx<void>("readwrite", (store) => {
        for (const id of ids) store.delete(id);
      });
    },

    findByContentHash: (space, contentHash) =>
      tx<VectorRecord | null>("readonly", (store, done) => {
        const request = store.index(VECTORS_BY_HASH).get([spaceKey(space), contentHash]);
        request.onsuccess = () => done(request.result === undefined ? null : toRecord(request.result as StoredVector));
      }),

    async list(listOptions = {}) {
      const { afterId, limit = 100 } = listOptions;
      if (!Number.isInteger(limit) || limit < 0) throw new RangeError("limit must be a non-negative integer");
      return tx<VectorRecord[]>("readonly", (store, done) => {
        const out: VectorRecord[] = [];
        done(out);
        if (limit === 0) return;
        const cursor = store.openCursor(afterId === undefined ? undefined : connection.keyRange().lowerBound(afterId, true));
        cursor.onsuccess = () => {
          const at = cursor.result;
          if (!at) return;
          out.push(toRecord(at.value as StoredVector));
          if (out.length < limit) at.continue();
        };
      });
    },

    idsInSpace: (space) =>
      tx<Set<string>>("readonly", (store, done) => {
        // Primary keys of the space's index entries: one request, no vector is read.
        const request = store.index(VECTORS_BY_SPACE).getAllKeys(spaceKey(space));
        request.onsuccess = () => done(new Set(request.result as string[]));
      }),

    count: (space, accountIds) =>
      accountIds !== undefined ? scopedCounts(accountIds, space).then(counts => counts.total) : tx<number>("readonly", (store, done) => {
        const request = space === undefined ? store.count() : store.index(VECTORS_BY_SPACE).count(spaceKey(space));
        request.onsuccess = () => done(request.result);
      }),

    countSpaces: (space, accountIds) =>
      accountIds !== undefined ? scopedCounts(accountIds, space, true) : tx<{ total: number; active: number }>("readonly", (store, done, fail) => {
        // runTransaction returns the accumulated counts only after all requests in this snapshot complete.
        const counts = { total: 0, active: 0 };
        done(counts);
        const total = store.count();
        total.onsuccess = () => { counts.total = total.result; };
        const index = store.index(VECTORS_BY_SPACE);
        const countKey = (key: IDBValidKey) => {
          const request = index.count(key);
          request.onsuccess = () => { counts.active += request.result; };
        };
        if (space.dimensions !== undefined) {
          countKey(spaceKey({ ...space, dimensions: space.dimensions }));
          return;
        }
        // Until dimensions are known, inspect each distinct space key once, without loading vector values.
        const cursor = index.openKeyCursor(undefined, "nextunique");
        cursor.onsuccess = () => {
          const at = cursor.result;
          if (!at) return;
          try {
            const [, , dimensions] = JSON.parse(at.key as string) as [string, string, number, string];
            if (at.key === spaceKey({ ...space, dimensions })) countKey(at.key);
            at.continue();
          } catch (error) {
            fail(error);
          }
        };
      }),

    clear: () =>
      tx<void>("readwrite", (store) => {
        store.clear();
      }),
  };
}
