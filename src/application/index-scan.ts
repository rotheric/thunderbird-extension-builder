import type { Clock, Logger, PermissionGate, RecordStore, Scheduler, VectorStore } from "../domain";
import { ClearInProgressError, type ClearGate } from "./clear-latch";
import type { ActionsScope } from "./guarded-actions";
import { INDEX_SCAN_COLLECTION, INDEX_SCAN_CURSOR_KEY, parseScanCursor, type IndexingService, type ScanChunkReport } from "./indexing-service";
import { READ_PERMISSIONS } from "./permission-requests";

// Invariant S4 (docs/architecture.md, "Semantic search and the index scan (S11)"): the scan of AC-EMB-5 has a production caller and is bounded
// per wake. `wake()` runs at every background start and attaches the periodic alarm (`index-scan`, every `SCAN_PERIOD_MINUTES`); each run is one
// `IndexingService.scanChunk` (at most `SCAN_CHUNK` vectors, headers only, the cursor written after each page) under a fresh `index-job`
// workflow scope revoked when the run ends, and only while the clearing latch is not held, the mail permission is granted and the store holds
// a vector. One run at a time. Pinned by tests/application/index-scan.test.ts.

export const INDEX_SCAN_SCHEDULE_ID = "index-scan";
export const SCAN_PERIOD_MINUTES = 30;

export type ScanRunOutcome =
  | { status: "ran"; report: ScanChunkReport }
  | { status: "skipped"; reason: "clearing" | "no_permission" | "empty" | "busy" | "not_due" }
  | { status: "failed"; errorName: string };

export interface IndexScanScheduleDeps {
  indexing: Pick<IndexingService, "scanChunk">;
  scheduler: Scheduler;
  /** A fresh `index-job` workflow scope per run (the composition's `guarded.workflowScope(INDEX_WORKFLOW_ID)`). */
  authority: () => ActionsScope;
  permissions: PermissionGate;
  vectors: Pick<VectorStore, "count">;
  records: Pick<RecordStore, "get">;
  clock: Clock;
  latch?: ClearGate;
  logger?: Logger;
  /** Keeps the event page alive while a run works (`keepAliveWhile`). */
  keepAlive?: <T>(work: () => Promise<T>) => Promise<T>;
  periodMinutes?: number;
  /** Passed to `scanChunk` (tests use small values). */
  chunk?: { maxRecords?: number; pageSize?: number; budgetMs?: number };
}

export class IndexScanSchedule {
  readonly #d: IndexScanScheduleDeps;
  #running: Promise<ScanRunOutcome> | undefined;

  constructor(deps: IndexScanScheduleDeps) {
    this.#d = deps;
  }

  get periodMinutes(): number {
    return this.#d.periodMinutes ?? SCAN_PERIOD_MINUTES;
  }

  /**
   * A background start. Attaches the periodic alarm (re-attached, not recreated, when it survived a suspension) and runs one part of the scan
   * when the last one is older than a period: an event page starts often (every runtime message and event wakes it), and the scan is
   * maintenance, not urgent. A failure to schedule is logged; the run is still tried.
   */
  async wake(): Promise<ScanRunOutcome> {
    try {
      await this.#d.scheduler.schedule(INDEX_SCAN_SCHEDULE_ID, this.periodMinutes, () => this.run().then(() => undefined));
    } catch (error) {
      this.#d.logger?.warn("the index scan could not be scheduled", { errorName: error instanceof Error ? error.name : "error" });
    }
    const cursor = parseScanCursor(await this.#d.records.get(INDEX_SCAN_COLLECTION, INDEX_SCAN_CURSOR_KEY).catch(() => undefined));
    if (cursor !== undefined && this.#d.clock.now() - cursor.at < this.periodMinutes * 60_000) return { status: "skipped", reason: "not_due" };
    return this.run();
  }

  /** One part of the scan now (the alarm's function). Never throws; a second call while one runs answers `busy`. */
  run(): Promise<ScanRunOutcome> {
    if (this.#running !== undefined) return Promise.resolve({ status: "skipped", reason: "busy" });
    const run = this.#run().finally(() => {
      if (this.#running === run) this.#running = undefined;
    });
    this.#running = run;
    return run;
  }

  async #run(): Promise<ScanRunOutcome> {
    const { latch, permissions, vectors, logger } = this.#d;
    try {
      if (latch?.held()) return { status: "skipped", reason: "clearing" };
      // The local store first: with no vector a run (a background start included) reads nothing but it, like the job resume, and asks no
      // permission (tests/build/startup-permissions.test.ts: start-up touches the permissions namespace for listeners only).
      if ((await vectors.count()) === 0) return { status: "skipped", reason: "empty" };
      if (!(await permissions.has([...READ_PERMISSIONS]).catch(() => false))) return { status: "skipped", reason: "no_permission" };
      // Re-checked after the awaits above, synchronously before the authority is minted (b'): a clear that began meanwhile gets no scan.
      if (latch?.held()) return { status: "skipped", reason: "clearing" };
      const scope = this.#d.authority();
      try {
        const work = () => this.#d.indexing.scanChunk({ actions: scope.actions, ...this.#d.chunk });
        const report = await (this.#d.keepAlive ? this.#d.keepAlive(work) : work());
        logger?.info("index scan part finished", { checked: report.checked, deleted: report.deleted, moved: report.moved, ambiguous: report.ambiguous, unresolved: report.unresolved, complete: report.complete });
        return { status: "ran", report };
      } finally {
        scope.revoke();
      }
    } catch (error) {
      if (error instanceof ClearInProgressError) return { status: "skipped", reason: "clearing" };
      const errorName = error instanceof Error ? error.name : "error";
      logger?.warn("index scan failed", { errorName });
      return { status: "failed", errorName };
    }
  }
}
