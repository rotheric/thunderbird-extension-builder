import type { RecordStore } from "../domain";
import { EXECUTION_LOG_COLLECTION } from "./execution-log";
import { INDEX_SCAN_COLLECTION, INDEX_SELECTION_COLLECTION } from "./index-contracts";
import { MCP_DEDUP_COLLECTION } from "./mcp-dedup";
import { PROJECTION_COLLECTION } from "./projection-service";
import { GRANTS_COLLECTION } from "./workflow-grants";

/**
 * The application's own record collections. No module may read or write them: through the grants it would forge or revive consent, through
 * the projection ledger or the MCP dedup records it would change what a clear removes or which tool call counts as done, through the log or
 * the index state it would rewrite history or steer indexing. A module reaches what it needs of them through the host's services.
 */
export const HOST_COLLECTIONS: readonly string[] = [GRANTS_COLLECTION, PROJECTION_COLLECTION, MCP_DEDUP_COLLECTION, EXECUTION_LOG_COLLECTION, INDEX_SELECTION_COLLECTION, INDEX_SCAN_COLLECTION];

/** A records view for modules that refuses every host collection (`HOST_COLLECTIONS`, plus the adapters' own in `adapterCollections`) and every call that names no collection. */
export function hostOwnedRecords(base: RecordStore, adapterCollections: readonly string[] = []): RecordStore {
  const host = new Set([...HOST_COLLECTIONS, ...adapterCollections]);
  const own = (collection: string | undefined): void => {
    if (collection === undefined || host.has(collection)) throw new Error(`records: ${collection ?? "every collection"} belongs to the host`);
  };
  return {
    get: async (c, k) => (own(c), base.get(c, k)),
    put: async (c, k, v) => (own(c), base.put(c, k, v)),
    putIfAbsent: async (c, k, v) => (own(c), base.putIfAbsent(c, k, v)),
    update: async (c, k, fn) => (own(c), base.update(c, k, fn)),
    delete: async (c, k) => (own(c), base.delete(c, k)),
    list: async (c, o) => (own(c), base.list(c, o)),
    listKeys: async (c, o) => (own(c), base.listKeys(c, o)),
    deleteIf: async (c, k, keep) => (own(c), base.deleteIf(c, k, keep)),
    clear: async (c) => (own(c), base.clear(c)),
  };
}
