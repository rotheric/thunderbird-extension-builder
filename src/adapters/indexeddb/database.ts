// The one IndexedDB database (`tbas`). Every store of the extension lives in it so one version number
// governs the schema: a story that adds a store appends to STORE_NAMES and bumps DB_VERSION; `upgrade` creates whatever is
// missing and never touches existing data. Version 2 (S9) adds `jobs` and `vectors`. Version 3 (S11) is the one exception: a vector's
// id now names its embedding space (`vectorId(space, ref)`), so the vectors of version 2, keyed by message alone, are cleared once on the
// upgrade (nothing has shipped; the index is rebuilt by indexing again).
//
// The same upgrade transaction RESETS every index job (and drops every persisted selection): a job record's checkpoint and counts say
// "these messages are embedded", which stops being true the moment the vectors are cleared, and a limited job's persisted selection is
// keyed by the job's epoch. Left alone, a job that was mid-flight would resume past its checkpoint and never embed again what was just
// deleted. The reset is: checkpoint absent (`null`), the counts of progress zeroed (`total`, the size of the scope, is kept: a job that
// is not re-run then reads "0 of N indexed", not "0 of 0"; a job that runs recomputes it), `runAttempts` dropped, and the epoch moved
// strictly above the stored one (so a selection that survived anywhere is stale and is made again). The status is kept as it is:
// a queued, running or paused job resumes and embeds everything it covers; a done, cancelled or failed job is NOT restarted (that would
// be new egress with no user action), its zeroed counts make the coverage truthful and the user can Rebuild.
// Reset was chosen over deleting the jobs and their selections: a deleted job loses the user's approved scope and limit and the
// consent-bound identity of a new-mail job, which nothing could reconstruct, whereas a reset keeps all of that and only discards the
// progress the cleared vectors invalidated. The selections ARE deleted (the `index-selection` collection of the records store is a
// single key range, cheap to clear); the epoch bump stays as the second layer for a selection this upgrade did not see.
//
// Version 4 adds the `byAccountSpace` index of `vectors` over a derived top-level `accountId` (the account of `metadata.ref`), so the counts a
// search scoped to the active accounts needs are index counts, never a scan that loads every vector. The upgrade fills `accountId` into the
// vectors stored by version 3, once; a record without an account in its ref has none and is in no account's count, as before.
export const DB_NAME = "tbas";
export const DB_VERSION = 4;
/** The first version whose vector ids carry the space: vectors stored by an older version are cleared by the upgrade. */
const SPACE_QUALIFIED_VECTOR_IDS_VERSION = 3;
/** The first version whose vectors carry `accountId` and the `byAccountSpace` index. */
const ACCOUNT_INDEXED_VECTORS_VERSION = 4;
export const RECORDS_STORE = "records";
export const JOBS_STORE = "jobs";
export const VECTORS_STORE = "vectors";
/** The `kind` of an index job (`INDEX_JOB_KIND`) and the records collection of its persisted selections (`INDEX_SELECTION_COLLECTION`): the upgrade may not import the application layer. */
const INDEX_JOB_KIND = "index";
const INDEX_SELECTION_COLLECTION = "index-selection";
const STORE_NAMES: readonly string[] = [RECORDS_STORE, JOBS_STORE, VECTORS_STORE];
/** `vectors` indexes: every record of a space, and one space's records by content hash. */
export const VECTORS_BY_SPACE = "bySpace";
export const VECTORS_BY_HASH = "byHash";
/** `vectors` index: one account's records, by space (`[accountId, spaceKey]`). */
export const VECTORS_BY_ACCOUNT_SPACE = "byAccountSpace";

/** The account a vector belongs to: the `accountId` of its `metadata.ref`, when it has one. */
export function vectorAccountId(metadata: unknown): string | undefined {
  const ref = typeof metadata === "object" && metadata !== null ? (metadata as { ref?: unknown }).ref : undefined;
  const id = typeof ref === "object" && ref !== null && !Array.isArray(ref) ? (ref as { accountId?: unknown }).accountId : undefined;
  return typeof id === "string" ? id : undefined;
}

/** Fills the derived `accountId` into every vector stored before version 4 (see the header). */
function addVectorAccounts(vectors: IDBObjectStore): void {
  const cursor = vectors.openCursor();
  cursor.onsuccess = () => {
    const at = cursor.result;
    if (at === null) return;
    const row = at.value as Record<string, unknown> | null;
    const accountId = row !== null && typeof row === "object" ? vectorAccountId(row.metadata) : undefined;
    if (accountId !== undefined && row!.accountId !== accountId) at.update({ ...row, accountId });
    at.continue();
  };
}
/** `jobs` index: the jobs of one status. */
export const JOBS_BY_STATUS = "byStatus";

/** Resets every index job in the upgrade transaction (see the header): no progress, a new epoch, the same status. */
function resetIndexJobs(jobs: IDBObjectStore): void {
  const cursor = jobs.openCursor();
  cursor.onsuccess = () => {
    const at = cursor.result;
    if (at === null) return;
    const job = at.value as Record<string, unknown> | null;
    if (job !== null && typeof job === "object" && job.kind === INDEX_JOB_KIND) {
      const { runAttempts: _runAttempts, ...rest } = job;
      const counts = (job.counts ?? {}) as { total?: unknown };
      const epoch = typeof job.epoch === "number" && Number.isFinite(job.epoch) ? job.epoch : 0;
      at.update({ ...rest, checkpoint: null, counts: { total: typeof counts.total === "number" ? counts.total : 0, processed: 0, embedded: 0, reused: 0, skipped: 0 }, epoch: epoch + 1 });
    }
    at.continue();
  };
}

/**
 * Opens the database. The caller owns the handle; no handle ever leaves this adapter.
 * When another connection blocks a pending upgrade the request stays pending: the browser completes it as soon as that
 * connection closes, and rejecting would orphan the request, whose late success would leave an unowned open connection
 * (which then blocks every later upgrade).
 */
export function openDatabase(factory: IDBFactory, name: string = DB_NAME, version: number = DB_VERSION, keyRange?: typeof IDBKeyRange): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(name, version);
    request.onupgradeneeded = (event) => {
      const db = request.result;
      const vectorsExisted = db.objectStoreNames.contains(VECTORS_STORE);
      const jobsExisted = db.objectStoreNames.contains(JOBS_STORE);
      const recordsExisted = db.objectStoreNames.contains(RECORDS_STORE);
      for (const store of STORE_NAMES) if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
      // Indexes are created on stores that exist by now, whether this upgrade made them or an earlier one did.
      const tx = request.transaction!;
      const vectors = tx.objectStore(VECTORS_STORE);
      if (!vectors.indexNames.contains(VECTORS_BY_SPACE)) vectors.createIndex(VECTORS_BY_SPACE, "spaceKey");
      if (!vectors.indexNames.contains(VECTORS_BY_HASH)) vectors.createIndex(VECTORS_BY_HASH, ["spaceKey", "contentHash"]);
      if (!vectors.indexNames.contains(VECTORS_BY_ACCOUNT_SPACE)) vectors.createIndex(VECTORS_BY_ACCOUNT_SPACE, ["accountId", "spaceKey"]);
      if (vectorsExisted && event.oldVersion < SPACE_QUALIFIED_VECTOR_IDS_VERSION) vectors.clear();
      else if (vectorsExisted && event.oldVersion < ACCOUNT_INDEXED_VECTORS_VERSION) addVectorAccounts(vectors);
      if (event.oldVersion < SPACE_QUALIFIED_VECTOR_IDS_VERSION) {
        if (jobsExisted) resetIndexJobs(tx.objectStore(JOBS_STORE));
        // Without a key-range implementation (neither injected nor global) the selections stay: their epoch is stale, which is enough.
        const ranges = keyRange ?? (globalThis as { IDBKeyRange?: typeof IDBKeyRange }).IDBKeyRange;
        if (recordsExisted && ranges !== undefined) tx.objectStore(RECORDS_STORE).delete(ranges.bound([INDEX_SELECTION_COLLECTION, ""], [INDEX_SELECTION_COLLECTION, []]));
      }
      const jobs = tx.objectStore(JOBS_STORE);
      if (!jobs.indexNames.contains(JOBS_BY_STATUS)) jobs.createIndex(JOBS_BY_STATUS, "status");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"));
    // `onblocked` is deliberately not handled: see above.
  });
}
