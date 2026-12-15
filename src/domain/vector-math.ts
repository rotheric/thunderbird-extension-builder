// Exact cosine similarity, shared by every `VectorStore` implementation so they rank identically.
import type { JsonValue } from "./json";
import type { MailRef, MailScope } from "./mail";
import type { EmbeddingSpace, VectorRecord } from "./search";
/** Euclidean norm. */
export function vectorNorm(values: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[i]! * values[i]!;
  return Math.sqrt(sum);
}

/**
 * Cosine similarity of `query` and `values` given their norms, clamped to [-1, 1] (rounding can overshoot by an ulp).
 * A zero vector has no direction: its similarity to anything is 0.
 */
export function cosineScore(query: Float32Array, queryNorm: number, values: Float32Array, valuesNorm: number): number {
  if (queryNorm === 0 || valuesNorm === 0) return 0;
  let dot = 0;
  for (let i = 0; i < query.length; i++) dot += query[i]! * values[i]!;
  const score = dot / (queryNorm * valuesNorm);
  return score > 1 ? 1 : score < -1 ? -1 : score;
}

export interface Scored {
  id: string;
  score: number;
}

/** Higher score first, then smaller id first: a total order, so equal scores rank the same in every implementation. */
export const byScoreThenId = (a: Scored, b: Scored): number => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Keeps the best `limit` of a stream of scored ids in O(n log limit)-ish time without holding all of them. */
export function topK<T extends Scored = Scored>(limit: number): { add(item: T): void; result(): T[] } {
  const best: T[] = [];
  return {
    add(item) {
      if (best.length === limit && byScoreThenId(item, best[limit - 1]!) >= 0) return;
      let at = best.length;
      while (at > 0 && byScoreThenId(item, best[at - 1]!) < 0) at--;
      best.splice(at, 0, item);
      if (best.length > limit) best.pop();
    },
    result: () => best.slice(),
  };
}

/** The shape checks every store applies before writing: a vector as long as its space says, and nothing but finite numbers. */
export function assertVectorRecord(record: VectorRecord): void {
  if (typeof record.id !== "string" || record.id === "") throw new TypeError("a vector id must be a non-empty string");
  if (typeof record.contentHash !== "string" || record.contentHash === "") throw new TypeError("a content hash must be a non-empty string");
  if (!(record.values instanceof Float32Array)) throw new TypeError("vector values must be a Float32Array");
  const { dimensions } = record.space;
  if (!Number.isInteger(dimensions) || dimensions < 1) throw new RangeError("a space needs a positive integer dimension");
  if (record.values.length !== dimensions) throw new RangeError(`a vector of length ${record.values.length} does not fit a space of dimension ${dimensions}`);
  for (let i = 0; i < record.values.length; i++) if (!Number.isFinite(record.values[i]!)) throw new RangeError("vector values must be finite numbers");
}

/** Checks a `search` request the same way in every store: a positive integer limit, a query as long as the space, and a scope of supported properties only. */
export function assertSearchRequest(request: { space: EmbeddingSpace; query: Float32Array; limit: number; scope?: MailScope }): void {
  if (!Number.isInteger(request.limit) || request.limit < 1) throw new RangeError("limit must be a positive integer");
  if (!(request.query instanceof Float32Array)) throw new TypeError("the query must be a Float32Array");
  if (request.query.length !== request.space.dimensions) throw new RangeError(`a query of length ${request.query.length} does not fit a space of dimension ${request.space.dimensions}`);
  for (let i = 0; i < request.query.length; i++) if (!Number.isFinite(request.query[i]!)) throw new RangeError("the query must hold finite numbers");
  if (request.scope?.unreadOnly !== undefined || request.scope?.lastDays !== undefined) throw new RangeError("a vector search scope supports accountIds, folderPaths and refs only (unreadOnly and lastDays are not stored)");
}

const refOfMetadata = (metadata: Record<string, JsonValue>): MailRef | undefined => {
  const ref = metadata.ref;
  if (typeof ref !== "object" || ref === null || Array.isArray(ref)) return undefined;
  const r = ref as Record<string, JsonValue>;
  return typeof r.accountId === "string" && typeof r.folderPath === "string" && typeof r.fingerprint === "string" ? (r as unknown as MailRef) : undefined;
};

/** Whether a record whose metadata carries `ref` falls inside `scope`. No scope (or an empty one) admits everything; a record without a `ref` is admitted only then. */
export function inScope(metadata: Record<string, JsonValue>, scope: MailScope | undefined): boolean {
  if (scope === undefined) return true;
  const constrained = scope.accountIds !== undefined || scope.folderPaths !== undefined || scope.folders !== undefined || scope.refs !== undefined;
  if (!constrained) return true;
  const ref = refOfMetadata(metadata);
  if (ref === undefined) return false;
  if (scope.accountIds !== undefined && !scope.accountIds.includes(ref.accountId)) return false;
  if (scope.folderPaths !== undefined && !scope.folderPaths.includes(ref.folderPath)) return false;
  if (scope.folders !== undefined && !scope.folders.some((f) => f.accountId === ref.accountId && f.path === ref.folderPath)) return false;
  if (scope.refs !== undefined && !scope.refs.some((r) => r.accountId === ref.accountId && r.folderPath === ref.folderPath && r.messageId === ref.messageId && r.fingerprint === ref.fingerprint)) return false;
  return true;
}
