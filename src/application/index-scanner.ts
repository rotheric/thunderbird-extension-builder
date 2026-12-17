import { untilAborted, vectorVersion, type MailRef } from "../domain";
import { ClearInProgressError, refuseWhileClearing } from "./clear-latch";
import { type GuardedActions } from "./guarded-actions";
import { JobFailureError } from "./job-runner";
import { MAIL_READ } from "./policy";
import { READ_PERMISSIONS } from "./permission-requests";
import { type ScanReport, type ScanChunkReport, INDEX_SCAN_COLLECTION, INDEX_SCAN_CURSOR_KEY, SCAN_CHUNK, SCAN_PAGE, SCAN_TIME_BUDGET_MS, ScanDeadline, parseScanCursor, type IndexingServiceOptions, type Gate } from "./index-contracts";
import { IndexRuntime } from "./index-runtime";

export class IndexScanner {
  readonly #runtime: IndexRuntime;
  readonly #o: IndexingServiceOptions;
  constructor(options: IndexingServiceOptions, runtime: IndexRuntime) {
    this.#o = options;
    this.#runtime = runtime;
  }

  /**
   * Reconciles the stored vectors with the mailbox (AC-EMB-5): a vector whose ref resolves to `missing` is deleted; one that
   * resolves to a moved message is re-keyed to the message's current ref; `ambiguous` (several candidates, or a copy deleted
   * that identity cannot tell from a move, see spec Amendments 2026-12-14) is left as it is and counted. It reads no message text.
   * It reads mail, so it runs under the same gates as a job batch: live actions, the policy's `mail_read`, and the mail
   * permissions, which are checked before every record (a permission withdrawn mid-scan stops it before the next read or
   * deletion). A record whose resolution throws is left as it is and counted `unresolved` (an error is never taken for "missing"), and the scan
   * goes on past it, so one record that always fails never stalls the records after it. Cancellation, a clear, a revocation and a withdrawn
   * mail permission still end the scan.
   */
  async scan(context: { actions: GuardedActions; signal?: AbortSignal }): Promise<ScanReport> {
    refuseWhileClearing(this.#o.latch, "scanning the index");
    return this.#runtime.tracked(context.signal, async (signal, generation) => (await this.#scan({ actions: context.actions, signal, generation }, {})).report);
  }

  /**
   * One bounded part of the scan (invariant S4): the scheduled scan's unit of work. It starts after the persisted cursor
   * (`INDEX_SCAN_COLLECTION`), looks at no more than `maxRecords` vectors, in pages of `pageSize`, and stops early once `budgetMs` has passed.
   * The budget is a DEADLINE SIGNAL (a timer at `budgetMs`, combined with the scan's own signal) that every mailbox and extension await of the part
   * ends with, so a lookup that never settles cannot hold the part (and the keep-alive around it) past its budget; the service's clock is checked
   * between records too. When the deadline ends the part, the cursor is written through the last record the part completed, and the next part
   * starts with the record that was cut. A record cut by the deadline while it was the part's FIRST record is completed as `unresolved` instead (its
   * vector kept), so a record whose lookup always hangs cannot stall the scan. After each page it writes the cursor (the last vector id, a key: no mail data) through the scan's
   * egress gate, so a clear (generation), a revocation or a withdrawn mail permission writes nothing; a part that reaches the end of the
   * store writes a cursor with no position, so the next part starts at the beginning (`complete: true`). Same gates and same effects as
   * `scan`: missing vectors are deleted, moved ones re-keyed by one conditional `VectorStore.replaceIf`, so a part interrupted anywhere is safe to repeat.
   */
  async scanChunk(context: { actions: GuardedActions; signal?: AbortSignal; maxRecords?: number; pageSize?: number; budgetMs?: number }): Promise<ScanChunkReport> {
    refuseWhileClearing(this.#o.latch, "scanning the index");
    const maxRecords = context.maxRecords ?? SCAN_CHUNK;
    const pageSize = context.pageSize ?? SCAN_PAGE;
    if (!Number.isInteger(maxRecords) || maxRecords < 1 || !Number.isInteger(pageSize) || pageSize < 1) throw new RangeError("maxRecords and pageSize must be positive integers");
    return this.#runtime.tracked(context.signal, async (signal, generation) => {
      const gate = { actions: context.actions, signal, generation };
      const cursor = parseScanCursor(await this.#o.records.get(INDEX_SCAN_COLLECTION, INDEX_SCAN_CURSOR_KEY));
      const budgetMs = context.budgetMs ?? SCAN_TIME_BUDGET_MS;
      const deadline = this.#o.clock.now() + budgetMs;
      const timer = new AbortController();
      const handle = setTimeout(() => timer.abort(new ScanDeadline()), budgetMs);
      try {
        const save = (after: string | undefined) => this.#runtime.egress(gate, () => this.#o.records.put(INDEX_SCAN_COLLECTION, INDEX_SCAN_CURSOR_KEY, { at: this.#o.clock.now(), ...(after === undefined ? {} : { after }) }));
        const { report, complete } = await this.#scan(gate, { ...(cursor?.after === undefined ? {} : { after: cursor.after }), maxRecords, pageSize, deadline, until: timer.signal, save });
        return { ...report, complete };
      } finally {
        clearTimeout(handle);
      }
    });
  }

  /**
   * The scan loop. Unbounded (`scan`) without options; with `maxRecords` it stops after that many vectors or at `deadline` and calls
   * `save` with the last finished id after every page (and with `undefined` when it reached the end).
   */
  async #scan(outer: Gate & { signal: AbortSignal }, bound: { after?: string; maxRecords?: number; pageSize?: number; deadline?: number; until?: AbortSignal; save?: (after: string | undefined) => Promise<void> }): Promise<{ report: ScanReport; complete: boolean }> {
    const { actions, signal } = outer;
    const { vectors, resolver, permissions } = this.#o;
    // Every await of the part ends with `wait`: the scan's signal and, for a bounded part, its deadline. The checks still judge `signal` alone.
    const wait = bound.until === undefined ? signal : AbortSignal.any([signal, bound.until]);
    const gate: Gate & { signal: AbortSignal } = wait === signal ? outer : { ...outer, wait };
    // the extension promises of the scan end with its signal even when they ignore it: `cancelAll` (under the clear latch) waits for the scan.
    const mailPermitted = async () => {
      if (!(await untilAborted(permissions.has([...READ_PERMISSIONS]), wait))) throw new JobFailureError("permission_denied");
    };
    /** Whether `error` is this part's deadline and nothing else ended it (a cancellation, a clear or a revocation still end the scan as errors). */
    const isDeadline = (error: unknown): boolean => bound.until?.aborted === true && !signal.aborted && error === bound.until.reason;
    const report: ScanReport = { checked: 0, deleted: 0, moved: 0, ambiguous: 0, unresolved: 0 };
    if (!actions.isLive()) throw new JobFailureError("revoked");
    if (actions.decide(MAIL_READ) !== "allow") throw new JobFailureError("policy_denied");
    let after: string | undefined = bound.after;
    /** The last record this part finished with (its outcome applied or decided): where the cursor goes when the deadline ends the part. */
    let completed: string | undefined = bound.after;
    let visited = 0;
    // The records this scan wrote itself (a moved message re-keyed under its new id): they are current by construction, and one
    // that sorts after the record it came from would otherwise be visited again and counted as a second message.
    const rekeyed = new Set<string>();
    try {
      await mailPermitted();
      for (;;) {
        signal.throwIfAborted();
        if (bound.maxRecords !== undefined && (visited >= bound.maxRecords || (bound.deadline !== undefined && this.#o.clock.now() >= bound.deadline))) return { report, complete: false };
        const limit = bound.maxRecords === undefined ? 100 : Math.min(bound.pageSize ?? SCAN_PAGE, bound.maxRecords - visited);
        const page = await untilAborted(vectors.list({ ...(after === undefined ? {} : { afterId: after }), limit }), wait);
        if (page.length === 0) {
          await bound.save?.(undefined);
          return { report, complete: true };
        }
        visited += page.length;
        for (const record of page) {
          signal.throwIfAborted();
          bound.until?.throwIfAborted();
          if (!actions.isLive()) throw new JobFailureError("revoked");
          await mailPermitted();
          after = record.id;
          // The scan never deletes a vector for what an aggregate suggests (another space's vectors look superseded once a count says the active index
          // is complete): it acts on one record's own resolution only. Vectors of other spaces go on the user's action ("Remove old index", Clear index, Clear all).
          const ref = record.metadata.ref as unknown as MailRef | undefined;
          if (rekeyed.has(record.id) || !ref || typeof ref !== "object") {
            completed = record.id;
            continue;
          }
          report.checked++;
          let resolution: Awaited<ReturnType<typeof resolver.resolve>>;
          try {
            // A ref issued with `copies: 0` (its probe did not see the message) resolves `ambiguous` and is left so: the scan never re-establishes an
            // identity from inferred evidence. "Exactly one identical message now" cannot tell a changed numeric id from "this copy was deleted and an
            // identical copy elsewhere survives" (AC-MAIL-2 row 7). A rebuild of the job issues such a ref again from a new observation.
            resolution = await untilAborted(resolver.resolve(ref, { signal: wait }), wait);
          } catch (error) {
            // What ends the whole scan still ends it: cancellation (a clear moves the generation and aborts), the latch, a revocation, a withdrawn
            // mail permission. Any other failure belongs to this record: its vector is kept, and the cursor moves past it.
            signal.throwIfAborted();
            if (isDeadline(error)) {
              // Cut by the deadline: the next part starts with this record, unless it was this part's first (then it is completed as `unresolved`, so a
              // lookup that always hangs cannot keep the scan on it).
              if (completed === bound.after) {
                report.unresolved++;
                completed = record.id;
                this.#o.logger?.warn("index scan: a stored ref was not resolved within the scan's budget; its vector is kept", {});
              } else report.checked--;
              throw error;
            }
            if (error instanceof JobFailureError || error instanceof ClearInProgressError) throw error;
            refuseWhileClearing(this.#o.latch, "scanning the index");
            if (!actions.isLive()) throw new JobFailureError("revoked");
            await mailPermitted();
            report.unresolved++;
            completed = record.id;
            this.#o.logger?.warn("index scan: a stored ref could not be resolved; its vector is kept", { errorName: error instanceof Error ? error.name : "error" });
            continue;
          }
          // The resolution took time: every mutation below goes through the gate again (permission, signal, liveness, generation).
          if (resolution.status === "missing") {
            // Conditional: a record rewritten since the page was read (a job indexed the message again) is newer than this verdict and stays.
            const [outcome] = await this.#runtime.egress(gate, () => vectors.replaceIf([{ expect: [{ id: record.id, version: vectorVersion(record) }], remove: [record.id] }]), [ref]);
            if (outcome === "applied") report.deleted++;
          } else if (resolution.status === "ambiguous") {
            report.ambiguous++;
          } else if (resolution.moved) {
            const written = await this.#runtime.rekey(gate, record, resolution.ref, [ref, resolution.ref]);
            if (written !== undefined) rekeyed.add(written);
            report.moved++;
          }
          completed = record.id;
        }
        await bound.save?.(after);
      }
    } catch (error) {
      if (!isDeadline(error)) throw error;
      // The deadline ended this part: the cursor goes through the last completed record (a re-key or delete cut midway is repeated by the next part,
      // which is safe: every vector change is one conditional `replaceIf`).
      await bound.save?.(completed);
      return { report, complete: false };
    }
  }

}
