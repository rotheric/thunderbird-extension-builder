// Housekeeping of the classifier's owned data (S25, AC-CONS-17, AC-HARD-5), when the background starts and at most once a day. The result cache holds
// verdicts by key (no mail text): a verdict older than `CACHE_MAX_AGE_MS` is dropped, which only costs a model call when the same content arrives
// again. The tag ledger is what Clear all removes the classifier's tags from (AC-SEC-5), so an entry is dropped here only on direct evidence that the
// message no longer carries the tag (`pruneTagLedger`); otherwise only that cleanup drops it.
import type { Clock, JsonValue, Logger, MailAccess, MailRef, RecordStore } from "../../domain";
import { CACHE_COLLECTION, CACHE_MAX_AGE_MS, TAGGED_COLLECTION, parseLedgerEntry } from "./classifier";

/** The cache is pruned at most this often (the background starts on every wake). */
export const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Where the time of the last pruning is kept (owned data; no mail data). */
export const MAINTENANCE_COLLECTION = "classification-maintenance";
const LAST_PRUNED_KEY = "lastPrunedAt";
/**
 * A ledger entry younger than this is never dropped: its tag write may not have reached the mail API yet (the host tracks only writes that have
 * started). A day is far more than any batch's cap plus grace (`MODULE_BATCH_CAP_MS` + `WORK_SETTLE_GRACE_MS`, about five minutes).
 */
export const LEDGER_MIN_AGE_MS = 24 * 60 * 60 * 1000;
/** Ledger entries one daily pass reads (one lookup of one message each); each pass goes on where the last one stopped (`LEDGER_CURSOR_KEY`). */
export const LEDGER_CHECKS_PER_PASS = 200;
/**
 * Where the last ledger pass stopped: the last ledger key it finished with, in `MAINTENANCE_COLLECTION` (a record key, no mail data). A key and not a
 * position, so entries dropped or added meanwhile shift nothing: the next pass starts at the first key after it, wrapping to the first key. Removed
 * with every other record by Clear all; a stale one would only move where a pass starts.
 */
export const LEDGER_CURSOR_KEY = "ledgerCursor";

interface Deps {
  records: RecordStore;
  clock: Clock;
  logger: Logger;
  /** Given, the daily pass prunes the tag ledger too. */
  mail?: Pick<MailAccess, "search">;
}

const storedAt = (value: JsonValue | undefined): number | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) && typeof value.at === "number" && Number.isFinite(value.at) ? value.at : undefined;

/**
 * The daily maintenance pass. Deletes every cached verdict stored more than `CACHE_MAX_AGE_MS` ago, and every entry that carries no time (damaged), at
 * most once per `PRUNE_INTERVAL_MS`. Each deletion is a compare-and-delete on the entry as it is then: a verdict stored again meanwhile (fresh) is kept.
 * Stops between entries when `signal` fires (the lifecycle deadline, or a Clear all that began); the rest is pruned next time. Then, given `mail`,
 * prunes the tag ledger (`pruneTagLedger`). Resolves how many verdicts it deleted.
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
  // Written once the cache pass is done: an interrupted pass is repeated at the next start (also one a Clear all stopped: nothing is recreated). The
  // ledger pass comes after it, so its reads are made at most once a day even when the deadline cuts it short.
  options.signal?.throwIfAborted();
  await deps.records.put(MAINTENANCE_COLLECTION, LAST_PRUNED_KEY, { at: now });
  if (pruned > 0) deps.logger.info("old classification verdicts were dropped from the cache", { pruned });
  if (deps.mail !== undefined) await pruneTagLedger({ ...deps, mail: deps.mail }, options);
  return pruned;
}

/**
 * Drops tag-ledger entries whose tag is gone, on direct evidence per message: the entry is older than `LEDGER_MIN_AGE_MS` (one without a time
 * predates it and counts as old), a fresh read of its message finds exactly one message, and that message does not carry the entry's tag. The
 * deletion compares the entry with what was read, so an entry written again meanwhile (a new delivery's write-ahead) stays. Every other outcome keeps
 * the entry: a young entry, the tag present, a missing or ambiguous message, a read that fails or is refused (a background read outside the grant's
 * folders throws). An abort stops the pass (it rejects); the entry being read stays. Reads at most `LEDGER_CHECKS_PER_PASS` entries in key order,
 * starting after the key the previous pass finished with and wrapping around, so successive passes reach every entry however rarely they run. The
 * position is saved after every entry the pass finishes (one small write; a lookup is far dearer), never once its signal has fired (the deadline or a
 * Clear all): a lookup that stalls past a Clear all would settle after it and recreate the record, so an aborted pass keeps the last entry it
 * finished and the next pass starts after it (however short the deadline, every pass that finishes one entry moves on). A save
 * refused (a Clear all began, the latch refuses module writes) while the signal has fired meanwhile is dropped, and the abort stands. Resolves how
 * many entries it dropped.
 */
export async function pruneTagLedger(deps: Required<Pick<Deps, "mail">> & Omit<Deps, "mail">, options: { signal?: AbortSignal } = {}): Promise<number> {
  const { records } = deps;
  const now = deps.clock.now();
  // Ordered here, not by the store, so the cursor comparison and the iteration order agree.
  const keys = (await records.listKeys(TAGGED_COLLECTION)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (keys.length === 0) return 0;
  const cursor = cursorKey(await records.get(MAINTENANCE_COLLECTION, LEDGER_CURSOR_KEY));
  const first = Math.max(0, cursor === undefined ? 0 : keys.findIndex((key) => key > cursor));
  let dropped = 0;
  for (let i = 0; i < Math.min(keys.length, LEDGER_CHECKS_PER_PASS); i++) {
    options.signal?.throwIfAborted();
    const key = keys[(first + i) % keys.length]!;
    if (await pruneEntry(deps, key, now, options.signal)) dropped++;
    // Checked after the last await before the write: a Clear all that began while a lookup stalled may have completed by now.
    options.signal?.throwIfAborted();
    await records.put(MAINTENANCE_COLLECTION, LEDGER_CURSOR_KEY, { key }).catch((error: unknown) => {
      if (!options.signal?.aborted) throw error;
    });
  }
  if (dropped > 0) deps.logger.info("tag ledger entries of messages that no longer carry the classifier's tag were dropped", { dropped });
  return dropped;
}

const cursorKey = (value: JsonValue | undefined): string | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) && typeof value.key === "string" ? value.key : undefined;

/** Inspects one ledger entry and drops it on direct evidence that its tag is gone (see `pruneTagLedger`). Resolves whether it was dropped. */
async function pruneEntry(deps: Pick<Deps, "records"> & Required<Pick<Deps, "mail">>, key: string, now: number, signal: AbortSignal | undefined): Promise<boolean> {
  const read = await deps.records.get(TAGGED_COLLECTION, key);
  const entry = parseLedgerEntry(read);
  if (entry === undefined || read === undefined) return false;
  const at = storedAt(read);
  if (at !== undefined && now - at < LEDGER_MIN_AGE_MS) return false;
  if (!(await tagGone(deps.mail, entry, signal))) return false;
  signal?.throwIfAborted();
  const asRead = JSON.stringify(read);
  return deps.records.deleteIf(TAGGED_COLLECTION, key, (current) => JSON.stringify(current) !== asRead);
}

/** True only when a read finds exactly one message for the ref and it does not carry the tag. Any doubt, a failure or a refusal is false. */
async function tagGone(mail: Pick<MailAccess, "search">, entry: { ref: MailRef; tagKey: string }, signal: AbortSignal | undefined): Promise<boolean> {
  let unresolved = false;
  try {
    const found = await mail.search({ refs: [entry.ref] }, undefined, undefined, { countCopies: false, onUnresolved: () => (unresolved = true), ...(signal ? { signal } : {}) });
    return !unresolved && found.length === 1 && !found[0]!.tags.includes(entry.tagKey);
  } catch (error) {
    if (signal?.aborted) throw error;
    return false;
  }
}
