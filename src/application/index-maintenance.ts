import { ModelNotConfiguredError, untilAborted, vectorVersion, type EmbeddingSpace } from "../domain";
import { refuseWhileClearing } from "./clear-latch";
import { JobFailureError } from "./job-runner";
import { type JobSpace, activeSpaceKey, OldIndexStaleError, fitsJobSpace, type IndexingServiceOptions } from "./index-contracts";
import { IndexRuntime } from "./index-runtime";

export class IndexMaintenance {
  readonly #runtime: IndexRuntime;
  readonly #o: IndexingServiceOptions;
  constructor(options: IndexingServiceOptions, runtime: IndexRuntime) {
    this.#o = options;
    this.#runtime = runtime;
  }

  /**
   * How many stored vectors belong to a space other than the active one (all of them when no embedding is configured): the settings' "vectors of a previous model".
   * A vector is of the active space when `fitsJobSpace` says so: the provider, model and revision of the configuration, and its dimensions when they are known.
   * With the dimensions unknown (a configured model whose discovered dimension is not cached) every vector of that provider, model and revision is the active
   * index, whatever its length: it is never counted, nor removed, as old.
   */
  async otherSpaceVectors(): Promise<number> {
    return this.countOther(await this.#o.plannedSpace().catch(() => undefined));
  }

  async countOther(planned: JobSpace | undefined, signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    if (!planned) return untilAborted(this.#o.vectors.count(), signal);
    const { total, active } = await untilAborted(this.#o.vectors.countSpaces(planned), signal);
    return total - active;
  }

  /**
   * What the settings' indexing section shows of the old index, read together from ONE planned space: how many vectors are of another space, and the key of the
   * space counted as active (`active`, `activeSpaceKey`: with its effective dimensions), which "Remove old index" carries so it never removes what is the active
   * index by now. Nothing removes these vectors by itself (xxiv): only "Remove old index", Clear index or Clear all does.
   */
  async indexStats(): Promise<{ otherSpaceVectors: number; active: string }> {
    const planned = await this.#o.plannedSpace().catch(() => undefined);
    const otherSpaceVectors = await this.countOther(planned);
    return { otherSpaceVectors, active: activeSpaceKey(planned) };
  }

  /**
   * "Remove old index" (settings): deletes every vector of a space other than the active one, on the user's click (the only path besides Clear index and Clear
   * all that deletes them: xxiv). It reads no mail and sends nothing. Refused while a clear holds the latch; a clear that starts meanwhile aborts it (`cancelAll`), and every delete is conditional
   * on the record as read and checked against the clear generation right before it. Returns how many vectors were deleted.
   */
  async removeOtherSpaces(expectedActive: string): Promise<number> {
    refuseWhileClearing(this.#o.latch, "removing the old index");
    return this.#runtime.tracked(undefined, async (signal, generation) => {
      const plannedNow = () =>
        untilAborted(this.#o.plannedSpace(), signal).catch((error: unknown) => {
          signal.throwIfAborted();
          if (error instanceof ModelNotConfiguredError) return undefined;
          throw error;
        });
      const planned = await plannedNow();
      // (xx, xxiii) Bound to the active space the page displayed the old index against, with its effective dimensions: another active space now (a model switched
      // in another tab, or a dimension cache that learned or changed the length since the page counted) removes nothing.
      if (expectedActive !== activeSpaceKey(planned)) throw new OldIndexStaleError();
      /** Kept: every vector of the active space (`fitsJobSpace`: with unknown dimensions, every length of its provider, model and revision). */
      const kept = (space: EmbeddingSpace): boolean => planned !== undefined && fitsJobSpace(space, planned);
      let after: string | undefined;
      let removed = 0;
      for (;;) {
        const page = await untilAborted(this.#o.vectors.list({ ...(after === undefined ? {} : { afterId: after }), limit: 100 }), signal);
        if (page.length === 0) return removed;
        after = page[page.length - 1]!.id;
        const old = page.filter((r) => !kept(r.space));
        if (old.length === 0) continue;
        // (vii) Re-decided per page: a model (or dimension) switched while this runs makes the vectors it counted as old the active index,
        // so it stops with what it removed so far (the answer says how many; nothing of the new active space is touched).
        if (activeSpaceKey(await plannedNow()) !== activeSpaceKey(planned)) return removed;
        signal.throwIfAborted();
        refuseWhileClearing(this.#o.latch, "removing the old index");
        if (generation !== this.#runtime.generation) throw new JobFailureError("cleared");
        const outcomes = await this.#o.vectors.replaceIf(old.map((r) => ({ expect: [{ id: r.id, version: vectorVersion(r) }], remove: [r.id] })));
        removed += outcomes.filter((o) => o === "applied").length;
      }
    });
  }
}
