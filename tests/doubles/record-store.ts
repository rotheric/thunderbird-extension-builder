import type { JsonValue, RecordEntry, RecordStore } from "../../src/domain";
import { assertJson, cloneJson } from "../../src/domain";

/** Backing storage shared by every store opened over it: a new instance "reopens" the same data. */
export type RecordBacking = Map<string, Map<string, string>>;

const need = (what: string, v: unknown): string => {
  if (typeof v !== "string" || v === "") throw new TypeError(`${what} must be a non-empty string`);
  return v;
};

/** In-memory `RecordStore` double. Values live as JSON text, so aliasing and non-JSON behave as in IndexedDB. */
export function createInMemoryRecordStore(backing: RecordBacking = new Map()): RecordStore {
  const col = (c: string, create = false) => {
    need("collection", c);
    let m = backing.get(c);
    if (!m && create) backing.set(c, (m = new Map()));
    return m;
  };
  const parse = <T>(text: string | undefined): T | undefined => (text === undefined ? undefined : (JSON.parse(text) as T));
  const text = (value: unknown): string => {
    assertJson(value);
    return JSON.stringify(value);
  };
  return {
    get: async <T extends JsonValue>(c: string, k: string) => parse<T>(col(c)?.get(need("key", k))),
    put: async (c, k, v) => void col(c, true)!.set(need("key", k), text(v)),
    putIfAbsent: async (c, k, v) => {
      const m = col(c, true)!;
      if (m.has(need("key", k))) return false;
      m.set(k, text(v));
      return true;
    },
    update: async <T extends JsonValue>(c: string, k: string, fn: (cur: T | undefined) => T) => {
      const m = col(c, true)!;
      const next = text(fn(parse<T>(m.get(need("key", k)))));
      m.set(k, next);
      return JSON.parse(next) as T;
    },
    delete: async (c, k) => col(c)?.delete(need("key", k)) ?? false,
    list: async <T extends JsonValue>(c: string, o: { prefix?: string; limit?: number } = {}) => {
      const { prefix = "", limit } = o;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) throw new RangeError("limit must be a non-negative integer");
      const keys = [...(col(c)?.keys() ?? [])].filter((k) => k.startsWith(prefix)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return keys.slice(0, limit).map((key): RecordEntry<T> => ({ key, value: cloneJson(JSON.parse(col(c)!.get(key)!)) as T }));
    },
    listKeys: async (c, o = {}) => {
      const { prefix = "", limit } = o;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) throw new RangeError("limit must be a non-negative integer");
      return [...(col(c)?.keys() ?? [])].filter((k) => k.startsWith(prefix)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, limit);
    },
    deleteIf: async (c, k, keep) => {
      const m = col(c);
      const current = m?.get(need("key", k));
      if (m === undefined || current === undefined || keep(JSON.parse(current) as JsonValue)) return false;
      m.delete(k);
      return true;
    },
    clear: async (c) => void (c === undefined ? backing.clear() : backing.delete(need("collection", c))),
  };
}
