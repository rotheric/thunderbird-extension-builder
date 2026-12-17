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

## S13 — Inbox briefing

The briefing is user-started only, so every model call runs on the interactive path of a trusted page request and no consent reader was added.
One module request is bounded by the 30-second host deadline, so the page drives the map-reduce in steps: plan, summarize in chunks of four, synthesize.
Summaries never travel through the page: the synthesis re-reads each message and takes its summary from the shared `SummaryCache` by content key.
The plan stays in the background, keyed by an id the page echoes (15-minute lifetime). Its messages, total and time decide what is sent and counted.
A planned message that left its account, folder or the inboxes by the time it is read counts as failed and is not sent, as `WorkflowModels.run` refuses a moved delivery.
A summary is stored only while the configured model is still the one the page showed, so one model's answer is never filed under another's key.
The watermark advances only when the page accepts a synthesized "since last briefing" it drew (`accept`), monotonically; a result the page cancelled or discarded never moves it. A window or unread briefing leaves it in place.
The plan applies its window against its own `asOf` (the search is asked for a day more), counts copies it cannot tell apart (one folder, one identity) as failed, and is bound to an id in the owned records, so Clear all ends every plan made before it.
A synthesis over an input the client cut to the model's context is marked `truncated`: never full coverage, never accepted, so the watermark stays. A `SummaryCache` entry keeps whether its message was cut before it was summarized (an entry without the flag is not served), and a synthesis that uses such a summary is `truncated` as well; only a plan's latest synthesis decides whether it can be accepted. A summarize chunk is the executor's concurrency (`SUMMARIZE_CHUNK = DEFAULT_CONCURRENCY`, asked for explicitly), so no summary waits for a slot past the request deadline.
The classifier's tag ledger stores a ref with its copies counted, so Clear all finds a tagged message the user moved; the tag write keeps the delivery's ref and folder restriction.
Two S26 carry-overs closed here. The restricted tag write's final `live()` now reads the grant's liveness, and the consent matrix gained the tag write as a fifth reader.
The classifier's Enable answers from the grant outcome and waits only briefly for the new-mail listener refresh.
The interactive path refused a request when another model was configured when it started; S27 closed the residual that a model saved during the request was not compared again before its send.
A step that the page abandons (Cancel, unmount) still runs to its end in the background, within its deadline.

## S14 — UI integrations

The Space, the toolbar popup and the context menu put module views in a page composition, where model, agent, record and projection writes are refused (E3').
Rather than widening `pageModuleServices`, the filter and chat moved their model, mail and projection work into module requests.
That needed three request features: cancellation from the page signal, per-type deadlines up to five minutes under the keep-alive, and interim progress for streamed chat deltas.
A confirm-class action inside a request used to meet the background's decline-all confirmation. The interactive scope of a request now asks the page that sent it (`relayConfirmation`); only that page answers, with its own dialog, which closes when the request settles.
The selection adapter resolves the window's active mail tab, or the most recently used one when a Space or content tab is active, and reports which tab it used, so a view can name it.
The inline panel is a classic message display script registered once `scripting` and `messagesRead` are granted. It renders cached results as text in a closed shadow root. Its question names nothing: the background answers for the message the sender tab displays, from caches only.

## S27 — Platform hardening follow-ups

S27 closed the required follow-ups the D4 rulings deferred from S12 to S15 (AC-HARD-1 to AC-HARD-7). Every fix lives in the host, so no module has to enforce the rule itself.

- Interactive sends carry `expectedSignature`. The composition builds an uncached client whose guarded fetch re-reads the configuration before every attempt, and a mismatch is the model error kind `destination_changed`. It is a `ModelError` and not `DestinationChangedError`, because only a `ModelError` thrown inside fetch keeps its type through pi-ai's transport. The chat page sends the signature it drew; its first send waits for the first draw.
- Background module mail is host-scoped (`scopedModuleMail`, `WorkflowGrants.mailScope`). The scope reports its own liveness, so one grant's `status()` finishing while another's read waits cannot hand data over. The inline panel gets a host-bound `read` of the displayed message. Rejected: detecting the caller (JavaScript has no ambient context) and a scope that unlocks while any request of the module is live (it would leak to concurrent background code).
- Workflow MCP calls go through the policy as `confirm`, answered by the host approver from the workflow's grant (`mcpServers`, fingerprint bound at activation), not by a person. The MCP call paths moved from `guarded-actions.ts` to `guarded-mcp.ts` to stay within the file budget. Limitation: such a grant still names a model destination and a tag.
- MCP egress is checked per request origin. The authorization-server origins in use are derived from the stored OAuth discovery state rather than a new record, so Disconnect, Remove and Clear all stay consistent without extra writes. A refused refresh is reported as the permission refusal, not as the SDK's fallback `authorization_required`.
- Orphan lifecycle: an unsettled capped batch is an orphan even after a cancel; `dispose()` waits for orphans; Clear all bounds its job wait (`CLEAR_JOB_WAIT_MS`, 30 s) and then deletes nothing, even forced. Until an orphan settles, every Clear all reports `cleanup_incomplete` (fail-safe).
- Retention: module job history is pruned per kind (`MODULE_DONE_KEPT` 25, one day). Classifier ledger entries carry `at` and are dropped at the daily maintenance only when older than a day and a fresh look shows exactly one message without the tag (at most 200 entries per pass; each pass goes on after the last ledger key the previous one finished with, kept in the maintenance records, and wraps around). Any doubt keeps the entry. Module record writes go through the clear latch (`latchedRecords`), and lifecycle hook signals fire on Clear all.
- Already closed before S27 and verified: the revision-bound Remove model, Remove server and Disconnect, and the per-tool MCP deltas (S11), and the filter projection bound to its own result (S7).

