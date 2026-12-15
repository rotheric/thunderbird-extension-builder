import type { JobRecord, JobStatus, JobStore } from "../../src/domain";
import { assertJson, cloneJson } from "../../src/domain";

/** Backing storage shared by every store opened over it. Records live as JSON text, like the real thing. */
export type JobBacking = Map<string, string>;

const need = (id: unknown): string => {
  if (typeof id !== "string" || id === "") throw new TypeError("a job id must be a non-empty string");
  return id;
};
const checked = (job: JobRecord): JobRecord => {
  need(job.id);
  if (typeof job.kind !== "string" || job.kind === "") throw new TypeError("a job kind must be a non-empty string");
  assertJson(job);
  return cloneJson(job as never) as unknown as JobRecord;
};

export function createInMemoryJobStore(backing: JobBacking = new Map()): JobStore {
  const read = (id: string): JobRecord | undefined => (backing.has(id) ? (JSON.parse(backing.get(id)!) as JobRecord) : undefined);
  return {
    async put(job) {
      const stored = checked(job);
      backing.set(stored.id, JSON.stringify(stored));
    },
    get: async (id) => read(need(id)),
    async list(status?: JobStatus) {
      return [...backing.keys()]
        .map((k) => read(k)!)
        .filter((j) => status === undefined || j.status === status)
        .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },
    async update(id, fn) {
      need(id);
      const current = read(id);
      const next = fn(current === undefined ? undefined : (JSON.parse(JSON.stringify(current)) as JobRecord));
      if (next === undefined) return current;
      const stored = checked(next);
      if (stored.id !== id) throw new TypeError("update must keep the job id");
      backing.set(id, JSON.stringify(stored));
      return JSON.parse(JSON.stringify(stored)) as JobRecord;
    },
    async delete(id, ifMatches) {
      const current = read(need(id));
      if (current === undefined) return false;
      if (ifMatches !== undefined && !ifMatches(current)) return false;
      return backing.delete(id);
    },
    clear: async () => void backing.clear(),
  };
}
