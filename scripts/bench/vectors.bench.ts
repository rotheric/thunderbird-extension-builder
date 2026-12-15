// `npm run bench:vectors` (AC-DOC-7): the latency of exact cosine search over a synthetic index. It prints a markdown table and
// writes nothing: the numbers in docs/architecture-history.md are copied from a run of this script, with its environment line.
//
// Two things are measured, because they answer different questions:
// - the IndexedDB `VectorStore` over fake-indexeddb (the shipped store's code path: index cursor, per-record structured clone
//   out of the "database", dot product, top-k). fake-indexeddb keeps data in memory, so this is NOT the speed of Thunderbird's
//   on-disk IndexedDB; it is the code's own cost plus a structured-clone read of every record;
//   Its cursor cost grows faster than linearly with the number of records (measured below as the 1,000 -> 10,000 rows), which
//   real IndexedDB does not do, so the table is a code-path check and an upper bound, not a prediction for Thunderbird;
// - the stored selection of a limited index job at the largest limit (100,000 items), written to and read back from the IndexedDB
//   `RecordStore` (second test below); the same fake-indexeddb caveat applies;
// - the backfill lookup of a resumed unlimited job (`VectorStore.idsInSpace`, one keys-only read) with 100,000 items already indexed
//   (third test below), against the per-item `get` it replaced (measured on a sample and extrapolated, because it is what made
//   the lookup O(n) transactions);
// - the scoring kernel alone over in-memory Float32Arrays (the floor a different store could not beat, and the scaling curve).
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { cpus, arch, platform, release, totalmem } from "node:os";
import { performance } from "node:perf_hooks";
import { describe, it } from "vitest";
import { createIndexedDbRecordStore } from "../../src/adapters/indexeddb/record-store";
import { createIndexedDbVectorStore } from "../../src/adapters/indexeddb/vector-store";
import { MAX_INDEX_LIMIT } from "../../src/application/indexing-service";
import { cosineScore, topK, vectorNorm, type EmbeddingSpace, type VectorRecord } from "../../src/domain";

const LIMIT = 10;
const RUNS = Number(process.env.BENCH_RUNS ?? 9);
/** fake-indexeddb's index cursors are slower than linear (see the header), so the store path gets fewer runs. */
const STORE_RUNS = Number(process.env.BENCH_STORE_RUNS ?? 3);
const progress = (text: string) => process.stderr.write(`[bench] ${text}\n`);

/** A small deterministic generator (mulberry32): the same synthetic index on every run and machine. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
}

const vector = (next: () => number, dims: number): Float32Array => Float32Array.from({ length: dims }, () => next() * 2 - 1);
const stats = (ms: number[]) => {
  const sorted = [...ms].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  return { min: sorted[0]!, median: at(0.5), p95: at(0.95), max: sorted[sorted.length - 1]! };
};
const fmt = (n: number) => n.toFixed(1);

async function time(runs: number, fn: () => Promise<unknown> | unknown, warmups = 2): Promise<ReturnType<typeof stats>> {
  for (let i = 0; i < warmups; i++) await fn();
  const ms: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    await fn();
    ms.push(performance.now() - t);
  }
  return stats(ms);
}

describe("bench:vectors", () => {
  it("measures exact cosine search", async () => {
    const lines: string[] = [];
    const env = `Node ${process.version}, ${platform()} ${release()} ${arch()}, ${cpus()[0]?.model ?? "cpu"} x${cpus().length}, ${(totalmem() / 2 ** 30).toFixed(1)} GiB RAM, fake-indexeddb (in memory), kernel: ${RUNS} timed runs after 2 warm-ups; store: ${STORE_RUNS} timed runs after 1 warm-up; top-${LIMIT}`;
    lines.push(`Environment: ${env}`, "");
    lines.push("IndexedDB VectorStore (fake-indexeddb), search latency in ms", "", "| vectors | dimension | vector data | upsert all (s) | min | median | p95 | max |", "|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const [count, dims] of [[1_000, 768], [2_000, 768], [4_000, 768], [10_000, 768]] as const) {
      const indexedDB = new IDBFactory();
      const store = createIndexedDbVectorStore({ indexedDB, keyRange: IDBKeyRange });
      const space: EmbeddingSpace = { providerId: "bench", modelId: "synthetic", dimensions: dims };
      const next = rng(count * 7 + dims);
      const t0 = performance.now();
      for (let from = 0; from < count; from += 500) {
        const batch: VectorRecord[] = Array.from({ length: Math.min(500, count - from) }, (_, i) => ({ id: `v${String(from + i).padStart(6, "0")}`, space, values: vector(next, dims), contentHash: `h${from + i}`, metadata: { ref: { accountId: "a", folderPath: "/Inbox", fingerprint: `f${from + i}`, lastNumericId: from + i } } }));
        await store.upsert(batch);
      }
      const upsert = (performance.now() - t0) / 1000;
      progress(`${count} x ${dims} stored in ${upsert.toFixed(1)} s`);
      const query = vector(rng(99), dims);
      const s = await time(STORE_RUNS, () => store.search({ space, query, limit: LIMIT }), 1);
      lines.push(`| ${count} | ${dims} | ${((count * dims * 4) / 2 ** 20).toFixed(1)} MiB | ${upsert.toFixed(1)} | ${fmt(s.min)} | ${fmt(s.median)} | ${fmt(s.p95)} | ${fmt(s.max)} |`);
    }
    lines.push("", "Scoring kernel only (in-memory Float32Arrays, no store), search latency in ms", "", "| vectors | dimension | vector data | min | median | p95 | max |", "|---:|---:|---:|---:|---:|---:|---:|");
    for (const [count, dims] of [[10_000, 384], [10_000, 768], [10_000, 1536], [50_000, 768], [100_000, 768]] as const) {
      const next = rng(count + dims);
      const data = Array.from({ length: count }, () => vector(next, dims));
      const norms = data.map(vectorNorm);
      const query = vector(rng(99), dims);
      const qn = vectorNorm(query);
      const s = await time(RUNS, () => {
        const best = topK(LIMIT);
        for (let i = 0; i < count; i++) best.add({ id: String(i), score: cosineScore(query, qn, data[i]!, norms[i]!) });
        return best.result();
      });
      lines.push(`| ${count} | ${dims} | ${((count * dims * 4) / 2 ** 20).toFixed(1)} MiB | ${fmt(s.min)} | ${fmt(s.median)} | ${fmt(s.p95)} | ${fmt(s.max)} |`);
    }
    process.stderr.write(`\n${lines.join("\n")}\n`);
  });

  // The persisted selection of a limited index job (INDEX_SELECTION_COLLECTION): one record of `limit` tuples
  // `[date, accountId, folderPath, messageId | null, fingerprint, lastNumericId]`, written once before the first batch and read back
  // by every resume. The size is the shape of the production tuple; the path is the shipped RecordStore (assertJson, a structured
  // clone into the "database" and, for a read, back out). Only the code path and the size are measured: see docs/compatibility.md.
  it("measures the stored selection of a 100,000-item limited job (write and read through the IndexedDB RecordStore)", async () => {
    const items = MAX_INDEX_LIMIT;
    const next = rng(2026);
    const selection = {
      epoch: 0,
      items: Array.from({ length: items }, (_, i) => [new Date(Date.UTC(2020, 0, 1) + i * 60_000).toISOString(), "account-1", `/Inbox/Folder ${i % 40}`, `<message-${i}-${Math.floor(next() * 1e9)}@mail.example.test>`, `fingerprint-${i.toString(16).padStart(10, "0")}`, i + 1]),
    };
    const bytes = JSON.stringify(selection).length;
    const records = createIndexedDbRecordStore({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const write = await time(STORE_RUNS, () => records.put("index-selection", "bench-job", selection as never), 1);
    const read = await time(STORE_RUNS, () => records.get("index-selection", "bench-job"), 1);
    const back = (await records.get<typeof selection>("index-selection", "bench-job"))!;
    if (back.items.length !== items) throw new Error(`read back ${back.items.length} items, wrote ${items}`);
    const lines = [
      `Environment: Node ${process.version}, ${platform()} ${release()} ${arch()}, ${cpus()[0]?.model ?? "cpu"} x${cpus().length}, ${(totalmem() / 2 ** 30).toFixed(1)} GiB RAM, fake-indexeddb (in memory), ${STORE_RUNS} timed runs after 1 warm-up`,
      "",
      "Stored selection of a limited index job through the IndexedDB RecordStore, time in ms",
      "",
      "| items | JSON size | operation | min | median | p95 | max |",
      "|---:|---:|---|---:|---:|---:|---:|",
      `| ${items} | ${(bytes / 2 ** 20).toFixed(1)} MiB | write (put) | ${fmt(write.min)} | ${fmt(write.median)} | ${fmt(write.p95)} | ${fmt(write.max)} |`,
      `| ${items} | ${(bytes / 2 ** 20).toFixed(1)} MiB | read (get) | ${fmt(read.min)} | ${fmt(read.median)} | ${fmt(read.p95)} | ${fmt(read.max)} |`,
    ];
    process.stderr.write(`\n${lines.join("\n")}\n`);
  });

  // The backfill of a resumed unlimited job: which of the items behind the checkpoint have no vector of the job's space. One
  // keys-only read of the space's ids (`idsInSpace`, a single readonly transaction over the bySpace index) and an in-memory
  // membership test per candidate. The earlier code did one `get` (a transaction and a full vector read) per candidate.
  it("measures the backfill lookup with 100,000 items already indexed (idsInSpace, one transaction) against a per-item get", async () => {
    const count = MAX_INDEX_LIMIT;
    const dims = 4; // the lookup reads keys only, so the vector length does not matter; a short one keeps the fixture small
    const store = createIndexedDbVectorStore({ indexedDB: new IDBFactory(), keyRange: IDBKeyRange });
    const space: EmbeddingSpace = { providerId: "bench", modelId: "synthetic", dimensions: dims };
    const next = rng(4242);
    const id = (i: number) => JSON.stringify(["account-1", `/Inbox/Folder ${i % 40}`, `<message-${i}@mail.example.test>`, `fingerprint-${i.toString(16).padStart(10, "0")}`]);
    const t0 = performance.now();
    for (let from = 0; from < count; from += 2_000) {
      await store.upsert(Array.from({ length: Math.min(2_000, count - from) }, (_, k) => ({ id: id(from + k), space, values: vector(next, dims), contentHash: `h${from + k}`, metadata: {} })));
    }
    const fill = (performance.now() - t0) / 1000;
    progress(`${count} x ${dims} stored in ${fill.toFixed(1)} s`);
    const candidates = Array.from({ length: count }, (_, i) => id(i));
    let missing = -1;
    const lookup = await time(STORE_RUNS, async () => {
      const present = await store.idsInSpace(space);
      missing = candidates.filter((c) => !present.has(c)).length;
    }, 1);
    if (missing !== 0) throw new Error(`${missing} of ${count} indexed items reported missing`);
    const sample = 2_000;
    const t1 = performance.now();
    for (let i = 0; i < sample; i++) await store.get(candidates[(i * 49) % count]!);
    const perGet = (performance.now() - t1) / sample;
    const lines = [
      `Environment: Node ${process.version}, ${platform()} ${release()} ${arch()}, ${cpus()[0]?.model ?? "cpu"} x${cpus().length}, ${(totalmem() / 2 ** 30).toFixed(1)} GiB RAM, fake-indexeddb (in memory), ${STORE_RUNS} timed runs after 1 warm-up`,
      "",
      "Backfill lookup over a store of 100,000 indexed items (every candidate present), time in ms",
      "",
      "| items | operation | transactions | min | median | p95 | max |",
      "|---:|---|---:|---:|---:|---:|---:|",
      `| ${count} | idsInSpace + membership of every candidate | 1 | ${fmt(lookup.min)} | ${fmt(lookup.median)} | ${fmt(lookup.p95)} | ${fmt(lookup.max)} |`,
      `| ${count} | per-item get (the replaced path), extrapolated from ${sample} gets at ${perGet.toFixed(3)} ms each | ${count} | | ${fmt(perGet * count)} | | |`,
      "",
      `Filling the store with ${count} items took ${fill.toFixed(1)} s (not part of the lookup).`,
    ];
    process.stderr.write(`\n${lines.join("\n")}\n`);
  });
});
