# Architecture history

The [normative guide and review checklist](architecture.md) describe the current contracts.
This history explains why the extension adopted them and records measurements from development.

## S5 and S9 — Identity, indexing and exact search

Mail references had to survive changes in Thunderbird's numeric IDs without following an identical surviving copy.
The December 2026 amendments permitted targeted account-wide Message-ID lookups while keeping folder enumeration within scope.
A probe that missed the original could see its twin. This led to the distinction between absent copy evidence and an observed absence.

Index jobs made work resumable across event-page suspension. A fetch alone could outlive the page's roughly 30 seconds of idle time.
A persisted attempt counter stopped repeated sends when progress could no longer be saved.
A single keys-only read made backfill behind a checkpoint practical even for large runs.

### Vector benchmark on 2026-12-14

`npm run bench:vectors` ran `scripts/bench/vectors.bench.ts` separately from the test suite.
The workload was a single top-ten query over synthetic vectors uniform in [-1, 1].
The host ran Node v22.24.0 on Linux 6.8.0-155-generic arm64, one CPU core, 7.7 GiB RAM and in-memory fake-indexeddb.
Latency columns are milliseconds. The in-memory Float32Array kernel ran nine times after two warm-ups.

| vectors | dimension | vector data | median | max |
|---:|---:|---:|---:|---:|
| 10,000 | 384 | 14.6 MiB | 2.7 | 4.7 |
| 10,000 | 768 | 29.3 MiB | 5.6 | 5.7 |
| 10,000 | 1536 | 58.6 MiB | 11.0 | 11.4 |
| 50,000 | 768 | 146.5 MiB | 27.9 | 29.8 |
| 100,000 | 768 | 293.0 MiB | 55.9 | 57.6 |

The shipped VectorStore ran at dimension 768 three times after one warm-up.

| vectors | vector data | store all (s) | median | max |
|---:|---:|---:|---:|---:|
| 1,000 | 2.9 MiB | 0.1 | 166 | 181 |
| 2,000 | 5.9 MiB | 0.1 | 626 | 630 |
| 4,000 | 11.7 MiB | 0.1 | 2,601 | 2,619 |
| 10,000 | 29.3 MiB | 0.3 | 17,369 | 17,773 |

Each dimension costs four bytes plus record metadata. At dimension 768 a million messages would need roughly 3 GiB
and half a second of scoring alone. IndexedDB must supply every vector for each query.
The bare simulated index cursor took about 17.6 seconds for 10,000 rows, compared with 42 ms for a primary-store cursor.
Real Thunderbird latency, write throughput and strict durability overhead remained unmeasured.
If actual latency proves excessive, the first options behind `VectorStore` are filtering a primary-store cursor by space
or rebuilding a decoded cache for the event page's lifetime. Approximate indexing was outside the plan.

The third benchmark measured backfill for 100,000 indexed items, median of three after one warm-up.
Reading all IDs in one transaction and testing membership took 124 ms.
The earlier 100,000 individual transactions would have taken about 1,928 ms by extrapolation from 2,000 reads.

## S10 — Onboarding and ownership

The user gesture required for permission grants kept that request on the page. Credential refresh, disconnect and server configuration
needed a shared lock, so the background became their single owner. A temporary grant could expire between a Save click and message delivery.
The grace period and runtime startup sweep addressed both concurrent saves and interrupted releases.

A held initial job separated durable submission from permission to run. The completion token let a later wake recover a crash on either
side of the storage write. Keeping the replaced record made rollback possible even when restoration itself failed.
The consent epoch separated old deliveries from later opt-ins. The first review checklist grew from races in these flows.
Later review added display binding, supersession, symmetric identity and ownership of settings fields.
A per-tool delta replaced whole-set saves that lost changes from another settings tab.

## S11 — Semantic search and index maintenance

Search introduced a page client for a background service. A view could still show an endpoint another tab had replaced.
Binding the displayed destination to each query closed that gap. The query used the user's explicit action and contained no message text.
Coverage kept the deciding job's own denominator. Using every vector as the numerator could yield 120 of 100 or disguise partial work.
Future-only indexing required a separate count because it had no known eligible total.

Message-only vector IDs lost one model's vectors when a second model indexed the same mail.
The pre-release version 3 upgrade reset progress while retaining approved scopes.
Conditional writes protected concurrent refreshes. The HTML conversion change caused one extra embedding for affected content hashes.

Early scans removed older spaces when aggregate counts suggested completion. Equal counts allowed different sets, so removal became explicit.
The removal token later included discovered dimensions. An attempted repair of zero-copy references could substitute an identical survivor.
Fresh observation on rebuild became the recovery path. These decisions added transactional writes, generation checks, evidence binding and deletion rules to the checklist.

A clear could start and finish during pagination, ranking or a permission read. A generation detected that interval.
Synchronous cancellation also stopped pending sends, and settling reconciliation workers prevented stray header reads.

## S18 and S20–S24 — Shared background services

The runner began sharing wake scheduling and concurrency across independently authorized job kinds.
Clear cancellation expanded to prompts, agents and MCP, with separate handling for index-only clearing.
Background model dispatch bound each unattended send to current approval. One dispatcher replaced independent new-mail pagination.
Search supplied the first reusable background request host. Selection, batches, scanning and maintenance moved behind the indexing facade.
The split retained resource-specific transactional checks. New checkpoints carry skipped identities and explicit scopes deduplicate before limiting.
