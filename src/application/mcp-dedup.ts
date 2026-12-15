import type { Clock, JsonValue, RecordStore } from "../domain";

/** RecordStore collection of the MCP deduplication keys (AC-MCP-8). */
export const MCP_DEDUP_COLLECTION = "mcp-dedup";

/**
 * How a workflow-invoked MCP call ended, as far as the extension can tell:
 * - `success`: the server answered with a result;
 * - `tool_error`: the server answered with a failure (it saw the call);
 * - `unknown`: the request may have reached the server and no answer is known (timeout, a network error after the request
 *   was handed to the network, a crash before the outcome was recorded). It is NEVER sent again automatically;
 * - `not_sent`: provably nothing left the extension (no connection, a refusal before the request). The key is free again.
 */
export type McpOutcome = "success" | "tool_error" | "unknown" | "not_sent";

/** What one dedup key records. No tool inputs, outputs, mail text or credentials: only what the call was and how it ended. */
export interface McpDedupRecord {
  server: string;
  tool: string;
  state: "pending" | "done";
  /** Unique per attempt: tells the run that claimed the key from one that lost the race. */
  attempt: string;
  startedAt: number;
  outcome?: McpOutcome;
  finishedAt?: number;
  /** `McpError.kind` of a failed call. */
  errorKind?: string;
}

/** The prior outcome reported for a key that blocks a re-send. A `pending` record (still running, or interrupted) reports `unknown`. */
export interface McpPriorOutcome {
  outcome: McpOutcome;
  server: string;
  tool: string;
  errorKind?: string;
  /** True when the record was never completed: the run is still going or the page died mid-call. */
  interrupted: boolean;
}

export type McpDedupClaim = { claimed: true; attempt: string } | { claimed: false; prior: McpPriorOutcome };

/**
 * At-most-once bookkeeping for MCP calls a workflow makes. `begin` persists the key BEFORE the call (the write is durable
 * when it resolves); `finish` records how it ended. A key whose record is `pending` or ended `success`, `tool_error` or
 * `unknown` blocks every later run (zero calls, the prior outcome is reported); only `not_sent` frees it. A crash anywhere
 * leaves either no record (nothing was sent: the persist precedes the send) or a `pending` one (blocks), so no crash point
 * can produce two requests.
 */
export interface McpDedup {
  /** The prior outcome when `key` blocks a call; undefined when it is free. Reads only. */
  peek(key: string): Promise<McpPriorOutcome | undefined>;
  begin(key: string, call: { server: string; tool: string }, signal?: AbortSignal): Promise<McpDedupClaim>;
  finish(key: string, attempt: string, outcome: McpOutcome, errorKind?: string, signal?: AbortSignal): Promise<void>;
}

const prior = (r: McpDedupRecord): McpPriorOutcome => ({
  outcome: r.state === "pending" ? "unknown" : (r.outcome ?? "unknown"),
  server: r.server,
  tool: r.tool,
  ...(r.errorKind === undefined ? {} : { errorKind: r.errorKind }),
  interrupted: r.state === "pending",
});

const isFree = (r: McpDedupRecord | undefined): boolean => r === undefined || (r.state === "done" && r.outcome === "not_sent");

const asRecord = (v: JsonValue | undefined): McpDedupRecord | undefined => v as unknown as McpDedupRecord | undefined;
const asJson = (r: McpDedupRecord): JsonValue => r as unknown as JsonValue;

export class McpDedupStore implements McpDedup {
  readonly #records: RecordStore;
  readonly #clock: Clock;
  readonly #newId: () => string;
  #counter = 0;

  constructor(options: { records: RecordStore; clock: Clock; newId?: () => string }) {
    this.#records = options.records;
    this.#clock = options.clock;
    this.#newId = options.newId ?? (() => `${this.#clock.now()}-${++this.#counter}-${crypto.randomUUID()}`);
  }

  async peek(key: string): Promise<McpPriorOutcome | undefined> {
    assertKey(key);
    const current = asRecord(await this.#records.get(MCP_DEDUP_COLLECTION, key));
    return current === undefined || isFree(current) ? undefined : prior(current);
  }

  async begin(key: string, call: { server: string; tool: string }, signal?: AbortSignal): Promise<McpDedupClaim> {
    assertKey(key);
    const attempt = this.#newId();
    const fresh: McpDedupRecord = { server: call.server, tool: call.tool, state: "pending", attempt, startedAt: this.#clock.now() };
    // One atomic read-modify-write: of concurrent runs exactly one writes `fresh`, the rest read the winner's record.
    signal?.throwIfAborted();
    const stored = asRecord(await this.#records.update(MCP_DEDUP_COLLECTION, key, (cur) => {
      signal?.throwIfAborted();
      return isFree(asRecord(cur)) ? asJson(fresh) : cur!;
    }))!;
    return stored.attempt === attempt ? { claimed: true, attempt } : { claimed: false, prior: prior(stored) };
  }

  async finish(key: string, attempt: string, outcome: McpOutcome, errorKind?: string, signal?: AbortSignal): Promise<void> {
    assertKey(key);
    if (outcome === "not_sent" && signal?.aborted) {
      // Conditional deletion can neither recreate a cleared record nor remove a later attempt.
      await this.#records.deleteIf(MCP_DEDUP_COLLECTION, key, (cur) => asRecord(cur)?.attempt !== attempt);
      return;
    }
    signal?.throwIfAborted();
    if ((await this.#records.get(MCP_DEDUP_COLLECTION, key)) === undefined) return; // cleared meanwhile: nothing to complete
    if (outcome !== "not_sent") signal?.throwIfAborted();
    await this.#records.update(MCP_DEDUP_COLLECTION, key, (cur) => {
      if (outcome !== "not_sent") signal?.throwIfAborted();
      const record = asRecord(cur);
      if (record === undefined || record.attempt !== attempt) return cur as JsonValue;
      const done: McpDedupRecord = { ...record, state: "done", outcome, finishedAt: this.#clock.now() };
      if (errorKind !== undefined) done.errorKind = errorKind;
      return asJson(done);
    });
  }
}

function assertKey(key: string): void {
  if (typeof key !== "string" || key === "") throw new TypeError("a deduplication key must be a non-empty string");
}
