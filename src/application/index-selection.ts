import { type EmbeddingSpace, type JobRecord, type MailRef } from "../domain";
import { JobFailureError } from "./job-runner";
import { INDEX_SELECTION_COLLECTION, type IndexJobParams, messageKey, vectorId, type IndexingServiceOptions, type Gate } from "./index-contracts";
import { IndexRuntime } from "./index-runtime";

interface PlanItem {
  key: string;
  date: string;
  ref: MailRef;
}
/**
 * The work of one run. `items` is the whole scope (or the persisted selection), newest first, and the checkpoint is a position in
 * it. `backfill` is what a resume of an unlimited job found missing BEHIND that position: messages that arrived (or were never
 * indexed) after the checkpoint passed their place. They are indexed first, and `done` counts how many already were in this run.
 */
interface Plan {
  items: PlanItem[];
  backfill: PlanItem[];
  done: number;
}
const order = (a: Pick<PlanItem, "date" | "key">, b: Pick<PlanItem, "date" | "key">): number => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/**
 * The index of the first item of `plan` (sorted by `order`) that comes after `after`: a binary search, so a batch finds its
 * place in O(log n) comparisons however far the job has got, instead of rescanning the plan from its start.
 */
export function firstIndexAfter(plan: readonly Pick<PlanItem, "date" | "key">[], after: { date: string; key: string }, compare: (a: Pick<PlanItem, "date" | "key">, b: Pick<PlanItem, "date" | "key">) => number = order): number {
  let lo = 0;
  let hi = plan.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compare(plan[mid]!, after) > 0) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** The index of the first item of `plan` that is not before `at` (the start of the group of items that compare equal to it). */
export function firstIndexAtOrAfter(plan: readonly Pick<PlanItem, "date" | "key">[], at: { date: string; key: string }): number {
  let lo = 0;
  let hi = plan.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (order(plan[mid]!, at) >= 0) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * Where a run resumes: the position after the items the checkpoint covers. Items of identical (date, key) (identical copies in one folder) are
 * ordered only among themselves, so the checkpoint also says how many of the equal group were handled (`n`), and a batch boundary inside
 * the group resumes inside it instead of skipping the rest. A checkpoint without `n` (written before it existed) covers the whole group.
 */
export function resumeIndex(plan: readonly Pick<PlanItem, "date" | "key">[], after: { date: string; key: string; n?: number }): number {
  const end = firstIndexAfter(plan, after);
  if (after.n === undefined) return end;
  return Math.min(end, firstIndexAtOrAfter(plan, after) + Math.max(0, after.n));
}

/** A plan item as persisted: `[date, accountId, folderPath, messageId | null, fingerprint, lastNumericId]`. */
type StoredItem = [string, string, string, string | null, string, number];
type StoredSelection = { epoch: number; items: StoredItem[] };
const encodeItem = (item: PlanItem): StoredItem => [item.date, item.ref.accountId, item.ref.folderPath, item.ref.messageId ?? null, item.ref.fingerprint, item.ref.lastNumericId];
const decodeItem = ([date, accountId, folderPath, messageId, fingerprint, lastNumericId]: StoredItem): PlanItem => {
  const ref: MailRef = { accountId, folderPath, ...(messageId === null ? {} : { messageId }), fingerprint, lastNumericId };
  return { key: messageKey(ref), date, ref };
};

export interface Checkpoint {
  /** Original keys skipped in an unlimited job. Rebuild starts with a fresh checkpoint. */
  skipped?: string[];
  /** The last item handled, in (date newest first, then key) order; `n` is how many items of its equal (date, key) group are handled, this one included. */
  after: { date: string; key: string; n?: number } | null;
}

export class IndexSelection {
  readonly #runtime: IndexRuntime;
  readonly #o: IndexingServiceOptions;
  constructor(options: IndexingServiceOptions, runtime: IndexRuntime) {
    this.#o = options;
    this.#runtime = runtime;
  }

  readonly #plans = new Map<string, Promise<Plan>>();
  release(jobId: string): void {
    this.#plans.delete(jobId);
  }
  /**
   * The messages of a job, newest first, in memory once per run. Without a `limit` the scope is enumerated per run (a resume
   * enumerates again, so mail that arrived meanwhile is included). With a `limit` the selection is made ONCE per generation
   * of the job (`JobRecord.epoch`) and persisted (`INDEX_SELECTION_COLLECTION`) BEFORE the first embedding request, so a
   * resume never re-selects, with or without a checkpoint: it never processes more than the approved number in total, never
   * processes a message that was not in the original selection (a message that is gone is skipped, not replaced by a newer or
   * older one) and new arrivals cannot displace the remaining items. The order is: a stored selection of this generation is
   * used; else a checkpoint without one means the selection was lost (the job fails, it is never re-made: part of the work is
   * already counted); else this is the job's first batch and it selects. A rebuild is a new generation: its selection is made
   * afresh. Copy counts are taken per message when it is read.
   *
   * An unlimited job that resumes with a checkpoint ALSO looks behind it: the order is newest first, so mail that arrived while
   * the job was stopped sorts BEFORE the checkpoint and the sweep past it would never reach it. Those items that have no vector
   * of the job's space (found with ONE keys-only read of the space's ids, `VectorStore.idsInSpace`, once per run: O(1)
   * transactions however many items lie behind the checkpoint; the vector id carries the message's fingerprint, so a vector under
   * the id is the message as it is now, and the batch itself still compares the content hash) become the plan's `backfill`,
   * indexed before the sweep continues. Nothing already indexed is embedded again. The backfill needs no persisted position: it
   * is derived from the vectors, which the batches write before the checkpoint, so an interrupted run's successor finds only
   * what is still missing and carries on from there (invariant (d)). A limited job has none: its approved selection is fixed.
   */
  plan(job: JobRecord, params: IndexJobParams, gate: Gate, space: EmbeddingSpace): Promise<Plan> {
    let plan = this.#plans.get(job.id);
    if (!plan) {
      plan = this.#buildPlan(job, params, gate, space);
      this.#plans.set(job.id, plan);
      plan.catch(() => this.#plans.delete(job.id));
    }
    return plan;
  }

  async #buildPlan(job: JobRecord, params: IndexJobParams, gate: Gate, space: EmbeddingSpace): Promise<Plan> {
    const signal = gate.signal;
    const limited = params.limit !== undefined;
    const epoch = job.epoch ?? 0;
    if (limited) {
      const stored = await this.#o.records.get<StoredSelection>(INDEX_SELECTION_COLLECTION, job.id);
      if (stored && Array.isArray(stored.items) && (stored.epoch ?? 0) === epoch) return { items: stored.items.map(decodeItem), backfill: [], done: 0 };
      if (job.checkpoint !== null && job.checkpoint !== undefined) throw new JobFailureError("selection_lost");
    }
    // Explicit targets have set semantics, just like canonicalScope. Keep enumeration
    // of real folders untouched so equal copies there retain their multiplicity.
    const scope = { ...params.scope };
    if (scope.refs) scope.refs = [...new Map(scope.refs.map((ref) => [JSON.stringify([messageKey(ref), ref.copies]), ref])).values()];
    const summaries = await this.#o.mail.search(scope, undefined, scope.refs ? undefined : params.limit, { ...(signal ? { signal } : {}), countCopies: false });
    // A previous and a current location can both resolve to the same target. Keep the
    // mail port's newest-first order for selecting the limit, then use checkpoint order.
    const distinct = scope.refs ? [...new Map(summaries.map((s) => [messageKey(s.ref), s])).values()].slice(0, params.limit) : summaries;
    const items = distinct.map((s): PlanItem => ({ key: messageKey(s.ref), date: s.date, ref: s.ref })).sort(order);
    if (limited) {
      // (xxi) The absence read above and this write are two transactions: the write is a conditional read-modify-write. A selection of this
      // generation that landed in between is the one (a generation selects ONCE, first writer wins) and is used; one of a NEWER generation is never
      // overwritten, and this run, which belongs to an older one, ends.
      const mine: StoredSelection = { epoch, items: items.map(encodeItem) };
      const kept = await this.#runtime.egress(gate, () =>
        this.#o.records.update<StoredSelection>(INDEX_SELECTION_COLLECTION, job.id, (cur) => (cur && Array.isArray(cur.items) && (cur.epoch ?? 0) >= epoch ? cur : mine)),
      );
      if ((kept.epoch ?? 0) > epoch) throw new JobFailureError("superseded");
      return { items: JSON.stringify(kept.items) === JSON.stringify(mine.items) ? items : kept.items.map(decodeItem), backfill: [], done: 0 };
    }
    const after = (job.checkpoint as unknown as Checkpoint | null)?.after ?? null;
    return { items, backfill: after === null ? [] : await this.#missingBefore(items.slice(0, resumeIndex(items, after)), space, signal, (job.checkpoint as unknown as Checkpoint).skipped), done: 0 };
  }

  /** The items among `candidates` that have no vector of `space` under their id, in order: one keys-only read, then a membership test in memory. */
  async #missingBefore(candidates: PlanItem[], space: EmbeddingSpace, signal: AbortSignal | undefined, skipped: string[] = []): Promise<PlanItem[]> {
    signal?.throwIfAborted();
    const present = await this.#o.vectors.idsInSpace(space);
    signal?.throwIfAborted();
    const remaining = new Map<string, number>();
    for (const key of skipped) remaining.set(key, (remaining.get(key) ?? 0) + 1);
    return candidates.filter((c) => {
      const handled = remaining.get(c.key) ?? 0;
      if (!handled) return !present.has(vectorId(space, c.ref));
      remaining.set(c.key, handled - 1);
      return false;
    });
  }

}
