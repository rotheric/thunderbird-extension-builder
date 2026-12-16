// Housekeeping of the classifier's owned data (S25, AC-CONS-17). The result cache holds verdicts by key (no mail text) and would otherwise grow until
// "Clear all local data": a verdict older than `CACHE_MAX_AGE_MS` is dropped when the background starts (at most once a day). Dropping one only costs a model call when
// the same content arrives again. The tag ledger is NOT pruned here: it is what Clear all removes the classifier's tags from, so an entry is dropped
// only by that cleanup, on direct evidence (removed, or the message is gone).
import type { Clock, JsonValue, Logger, RecordStore } from "../../domain";
import { CACHE_COLLECTION, CACHE_MAX_AGE_MS } from "./classifier";

/** The cache is pruned at most this often (the background starts on every wake). */
export const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Where the time of the last pruning is kept (owned data; no mail data). */
export const MAINTENANCE_COLLECTION = "classification-maintenance";
const LAST_PRUNED_KEY = "lastPrunedAt";

interface Deps {
  records: RecordStore;
  clock: Clock;
  logger: Logger;
}

const storedAt = (value: JsonValue | undefined): number | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) && typeof value.at === "number" && Number.isFinite(value.at) ? value.at : undefined;

/**
 * Deletes every cached verdict stored more than `CACHE_MAX_AGE_MS` ago, and every entry that carries no time (damaged), at most once per
 * `PRUNE_INTERVAL_MS`. Each deletion is a compare-and-delete on the entry as it is then: a verdict stored again meanwhile (fresh) is kept. Stops between
 * entries when `signal` fires (the lifecycle deadline); the rest is pruned next time. Resolves how many it deleted.
 */
export async function pruneVerdictCache(deps: Deps, options: { signal?: AbortSignal } = {}): Promise<number> {
  const now = deps.clock.now();
  const last = storedAt(await deps.records.get(MAINTENANCE_COLLECTION, LAST_PRUNED_KEY));
  if (last !== undefined && last <= now && now - last < PRUNE_INTERVAL_MS) return 0;
  const oldest = now - CACHE_MAX_AGE_MS;
  let pruned = 0;
  for (const key of await deps.records.listKeys(CACHE_COLLECTION)) {
    options.signal?.throwIfAborted();
    const fresh = (value: JsonValue) => {
      const at = storedAt(value);
      return at !== undefined && at >= oldest;
    };
    if (await deps.records.deleteIf(CACHE_COLLECTION, key, fresh)) pruned++;
  }
  // Written only once a whole pass is done: an interrupted pass is repeated at the next start.
  await deps.records.put(MAINTENANCE_COLLECTION, LAST_PRUNED_KEY, { at: now });
  if (pruned > 0) deps.logger.info("old classification verdicts were dropped from the cache", { pruned });
  return pruned;
}
