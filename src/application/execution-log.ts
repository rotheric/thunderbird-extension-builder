import type { ClearLatch } from "./clear-latch";
import { JOB_STATUSES, type Clock, type ExecutionLog, type ExecutionLogEntry, type JobCounts, type JobFailure, type Logger, type RecordStore } from "../domain";

export const EXECUTION_LOG_COLLECTION = "execution-log";
/**
 * The log keeps about this many newest entries; older ones are pruned in batches: every `PRUNE_EVERY` appends of an instance and
 * at an instance's first append (an event page that starts, appends a few entries and is suspended would otherwise never reach
 * its counter). The log therefore never holds more than `EXECUTION_LOG_LIMIT + PRUNE_EVERY - 1` entries after an append.
 */
export const EXECUTION_LOG_LIMIT = 500;
export const EXECUTION_LOG_PRUNE_EVERY = 50;
const PRUNE_EVERY = EXECUTION_LOG_PRUNE_EVERY;

const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const count = (n: unknown): number => (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0);

function sanitizeCounts(c: JobCounts): JobCounts {
  return { total: count(c.total), processed: count(c.processed), embedded: count(c.embedded), reused: count(c.reused), skipped: count(c.skipped) };
}

function sanitizeFailure(f: JobFailure): JobFailure {
  const out: JobFailure = { kind: typeof f.kind === "string" && CODE.test(f.kind) ? f.kind : "error" };
  if (typeof f.status === "number" && Number.isSafeInteger(f.status)) out.status = f.status;
  return out;
}

/**
 * Rebuilds an entry from the whitelisted fields, each checked, and nothing else: an `Error`, a message, mail text or a
 * credential handed in through a loosely typed caller has no field to land in (AC-JOB-4, AC-SEC-2). Ids are the names
 * the extension gave its jobs and workflows (bounded, no whitespace); a free-form string is shortened to nothing useful.
 */
export function sanitizeEntry(entry: Omit<ExecutionLogEntry, "at">, at: number): ExecutionLogEntry {
  if (entry.source !== "job" && entry.source !== "workflow") throw new TypeError("unknown execution log source");
  if (entry.event !== "start" && entry.event !== "finish" && entry.event !== "failure") throw new TypeError("unknown execution log event");
  const out: ExecutionLogEntry = { at, source: entry.source, event: entry.event, id: String(entry.id).replace(/\s+/g, "_").slice(0, 200) };
  if (typeof entry.kind === "string") out.kind = entry.kind.replace(/\s+/g, "_").slice(0, 64);
  if (entry.status !== undefined && JOB_STATUSES.includes(entry.status)) out.status = entry.status;
  if (entry.counts !== undefined) out.counts = sanitizeCounts(entry.counts);
  if (entry.failure !== undefined) out.failure = sanitizeFailure(entry.failure);
  return out;
}

/** The execution log over the `RecordStore` (collection `execution-log`, keyed by time then a sequence, so keys sort in log order). */
export function createExecutionLog(options: { records: RecordStore; clock: Clock; latch?: ClearLatch; logger?: Logger; limit?: number }): ExecutionLog {
  const { records, clock, logger, latch } = options;
  const limit = options.limit ?? EXECUTION_LOG_LIMIT;
  let seq = 0;
  let appended = 0;
  const keyOf = (at: number, n: number) => `${String(at).padStart(16, "0")}-${String(n).padStart(8, "0")}`;

  const prune = async (signal?: AbortSignal): Promise<void> => {
    const keys = (await records.list(EXECUTION_LOG_COLLECTION)).map((e) => e.key);
    for (const key of keys.slice(0, Math.max(0, keys.length - limit))) {
      if (signal?.aborted) return;
      await records.delete(EXECUTION_LOG_COLLECTION, key);
    }
  };

  return {
    async append(entry) {
      const signal = latch?.allSignal();
      if (signal?.aborted) return;
      const write = async () => {
        const stored = sanitizeEntry(entry, clock.now());
        while (!signal?.aborted) {
          if (await records.putIfAbsent(EXECUTION_LOG_COLLECTION, keyOf(stored.at, seq++), stored as never)) break;
        }
        if (!signal?.aborted && appended++ % PRUNE_EVERY === 0) await prune(signal);
      };
      try {
        await (latch ? latch.write(write) : write());
      } catch (error) {
        // A failing log never fails the work it records.
        logger?.warn("execution log write failed", { error });
      }
    },
    async list(listOptions = {}) {
      const entries = (await records.list<never>(EXECUTION_LOG_COLLECTION)).map((e) => e.value as ExecutionLogEntry);
      return listOptions.limit === undefined ? entries : entries.slice(Math.max(0, entries.length - listOptions.limit));
    },
    clear: () => records.clear(EXECUTION_LOG_COLLECTION),
  };
}
