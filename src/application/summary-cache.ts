// The shared summary cache (spec Decision 17, seam `result-cache`): one model-written summary per message content, prompt version and model, so a
// message summarized once is not sent again for the next briefing (or by any other feature that summarizes single messages). The key is a hash and
// carries no mail text; the value is the summary text, whether the message was cut to fit the model before it was summarized (`truncated`: such a
// summary may miss the end of the message, so whoever uses it must not claim it covers the whole message), and when it was stored. An entry older than `maxAgeMs` is never served and is dropped by
// `prune` (at most once per `PRUNE_INTERVAL_MS`). "Clear all local data" deletes the records with every other store.
import type { Clock, JsonValue, RecordStore } from "../domain";
import { sha256Hex } from "./content-hash";
import type { ModelSignature } from "./endpoint-setup";

/** How long a summary is kept by default (by the time it was stored). */
export const SUMMARY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** The cache is pruned at most this often (the background starts on every wake). */
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const LAST_PRUNED_KEY = "lastPrunedAt";

interface Options {
  records: RecordStore;
  clock: Clock;
  /** The owner's collection; the time of the last pruning is kept in `<collection>-maintenance`. */
  collection: string;
  /** Part of every key: change it whenever the summary prompt or its schema change. */
  promptVersion: string;
  maxAgeMs?: number;
}

const isRecord = (value: JsonValue | undefined): value is Record<string, JsonValue> => typeof value === "object" && value !== null && !Array.isArray(value);
const storedAt = (value: JsonValue | undefined): number | undefined => (isRecord(value) && typeof value.at === "number" && Number.isFinite(value.at) ? value.at : undefined);

export class SummaryCache {
  readonly #maintenance: string;

  constructor(private readonly options: Options) {
    this.#maintenance = `${options.collection}-maintenance`;
  }

  /** The key of the summary of `input` (the exact text the model is given) by the model `signature`: no mail text, only hashes and the model. */
  async key(input: string, signature: Pick<ModelSignature, "provider" | "endpoint" | "model">): Promise<string> {
    return sha256Hex(JSON.stringify([await sha256Hex(input), this.options.promptVersion, signature.provider, signature.endpoint, signature.model]));
  }

  /** The summary stored under `key`, unless it is missing, damaged (an entry without its `truncated` flag included) or older than the maximum age. */
  async get(key: string): Promise<{ summary: string; truncated: boolean } | undefined> {
    const value = await this.options.records.get(this.options.collection, key);
    if (!this.#servable(value, this.options.clock.now()) || !isRecord(value)) return undefined;
    return { summary: value.summary as string, truncated: value.truncated as boolean };
  }

  async put(key: string, summary: string, options: { truncated: boolean }): Promise<void> {
    await this.options.records.put(this.options.collection, key, { summary, truncated: options.truncated, at: this.options.clock.now() });
  }

  /**
   * Deletes every entry stored more than the maximum age ago, and every damaged one, at most once per `PRUNE_INTERVAL_MS`. Each deletion is a
   * compare-and-delete on the entry as it is then, so a summary stored again meanwhile is kept. `signal` stops it between entries; the rest is
   * pruned next time (the pass is recorded only once it is complete, and never once the signal fired: a Clear all recreates nothing). Resolves how many entries it deleted.
   */
  async prune(options: { signal?: AbortSignal } = {}): Promise<number> {
    const { records, collection, clock } = this.options;
    const now = clock.now();
    const last = storedAt(await records.get(this.#maintenance, LAST_PRUNED_KEY));
    if (last !== undefined && last <= now && now - last < PRUNE_INTERVAL_MS) return 0;
    let pruned = 0;
    for (const key of await records.listKeys(collection)) {
      options.signal?.throwIfAborted();
      // The same test as get(): what would not be served (old or damaged) is deleted.
      if (await records.deleteIf(collection, key, (value) => this.#servable(value, now))) pruned++;
    }
    // After the last await: a Clear all that fired the signal meanwhile has wiped the records, and this write would recreate one.
    options.signal?.throwIfAborted();
    await records.put(this.#maintenance, LAST_PRUNED_KEY, { at: now });
    return pruned;
  }

  #fresh(at: number, now = this.options.clock.now()): boolean {
    return now - at <= (this.options.maxAgeMs ?? SUMMARY_MAX_AGE_MS);
  }

  /** Whether a stored value is a complete entry (summary, `truncated` flag, time) younger than the maximum age: what get() serves and prune() keeps. */
  #servable(value: JsonValue | undefined, now: number): boolean {
    const at = storedAt(value);
    return isRecord(value) && typeof value.summary === "string" && typeof value.truncated === "boolean" && at !== undefined && this.#fresh(at, now);
  }
}
