# Architecture notes

The binding architecture (paradigm, module map, seams, residual risks) is `specs/epic-thunderbird-agent-skeleton/architecture.md`. This
file holds the parts a user or reviewer of the shipped code needs next to the code.

## Search limits

Search is exact: the query is embedded in the active space, scored by cosine against every vector of that space, and the best `limit`
(at most 100, ties by id) are returned. There is no approximate index, so results are never "close enough"; the price is that a
query reads the whole space.

**What a query costs.** One pass over the space's vectors (a cursor on the `vectors.bySpace` index), one dot product of `dimension`
multiplications per vector (norms are stored, not recomputed), and a top-k heap. Cost is linear in `vectors x dimension`, plus the
cost of reading the vectors out of IndexedDB. Memory is bounded by `limit`, not by the index size: vectors are streamed through
the cursor, never held all at once.

**Measured** with `npm run bench:vectors` (`scripts/bench/vectors.bench.ts`; not part of `npm test`). Synthetic vectors, uniform in
[-1, 1], top-10, one query. Environment: Node v22.24.0, linux 6.8.0-155-generic arm64, 1 CPU core, 7.7 GiB RAM, fake-indexeddb
(in memory), 2026-12-14. Latency in milliseconds; the kernel rows are the median of 9 runs after 2 warm-ups, the store rows the
median of 3 after 1 warm-up.

Scoring kernel alone (in-memory Float32Arrays, no store): the floor.

| vectors | dimension | vector data | median | max |
|---:|---:|---:|---:|---:|
| 10,000 | 384 | 14.6 MiB | 2.7 | 4.7 |
| 10,000 | 768 | 29.3 MiB | 5.6 | 5.7 |
| 10,000 | 1536 | 58.6 MiB | 11.0 | 11.4 |
| 50,000 | 768 | 146.5 MiB | 27.9 | 29.8 |
| 100,000 | 768 | 293.0 MiB | 55.9 | 57.6 |

The shipped `VectorStore` over fake-indexeddb, dimension 768:

| vectors | vector data | store all (s) | median | max |
|---:|---:|---:|---:|---:|
| 1,000 | 2.9 MiB | 0.1 | 166 | 181 |
| 2,000 | 5.9 MiB | 0.1 | 626 | 630 |
| 4,000 | 11.7 MiB | 0.1 | 2,601 | 2,619 |
| 10,000 | 29.3 MiB | 0.3 | 17,369 | 17,773 |

How to read these:

- **The scoring is not the limit.** 10,000 vectors of dimension 768 score in about 6 ms; 100,000 in about 56 ms (linear in both
  counts). A million-message mailbox would need roughly 0.5 s of scoring and 3 GiB of vectors, which is where exact search stops
  being reasonable on this platform (see the next point).
- **Storage is the limit.** Vectors are 4 bytes per dimension: 10,000 messages at 768 dimensions is 29 MiB, at 1536 dimensions 59 MiB,
  plus metadata. Every query reads all of them out of IndexedDB. The MVP's practical target is therefore a mailbox slice of some tens
  of thousands of messages (an index job has a scope and a limit, at most 100,000 messages).
- **The store rows are not a prediction for Thunderbird.** fake-indexeddb's index cursor is slower than linear: reading the same
  10,000 records through a bare `index.openCursor` (no extension code) takes about 17.6 s there, against 42 ms for a primary-store
  cursor, so the store rows measure that implementation's cursor, and our code adds nothing visible on top. Thunderbird's IndexedDB
  persists to disk and has its own cost per record, which this benchmark does not measure. **Not measured:** search
  latency, write throughput and the effect of `durability: "strict"` in a real Thunderbird. Until that is measured (it needs the
  real-host harness), do not quote the store rows as an expected latency; treat the kernel rows as the lower bound.
- **If real-host latency proves too high,** the first step is a primary-store cursor with a `spaceKey` filter, or keeping a decoded
  in-memory copy of the active space in the event page for the page's lifetime (the page is suspended after about 30 s idle, so the
  copy would be rebuilt on the next search); both are local to `src/adapters/indexeddb/vector-store.ts` behind the `VectorStore`
  port. An approximate index is not planned.

**Other limits**

- One space per search. Vectors of a different provider, model, dimension or `revision` are never compared; after the user changes the
  embedding model, search answers `reindex_required` until the new space has been indexed.
- A message is cut to the provider's input limit before embedding (`maxInputChars`, never mid surrogate pair) and its vector is marked
  `truncated`, so very long mail is represented by its beginning only.
- Filters other than `accountIds`, `folderPaths` and `refs` are not stored with a vector, so `unreadOnly` and `lastDays` are refused
  by a vector search instead of being answered wrongly; apply them to the hits.
- An index job takes the same three scope fields and no others: `unreadOnly`, `lastDays` and unknown fields are rejected (at the message
  boundary and in `IndexingService.start`), so the job id, which hashes space, scope and limit, covers everything the job honours.
  Resuming an unlimited job also indexes mail that arrived behind its checkpoint (one keys-only read of the space's ids per run, `VectorStore.idsInSpace`, then a membership test in memory).
- The index holds a copy of the mailbox's meaning, not its text: vectors, their content hashes, and the message ref. Clearing local
  data (S10) deletes jobs and vectors together.

## Job lifecycle invariants

The runner (`src/application/job-runner.ts`) and the index handler (`src/application/indexing-service.ts`) hold four invariants; the
block at the top of `job-runner.ts` is their authoritative text, and `tests/application/lifecycle-invariants.test.ts` pins them.

- **(a) Egress requires persisted progress.** Every run starts with a write (it counts the run in `JobRecord.runAttempts`), a job that
  is already `running` included; if the write fails the run ends before `runBatch`, so a wake with an unwritable store reads no mail and
  sends nothing. A checkpoint resets the counter; after `MAX_RUNS_WITHOUT_PROGRESS` (5) runs in a row without one the job fails
  persistently with `no_progress`, across event-page instances. The in-memory quarantine (a run that could not record its failure)
  is forgotten on an explicit restart (`submit`, `resume`, `rebuild`), when the store takes a write for the job again, and by `clearAll`.
- **(b) Every effect is gated immediately before it.** The embedding request, each vector write, delete and re-key, and the persisted
  selection go through one helper that awaits the mail permission and then checks, synchronously and in the same step as the call,
  the abort signal, liveness and the operation generation.
- **(b') Starting is one predicate, re-evaluated after every await.** A job starts only where `#mayStart` holds (alive, the clearing latch
  not held, the runner's clear generation unchanged since the work was planned): after the enumeration in `#kick` (before each start), at
  the top of `#run`, inside the compare-and-set of the start write, and, synchronously, right before each `runBatch`. `submit`,
  `resume` and `rebuild` re-check the latch after waiting for the start-up sweep and inside their write. A clear that takes the latch
  while any of these awaits is pending finds no job that starts, reads or embeds afterwards. `settleHold` cancels by compare-and-set on
  the hold it decided about, so a submit that took the job over meanwhile keeps it.
- **(c) `IndexingService.cancelAll()` invalidates all in-flight work.** It moves the generation, aborts direct `indexMessages` calls and
  scans, cancels the registered jobs and waits for all of them. Nothing is deleted by it: the stores are emptied afterwards by
  `deleteStores()` for "Clear all local data" in the AC-SEC-5 order. "Clear index" holds the index latch while it
  cancels and deletes index jobs and clears vectors, selections and the scan cursor. Other job kinds retain their records.
- **Shared scheduling.** A registered job kind selects the workflow that supplies its revocable actions on every run,
  including recovery. All kinds compete for the same runner slots and wake alarm. The settings job messages list,
  read and control index jobs only. The kind and expected status are checked inside the control write.
- **(d) Per-wake work is bounded and resumable.** What a resume needs is in the store. The backfill of an unlimited job is derived
  from the vectors (no position to persist: an interrupted backfill's successor finds only what is still missing). The stale-selection
  sweep runs only at `runtime.onStartup` (`resumeAll({ startup: true })`), lists keys only, and removes an entry with a
  compare-and-delete on the epoch, so a rebuild's new selection is never removed; `submit`, `resume` and `rebuild` wait for it.

Measured with `npm run bench:vectors` (third test; Node v22.24.0, linux arm64, 1 core, fake-indexeddb in memory, median of 3 after 1
warm-up): the backfill lookup over 100,000 already-indexed items is one read-only transaction and takes 124 ms (read the ids, test
every candidate), against 1,928 ms and 100,000 transactions for the per-item `get` it replaced (extrapolated from 2,000 gets at
0.019 ms). fake-indexeddb is in memory, so this is the code path's cost, not Thunderbird's.

## Pages, the background and who owns what (S10)

The event page (`src/background/index.ts`) and the extension pages (onboarding, settings; the Space in S14) each build their own
composition: `compose({role: "background"})` (the default) registers every listener (alarms, runtime messages, the new-mail
event, `permissions.onRemoved/onAdded`, `runtime.onInstalled`) and is the only place jobs run; `compose({role: "page"})` registers
none and never runs a job.

- **Pages do what needs the click.** `permissions.request` is honoured only inside the user's gesture, so each button handler reads
  its form and calls `EndpointSetup` with nothing awaited before it; the call's first statement is the request for the endpoint's
  origin (`scheme://host/*`; match patterns carry no port). Each click makes one request.
- **The background does what must have one owner.** Starting and controlling index jobs, clearing the index, "Clear all local
  data" (it has to abort the in-flight work and the MCP sessions that live there) and the MCP resync after a page changed a server
  are `tbas.jobs.*` / `tbas.setup.*` runtime messages, honoured only from this extension's own pages.
- **State.** `tbas.onboarding` (opened, completed) and `tbas.indexing.future` (opt-in, chosen folders, and the reason it was switched
  off) live in `storage.local` through `OnboardingStore`, serialised writes. The install tab's claim is persisted before the tab
  opens, so a second install event opens nothing.
- **New mail.** `NewMailIndexer` takes each `messages.onNewMailReceived` event through the gates (completed, opt-in, chosen folder) and
  makes EVERY delivery, however small, an index job over exactly its in-scope messages (`IndexingService.submitRefs`) under a fresh
  `index-job` workflow scope that is revoked when the event ends; that authority is minted for this and nothing else. The job is stored
  before anything is read or sent for it (its space comes from the configuration, never from a probe): the event page is stopped after
  about 30 s idle and a `fetch` does not keep it alive, so work held only in memory across a network wait is lost with the page, while a
  job is resumed by the wake alarm and checkpoints per batch. The runner embeds in batches and a failure leaves the job resumable. A
  delivery with several pages is read to its last page with `messages.continueList` before the event is raised. The gates judge a consent
  epoch; a switch-off they decide on (`embedding_changed`, a missing endpoint permission) is applied to THAT epoch only
  (`OnboardingStore.disableFuture(reason, at, observedEpoch)` compares inside its serialized write), so an event that judged an older consent
  never disables a newer one; `PermissionWatcher` does the same with the epoch it read before it judged the removal.
- **Permission loss.** `PermissionWatcher` turns the removal of the mail permissions or of the embedding origin into
  `JobRunner.failRunning({kind: "permission_denied"})` plus a switched-off, labelled future indexing, and closes the sessions of an
  MCP server whose origin was removed (E1). The permission check in front of every request and every effect remains the backstop for
  an event that was missed while the page was suspended.
- **Clear all local data** (`LocalDataCleaner`): latch, cancel jobs (in-flight work aborted), projection cleanup, delete the ledger, delete the job
  and vector stores and the record stores, MCP data and every `tbas.*` storage key, give up the host permissions. See E4 below and
  `docs/privacy-and-safety.md`.
- **The wizard holds the user on a step while its action is pending (S11 round 5).** While a model Save or Test connection, or the mail step's "Allow reading
  mail", is pending, Back, Continue and Skip are disabled and refuse a click (`StepKit` in `src/ui/onboarding-view.ts`); they come back when the action
  settles, so its outcome (a failed save's error included) is shown on the step it was started on. The review step's confirmation already held Back. The
  welcome text says what waits for the confirmation (anything from the messages) and what does not (Save stores an endpoint, Test connection sends a test
  request, Allow reading mail grants the permission and lists folder names) (viii). Pinned by `tests/ui/onboarding-pending.test.ts`.
- **Endpoint operations.** Every save, test, discovery, sign-in, disconnect and removal of a model or an MCP server is one
  `tbas.setup.endpoint` message that the background runs (`EndpointOps`, E3'). The page keeps only the permission request.

## Semantic search and the index scan (S11)

Three invariants. `src/application/search-access.ts` and `src/application/index-scan.ts` open with the same text; each names its tests.

- **S1. The search-service seam: a module searches through `ModuleContext.search` (`SearchAccess`) and nothing else.** A module never holds
  the vector store, an embedding provider or the job store. `SearchAccess` has three calls: `search({query, limit}, {signal})`, `coverage()`
  and `openSetup()`. In the background composition it is the `SearchHost` over the real services. A page composition gets the remote
  (`createRemoteSearch`): every call is a trusted `tbas.search.*` message and the background answers it. `pageModuleServices` REQUIRES
  that remote as an argument, so a page module cannot be handed the host by mistake: a page composition has no stores and no egress (E3').
  The results carry no vector, no body and no score the view could not show.
- **S2. The background search host re-establishes authority per request, sends the query only to the destination of the space it
  searches, and shows a hit only after reconciling it.** Each `tbas.search.query` is checked in this order, after every await that
  could change the answer:
  - the sender is one of the extension's own pages; any other sender gets `forbidden`;
  - no clear has run since the request began (`clearing`): the host OBSERVES the latch from the request's start (`observeClear`, class (xxii)), so
    the check after the vector search and the one as the answer is assembled also catch a clear that started and finished in between, when the latch
    is free again (`coverage()` observes it from its start and checks after its reads too);
  - the query is validated at the message boundary: non-empty text of at most `SEARCH_MAX_QUERY_CHARS`, and an integer `limit` from 1 to
    `SEARCH_MAX_LIMIT`;
  - a fresh interactive scope is minted for the request and revoked when the request ends. Its policy must allow `search_semantic`;
  - the mail permission is checked, because reconciling reads headers, and asked again after the embedding (a network round trip) before
    the first header is read;
  - the embedding configuration is read and turned into a space without any request (`plannedSpace`), and its key (`searchSpaceKey`) must be
    the `space` the page sent, else the answer is `changed` and nothing is sent.

  **A search is bound to ONE embedding space from request to answer.** The page sends the space or destination key it displayed. The host
  refuses a mismatch with `changed` before any send. The service returns the space it actually embedded in. The answer's destination and
  coverage are derived from that returned space, never from a later re-read. If the current configuration no longer matches the searched
  space when the answer is assembled, the answer is `changed`.
  - The key is `searchSpaceKey` (the planned space's identity: provider and endpoint, model, revision, and the dimensions only when the
    configuration states them). `coverage()` and every answer carry it; the view keeps the key of the destination and coverage it shows and
    sends it with each query. A view that shows none (the first answer has not come yet, or nothing is configured) sends nothing: it says so
    and fetches the current destination (xvii). The host still refuses any key that is not the planned space's, `""` included.
  - `SearchService.search({space})` embeds in exactly that planned space. It asks the provider factory with the space's destination
    (`expectedDestination`, as the indexing path does), so a configuration saved in between is refused before a client exists, and not even
    the dimension probe goes to the new endpoint. Its `ok` answer carries the provider's space.
  - On `changed` the view drops the destination and coverage it showed and fetches the current ones (`coverage()`, under the query's
    generation), so the next query is bound to what the user now sees. Pinned by `tests/application/search-access.test.ts` ("a search is
    bound to ONE space") and `tests/reference/semantic-search/binding.test.ts` (an endpoint saved in another tab while the view is open).

  **No request when nothing could be found.** When the active space's dimensions are unknown, or the space holds no vector, the answer
  is "no index" and nothing is sent, not even the dimension probe. Otherwise the provider is built from the same configuration. If its
  space is not the planned one (the settings changed in between), the answer is `changed`, and the query is not sent.

  **Where the query goes.** The space id names the endpoint (provider kind, origin, path, keyed query digest) and the model, so equal
  spaces mean an equal destination. The query is therefore sent only to the endpoint whose vectors it is compared with, and E1's
  permitted transport checks that origin's host permission per request.

  **Bounded and cancellable (vi).** The whole request (the permission read, the configuration reads, the embedding, the reconcile of the
  hits and the coverage) runs under one signal that fires on:
  - the page's cancel (`tbas.search.cancel` with the query's id, sent when the view starts a newer query or unmounts);
  - `SEARCH_TIMEOUT_MS` (30 s).

  Every await ends with that signal even when the work ignores it (`untilAborted`; the reconcile starts no further hit once it fired), so a
  header lookup that never answers ends in `timeout` and the `SearchRequests` entry of the query is released with the answer. A clear (index or
  all) ABORTS the request too, synchronously when it takes the latch (the structural rule below; up to round 6 a clear only made the answer
  `clearing`, so the query could still be sent after the clear had begun). A clear that began while the query was in flight makes the answer
  `clearing` (the observation is checked again before every egress, after the vector search and after the reconcile), even when that clear has
  already finished, so no hit read from a store that was emptied is shown.

  **Structural rule: a search lives inside the clear lifecycle (S11 round 7).**
  - Every in-flight search is registered with the clear lifecycle: `SearchHost.search` registers its controller with `ClearGate.onHold`
    (`ClearLatch.onHold`) before its first await and unregisters when it ends. A clear (`IndexingService.clear`, "Clear index", holds
    `"index"`; `LocalDataCleaner`, "Clear all local data", holds `"all"`) aborts every registered controller synchronously inside `hold()`,
    before the clear's own first await. The abort reason is a `ClearInProgressError`, and the answer is `clearing`.
  - Every egress inside a search checks the search signal AND the clear observation (`observeClear`, xxii) immediately before sending:
    `SearchService.search` calls the host's `guard` (and `signal.throwIfAborted()`) right before the provider is built (a build may probe the
    endpoint's dimensions) and right before `embed()`. The E1 gate has no per-request clear hook, so its per-request check is the signal: the
    permitted transport (`hostPermitted`) asks `init.signal` again after its permission read, so a request whose work was stopped while the
    permission was read never reaches the base `fetch` (this holds for every client over the permitted transport, not only search).
  - Every asynchronous unit a search starts observes the same signal and has settled before the search releases its scope and its timer: the
    service's search (each of its awaits ends with the signal, and `VectorStore.search` takes the signal: the IndexedDB cursor stops at the next
    record and its read transaction is aborted, the wait for the database ends with the signal; the in-memory double checks it per record; both
    reject with an `AbortError` whose `cause` is the signal's reason), and the reconcile workers (`mapBounded`, below). The host's `finally`
    aborts the request's controller, awaits `Promise.allSettled` over these units, and only then unregisters, clears the timer and revokes the
    scope. Single extension reads that ignore the signal (the permission and configuration reads, the coverage counts) are raced with
    `untilAborted` and left behind; they send nothing and write nothing.
  - Why both the abort and the guard: the abort covers the awaits a clear can start during (the vector count, the provider build, the
    transport's permission read); the guard covers a gate that cannot abort (a `ClearGate` without `onHold`) and a clear that started AND
    finished between two awaits. Pinned by `tests/application/search-clear-egress.test.ts` (Clear index and Clear all, each while the service
    awaits the vector count, while the provider is built and while the transport reads the permission: `clearing`, no build where it had not
    begun, `embed()` never called where it had not begun, no fetch) and `tests/adapters/indexeddb/vector-search-abort.test.ts` (records scored
    after an abort mid-ranking: none; the AbortError; a database open that never answers) with the contract's case in
    `tests/contracts/vector-store.contract.ts`.

  **Reconcile each hit.** Every hit is reconciled before it is shown, with at most 4 in flight: `MailIdentityResolver.resolve` on the
  stored ref, then the header of the resolved message. The first failure stops the reconcile (S11 round 7): `mapBounded` aborts a
  per-reconcile child controller (its signal is the one each hit's lookups get, combined with the request's), no worker dequeues another hit,
  and the call waits for every worker to settle (`Promise.allSettled`) before it rethrows; the host awaits it rather than racing it, so no
  mailbox read is started after the failure or still pending when `search()` answers (`failed`), and the scope outlives every worker. A `resolved` hit carries the ref the resolver returned, with the `copies` the
  2026-12-14 and 2026-12-15 amendments rely on. A `missing` or `ambiguous` hit is listed with its reason and carries NO ref, so the view
  has nothing to open (AC-SRCH-3).
- **A coverage read that fails is said (S11 round 7; ix, viii).** When the view's `coverage()` answers `failed` or rejects (the background did
  not answer), the view shows "The index can't be read right now." with a Retry button that reads the coverage again; the destination stays
  unknown (none shown, no space bound), the setup offer stays hidden and Search (the button and the Enter key) stays disabled until a coverage
  read succeeds (`ok` or `not_configured`). A Retry answered `clearing` keeps the Retry on offer. Pinned by
  `tests/reference/semantic-search/view.test.ts` ("a coverage read that fails is said, with a Retry").
- **S3. A view draws the newest answer only, and opening re-checks identity.** Each query of the search view takes a new generation and
  aborts the previous one; an answer whose generation is not the newest is dropped (iii, iv), and a result list that was replaced takes its
  open outcome with it. Opening a result is `GuardedMail.open` with the interactive actions of the mount (policy `mail_open`, reconciled
  again right before `messageDisplay.open`): a message that went `missing` or `ambiguous` since the search shows the reason and opens nothing.
- **Coverage text is true (viii).** `indexCoverage` decides it from the active space's vector count and the index jobs of existing mail
  (not new mail) whose space is the active one. The job that decides is the newest queued or running one, else the newest. "x of y eligible
  messages indexed" uses that job's own counts: x is `embedded + reused`, y is `total`, the messages the job covers, and x is reconciled with
  what remains: it is at most the active space's vector count now (a job's count says what it wrote; a scan may have dropped deleted mail since,
  the id migration cleared the store), so `complete` is never claimed for vectors that are missing. The view shows it for
  `running`, `cancelled` and `partial` (a paused or failed job, or a done job with fewer indexed than covered). `empty` (nothing indexed, no
  other space) and `reindex_required` (vectors or jobs of another space only) show no results and offer setup, which opens the wizard. A
  running job with no vector yet shows its progress and no setup offer. The states, and what the view shows for each:

  | state | when | notice | results | setup offer |
  |---|---|---|---|---|
  | `empty` | no vector, no job, no other space | none ("Nothing has been indexed yet") | none | Set up indexing |
  | `reindex_required` | no vector in this space; vectors or jobs of another | none (the reason) | none | Set up indexing |
  | `running` | the deciding job is queued or running | "Indexing is in progress: x of y eligible messages indexed" | shown | none |
  | `cancelled` | the deciding job was cancelled | "Indexing was cancelled: x of y ..." | shown | none |
  | `partial` | paused or failed, or done with x < y | "x of y eligible messages indexed" | shown | none |
  | `complete` | done with x = y | none | shown | none |
  | `new_mail_only` | vectors, but no non-future index job in this space | "x messages indexed (new mail only)" | shown | Index existing mail |

  `new_mail_only` is the 2026-12-15 AC-SRCH-2 amendment (setup with future indexing only); x is the active space's vector count, the only
  count known. **Decision: x of "x of y" stays the deciding job's own count, and the index total is named beside it.** x and y are one
  population (the messages that job covers), so x never exceeds y and the fraction means what it says. When the active space holds more
  vectors than that job indexed (new mail since, an earlier job's vectors), the notice adds "(N messages in the index in all)" (`inIndex`), so
  it never understates the index either. Basing x on the vector count instead was rejected: it would print fractions above one ("120 of 100")
  or, clamped, call a partial index complete. Pinned by the `indexCoverage` table in `tests/application/search-access.test.ts` and the
  per-state notice table in `tests/reference/semantic-search/view.test.ts`.
- **The search query's disclosure (decision).** The query is text the user typed, sent on their own action, to the embedding endpoint they
  configured and granted a host permission for: the same destination that the onboarding review names for mail content (AC-ONB-5,
  "whether email content goes to a non-local embedding host"). No AC asks for a consent of its own, so the view needs none. Under (xvii) the
  view states the destination every time (`Your query is sent to <provider, model, origin and path>`, `summarizeDestination` of the
  searched space), before and with every answer. A query sends no mail text. The answers return headers (subject, sender, date) only to the
  extension's own page.
- **S4. The index scan is scheduled and bounded per wake (AC-EMB-5; invariant (d)).** `IndexScanSchedule` runs `IndexingService.scanChunk`:
  - on every background start (`wake()`, when the previous run is older than a period) and every `SCAN_PERIOD_MINUTES` (30) through the
    `AlarmScheduler` id `index-scan`;
  - never when the clearing latch is held, the mail permission is missing, or the store holds no vector; one run at a time;
  - each run under a fresh `index-job` workflow scope (`mail_read` is on its allow-list), revoked when the run ends.

  **Bounded.** A run handles at most `SCAN_CHUNK` (200) vectors in pages of 25, and stops early at a 20 s budget. The budget is a deadline SIGNAL
  (a timer at the budget, combined with the scan's own signal) that every mailbox and extension await of the run ends with (the page read, the
  permission reads, the resolver and its header lookups, the gate's permission read), so a lookup that never settles cannot hold the run, or the
  `keepAliveWhile` around it, past its budget. When the deadline ends a run, the cursor is written through the last record the run completed and the
  next run starts with the record that was cut; a record cut while it was the run's FIRST is completed as `unresolved` instead (its vector kept), so a
  lookup that always hangs cannot stall the scan. A deadline is not a failure: the run reports what it did. It reads headers, never
  text. Its only persisted state is a cursor in the records collection `index-scan`: the last vector id, a key with no mail data, written
  through the scan's egress gate (permission, liveness, generation) after each page. When the end is reached the cursor goes back to the
  start. An interrupted run is repeated from the last cursor. A re-key is one conditional `VectorStore.replaceIf` change, so a repeat is safe (see "Vector-store writes are conditional" below). `deleteStores`
  (Clear index, Clear all) deletes the cursor with the vectors.

  **A record that cannot be resolved does not stall the scan.** A `resolver.resolve` that rejects for one record (not a cancellation, the
  latch, a revocation or a withdrawn mail permission, which end the run as before) leaves that record's vector as it is, counts it
  `unresolved` in the report, and the run goes on; the cursor moves past it, so a record that always fails never keeps the scan from the
  records after it. An error is never taken for "missing". `scan` (the unbounded form) does the same. Pinned by
  `tests/application/index-scan.test.ts` and `tests/application/indexing-gates.test.ts`.

  **Stale vectors in the meantime.** Between scans a moved or deleted message keeps its vector, and the reconcile of S2 is what keeps a
  stale vector from being shown as a message.

  **Retention of other spaces (rule, S11 round 5; class xxiv).** The vectors of a space other than the active one (a model the user left) are deleted ONLY by
  an explicit user action: "Remove old index" (settings), "Clear index" or "Clear all local data". Nothing deletes them by itself. Rounds 2 to 4 had the
  scan prune them once the active space's index looked `complete`; that completeness was inferred from aggregate counts (the active space's vector count
  against the deciding job's counts), which cannot establish that the active index really covers what the old one did (a count can match while the sets
  differ), so a count that only LOOKED complete deleted the index the user would switch back to. The automatic path, its rule (`#retainedSpace`, the scan's
  `keep`, `ScanChunkReport.pruned`), the job records it read (`IndexingServiceOptions.jobRecords`), the `pruning` field of `tbas.jobs.index-stats` and the
  settings text "removed automatically" are gone. The settings' indexing section shows "(N vectors of a previous model, kept until you remove them)"
  (`tbas.jobs.index-stats`, counts only) with a "Remove old index" action (`tbas.jobs.remove-old-index`, trusted pages only, refused while a clear holds
  the latch, aborted by one, every delete conditional on the record as read), which deletes them at once on the user's click. The coverage clamp of
  `indexCoverage` (x at most the active space's vector count) stays: it only lowers what the notice claims. Pinned by
  `tests/application/vector-retention.test.ts` ("an aggregate that looks complete never deletes another space's vectors").
  **What is "old".** A vector is of the active space when `fitsJobSpace(space, planned)` holds: the provider, model and revision of the configuration,
  and its dimensions when they are known. With the dimensions unknown (a configured model whose discovered dimension is not cached) every vector of that
  provider, model and revision is the active index, whatever its length: the count (`otherSpaceVectors`) and "Remove old index" apply the same rule.
  `tbas.jobs.index-stats` answers, in ONE reply, the count and `active` (`activeSpaceKey`: provider, model, revision and the EFFECTIVE dimensions, the
  ones the planned space uses now, stated or discovered and cached, `null` while unknown). **"Remove old index" is bound to `active`** (class xxiii): the
  effective dimensions decide what is kept, so another model, or a dimension cache that learned or changed the length since the page counted, answers
  `stale` and removes nothing ("The embedding model or its dimensions changed after this page showed the old index, so nothing was removed."); with the
  dimensions unknown at both reads the "same provider, model and revision is active" rule holds. Like the binding, the removal re-reads the active space
  before each page and stops, with what it removed so far, when that changed meanwhile. Pinned by `tests/application/old-index-active-space.test.ts`
  (including: the page counts, the dimension cache is refreshed to another length, the click is `stale` and the active vectors are untouched).

  **A `copies: 0` ref is not repaired by the scan (S11 round 6; round 5's repair removed).** A ref issued with `copies: 0` (its copy probe did not see the
  message; S5 "copy evidence") is never resolved, and the scan leaves its vector as it is (`ambiguous`), on every run. Round 5 re-issued such a ref when one
  header lookup by Message-ID saw exactly one identical message. That cannot tell "its numeric id changed between the listing and the probe" from "this copy
  was deleted and an identical copy survives": in another folder the ref then resolved to the survivor, which AC-MAIL-2 row 7 forbids (a MUST), and in the
  same folder it is the twin case. Removed with `MailIdentityResolver.reobserve`, `SCAN_REOBSERVE_LIMIT` and `ScanReport.repaired` (class xxiv: identity is
  never re-established from inferred evidence). A sticky `copies: 0` after a numeric-id change is an accepted fail-closed limitation: the message shows as
  ambiguous, and Rebuild re-issues the ref (its listing and probe observe the message in one session; the batch refreshes the stored ref of a reused
  vector). spec.md "Implementation note (S11 r6)", docs/compatibility.md "Mail adapters". Pinned by `tests/application/scan-copies-zero.test.ts` (copies in
  F and G, F's deleted before its probe: no scan run resolves the ref to G, with a property over scan runs, restarts, moves and copies; and the rebuild).
- **Vector-store writes are conditional (the re-key invariant's generalisation; class (xxi)).** Every vector write that depends on a prior read
  is conditional inside its own read-write transaction:
  - `replace` / re-key verifies, in the same transaction, that the source record is still what was read and that the destination is still
    absent (or equal to what was read);
  - index writes from a job use the same check, so they never clobber a newer record;
  - search returns scores and metadata from the same records it ranked.

  The port has one write for this, `VectorStore.replaceIf(changes)`: each change lists the ids it read with the version it read (`vectorVersion`:
  space, content hash and the whole metadata, whose `indexedAt` is the record's `updatedAt`; `null` for "absent"), and its removes and puts. One
  read-write transaction checks every expectation and applies the change, or applies nothing and answers `conflict`. The unconditional
  `replace` is gone; `upsert` and `delete` remain as blind writes for tests and housekeeping, and the application writes vectors only with
  `replaceIf`. The rules per writer (`src/application/indexing-service.ts`):
  - **Re-key** (`#rekey`, scan and batch refresh): expects the source as read and the destination as read. On a conflict it decides once more from
    fresh reads: a source that changed is left to its newer writer; a destination that appeared keeps its record and only the source is dropped.
  - **Job batch**: an id is OBSERVED once, when the batch first learns it (the given ref's id before the message is read, the id of the place the
    message was found at right after the read or the resolution that found it there). Each message's write expects its id and its stale ids to hold
    what was observed. **The rule:** a batch never overwrites a record written after it observed that id; such a newer record stands, and the
    message counts as `skipped` by this batch. Because ids name their space (next item), a batch of one space can never touch a record of
    another, and a record of a newer generation of the same job is newer than the observation, so it is kept too.
  - **Batch refresh** of a reused vector's stored ref: expects the record as read.
  - **Scan delete** of a `missing` message: expects the record as the page read it; one rewritten meanwhile stays.
  - **Search** (`VectorStore.search`): each hit carries the record it was ranked from, read by the ranking's own cursor, and `SearchService`
    takes the ref and metadata from it, never from a second read by id. A re-key landing after the ranking therefore cannot turn a valid hit into
    one without a ref (which the host shows as `missing`); the hit keeps the ref it was ranked with and the reconcile (S2) follows the move.
  - **A limited job's selection** (`#buildPlan`): written by an atomic read-modify-write that keeps a stored selection of the same or a newer
    generation; of its own generation the first one written is used, and a run that finds a newer generation's ends `superseded` without
    sending anything.

  Pinned by `tests/contracts/vector-store.contract.ts` (both stores) and `tests/application/vector-conditional-writes.test.ts`.
- **Vector ids name their space (decision).** `vectorId(space, ref)` is the space key (provider, model, dimensions, revision) followed by the
  message key (`messageKey(ref)`: account, folder, Message-ID or null, fingerprint). With the old message-only id, indexing the same mailbox with
  model B replaced model A's vectors by id, so switching A -> B -> A lost A's vectors while A's finished job still reported them all. The id now
  keeps spaces apart: B never overwrites A, switching back finds A's index as it was, and a re-key stays inside its record's space. Plans and
  checkpoints keep the message key (a job is bound to one space). Rejected: keeping the message-only id and deriving `complete` from vector
  counts alone (it would show the loss truthfully but keep losing the index on every model switch). Cost: the vectors of a space the user left
  stay until the user removes them ("Remove old index", "Clear index" or "Clear all"; S4 "Retention of other spaces", class xxiv). Migration: nothing
  has shipped, so `DB_VERSION` 3 clears the `vectors` store once on the upgrade from version 2, and in the same upgrade transaction RESETS every index job
  (checkpoint `null`, progress counts zeroed, `total` kept, the epoch moved above the stored one, the status kept) and deletes the persisted selections, so a
  job that was mid-flight at version 2 resumes and embeds everything it covers again; a finished job is not restarted (no egress without the user) and
  reads "0 of N". Reset was chosen over deleting the jobs and selections: a deleted job loses the user's approved scope and limit, a reset only the
  progress the cleared vectors invalidated (`src/adapters/indexeddb/database.ts`, `tests/application/index-v3-upgrade.test.ts`). Pinned by
  `tests/application/vector-job-stores.test.ts` (the upgrade) and `tests/application/vector-conditional-writes.test.ts` (A -> B -> A).

- **The text of an HTML-only message separates table cells (S11 round 4).** `htmlToText` (both the DOMParser path and the tokenizer path, which agree:
  `tests/adapters/thunderbird/html-text-tables.test.ts`, a differential property over jsdom's parser) puts `" | "` between the non-empty cells of a row and a
  line break per row, and breaks lines at `caption`, `summary`, `legend`, `menu`, `hgroup`, `center`, `dialog` and `search` as well as the blocks it already
  knew. This is the embedding input, so the content hash of an HTML-only message with a table (or one of those elements) changes: the next indexing run
  embeds such a message once more (its old vector is replaced, by the conditional write of `#indexBatch`). Accepted: a one-time cost per affected message,
  for search text in which adjacent cells no longer fuse into one word.

- **Sweep: egress once a clear has begun (S11 round 7).** Every operation that sends to an external endpoint while a clear might start, and whether
  its request is prevented once the clear has begun (the latch taken):
  - **search** (query embedding, provider build and its probe): prevented, by the structural rule above.
  - **indexing batch embed and the batch's provider build (dimension probe)** (S9): was NOT prevented. `cancelAll` (the first synchronous step of both
    clears) moved the generation and aborted the direct operations, but a job's own signal fired only later, in `JobRunner.cancelAll` after
    the direct operations had settled; a batch whose embedding request was in the transport's permission read when the clear began sent it.
    FIXED: `IndexingService` keeps an epoch controller per generation that `cancelAll` fires synchronously; every batch egress sends with
    `#sendSignal(gate)` (the job's signal and the epoch of the gate's generation), the provider build of `runBatch` included, and a failure of an
    egress after the generation moved is `cleared`. Pinned by `tests/application/clear-egress-sweep.test.ts`. New-mail indexing goes through the
    same paths (`submitRefs` jobs, `indexMessages` as a tracked direct operation), so it is covered too.
  - **connection test, model discovery, MCP sign-in** (`EndpointOps.#bounded`, S10): prevented for "Clear all local data": `abortAll()` runs
    synchronously right after its hold, and the permitted transport's signal check stops a request in its permission read. "Clear index" deletes
    nothing these use and does not stop them (by design).
  - **Prompts, agents and MCP tools** capture the global clear signal at entry. Clearing all data aborts this
    signal synchronously. An index-only clear leaves it live. A completed clear issues a fresh signal for new work.
    Workflows revoke their actions on abort and suppress late completion logs. The cleaner drains pending log and
    deduplication writes before clearing records. Search uses an OperationScope with index cancellation enabled.
  - **classification and briefing**: not present yet (S12).

## Egress and consent invariants

Four rules (E1, E2 with its tightening E2', E3', E4) say when this extension may send something to a configured endpoint and when background work may run on the strength of
a stored consent. Every fix in the area is judged against them, not against the symptom that found it. `src/composition.ts` opens
with the same list and is where each is wired; each rule names the test that pins it.

- **E1. Every request to a configured origin is preceded by a host-permission check for exactly that origin.** One helper does it,
  `hostPermitted` (`src/domain/egress.ts`), at the transport, not at the call site: the composition root wraps the `fetch` of every
  model client (`permittedModelFetch`: generative, agent, embedding, the embedding dimension probe, the connection test) and gives
  the MCP connector the `origins` it asks before each request of each connection (OAuth sign-in, refresh and session end included;
  they are covered by the permission of the server's own origin). It asks per request, so a permission withdrawn while a client is held
  (a paused job, an open session, a chat) is honoured by the next request; a rejected check is a refusal. Without the permission the
  outcome is `permission_denied` (`ModelError` kind `permission_denied`; for MCP a `connect_failed` with the code `permission_denied`,
  so AC-MCP-7's three kinds stay three) and **zero requests**. A job reports `permission_denied` too. `permissions.onRemoved`
  (`PermissionWatcher`) is the prompt half: it fails running jobs that depend on the origin, switches future indexing off, and closes the
  sessions of an MCP server whose origin went; the settings page labels the endpoint disabled from the live permission state.
  `origins` (bound fetch, MCP client) and `fetch` (model client, agent runtime) are required options with no default to the global `fetch`
  (`tests/adapters/required-egress-deps.test.ts`, `tests/build/egress-sources.test.ts`).
  Pinned by `tests/application/egress-invariants.test.ts`.
- **E2. Background egress under persisted consent is bound to the configuration the user reviewed.** The consent key is the embedding
  space's provider id (kind, endpoint, query digest) plus the model. The review step shows it, confirmation carries it back
  (`ReviewedDestination`; a mismatch is `review_changed` and nothing starts or is stored), the start request carries it to the
  background (which checks it before it builds a provider, so not even the dimension probe goes to a new endpoint), the future-indexing
  opt-in stores it, and `NewMailIndexer` compares it on every event: a mismatch switches the opt-in off with the reason
  `embedding_changed` and embeds nothing. Any change of destination invalidates the consent; a job's own embedding space (fixed when it
  is created) is the same rule for jobs: a job compares its persisted destination with the configuration before any provider is built, so a changed
  endpoint costs it zero requests (not even a probe) and it ends `space_changed`. The review reads the embedding configuration once, so the
  host it shows and the key it carries describe one endpoint. New-mail work is persisted before any network step (its space comes from the
  configuration and the dimension cache; the first batch resolves the dimensions, bound to that destination), is tagged `source: "future"`,
  is cancelled when the opt-in is withdrawn and refuses to run while the opt-in is off. Pinned by `tests/application/consent-invariants.test.ts`
  and `tests/application/consent-binding-r2.test.ts`.
- **The wizard's choice is authoritative over existing indexing.** Confirming with no initial indexing stops the queued, running and paused
  index jobs of existing mail (every index job not sourced from the opt-in; `IndexingService.cancelInitialJobs`) as part of the commit and
  waits for their runs to end; if the commit fails, exactly those records are written back (compare-and-set on the cancelled record). Confirming
  with future indexing off cancels the new-mail jobs of the superseded epoch (`cancelFutureJobs`). The review says both, and the outcome message
  says how many jobs were stopped.
- **E2'. Future-indexing consent is one persisted record `{epoch, destination, folders}`.** Every future-sourced egress, whether a queued or
  resumed job or a direct small-batch `indexMessages`, carries the consent epoch it was created under. Immediately before each embed
  (inside the existing `#egress` gate of `IndexingService`, in the same synchronous step as the liveness, abort and generation checks) it checks four things:
  - the opt-in is enabled;
  - the epoch is still current;
  - the destination matches;
  - every ref in the batch is inside the current folder scope.

  Any change to the opt-in bumps the epoch: disable, a folder change, or a destination change (`OnboardingStore`). Withdrawal or a scope
  change also cancels future jobs (`cancelFutureJobs`, after the write) and aborts tracked direct future operations
  (`abortFutureOperations`, synchronously BEFORE the write, so a batch that is reading mail never reaches its embed). The gate is the
  authority; the cancellation and the abort only make the stop prompt. A job of an old epoch that is resumed ends `future_consent_changed`
  (`future_indexing_off`, `future_out_of_scope` for the other two refusals) with no request. A new-mail job's id includes its epoch, so the same
  messages under a new epoch are a new job. **The wizard's completion is one background operation**, `tbas.setup.onboarding-complete`,
  carrying the reviewed destination, the initial-indexing choice and the future choice: under a setup lock (one completion at a time, refused
  while the clearing latch is held) the background re-checks the destination first, checks the permissions, starts the initial job, and only then
  persists the consent record and the completion. A rejection (`review_changed`, a denied permission or start, the latch) starts and
  stores nothing; if the start succeeded and the store fails, the job is cancelled and the failure is reported. The wizard's message is the
  background's outcome. Pinned by `tests/application/future-epoch.test.ts` and `tests/application/onboarding-atomic.test.ts`.

  **A delivery arrives when Thunderbird fires the event, not when its last page is read.** `messages.onNewMailReceived` delivers a paged
  `MessageList`; the adapter reads the remaining pages (`continueList`) before it calls the indexer, which can take as long as the host
  takes. The consent snapshot (wizard confirmed, opt-in on, epoch) is therefore taken at the adapter boundary: `NewMailSource.subscribe`
  takes an `arrival` callback that the adapter calls synchronously inside the host's raw event listener (before the first `continueList`),
  and passes its result to the listener with the assembled event. `NewMailIndexer.arrive()` is that callback; `handle(event, arrival)`
  judges the delivery against it. Every page of one delivery belongs to that one arrival: consent given while pages were still being
  fetched does not reach a delivery that arrived before it. Pinned by `tests/adapters/thunderbird/new-mail-arrival.test.ts`.

  **Folder scope is judged where the message is when it is sent.** A batch reads its messages one after the other (`mail.read` follows a moved message and
  reports where it is), then looks up cached vectors by content hash, and spends time doing both. A message that was read early may have been moved
  out of the chosen folders by then, so the batch re-resolves the current location of every pending message as the LAST asynchronous step before the
  `#egress` gate (`IndexingService#stillInScope`): one concurrent `MailIdentityResolver.resolve` per message (its own folder, then for a message with a
  Message-ID one account header lookup by Message-ID, the 2026-12-15 copy-evidence rule: no folder it was not asked about is listed), then a synchronous
  filter. A message that no longer resolves to exactly one message, or is outside the job's scope or the consent's folders, is dropped, counted as
  `skipped`, and its text is not in the embed request; one that moved inside the scope is embedded under its current ref. **Residual window (bounded, accepted):**
  the single round trip between that resolution and the request itself (the gate's own permission read and the `fetch`). Resolution is asynchronous
  and the send is one request, so a message moved inside that interval is still sent once; nothing longer than that remains, because the resolutions run
  concurrently (the window is one resolution, not the batch) and nothing is awaited between the last one and the gate except the gate's own checks
  (a message found at another place reads that place's vector version with its resolution, one local IndexedDB read, for the conditional write). The
  vector record written after the embed is keyed by the message's identity, and the next scan re-keys or drops it like any moved or removed message.
  Pinned by `tests/application/indexing-scope.test.ts`.

  **A delivery is judged against the consent it arrived under (arrival order).** `NewMailIndexer.handle` starts the reads of the consent record (the epoch first,
  then whether the wizard was confirmed) synchronously, before the event waits behind any other, and the answer travels with the queue entry. When its turn comes the
  delivery is dropped (`ignored`) if the consent was absent at arrival (`onboarding_incomplete`, `future_indexing_off`) or if the current epoch is not the one it
  arrived under (`consent_changed`); a delivery that arrived with the opt-in off is never embedded, even if the opt-in is switched on while it waits. What is
  submitted carries the epoch it arrived under. Pinned by `tests/application/new-mail-arrival.test.ts`.

  **Re-keying on reuse.** An unchanged message that moved (its stored vector sits under the id of its old place) keeps its vector: the batch writes the same values and
  content hash under the new key with the metadata of the place it is at now, deletes the old key, and counts the message as reused only after both writes (a vector
  already at the new key is left as it is, as the scan does). Both are one conditional change ("Vector-store writes are conditional"). A rebuild is a fresh generation (`JobHandler.rebuildParams`: a job whose dimensions were learned forgets
  them and learns them again, so a job that failed `space_changed` is recoverable); a resume is a continuation and keeps what the job is bound to. The wait before a
  rate-limit retry (at most 30 s, longer than an event page's idle limit) runs inside the composition's keep-alive (`IndexingService` option `keepAlive`), chosen over
  ending the batch with a typed retry-after because the wait is bounded and the retry still re-checks the batch and the gate. Pinned by
  `tests/application/round9-indexing.test.ts`.

  **A retry is a new send.** A rate-limited (429) embedding request of mail text is not retried by the transport (it would re-send the original body after a wait
  in which the consent, the folder scope or a permission can have changed): `IndexingService` sends with `maxRetries: 0` and, after the wait the server asked for
  (bounded, at most the endpoint's `maxRetries`), resolves the surviving messages again (`#stillInScope`) and goes through `#egress` again, so the retry carries only
  the messages that may still be sent and nothing at all when the consent is gone. Every other retrying path (chat, agent, the dimension probe, a search query)
  re-sends a body the user's own action made; what can move while it waits is the host permission, which the permitted transport asks per attempt (E1). Pinned by
  `tests/application/indexing-authority.test.ts` and `tests/adapters/models/retry-authority.test.ts`.

  **A job is bound to what it learns, and its identity holds nothing it learns.** An index job whose dimensions the configuration does not state is stored with
  `discovered: true`; its id does not contain the dimensions (a probe or the dimension cache could otherwise make the same job two), the first batch writes the
  probed dimensions into the job's params before it sends anything (`JobBatchContext.bindParams`), and every later batch and resume requires exactly them
  (`space_changed` otherwise), so one job never holds vectors of two spaces. A rebuild of a finished job (`restartDone`) takes the request's params anew.

  **After the wizard's commit nothing throws.** The destination re-check and the release of the held initial job are separate steps, each guarded; what did not
  finish is `notices` of the `completed` outcome (`initial_not_released`: the job stays held and `settleHold` releases it at the next start or wake;
  `destination_not_rechecked`; `new_mail_switched_off`), and the wizard says "Setup was saved" with what is left. A completion that got no answer at all is "not
  confirmed", never "nothing was saved". Pinned by `tests/application/onboarding-post-commit.test.ts`.

  **A change of the embedding endpoint invalidates the consent when it is saved**, not at the next delivery: saving or removing the embedding
  configuration calls `OnboardingStore.disableFutureIfDestinationDiffers`, which, inside the store's serialized mutation and against the record as it is
  then, switches the opt-in off (new epoch, reason `embedding_changed`, or `embedding_not_configured` when none is configured) unless the reviewed
  destination is still the configured one. The wizard's commit re-checks once after it wrote the consent (a save between its destination check and its commit
  would otherwise leave a consent for a destination nobody reviewed), and the settings label compares the reviewed destination with the configured one, so
  "new mail is not being indexed: review the setup" is shown for any record that does not match, switched off or not. Every `disableFuture` names the epoch
  it judged (`observedEpoch` is required). Pinned by `tests/application/future-destination-change.test.ts` and `tests/application/future-disable-epoch.test.ts`.

  Onboarding completion is a transaction. Three rules hold:
  - **Snapshot:** the reviewed choices (destination, folders, initial choice, future flag) are an immutable snapshot taken at review, sent with confirm, and compared in the background.
  - **Single write:** all persisted onboarding/consent state is written in ONE storage.local.set call, which is atomic for one set call.
  - **Rollback:** rollback undoes exactly what this transaction created.

  The clear barrier includes outstanding onboarding mutations.

  How each rule is held (`tests/application/onboarding-transaction.test.ts`):
  - *Snapshot.* `OnboardingFlow.review()` returns `snapshot` (frozen: destination key, folders, initial kind and limit, future flag) and the view sends exactly it with confirm. `confirm` reads nothing from the live choices except to compare them with the snapshot (a stale review is `review_changed`, nothing sent), and the wizard is frozen while a confirmation is pending (`confirming`: Back, step moves and every edit are refused, the Back button is disabled), so an edit cannot change what a pending confirmation starts. The background executes the completion it was sent, after it re-checks the destination.
  - *Nothing runs before the commit.* The initial job is stored HELD (`JobRecord.hold = {requires: "onboarding-commit", token: completedAt}`; `IndexingService.start({hold})`, `JobRunner.submitDetailed({hold})`): it exists and is visible, but `#kick` skips it and `#run` refuses to start it, so no mail is read and nothing is sent for it (not even the dimension probe: a held start takes its space from the configuration, `plannedSpace`). Only after `OnboardingStore.complete` has committed the flag and the consent does the background `release` it. The hold is settled at every background start and wake (`JobRunner` option `settleHold`, called by `resumeAll`): a hold whose token equals `completedAt` of the stored completion is released (the process died after the commit), one without that record is cancelled (the process died before it), and one is left alone while a completion is in flight in this very instance. Cancelling a job drops its hold. Pinned by `tests/application/onboarding-hold.test.ts`.
  - *Single write.* `SettingsStorage.setMany` is one `storage.local.set({...})`; `OnboardingStore.complete` writes the completion flag and the consent record with it. A failed write leaves the previous flag and the previous consent, so the new consent is never active under the old flag or the reverse.
  - *Rollback.* `JobRunner.submitDetailed` and `IndexingService.start` say what they did to the job (`how`: `started`, `resumed`, `restarted`, `unchanged`). A failed store cancels the job this transaction STARTED (created), and restores a job it resumed or rebuilt to the record it replaced (`JobRunner.submitDetailed` returns `previous`; `restoreHeld` writes it back by compare-and-set on this transaction's hold token): a done job is still done, with its counts and epoch. A job that was already queued or running (`unchanged`), or whose hold another transaction took over, is never touched. An explicit wizard request for a scope whose job is `done` rebuilds it (`restarted`), so mail that arrived since is selected; an interrupted job resumes from its checkpoint. `cancelFutureJobs(supersededEpoch)` cancels the future jobs of the superseded epoch and older, so a job of the new epoch submitted while the change was written survives.
  - *A rollback or recovery can itself fail; none relies on a trigger that might not fire.* (1) The stop of earlier indexing (`cancelMatchingUndoable`) is all-or-nothing: a cancel write that fails mid-loop puts back what was cancelled before it, then raises; `restore` goes on past a failing record, raises `JobRestoreIncompleteError` naming how many could not be put back, and a second call retries only those. (2) The write that stores a held job also schedules the wake alarm (held jobs, paused ones included, count as pending work), so a holder whose release fails is recovered by `settleHold` at the next alarm even on an idle install; the alarm is recomputed from the store whenever a job is released, cancelled or put back. (3) A hold carries the record its write replaced (`JobHold.previous`): an abandoned hold (the holder died, or its own `restoreHeld` failed) puts that record back by compare-and-set instead of cancelling it, so recovery needs nothing but the store. (4) The completion token is strictly greater than the stored `completedAt`, so a later attempt can never carry the token of an earlier commit. (5) The rollback runs every step whatever the others did and REPORTS what did not finish (`CompletionRolledBackError` in process, `{ok:false, error:"failed", message:"rollback_incomplete"}` over the link); the wizard then says that some jobs could not be put back (they are stopped or held, none is running) and never claims "no indexing was left running". Every other failure means the completion was not saved, the settings of earlier steps (model and embedding configuration) stay stored, and indexing jobs were restored or left as they were. (6) A refusal names what is being cleared: `ClearLatch.hold(reason)` is `index` for the settings' "Clear index" and `all` for "Clear all local data", and the wording of every refusal (job runner, endpoint operations, the wizard) follows it. Pinned by `tests/application/job-runner-recovery.test.ts`, `onboarding-recovery.test.ts` and `recovery-sweep.test.ts`.
  - *Clear barrier.* `LocalDataCleaner` calls `OnboardingStore.barrier()` right after it takes the latch: every onboarding write enqueued before it is refused (`ClearInProgressError`) when its turn comes, and checks the barrier again right before its storage call. Before the namespace is swept for the last time it awaits the completion that holds the setup lock and the store's queue (`onboarding.idle`), so a write that was already at the storage lands before the sweep and not after it.

  **Pages draw the newest state only.** The wizard's `draw` and the settings page's `createSettingsRenderer` await storage or the background before they replace the DOM: only the newest request may draw (a generation counter; an older one that finishes late is dropped, and the settings renderer folds what the dropped request wanted redrawn, with its outcome notice, into the newer one), and the wizard switches off the controls on screen while the next step is built, so a second Continue cannot move the flow past a step nobody saw. An MCP operation that saves first (test, discovery, sign-in) reports `saved: true` whenever the save committed, and its message says so when the network step failed after it: the settings page then redraws the MCP section from storage and carries the outcome line into it. Every job that is queued, running or paused offers Cancel on the settings page (the existing `tbas.jobs.cancel` message).

  **Folder semantics: the current location at embed time.** What a job or a new-mail batch indexes is what is in the chosen folders when it is embedded, not where the message was when it was listed: `#indexBatch` checks the message's resolved current ref against the job's scope and, for new mail, the consent folders, and a message that has left them is skipped (counted `skipped`, never embedded). The review says so. **Indexing never lists a folder outside the chosen ones.** The copy evidence of a message that HAS a Message-ID is one per-message header lookup (`messages.query({accountId, headerMessageId})`): it returns only the copies of a message the user already chose and lists no folder, so it is not enumeration under AC-ONB-7 (user decision 2026-12-15, spec.md "Amendments"). The ref a job or a new-mail batch writes carries that `copies`, and a later move is followed by the scan (AC-EMB-5). **A count is recorded only for a message the probe OBSERVED** (the same-session observation rule, class xxiii): the probe's answer must contain that message's own numeric id in its own folder (the numeric id is stable within the session the listing, or the resolution, and the probe share). A message deleted or moved between the listing and the probe is issued with `copies: 0` (`UNOBSERVED_COPIES`): no count, and evidence that the message was gone; the identity resolver never resolves such a ref (`ambiguous`, or `missing`). A sibling copy in the same folder is not evidence for it: it used to be (a folder match stood in for the id), so two identical copies in one folder, one deleted before the probe, gave the deleted one the survivor's count and its ref resolved to the survivor as if it were the original. An ABSENT `copies` still means "never probed" (a listing ref with `countCopies: false`, a new-mail ref, a stored ref from before the field) and resolves as before; `0` is distinct from it because such listing refs must keep resolving in their own folder, while the deleted original must not. This applies to `search` and `read` (the indexing read path); the resolver's `moved` count of 1 is its own observation (exactly one account match, the one it returns). The spec amendment's wording is aligned with this `0` (spec.md "Implementation note (S11 r5)"). A `copies: 0` ref whose message is still there (its numeric id changed between the listing and the probe) stays unresolvable until a rebuild of the job issues it again; nothing infers its identity from a later lookup (S11 S4 "A `copies: 0` ref is not repaired by the scan"). Pinned by `tests/adapters/thunderbird/mail-access.test.ts` ("copy probes count a message only when they observe it", with a property). A message WITHOUT a Message-ID gets no count, and neither the mail adapter nor the identity resolver lists any folder outside the message's own for it (no fingerprint scan, no account-wide fallback on a folder miss): its ref has no `copies`, a move resolves `ambiguous` (`missing` only when the ref's own folder is gone), the scan leaves the vector alone and counts it `ambiguous`, and the next indexing run indexes the message at its new place if that place is still chosen. This also holds for chat and the filter: an unresolvable no-Message-ID ref is refused (AC-MAIL-3).
- **E3'. Pages perform no endpoint network I/O and no credential or configuration storage writes. The page does exactly two things: the
  synchronous `permissions.request` inside the click, then a trusted `tbas.setup.*` message.** The onboarding tab and the settings page
  never save, test, discover, sign in, disconnect or remove anything themselves. The background does all of it, through one
  `EndpointOps` (`src/application/endpoint-ops.ts`): saving, testing, saving-and-testing, discovering, signing in to (OAuth,
  `identity.launchWebAuthFlow` called from the background; the Thunderbird MV3 reference lists it without restricting the caller, and
  it needs no page gesture), disconnecting and removing an MCP server, saving, testing and removing a model, and the wizard's
  completion with the opt-in. Consequences, each enforced where it lives rather than by the callers' discipline:
  - **One owner of the lock, the generation and the latch.** The credential store's per-server lock, `McpService`'s per-server
    generation, the clearing latch (E4) and the unused-origin release exist once, in the background. A page cannot hold a connection that
    refreshes a token and writes it back after a disconnect, and a page save cannot land during a clear-all (the setup message answers
    `clearing`). `tbas.setup.endpoint` and `tbas.setup.onboarding-complete` are refused with `clearing` while the latch is held, and an
    operation already running when the clear began checks the latch before each write and is awaited (`EndpointOps.idle`) before the
    clear reports.
  - **The page composition is structurally read-only.** `compose({ role: "page" })` builds its services over a storage whose `set` and
    `remove` reject, over a `fetch` that refuses, and over a web-auth flow that refuses (`src/application/page-role.ts`), and builds no
    `EndpointOps`. What it keeps is the proxy that sends each request to the background (`createRemoteEndpointBackend`). For IndexedDB the
    page composition **returns no writer at all** (`PageComposition`, `PAGE_COMPOSITION_KEYS`): no record, vector or job store, no job
    runner, indexing, projection, cleaner, new-mail indexer, scheduler or module `context`, so the type system keeps a page from writing
    (`tests/application/page-composition.test.ts`).
  - **Modules instantiated in a page get no writable records, no projection writes and no model path** (`pageModuleServices`,
    `src/application/page-role.ts`; seam `module-registration`). `compose({ role: "page" })` instantiates the registered modules (their
    settings sections mount in the settings page) over read-only records (reads work, every write rejects `PageForbiddenError`), a projection
    that reads and requests the tag permission but writes no ledger and no tag, and a prompt executor and an agent that refuse every run. A view
    mounted in a page reaches records, projection and models only through a background module host over trusted messages: that host is S12's
    and S14's to build (E3', stories.json notes), and until then such a view's writes and model calls are refused, not silently performed.
    Search is the first such host (S11, invariant S1 above): `pageModuleServices(services, { search })` takes the remote `SearchAccess`, so
    the embedding of a query and the vector search run in the background.
    Pinned by `tests/application/page-composition.test.ts`.
  - **An MCP configuration is validated at the message boundary** (`validateMcpServerConfig`, like `parseModelConfig` for a model): a
    malformed one is `invalid_request` and no operation is reached.
  - **A long wait keeps the background alive.** `launchWebAuthFlow` can sit on a consent screen for minutes, which an event page does not
    count as activity: `keepAliveWhile` (`src/adapters/thunderbird/keep-alive.ts`) calls `runtime.getPlatformInfo` every 20 s until the flow
    settles. The same helper is for any other long wait (a slow embedding batch).
  - **The background acts on what the form submitted.** Every request carries the form's configuration and the background validates it:
    discover and authorize first save the submitted server (so the address the user granted access to is the address that is contacted),
    then act on it. A model test uses the stored key only for the same provider and the same FULL origin, port included (a credential
    decision; the port-less match pattern is for permissions only).
  - **Origins are released after every successful save path** (save, save-and-test, discover and authorize included): the origin a
    configuration moved away from is given up when nothing else uses it.

  A feature that needs a model or MCP request from a page of its own (a later Space) has to ask the background for it or amend this rule.
  Pinned by `tests/application/endpoint-ops.test.ts` (submitted address, origin release, read-only page, key reuse by full origin), `tests/application/mcp-lifecycle-owner.test.ts` (a page test or discovery with a refresh in flight against a background disconnect) and `tests/application/clear-all-latch.test.ts` (a page save during a clear is `clearing`).
- **E4. Clear-all latches all new work for its whole duration and leaves every store empty at the end.** One `ClearLatch` is set before
  step 1 and released after the last. While it is set `NewMailIndexer` ignores events, `IndexingService.start` answers
  `denied/cleared` and `indexMessages` / `submitRefs` / `scan` refuse, `JobRunner.submit` / `resume` / `rebuild` refuse and no queued job
  starts, `McpService.restore` / `sync` do nothing, and the setup messages other than the clear itself answer `clearing`. Events already
  accepted are aborted by step 1, drained before the result is reported, and the job and vector stores are deleted again before the latch is released.
  The steps follow AC-SEC-5 literally: step 1 (`cancelAll`) stops work and deletes nothing; the vectors, jobs and selections are deleted
  with the other stores in step 4, so a `cleanup_incomplete` outcome really has deleted nothing (its message says so). Pinned by
  `tests/application/clear-all-latch.test.ts`.

**Defect classes checked by every story's self-review sweep.** These were first collected during S10 remediation and are listed here so briefs
can cite them by number. Each one describes a defect pattern to look for; (xvii) to (xxiv) below also state the rule that rules it out.

- **(i)** Work that becomes runnable, or that sends anything, before the state authorising it is durably committed.
- **(ii)** State held only in memory across an await that the event page can outlive (about 30 s idle; a fetch does not keep the page alive).
- **(iii)** A stale async read that later changes newer state (pass the observed epoch or revision, and compare-and-set).
- **(iv)** A stale async render that replaces a newer UI state (use a render or poll generation).
- **(v)** Any listing or querying of folders outside the selected scope (a header lookup by Message-ID is not enumeration; see the 2026-12-15 amendment).
- **(vi)** An await of a network or extension promise, with no cancellation or timeout, while a lock, latch or barrier is held.
- **(vii)** Check-then-act where the input to the check can change during the awaits before the effect, beyond one documented round trip.
- **(viii)** User-facing text (review, status, outcome) that can be false given the actual background state.
- **(ix)** Optimistic UI state that is not reconciled on failure.
- **(x)** A retry, resume or redelivery that re-sends data without re-establishing current authority.
- **(xi)** Job or record identity derived from values that can change during the record's life.
- **(xii)** A queued event or request whose authority is judged at dequeue rather than at accept.
- **(xiii)** Forked semantics: two paths for the same conceptual operation that treat state differently.
- **(xiv)** Input that flows into a permission, match pattern or origin without strict validation at the narrowest point.
- **(xv)** A multi-step store change that must be atomic but spans transactions.
- **(xvi)** A rollback or recovery path that can itself fail partway and leave mixed state, or that relies on a trigger (alarm, wake, event) that is not guaranteed to fire.

- **(xvii) A consent, confirmation or review surface shows at least what the authorisation binds, and never a credential.** The consent key binds the provider,
  the model, the origin WITH its port, the path and a digest of the query; the review of the wizard therefore lists exactly those (`describeDestination`,
  `src/application/destination-text.ts`): provider name and id, model, server (scheme, host, port), path, and the query with credential-like values shown as
  `[redacted]` plus the fingerprint the key carries (a parameter whose name contains `key`, `token`, `secret`, `sig`, `auth`, `pass`, `pwd`, `cred`, `bearer`,
  `session`, `jwt`, `code`, `sas`, `otp`, `nonce` or `ticket`, or whose value is an opaque string of 20 or more URL-safe characters, is redacted; the fingerprint is what
  keeps two addresses that differ only in a redacted value apart). Two configurations with different consent keys are shown differently (property test
  `tests/application/round12-consent.test.ts`). The same rule covers the egress sentence of the review (origin, not host name), the settings label of future
  indexing (it names the destination the opt-in is bound to), the model and MCP notes of the settings ("Requests go to <address>"), the job rows ("embedded by
  <destination>") and the MCP call confirmation (address with path and query, authentication, a fingerprint of the configuration its approval is bound to).
  **Fingerprints are keyed, and credentials in the path are not shown.** The query digest of the consent key and the configuration fingerprint of an MCP binding
  are HMAC-SHA-256 under a per-install random key (`createInstallKey`, `storage.local` key `tbas.install.fingerprint-key`, under the namespace "Clear all local data"
  deletes; an absent key is generated on the next use, and the consents it keyed are gone with it). The same install gets the same key for as long as it is stored,
  so consent keys and fingerprints are equal for equal addresses; another install, or an unkeyed digest, cannot confirm a guess of a short secret. A page cannot
  write storage, so it reads the key and asks the background (`tbas.setup.install-key`) to make it when it is absent. The path of an address is redacted per
  segment (an opaque 20+ character segment, or a known token shape such as `bot<id>:<secret>`, `sk-`, `xoxb-`, `ghp_`) like the query, and the fingerprint covers
  the whole address, path included. Short values under non-credential names (a region, a limit) and ordinary path segments are shown: the display rule cannot tell
  them from settings, and a credential that short under such a name is not protected by it. The settings revision token (`digestOf`) is unkeyed and neither shown nor stored.
- **(xviii) Authorised background work that a newer user choice supersedes is superseded.** The wizard's initial choice is authoritative for every non-future
  initial job (`cancelInitialJobs(except)`: the job this completion started or kept continues, every other one is cancelled in the same all-or-nothing, exactly
  restorable step, and the review says so before the confirmation); an MCP tool selection is a per-tool delta made on the revision of the server the page displayed
  (`McpService.revision`; the page reads it with the tools in ONE `McpService.snapshot`, see "MCP selection authority" below) and is refused as `stale` when the
  discovery it names tools of is not the current one; Remove model, Remove server and Disconnect carry what the page displayed and are refused as `stale` when the
  stored state is another; a host permission granted for a test or a
  save that stored nothing is released under the exclusive lock unless a stored configuration uses it or a save of it is in flight, and Clear all releases every
  granted endpoint origin; a hold's abandonment and undo apply only to the record that hold's own write produced (`JobHold.placedAt`), so a user's later pause,
  rebuild or cancel is never undone; a projection asked for during a clear does not start. Pinned by `tests/application/round12-supersede.test.ts`.

  **Clear-all never waits for a server that does not answer.** Right after it takes the latch (and before anything awaits an endpoint operation) it calls
  `EndpointOps.abortAll()`: every network operation of the endpoint setup (a model or embedding test, an MCP test, a discovery, a sign-in) runs under its own
  `AbortSignal` that fires on that call and after a bound (30 s for tests and discovery, 10 minutes for the sign-in, which waits for a person), and the
  wait ends with the signal even when the underlying fetch or `identity.launchWebAuthFlow` takes none (`untilAborted`; the work is left behind and its late
  result is dropped). A discovery also checks the signal before it stores anything, and a sign-in that is abandoned fails `authorization_cancelled`, so a
  consent window that is closed late uses no code and stores no token. An operation that starts while the latch is held is cancelled before it sends. The
  extension-API housekeeping the clear and the endpoint setup await (`permissions.remove`) is bounded too (10 s). Configuration writes of the endpoint setup
  run one at a time (`EndpointOps#exclusive`), so a read-then-write or an "is this origin still used?" decision never acts on a record another save has
  just replaced. Pinned by `tests/application/clear-endpoint-abort.test.ts`, `tests/application/endpoint-locks.test.ts` and `tests/adapters/mcp/oauth.test.ts`.

  **The job scheduler reads the runnable rows, not the history.** The pump, the wake, the hold settlement and the cancel paths load the `queued`, `running` and
  `paused` jobs through the store's status index; finished jobs are never loaded to schedule, and the finished new-mail jobs are pruned (the newest 25 and
  every one finished within a day are kept) when a delivery makes a new one. Pinned by `tests/application/job-runner-history.test.ts` and `tests/application/future-job-history.test.ts`.

- **(xix) An identity match, mail or vector, never accepts a candidate on partial evidence when stronger evidence present on either side disagrees.** A mail
  identity is the account, the Message-ID (or its absence) and the fingerprint; the Message-ID evidence is symmetric. `matchesIdentity` (the one predicate of
  the identity resolver) refuses a header whose Message-ID differs from the ref's, and refuses a header that HAS a Message-ID for a ref that has none (and the
  reverse: a ref with one never matches a header without), so a fingerprint alone never stands in for a Message-ID that is there. The same holds for the vector id
  (account, folder, Message-ID or null, fingerprint), the projection and job ref keys, the scope test of the vector store, the copy count of the mail adapter and
  the default dedup key of an attachment transfer (`defaultTransferKey`: Message-ID or null AND fingerprint; it used to substitute the fingerprint for an absent
  Message-ID and to ignore the fingerprint when a Message-ID was present). Pinned by `tests/adapters/thunderbird/identity-message-id.test.ts` (property over arbitrary
  refs and headers) and `tests/application/mcp-transfer-key.test.ts`.
  **A host permission granted for a test is given back after a grace, and a save that finds its grant gone is not a denial.** The Save click obtains the grant first
  and its message reaches the background afterwards; the release of an unsaved test's grant (`EndpointOpsDeps.releaseGraceMs`, `TEST_ORIGIN_RELEASE_GRACE_MS` = 10 s in
  the composition) waits out the grace, a save in flight claims the origin, and a later test restarts the wait. When the grant is gone at the write all the same (model
  or MCP save: both re-check it under the exclusive lock), the outcome is `permission_needed` ("Click Save once more"), never `permission_denied`, which stays the
  user's refusal. Pinned by `tests/application/round13-endpoint-race.test.ts`.
  **A grant whose release died with the background is given back at the next start-up.** The grace is a timer of the background instance: when that instance
  ends before the grace does (the event page was stopped, the runtime quit), the release never runs. The runtime's start-up sweep (`runtime.onStartup` →
  `Composition.startupSweep`, the same moment stale job state is swept; never an event-page wake, which a page's own save message can cause while its grant is
  on its way) runs `EndpointOps.sweepOrphanOrigins` once: under the exclusive lock it gives up every `grantedOrigins()` entry that no stored model, embedding or
  MCP configuration uses and no save claims, and releases nothing when the origins in use cannot be read or a clear holds the latch. The live case keeps the
  10 s grace. The per-install key is never MADE while a clear holds the latch (`createInstallKey({ latch })`: `key()` rejects `ClearInProgressError`, checked
  before the read and again before the write), so no key written during the clear outlives its wipe of the namespace. Pinned by
  `tests/application/round14-endpoint-startup.test.ts`.

- **(xx) A user-editable setting is written only by the path that is its authority, from the state that path displayed.** When a setting can be written by more
  than one path or tab, a path never writes a field it did not display or is not the authority for: a form save sends and stores only the fields of its form,
  a control that saves itself (an auto-saved checkbox) is never restored from a draft, and a write that applies a user's decision carries the state the decision
  was made on (a revision, an expected status) and is refused when the stored state is another. Instances fixed: the MCP tool selection, Remove model, Remove server and Disconnect (below); the job
  controls (pause, resume, cancel, rebuild carry the status the page displayed, `JobRunner` leaves a job that is in another stage by now:
  `expect` through `BackgroundLink.jobAction` and `tbas.jobs.*`; S11 round 7: `expect` is REQUIRED for all four, a control without it, or with a value that is
  not a job status, is `invalid_request` and reaches no control, so it is never taken as "whatever stage the job is in now":
  `tests/application/job-control-expect.test.ts`); the auto-saved tool checkboxes are excluded from the settings page's draft restoration
  (`data-autosaved`). Pinned by `tests/application/round14-mcp-authority.test.ts` and `tests/ui/round14-settings.test.ts`.
  **A job control answers what it did (S11 round 5, class viii as well).** `JobRunner.control` (behind `tbas.jobs.pause|resume|cancel|rebuild`) answers
  `outcome`: `applied` (the job moved as asked), `stale` (the job exists in another stage than the page displayed, or the move does not apply to its
  stage: nothing changed) or `gone` (no such job). `BackgroundLink.jobAction` refuses an answer without a known outcome. The settings section says "Done."
  ONLY for `applied`; on `stale` it says "This job changed in another tab, so nothing was done.", on `gone` "This job no longer exists.", and it refreshes in
  every case. Pinned by `tests/ui/settings-job-outcome.test.ts`.

- **(xxi) A store write decided on an earlier read is conditional on that read, in its own transaction.** The pattern: a store read, then a write
  decided on it in another transaction, where a concurrent writer (a job, the scan, new mail, a search, a clear) can interleave. The rule: the write
  checks in its own transaction that what it read still holds (a version, an epoch, a status), or read and write are one atomic read-modify-write; a
  blind write after a read is a defect. The vector store's form, and every instance, is "Vector-store writes are conditional" (S11). Elsewhere: the job
  runner writes jobs only by `JobStore.update` guarded on status, hold or epoch and deletes by compare-and-delete, and never runs one job id twice at
  once; a limited job's selection is an atomic read-modify-write; the scan cursor has one writer at a time (the schedule runs one scan) and is
  written through the scan's gate, so a clear's generation stops it, and a stale cursor only repeats pages; the MCP dedup claim and completion are
  `RecordStore.update` compare-on-attempt (a completion whose record was cleared aborts its transaction and re-creates nothing); the projection
  ledger is written by one serialized queue.
- **(xxii) A transient condition is observed by generation, never sampled by boolean.** The pattern: an operation checks a transient condition (the
  clearing latch is held, a flag is set) at two points, with awaits between, and acts on what it read in between. A guarded operation that starts AND
  finishes between the two checks leaves the condition as it was, so both checks pass, and the operation acts on data from before it (shows a hit of a
  cleared index, stores a job or a key after the wipe). The rule: the condition has a monotonic generation, raised by every start of the guarded
  operation (`ClearLatch.generation()`, raised by every `hold`: "Clear index" and "Clear all local data" alike), the consumer captures it at its start
  (`observeClear(gate)`) and asks the observation (`cleared()`, `refuseIfCleared`) wherever it would have asked `held()`. A check needs no generation
  only when the guarded operation cannot finish while the consumer runs (it waits for it), or when nothing read before the check is used after it.
  Swept consumers of the clearing latch:
  - search (`SearchAccess.search`) and coverage (`coverage()`): sampled `held()` after the vector search and after the reconcile; a Clear index that
    started and finished during the reconcile let deleted hits through. FIXED: `observeClear` from the start; `clearing` (`tests/application/search-access.test.ts`,
    `tests/application/clear-generation.test.ts`).
  - the new-mail indexer (`NewMailIndexer.#handle`): one `held()` at the start, then the consent and destination reads; a Clear index (which does not wait
    for the new-mail queue) finished in between and the delivery was made a job after it. FIXED: observed from the start, checked again right before the
    submit (`tests/application/clear-generation-sweep.test.ts`). Round 6: "the start" was the delivery's TURN, so a Clear index that ran entirely during its
    pagination or while it waited behind another event was missed. FIXED: the observation is taken in `arrive()`, with the consent, and travels with the
    arrival; checked at the turn and before the submit (same test file).
  - the wizard's completion (composition `completeOnboardingBody`): `refuseWhileClearing` before and after the start and the stopping of other jobs; a
    Clear index in between deleted the held job and the completion committed anyway. FIXED: observed from the first check; the commit check is
    `refuseIfCleared`, so the completion rolls back (same test file).
  - the install key (`createInstallKey`): checked before and after the storage read; a Clear all local data that ran entirely during the read let the
    key be written after the wipe. FIXED: `refuseIfCleared` at the write (same test file).
  - the scan, index jobs, `start`, `submitRefs`, `indexMessages`, `removeOtherSpaces`: already generation-bound (`IndexingService.#generation`, raised by
    `clear` and `cancelAll`, compared at every gate and before every write; the job runner compares its own clear generation). The `held()` at their entry
    only refuses early. No change.
  - the scheduled scan's entry (`IndexScan.#run`): `held()` before and after the vector count and the permission read; what it read before is not used by
    the part (it reads the store as it is then, under the service's generation). Benign, no change.
  - endpoint operations (`EndpointOps`: saves, removes, MCP tools, disconnect, the orphan sweep, `#bounded`): every one is `#track`ed and "Clear all local
    data" awaits `idle()` after `abortAll`, so that clear cannot finish while one runs; "Clear index" touches none of their stores. Booleans suffice. No change.
  - MCP `restore` / `sync`: an entry check, then each server re-read under its lock as it is now; nothing read before a clear is used after it. Benign.
  - projection (`ProjectionService.project`): the clear's projection cleanup runs on the same serialized queue, so a clear cannot run while a projection
    does. Booleans suffice. No change.
  - the setup message boundary (`clearingReply`): an entry refusal; the operation it admits is one of the above. No change.

- **(xxiii) A displayed token is never refreshed apart from the content it vouches for.** The pattern: a page shows content (a configuration, a count, a
  list) together with a token that a later action carries as "what the page displayed" (a revision, a signature, an expected status, an active-space key);
  some path then fetches a NEW token (a retry, a reload, the answer to another action) and puts it next to the OLD content, so the action is bound to a state
  the page never showed and the background accepts it. The rule: a token is set ONLY together with rendering the content it was fetched with, from one
  answer; a token fetched later is adopted only when the content that answer was computed from equals what is displayed, and otherwise the display is marked
  stale (the actions it guards are off and the page says to reload). The same rule holds for identity evidence: a value recorded about a message (a copy
  count) vouches only for what the producing call OBSERVED in the same session. Swept instances:
  - MCP server form, `shownRevision` (`renderMcpServer`). The Retry of an unavailable tool list (and the reload after an unanswered selection) assigned the
    snapshot's revision to the form that still showed the previous configuration: another tab replaced the server, this tab clicked Retry, then Disconnect or
    Remove server, and the background accepted it. FIXED: `McpService.snapshot` carries the credentials counter it used; the page compares the snapshot's
    `McpShownState` (name, address, authentication, credentials counter) with the one the form displays (`McpServerModel.shown`) and binds the revision only when
    they are equal; otherwise the form is stale ("This server changed in another tab — reload it.", Disconnect and Remove server disabled and refused, the tools
    not selectable). With the snapshot unreadable at load the page reads the counter BEFORE the configuration it shows, so a counter raised in between makes a later
    snapshot differ (fail closed). Pinned by `tests/ui/settings-shown-revision.test.ts`, `tests/application/settings-model-shown.test.ts`.
  - The same form, a `saved` tool selection: its revision was adopted for Disconnect and Remove although a delta is checked only against the DISCOVERY part, so
    credentials another tab gave meanwhile were vouched for. FIXED: the answer carries `shown`; a selection stored on another server state is adopted for the
    tools and the form is marked stale. Same test file.
  - The tool-delta revision (`revision` in `drawTools`): drawn with the tools of the same view, and the background checks it against the current discovery.
    No change.
  - Remove model (`modelSignature(model.config)`): computed from the configuration the section renders, in the same drawing. No change.
  - Job controls (`expect` = `job.status`): from the job row they are drawn in; the poll redraws the whole section from one model. No change.
  - "Remove old index": the count was shown against the active space of one read and the removal applied to the active space at click time. FIXED: bound to
    `active` from the same `index-stats` answer, refused `stale` otherwise, re-decided per page (S4 "What is old").
  - The old-index line's "removed automatically": FIXED in round 4 to be claimed only from the same answer's `pruning`; REMOVED in round 5 with the automatic
    removal itself (class xxiv): the line says "kept until you remove them".
  - "Remove old index" `active`, round 5: the key left out discovered dimensions, so a dimension cache refreshed to another length after the page counted kept the
    key equal while the removal deleted the active vectors of the old length. FIXED: the key carries the effective dimensions (S4 "What is old").
  - Saved form values after a save: the redraw that a save causes draws its section from storage about 1.5 s later and dropped what was typed after the submit.
    FIXED: the submitted values are remembered in memory (never in the DOM: they can be credentials); a field changed since the submit is kept, one still holding
    the submitted value shows what was stored (`tests/ui/settings-submit-edits.test.ts`). Round 6: the model section's Test connection, which persists
    nothing, marked the form submitted too, so save A, edit to B, Test, and the save's redraw showed A again. FIXED: it reads the form without `submitForm`;
    only actions that store the form mark it (Save; the MCP Test, Discover and Sign in, which save first). Same test file.
  - The onboarding review (`confirm(review.snapshot)`): the frozen `ReviewSnapshot` that was rendered goes with the click. No change.
  - The semantic-search view (`shownSpace`): set only in `showSpace`, together with the destination and coverage it describes; a `no_index` answer without a
    destination is for the space the query carried (the host answers `changed` for any other), so its coverage describes the shown space. No change.
  - Copy counts (`MailAccess.search` and `read`, `copyCounts`): a folder match stood in for the message itself. FIXED: the same-session observation rule
    (S5 "copy evidence"; `copies: 0` for a message the probe did not see). The resolver's `moved` count (its own single observation), fingerprints (from the
    header itself), new-mail and selection refs (no count) and the indexing and scan paths (they take the refs these produce): no change.

- **(xxiv) Destructive actions need direct evidence or explicit consent.** The pattern: a path deletes or overwrites user data (vectors, refs, job state, stored
  configuration, granted permissions, tags) because an AGGREGATE suggests it is no longer needed (a count that looks complete, a total that matches), not because
  the record itself was observed to be gone or the user asked. Counts can match while the sets they count differ, so such a deletion can remove exactly what the
  user would return to. The rule: a destructive write needs either an explicit user action (a click whose request carries what the page displayed), or direct
  evidence about the record it changes, checked in the same transaction as the write (a conditional `replaceIf` on the version read, a compare-and-delete, a
  decision under the lock that serializes the writers). The same holds for identity: a ref is never re-issued as resolvable from inferred evidence (a later
  lookup that sees "exactly one identical message"); only a new observation of the message itself (a job's listing and probe in one session) issues it again.
  Swept instances (S11 rounds 5 and 6):
  - The scan's pruning of other spaces' vectors once the active index "looked complete" (`#retainedSpace`, from vector counts and the deciding job's counts).
    FIXED: removed (S4 "Retention of other spaces"); those vectors go only on "Remove old index", Clear index or Clear all.
  - "Remove old index" (`removeOtherSpaces`): explicit consent, bound to the `active` key the page displayed (with the effective dimensions, round 5), re-decided
    per page, each delete conditional on the record as read. Round 6: the key was optional, and a request without it removed against whatever was active then.
    FIXED: `expect` is required (`tbas.jobs.remove-old-index` without it is `invalid_request`; `removeOtherSpaces(expectedActive)` takes no default), and the
    page offers the button only with the key it counted against (`tests/application/vector-retention.test.ts`).
  - Clear index and Clear all local data (`deleteStores`, `LocalDataCleaner`): explicit consent (a click, Clear all behind a confirmation). Holds.
  - The scan's delete of a `missing` message's vector: direct evidence about that record (the resolver found no copy by Message-ID in the account, or the ref's own
    folder no longer exists, for a ref without one), conditional on the record as the page read it. Holds.
  - The scan's re-key of a moved message: direct evidence (the resolver's single account-wide match for a ref issued with exactly one copy), one
    conditional `replaceIf`. Holds.
  - The scan's repair of a `copies: 0` ref (`reobserve`, round 5): an identity re-established from inferred evidence ("exactly one identical message now"
    is also what a deleted copy with an identical survivor looks like). REMOVED in round 6 (S4 "A `copies: 0` ref is not repaired by the scan"); only a
    rebuild, which observes the message again, re-issues such a ref.
  - Index job writes and the batch refresh of a stored ref: conditional on the observed version (xxi). Holds.
  - The DB_VERSION 3 upgrade (clears `vectors`, resets index jobs): a schema migration decided before anything shipped (S11 "Vector ids name their space"), in
    the upgrade transaction. Not inferred from counts; holds as a documented decision.
  - The history pruning of finished new-mail jobs (`JobRunner.pruneDone`: the newest 25 and every one finished within a day are kept) and of the execution log
    (`EXECUTION_LOG_LIMIT`): bounded bookkeeping of the extension's own records, each job deleted by compare-and-delete on its own status, `updatedAt` and epoch;
    no index, ref or user setting depends on them. Holds.
  - The release of host permissions (`EndpointOps`: an unsaved test's grant after the grace, `sweepOrphanOrigins` at start-up): decided under the exclusive lock
    from the stored configurations read under it (direct), nothing released when they cannot be read. Holds.
  - The wizard's `cancelInitialJobs` on completion: explicit consent (the confirmation, whose review says so). Holds.
  - The MCP dedup records and the projection ledger: compare-on-attempt updates and one serialized queue (xxi); deletions only by Clear all. Holds.
  No other path deletes or overwrites user data.

### MCP selection authority

Tool enablement is changed per tool, as an atomic delta (`enable: [names], disable: [names]`) applied under the per-server `#serial` against the CURRENT stored set. The revision (config + discovery + tool names + enabledTools) guards that the tools named exist in the displayed discovery. The answer returns the new revision and the persisted set, and the page adopts both. Checkbox changes per server are serialized in the page: one in flight, the latest intent queued. After the queue settles, the displayed set equals the last persisted set.

How each part is held:

- **The delta** (`McpService.setEnabledTools(id, {enable, disable}, revision)`; message `mcp-tools` with `enable` and `disable`, a whole set `enabled` is
  `invalid_request`): under the server's lock the stored set loses `disable` and gains `enable`; every other tool keeps its state, so two tabs changing
  different tools both take effect (tab 1 disables A, tab 2 enables B: A off, B on). A tool named in both lists is refused.
- **The revision** is `<discovery>.<state>`. The discovery part fingerprints the configuration (id, name, address, authentication), the time of the last
  discovery and the tool names; the state part the enabled set and a credentials counter (`tbas.mcp.credentialed.<id>`, raised when the USER gives the server
  credentials: a save with secrets, a completed sign-in; never by a token refresh, never reset). A delta needs the discovery part to be current and every tool it
  names to be in that discovery, else `stale` and nothing is stored; that is "the tools named exist in the displayed discovery". The answer (`saved`) carries
  `enabled` (the persisted set) and `revision` (the full new one).
- **The page** (`renderMcpServer`): one `setMcpTools` in flight per server; each change updates the user's intent and, when nothing is in flight, sends the delta
  between the intent and the last persisted set. A `saved` answer is adopted (set and revision), and every tool the user did not change since the send shows
  what is persisted, so another tab's change of another tool is adopted, never sent back. A `failed` answer takes back the tools of that change that were not
  changed again since; a newer intent still goes out. When no delta is left the checkboxes show the persisted set. `stale` redraws the server from storage and
  drops what was queued; no answer at all reads the tool list again (`loadMcpTools`, the fieldset only).
- **Remove server and Disconnect** carry the FULL revision the page displayed (the snapshot's, then each saved selection's): under the server's lock another
  stored revision (a newer configuration, discovery, selection or credentials) is `McpStaleServerError`, answered `stale`, and nothing is changed; the page
  redraws the server with the outcome. With no revision known (the snapshot could not be read) nothing is sent. The message boundary refuses either without a
  revision. **The revision is set ONLY together with the configuration it was fetched with (class xxiii).** The first drawing takes the model's (one snapshot);
  a revision fetched later (the Retry, the reload after an unanswered selection, a `saved` selection) is bound only when its `McpShownState` (name, address,
  authentication, credentials counter, from the same answer) equals the one the form displays; otherwise the form is stale until it is reloaded.
- **Remove model** carries the signature of the configuration the section displayed (`ModelSignature`: provider, model, endpoint address); under the endpoint
  setup's exclusive lock a stored configuration with another signature, or none, is `stale` and nothing is removed or released.
- **The redraw of an MCP action** names the server id the form was SUBMITTED under, read when the click starts (`mcpAffected(submittedId)`), never the id field as
  it is when the answer comes.

Config saves (save, save-and-test, discover, sign-in) never write `enabledTools`. The exception is a URL or origin change, which resets it to empty.
No revision means no selection: the controls are disabled.

- The page's server form carries no selection (`readMcpForm`, `mcpFromForm`: `enabledTools: []`), and the background ignores one it receives (`McpService.save`
  keeps the stored set). A brand-new server starts with none.
- A discovery chooses nothing: there is no `enable` option (no AC asks a first discovery to enable tools: AC-MCP-2 and AC-MCP-6 ask for namespaced registration
  and replacement on refresh, AC-SET-1 for a per-tool enable). It only NARROWS the stored set to the names the server still offers (AC-MCP-6: a dropped tool is
  no longer enabled), under the server's lock and only when no change of the server (a save, a selection, a disconnect) landed while it listed; a disconnect
  drops the tool list and with it the selection.
- When the snapshot cannot be read (the background did not answer, the server is gone) the model has no revision and `toolsUnavailable`: the checkboxes are
  disabled and the page says "Tool list unavailable; retry." with a Retry button. `setMcpTools` without a revision is a type error at the page, an
  `invalid_request` at the message boundary and `McpStaleSelectionError` in the service.

Pinned by `tests/application/mcp-selection-delta.test.ts`, `tests/application/round14-mcp-authority.test.ts`, `tests/ui/settings-live.test.ts` ("checkbox changes of
one server are serialized") and `tests/ui/settings-stale-controls.test.ts`.

## Background model execution

The composition root owns `workflowModels`. A trusted job handler uses `run` with the activation
record captured for its delivery, its exact mail references, a reader of the current persisted
approval and a signal the owner aborts on changes or cancellation. Never use a page request as
the approval record. The handler constructs input from the approved messages only.

The callback receives a structured prompt executor, an agent bound to that dispatch and revocable
actions limited to the approved tag and messages. A return or cancellation ends the grant. The
model client remains bound to one generative configuration. Each retry and each agent turn
checks the current activation, folders, message locations, revision, model signature and mail
and origin permissions before sending. The runner limits active jobs. A separate shared capacity
limits concurrent index batches, unattended prompt calls and agent runs, including their retries.

Module views pass their live interactive actions to the prompt executor. A scheduled workflow
cannot borrow this interactive path. Pages continue to use background messaging.

## New mail

Register each consumer with the background `NewMailDispatcher` before subscribing. One listener
requests the union of folder requirements. Each consumer captures its own approval when the
event fires. Before each continuation the dispatcher drops consumers whose scope or approval
no longer applies. With no remaining consumer the adapter stops reading. Recheck at delivery
and again before effects. The indexer persists a job before any model work.

## Background module requests

Use a `BackgroundRequests` instance per module for its own message prefix, trusted sender
check, request ids and cancellation. Validate the module payload before dispatch. Run the
operation under `BackgroundModuleHost` with a fresh authority and a deadline. Set `index`
for consumers of index data. Race external waits against the operation signal, track
cooperating workers through settlement and check the signal again at effects. Return only a
read-only page client. Search uses this path and validates its displayed space separately.

## Indexing components

`IndexingService` owns job registration, activation and checkpoint commits. It delegates to
`IndexSelection` for plans, `IndexBatch` for embedding, `IndexScanner` for reconciliation,
and `IndexMaintenance` for retired spaces. They share the generation, cancellation and
conditional write checks of `IndexRuntime`. Coverage derives from stored jobs and counts.
`VectorStore.countSpaces` reads total and active counts in one transaction.

An unlimited job records skipped message keys with its checkpoint. On resume the selection
excludes those occurrences when finding backfill. Rebuilding retries them. Storage grows
with skipped messages. A checkpoint made before this change has no individual skip history.
Explicit targets use the same set of message keys for job identity and selection.
