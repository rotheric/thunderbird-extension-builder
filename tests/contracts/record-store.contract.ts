// The RecordStore contract suite (AC-ARCH-3). It is run, unmodified, against the in-memory double and
// the IndexedDB implementation (fake-indexeddb). `fixture.open()` returns a store over the SAME storage
// each time, which is how durability across instances is observed.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { JsonValue, RecordStore } from "../../src/domain";

export interface RecordStoreFixture {
  open(): RecordStore;
}

export function recordStoreContract(name: string, newFixture: () => RecordStoreFixture): void {
  describe(`RecordStore contract: ${name}`, () => {
    const fresh = () => newFixture().open();

    it("returns undefined for a missing key and an unused collection", async () => {
      const s = fresh();
      expect(await s.get("c", "k")).toBeUndefined();
      expect(await s.list("nothing")).toEqual([]);
      expect(await s.delete("c", "k")).toBe(false);
    });

    it("round-trips JSON values and returns deep copies (no aliasing in either direction)", async () => {
      const s = fresh();
      const input = { a: [1, { b: "x" }], n: null, t: true };
      await s.put("c", "k", input);
      input.a.push(2);
      const first = (await s.get<typeof input>("c", "k"))!;
      expect(first).toEqual({ a: [1, { b: "x" }], n: null, t: true });
      first.a.length = 0;
      expect(await s.get("c", "k")).toEqual({ a: [1, { b: "x" }], n: null, t: true });
      const listed = await s.list<typeof input>("c");
      listed[0]!.value.a.length = 0;
      expect((await s.get<typeof input>("c", "k"))!.a).toHaveLength(2);
    });

    it("rejects values with no JSON form and empty collection or key, leaving the store unchanged", async () => {
      const s = fresh();
      await s.put("c", "k", "kept");
      await expect(s.put("c", "k", undefined as unknown as JsonValue)).rejects.toThrow(TypeError);
      await expect(s.put("c", "k", (() => 1) as unknown as JsonValue)).rejects.toThrow(TypeError);
      await expect(s.put("", "k", 1)).rejects.toThrow(TypeError);
      await expect(s.put("c", "", 1)).rejects.toThrow(TypeError);
      await expect(s.get("", "k")).rejects.toThrow(TypeError);
      expect(await s.get("c", "k")).toBe("kept");
    });

    it("rejects every value JSON cannot represent exactly, on put, putIfAbsent and update, leaving the store unchanged", async () => {
      class Point {
        x = 1;
      }
      const cyclic: Record<string, unknown> = { a: 1 };
      cyclic.self = cyclic;
      const cyclicArray: unknown[] = [];
      cyclicArray.push(cyclicArray);
      const extraProp = Object.assign([1, 2], { extra: "dropped by JSON.stringify" });
      const extraSymbol = Object.assign([1], { [Symbol("k")]: 1 });
      const hiddenProp = Object.defineProperty([1], "hidden", { value: 1, enumerable: false });
      const hiddenKey = Object.defineProperty({ a: 1 }, "hidden", { value: 2, enumerable: false });
      const hiddenToJson = Object.defineProperty({ a: 1 }, "toJSON", { value: () => ({ replaced: true }), enumerable: false });
      const hiddenIndex = Object.defineProperty([1, 2], 0, { enumerable: false });
      const arrayWithToJson = Object.assign([1, 2], { toJSON: () => "x" });
      const hiddenArrayToJson = Object.defineProperty([1, 2], "toJSON", { value: () => "x", enumerable: false });
      class ToJsonArray extends Array<number> {
        toJSON() {
          return "inherited";
        }
      }
      const inheritedArray = ToJsonArray.from([1, 2]);
      const inheritedObject = Object.create({ toJSON: () => "inherited" }, { a: { value: 1, enumerable: true } }) as unknown;
      const bad: [string, unknown][] = [
        ["object with a non-enumerable own property", hiddenKey],
        ["nested object with a non-enumerable own property", { a: [hiddenKey] }],
        ["object with a non-enumerable toJSON", hiddenToJson],
        ["array with a non-enumerable element", hiddenIndex],
        ["array with an own toJSON", arrayWithToJson],
        ["array with a non-enumerable toJSON", hiddenArrayToJson],
        ["array subclass with an inherited toJSON", inheritedArray],
        ["nested array subclass with an inherited toJSON", { a: inheritedArray }],
        ["object with an inherited toJSON", inheritedObject],
        ["null-prototype object with an own toJSON", Object.assign(Object.create(null) as object, { toJSON: 1 })],
        ["array with an extra enumerable key", extraProp],
        ["nested array with an extra enumerable key", { a: [extraProp] }],
        ["array with a symbol key", extraSymbol],
        ["array with a non-enumerable extra key", hiddenProp],
        ["NaN", Number.NaN],
        ["Infinity", Number.POSITIVE_INFINITY],
        ["-Infinity", Number.NEGATIVE_INFINITY],
        ["nested NaN", { a: { b: [1, Number.NaN] } }],
        ["undefined", undefined],
        ["undefined property", { a: undefined }],
        ["nested undefined property", { a: [{ b: undefined }] }],
        ["undefined in array", [1, undefined, 3]],
        ["array hole", [1, , 3]], // eslint-disable-line no-sparse-arrays
        ["function", () => 1],
        ["function property", { f: () => 1 }],
        ["symbol", Symbol("s")],
        ["symbol property", { s: Symbol("s") }],
        ["symbol key", { [Symbol("k")]: 1 }],
        ["bigint", 1n],
        ["nested bigint", { n: [1n] }],
        ["Date", new Date(0)],
        ["nested Date", { d: new Date(0) }],
        ["Map", new Map([["a", 1]])],
        ["Set", new Set([1])],
        ["class instance", new Point()],
        ["typed array", new Uint8Array(2)],
        ["object with toJSON", { toJSON: () => 1 }],
        ["cyclic object", cyclic],
        ["cyclic array", cyclicArray],
        ["object with a getter", { get a() { return 1; } }],
        ["nested object with a getter", { a: [{ get b() { return "x"; } }] }],
        ["object with a setter-only accessor", Object.defineProperty({}, "a", { set() {}, enumerable: true })],
        ["array with an accessor element", Object.defineProperty([1], 0, { get: () => 1, enumerable: true })],
        ["null-prototype object with a getter", Object.defineProperty(Object.create(null) as object, "a", { get: () => 1, enumerable: true })],
      ];
      const s = fresh();
      await s.put("c", "k", "kept");
      for (const [label, value] of bad) {
        await expect(s.put("c", "k", value as JsonValue), `put ${label}`).rejects.toThrow(TypeError);
        await expect(s.putIfAbsent("c", "fresh", value as JsonValue), `putIfAbsent ${label}`).rejects.toThrow(TypeError);
        await expect(s.update("c", "k", () => value as JsonValue), `update ${label}`).rejects.toThrow(TypeError);
      }
      expect(await s.get("c", "k")).toBe("kept");
      expect(await s.get("c", "fresh")).toBeUndefined();
      expect(await s.list("c")).toEqual([{ key: "k", value: "kept" }]);
    });

    it("rejects an accessor without reading it: validation and copy cannot see two different values", async () => {
      // Each read of `a` yields something else; a validate-then-copy pair of traversals would see 1 and then a Date.
      let reads = 0;
      const shifty = Object.defineProperty({}, "a", { get: () => (++reads === 1 ? 1 : new Date(0)), enumerable: true });
      const s = fresh();
      await expect(s.put("c", "k", shifty as unknown as JsonValue)).rejects.toThrow(/accessor/);
      await expect(s.putIfAbsent("c", "k", shifty as unknown as JsonValue)).rejects.toThrow(/accessor/);
      await expect(s.update("c", "k", () => shifty as unknown as JsonValue)).rejects.toThrow(/accessor/);
      expect(reads).toBe(0);
      expect(await s.get("c", "k")).toBeUndefined();
    });

    it("accepts shared acyclic references, null-prototype objects, -0 and the full range of finite numbers", async () => {
      const s = fresh();
      const shared = { n: 1 };
      const bare = Object.assign(Object.create(null) as Record<string, JsonValue>, { z: 1 });
      await s.put("c", "k", { a: shared, b: shared, c: bare, d: [Number.MAX_VALUE, Number.MIN_VALUE, 0, -0] });
      expect(await s.get("c", "k")).toEqual({ a: { n: 1 }, b: { n: 1 }, c: { z: 1 }, d: [Number.MAX_VALUE, Number.MIN_VALUE, 0, 0] });
    });

    it("keeps collections independent", async () => {
      const s = fresh();
      await s.put("a", "k", 1);
      await s.put("b", "k", 2);
      expect(await s.get("a", "k")).toBe(1);
      expect(await s.get("b", "k")).toBe(2);
      expect((await s.list("a")).map((e) => e.key)).toEqual(["k"]);
      await s.clear("a");
      expect(await s.get("a", "k")).toBeUndefined();
      expect(await s.get("b", "k")).toBe(2);
    });

    it("lists by key order, filters by prefix exactly and honours limit", async () => {
      const s = fresh();
      for (const k of ["b", "a2", "a10", "a", "ab", "é", "a\uffff", "a\uffffz", "B"]) await s.put("c", k, k);
      const all = (await s.list("c")).map((e) => e.key);
      expect(all).toEqual(["B", "a", "a10", "a2", "ab", "a\uffff", "a\uffffz", "b", "é"]);
      expect((await s.list("c", { prefix: "a" })).map((e) => e.key)).toEqual(["a", "a10", "a2", "ab", "a\uffff", "a\uffffz"]);
      expect((await s.list("c", { prefix: "a\uffff" })).map((e) => e.key)).toEqual(["a\uffff", "a\uffffz"]);
      expect((await s.list("c", { prefix: "zz" })).map((e) => e.key)).toEqual([]);
      expect((await s.list("c", { limit: 2 })).map((e) => e.key)).toEqual(["B", "a"]);
      expect(await s.list("c", { limit: 0 })).toEqual([]);
      await expect(s.list("c", { limit: -1 })).rejects.toThrow(RangeError);
    });

    it("putIfAbsent is atomic: of concurrent calls for one key exactly one wins, and the winner's value stays", async () => {
      const s = fresh();
      const results = await Promise.all(Array.from({ length: 12 }, (_, i) => s.putIfAbsent("dedup", "key", i)));
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await s.get("dedup", "key")).toBe(results.indexOf(true));
      expect(await s.putIfAbsent("dedup", "key", 99)).toBe(false);
      await s.delete("dedup", "key");
      expect(await s.putIfAbsent("dedup", "key", 99)).toBe(true);
    });

    it("update is an atomic read-modify-write: concurrent increments are not lost", async () => {
      const s = fresh();
      await Promise.all(Array.from({ length: 10 }, () => s.update<number>("n", "counter", (cur) => (cur ?? 0) + 1)));
      expect(await s.get("n", "counter")).toBe(10);
      expect(await s.update<number>("n", "counter", (cur) => (cur ?? 0) * 2)).toBe(20);
    });

    it("update that throws, or returns a non-JSON value, leaves the record unchanged", async () => {
      const s = fresh();
      await s.put("n", "k", "old");
      await expect(s.update("n", "k", () => { throw new Error("boom"); })).rejects.toThrow("boom");
      await expect(s.update("n", "k", () => undefined as unknown as JsonValue)).rejects.toThrow(TypeError);
      expect(await s.get("n", "k")).toBe("old");
    });

    it("delete reports whether a record existed", async () => {
      const s = fresh();
      await s.put("c", "k", 1);
      expect(await s.delete("c", "k")).toBe(true);
      expect(await s.delete("c", "k")).toBe(false);
      expect(await s.get("c", "k")).toBeUndefined();
    });

    it("clear() without a collection removes every collection", async () => {
      const s = fresh();
      await s.put("a", "k", 1);
      await s.put("b", "k", 2);
      await s.clear();
      expect(await s.list("a")).toEqual([]);
      expect(await s.list("b")).toEqual([]);
    });

    it("a resolved write is durable: a new instance over the same storage reads it", async () => {
      const fixture = newFixture();
      await fixture.open().put("c", "k", { v: 1 });
      await fixture.open().putIfAbsent("c", "k2", "two");
      const again = fixture.open();
      expect(await again.get("c", "k")).toEqual({ v: 1 });
      expect(await again.get("c", "k2")).toBe("two");
      expect(await again.putIfAbsent("c", "k", "x")).toBe(false);
    });

    it("property: any sequence of operations agrees with a Map model", async () => {
      const key = fc.constantFrom("a", "b", "ab", "c1", "é");
      const col = fc.constantFrom("x", "y");
      const op = fc.oneof(
        fc.record({ t: fc.constant("put" as const), c: col, k: key, v: fc.integer() }),
        fc.record({ t: fc.constant("add" as const), c: col, k: key, v: fc.integer() }),
        fc.record({ t: fc.constant("del" as const), c: col, k: key }),
        fc.record({ t: fc.constant("inc" as const), c: col, k: key }),
        fc.record({ t: fc.constant("clr" as const), c: col }),
      );
      await fc.assert(
        fc.asyncProperty(fc.array(op, { maxLength: 25 }), async (ops) => {
          const s = fresh();
          const model = new Map<string, Map<string, number>>();
          const m = (c: string) => model.get(c) ?? model.set(c, new Map()).get(c)!;
          for (const o of ops) {
            if (o.t === "put") { await s.put(o.c, o.k, o.v); m(o.c).set(o.k, o.v); }
            else if (o.t === "add") { const won = await s.putIfAbsent(o.c, o.k, o.v); expect(won).toBe(!m(o.c).has(o.k)); if (won) m(o.c).set(o.k, o.v); }
            else if (o.t === "del") { expect(await s.delete(o.c, o.k)).toBe(m(o.c).delete(o.k)); }
            else if (o.t === "inc") { const next = await s.update<number>(o.c, o.k, (cur) => (cur ?? 0) + 1); m(o.c).set(o.k, (m(o.c).get(o.k) ?? 0) + 1); expect(next).toBe(m(o.c).get(o.k)); }
            else { await s.clear(o.c); model.delete(o.c); }
          }
          for (const c of ["x", "y"]) {
            const expected = [...m(c)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, value]) => ({ key, value }));
            expect(await s.list(c)).toEqual(expected);
          }
        }),
        { numRuns: 40 },
      );
    });

    it("listKeys returns the keys of `list` in its order, honours prefix and limit, and never needs a value", async () => {
      const s = fresh();
      await s.put("c", "b/2", { big: "x".repeat(1000) });
      await s.put("c", "a", 1);
      await s.put("c", "b/1", 2);
      await s.put("other", "z", 3);
      expect(await s.listKeys("nothing")).toEqual([]);
      expect(await s.listKeys("c")).toEqual(["a", "b/1", "b/2"]);
      expect(await s.listKeys("c")).toEqual((await s.list("c")).map((e) => e.key));
      expect(await s.listKeys("c", { prefix: "b/" })).toEqual(["b/1", "b/2"]);
      expect(await s.listKeys("c", { limit: 2 })).toEqual(["a", "b/1"]);
      expect(await s.listKeys("c", { prefix: "b/", limit: 1 })).toEqual(["b/1"]);
      expect(await s.listKeys("c", { limit: 0 })).toEqual([]);
      await expect(s.listKeys("c", { limit: -1 })).rejects.toThrow(RangeError);
      await expect(s.listKeys("")).rejects.toThrow(TypeError);
    });

    it("deleteIf removes a record only when `keep` says no, and sees the value it removes", async () => {
      const s = fresh();
      await s.put("c", "k", { epoch: 2 });
      let seen: JsonValue | undefined;
      expect(await s.deleteIf("c", "k", (v) => ((seen = v), true))).toBe(false);
      expect(seen).toEqual({ epoch: 2 });
      expect(await s.get("c", "k")).toEqual({ epoch: 2 });
      expect(await s.deleteIf("c", "k", (v) => (v as { epoch: number }).epoch > 5)).toBe(true);
      expect(await s.get("c", "k")).toBeUndefined();
      expect(await s.deleteIf("c", "k", () => false)).toBe(false); // absent: nothing to remove
      await s.put("c", "k2", 1);
      await expect(s.deleteIf("c", "k2", () => { throw new Error("predicate failed"); })).rejects.toThrow("predicate failed");
      expect(await s.get("c", "k2")).toBe(1); // a failing predicate removes nothing
    });
  });
}
