import { type JobRecord } from "../domain";
import { INDEX_JOB_KIND, type JobSpace, asParams } from "./index-contracts";

/**
 * How much of the active space is indexed, for the search view (docs/architecture.md, "Coverage text is true"). `new_mail_only`: the active space
 * holds vectors but no index job of existing mail was made for it (setup with future indexing only), so no eligible count is known (AC-SRCH-2,
 * spec Amendments 2026-12-15).
 */
export type IndexState = "empty" | "reindex_required" | "running" | "cancelled" | "partial" | "complete" | "new_mail_only" | "account_scope";
export interface IndexCoverage {
  state: IndexState;
  /** Messages with a vector: for a job, its own `embedded + reused`; without one, the vectors of the active space. */
  indexed: number;
  /** The messages the deciding job covers (`counts.total`); absent when no job of existing mail in this space exists, so no eligible count is known. */
  eligible?: number;
  /** The vectors of the active space, whatever made them (the deciding job, new mail, an earlier job). The view names it when it is more than `indexed`. */
  inIndex: number;
}

/** Whether a job's space is the active (planned) space: destination, model and revision, and the dimensions when both know them. */
const sameJobSpace = (a: JobSpace, b: JobSpace): boolean =>
  a.providerId === b.providerId && a.modelId === b.modelId && (a.revision ?? "") === (b.revision ?? "") && (a.dimensions === undefined || b.dimensions === undefined || a.dimensions === b.dimensions);

/**
 * The coverage of the active space, from what is stored and nothing else (the text built from it must be true):
 * - the deciding job is the newest queued or running index job of existing mail (not new mail) in the active space, else the newest of them;
 * - with no vector in the active space: `running` while that job is queued or running (its progress, no setup offer), else `reindex_required`
 *   when vectors or index jobs of ANOTHER space exist (the model or endpoint changed), else `empty`;
 * - with vectors: no deciding job is `new_mail_only` with no eligible count (only new mail was indexed); otherwise by the job's status: queued or
 *   running is `running`, cancelled is `cancelled`, paused or failed is `partial`, done is `complete` when it indexed every message it
 *   covers and `partial` otherwise. `indexed` and `eligible` are the job's own counts then (one population, so "x of y" never has x > y),
 *   except that `indexed` is at most the vectors the active space holds now: a job's count says what it wrote, not what is still there;
 *   `inIndex` is the active space's vector count in every state.
 */
export function indexCoverage(input: { space: JobSpace; activeVectors: number; allVectors: number; jobs: readonly JobRecord[] }): IndexCoverage {
  const index = input.jobs.flatMap((job) => {
    if (job.kind !== INDEX_JOB_KIND) return [];
    try {
      const params = asParams(job.params);
      return typeof params === "object" && params !== null && typeof params.space === "object" && params.space !== null ? [{ job, params }] : [];
    } catch {
      return [];
    }
  });
  const fitting = index.filter((e) => e.params.source !== "future" && sameJobSpace(e.params.space, input.space)).map((e) => e.job);
  const newest = (jobs: JobRecord[]) => [...jobs].sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1))[0];
  const active = (job: JobRecord) => job.status === "queued" || job.status === "running";
  const deciding = newest(fitting.filter(active)) ?? newest(fitting);
  // Reconciled with what remains: a job's count is what it WROTE, and vectors can be gone since (a scan dropped deleted mail, a clear of the old id
  // scheme, an overwrite). `indexed` never exceeds the vectors the active space holds now, so `complete` is never claimed for vectors that are missing.
  const counted = (job: JobRecord) => ({ indexed: Math.min(job.counts.embedded + job.counts.reused, input.activeVectors), eligible: job.counts.total, inIndex: input.activeVectors });
  if (input.activeVectors === 0) {
    if (deciding !== undefined && active(deciding)) return { state: "running", ...counted(deciding) };
    const elsewhere = input.allVectors > 0 || index.some((e) => !sameJobSpace(e.params.space, input.space));
    return { state: elsewhere ? "reindex_required" : "empty", indexed: 0, inIndex: 0 };
  }
  if (deciding === undefined) return { state: "new_mail_only", indexed: input.activeVectors, inIndex: input.activeVectors };
  const c = counted(deciding);
  switch (deciding.status) {
    case "queued":
    case "running":
      return { state: "running", ...c };
    case "cancelled":
      return { state: "cancelled", ...c };
    case "done":
      return { state: c.indexed >= c.eligible ? "complete" : "partial", ...c };
    default:
      return { state: "partial", ...c };
  }
}
