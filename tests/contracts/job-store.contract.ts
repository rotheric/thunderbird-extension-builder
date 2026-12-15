// The JobStore contract suite (AC-ARCH-3b). Run, unmodified, against the in-memory double and the IndexedDB implementation.
import { describe, expect, it } from "vitest";
import type { JobRecord, JobStore } from "../../src/domain";
import { emptyCounts } from "../../src/domain";

export interface JobStoreFixture {
  open(): JobStore;
}

export const job = (id: string, extra: Partial<JobRecord> = {}): JobRecord => ({ id, kind: "index", status: "queued", checkpoint: null, params: { scope: { accountIds: ["a"] } }, counts: emptyCounts(), createdAt: 1, updatedAt: 1, ...extra });

export function jobStoreContract(name: string, newFixture: () => JobStoreFixture): void {
  describe(`JobStore contract: ${name}`, () => {
    const fresh = () => newFixture().open();

    it("round-trips jobs as deep copies (no aliasing in either direction)", async () => {
      const s = fresh();
      const input = job("j", { checkpoint: { after: { date: "d", key: "k" }, xs: [1, 2] } });
      await s.put(input);
      (input.checkpoint as { xs: number[] }).xs.push(3);
      const first = (await s.get("j"))!;
      expect(first.checkpoint).toEqual({ after: { date: "d", key: "k" }, xs: [1, 2] });
      (first.checkpoint as { xs: number[] }).xs.length = 0;
      expect((await s.get("j"))!.checkpoint).toEqual({ after: { date: "d", key: "k" }, xs: [1, 2] });
      expect(await s.get("nothing")).toBeUndefined();
    });

    it("rejects a checkpoint or params that are not JSON, and an empty id, leaving the store unchanged", async () => {
      const s = fresh();
      await s.put(job("keep", { checkpoint: "kept" }));
      await expect(s.put(job("bad", { checkpoint: new Date() as never }))).rejects.toThrow(TypeError);
      await expect(s.put(job("bad", { params: (() => 1) as never }))).rejects.toThrow(TypeError);
      await expect(s.put(job("bad", { checkpoint: undefined as never }))).rejects.toThrow(TypeError);
      await expect(s.put(job(""))).rejects.toThrow(TypeError);
      await expect(s.update("keep", () => job("keep", { checkpoint: Number.NaN as never }))).rejects.toThrow(TypeError);
      expect(await s.get("bad")).toBeUndefined();
      expect((await s.get("keep"))!.checkpoint).toBe("kept");
    });

    it("lists by createdAt then id, optionally one status", async () => {
      const s = fresh();
      await s.put(job("b", { createdAt: 5 }));
      await s.put(job("a", { createdAt: 5, status: "running" }));
      await s.put(job("c", { createdAt: 1, status: "done" }));
      expect((await s.list()).map((j) => j.id)).toEqual(["c", "a", "b"]);
      expect((await s.list("running")).map((j) => j.id)).toEqual(["a"]);
      expect((await s.list("queued")).map((j) => j.id)).toEqual(["b"]);
      expect(await s.list("paused")).toEqual([]);
    });

    it("update is an atomic read-modify-write: concurrent increments are not lost; undefined leaves the record and creates nothing", async () => {
      const s = fresh();
      await s.put(job("n", { counts: { ...emptyCounts(), processed: 0 } }));
      await Promise.all(Array.from({ length: 10 }, () => s.update("n", (cur) => ({ ...cur!, counts: { ...cur!.counts, processed: cur!.counts.processed + 1 } }))));
      expect((await s.get("n"))!.counts.processed).toBe(10);
      expect(await s.update("n", () => undefined)).toMatchObject({ id: "n", counts: { processed: 10 } });
      expect(await s.update("ghost", () => undefined)).toBeUndefined();
      expect(await s.get("ghost")).toBeUndefined();
      const created = await s.update("new", (cur) => (cur === undefined ? job("new") : undefined));
      expect(created!.id).toBe("new");
      await expect(s.update("new", () => job("other"))).rejects.toThrow(TypeError);
    });

    it("delete reports whether the job existed; clear removes every job", async () => {
      const s = fresh();
      await s.put(job("x"));
      await s.put(job("y"));
      expect(await s.delete("x")).toBe(true);
      expect(await s.delete("x")).toBe(false);
      await s.clear();
      expect(await s.list()).toEqual([]);
    });

    it("delete with a predicate is a compare-and-delete: a record the predicate rejects is left as it is", async () => {
      const s = fresh();
      await s.put(job("c", { status: "done", updatedAt: 5 }));
      expect(await s.delete("c", (cur) => cur.updatedAt === 4)).toBe(false);
      expect((await s.get("c"))?.updatedAt).toBe(5);
      expect(await s.delete("ghost", () => true)).toBe(false);
      expect(await s.delete("c", (cur) => cur.status === "done" && cur.updatedAt === 5)).toBe(true);
      expect(await s.get("c")).toBeUndefined();
    });

    it("persists across store re-instantiation over the same storage", async () => {
      const fixture = newFixture();
      await fixture.open().put(job("p", { status: "running", checkpoint: { after: null } }));
      const again = fixture.open();
      expect((await again.get("p"))!.status).toBe("running");
      expect((await again.list("running")).map((j) => j.id)).toEqual(["p"]);
    });
  });
}
