# Thunderbird Agent Extension Skeleton — MVP

**Status**: pre-implementation (2026-12-14)

Source product specification: [`specs/spec.md`](../spec.md). That document is the
authoritative, detailed requirements text, and every section reference (§N) below
points into it. This epic spec puts it into the `base:spec-template` structure,
records the decisions taken during validation, and splits it into stories.

## Problem

AI email companions try to serve every user through one fixed feature set and a
growing number of configuration screens. A user who wants a *personal* email
application has no clean, working, standards-based Thunderbird foundation to hand
to an external coding agent, which could otherwise turn plain-language
requirements into a tailored, installable extension. The repository is greenfield.
No extension, build, architecture, reference module or agent guidance exists yet.

## Solution

Build a small, working, MIT-licensed Thunderbird MailExtension (Manifest V3) in
vanilla TypeScript. It serves both as a useful reference application and as a
forkable skeleton:

- clean typed ports with replaceable adapters (model, agent, embeddings, vectors,
  records, MCP, mail, policy, jobs);
- five small, removable reference modules (agent chat, prompt filter, automatic
  classification, semantic search, inbox briefing);
- standard-API UI integrations, onboarding and settings;
- agent-facing documentation and skills;
- a reproducible build that produces a standalone XPI.

Application logic is testable without Thunderbird, Pi, MCP or IndexedDB. Behaviour
that only a real Thunderbird host can prove is verified by a recorded manual
checklist against a disposable profile.

## Scope

### In Scope

- Everything in §2.1 "MVP capabilities" and §14 acceptance criteria A01–A15, as
  made measurable in `acceptance-criteria.md`.
- Feasibility gate (§5.1, §6.1, §15.1). Pi Agent Core / Pi AI and the MCP TypeScript
  client are bundled and run in an extension context, or are replaced behind the same
  ports. The outcome is recorded in `docs/compatibility.md` and an ADR.
- Model access: Ollama (local), a configurable OpenAI-compatible endpoint, OpenAI and
  Anthropic. Generative and embedding configurations are independent.
- HTTP (Streamable HTTP) MCP client with header/bearer auth and a browser OAuth
  authorization-code + PKCE flow via `identity.launchWebAuthFlow`. The protocol logic
  is verified against local mock servers.
- IndexedDB record and vector stores with exact cosine search; resumable index jobs;
  an onboarding wizard (none / N / all, separate future-indexing choice).
- Docs (§12), seven skills, the UI catalogue (real screenshots where captured,
  otherwise clearly labelled conceptual mockups), the manual-verification checklist and
  its recorded results, third-party license notices, and packaging scripts.

### Out of Scope

- An automated disposable-profile Thunderbird integration harness (a script that
  launches real Thunderbird and drives the extension). It is deferred to a later epic
  or backlog item; the MVP uses a manual checklist (decision 2).
- Signing or listing on addons.thunderbird.net. Optional ATN unlisted signing is
  documented only (decision 1).
- Verified compatibility with any specific third-party remote MCP OAuth provider
  beyond what MV-5 records.

## Design Decisions

1. **Distribution: unsigned XPI installed from file.** We believe Thunderbird does not
   enforce add-on signing by default. S2 confirms this on the target ESR and Release and
   records it in `docs/compatibility.md`. Optional ATN unlisted signing is documented
   only. *(User decision, 2026-12-14.)*
2. **Host-only behaviour is verified manually.**
   - Behaviour that only a real Thunderbird can prove is verified by
     `docs/manual-verification.md` (the Checklist). This covers UI placement, tag
     folders, real events, identity after move or restart, and regular install.
   - The Checklist is run against a disposable profile with a throwaway local IMAP
     account and synthetic mail.
   - Logic is covered by unit tests with doubles.
   - An automated harness is out of scope.
   *(User decision, 2026-12-14.)*
3. **One epic, ordered by §15.** Each story carries its own docs and tests. *(User
   decision, 2026-12-14.)*
4. **The standalone XPI takes priority over Pi and the MCP SDK.** If a pinned release
   fails S2, a minimal browser-compatible implementation goes behind the same port. There
   is never a native companion.
5. **Default authorization policy (demo).**
   - Read-only mail and search tools are auto-allowed in interactive chat.
   - Tagging and MCP calls need **one confirmation per user-initiated action**. The
     prompt shows the tag and message count, or the MCP server and arguments.
   - The IMAP tag-sync notice is acknowledged once, and the acknowledgement is persisted.
   - The enabled example classifier applies only its example tag inside its scope,
     without a per-message prompt.
   - Background workflows get an explicit allow-list. Anything without a policy entry is
     denied.
   - Every `MailActions` and `McpClient.callTool` invocation goes through one
     policy-guarded gateway (`GuardedActions`). This applies to tools and to direct
     workflow code alike.
   - The default `MailActions` port has no delete, send or forward method.
6. **Reproducible build.** Two `npm ci && npm run package` runs in two fresh directories,
   from the same commit, OS and Node version, produce byte-identical XPIs. Entry order is
   normalized and the epoch is fixed.
7. **English-only MVP.** User-facing strings live in the UI modules.
8. **Validation.**
   - Tool input schemas are JSON Schema, both internal and MCP-discovered. They are
     validated with a CSP-safe, non-codegen validator that S2 chooses and records.
   - Internal domain types and model-output types use Zod.
   - TypeBox, if Pi needs it, is confined to the Pi adapter.
9. **Credentials** live in `browser.storage.local` under one namespace. The privacy doc
   states plainly that this is not an OS vault. Credentials never appear in logs,
   prompts, records, request bodies or the XPI.
10. **Module removability.** Removing a module means deleting `src/reference/<id>/` and
    its delimited block (`// <module:ID>` … `// </module:ID>`) in `src/composition.ts`.
    Modules contribute views, handlers, menus, settings sections and wizard steps through
    a typed `ModuleRegistration`. The Space shell renders only registered modules.
    Manifest entries are not module-specific; pages are generic shells.
11. **Saved searches are conceptual.** The catalogue shows them only as a manual user step
    or a conceptual image (§10.1).
12. **Attachments: access plus validated transfer.**
    - `MailAccess` lists and gets attachments.
    - A direct workflow example sends one attachment to an MCP tool.
    - Before the call it validates the destination server, attachment identity, MIME type
      and size limit.
    - The deduplication key is persisted before the call, and nothing is re-sent after an
      ambiguous outcome.
    *(User decision, 2026-12-14.)*
13. **Move and folder creation: adapter only.** `MailActions.move` and `createFolder` have
    an implementation, tests and optional permissions. They are not registered as a tool
    or used by a default workflow. *(User decision, 2026-12-14.)*
14. **Early in-host smoke.** In S2 the team attempts a one-off scripted smoke in the build
    VM: install Thunderbird, load a feasibility XPI under a virtual display, and capture
    console and CSP errors. This is a throwaway script, not a maintained harness. If it
    cannot work, the pipeline pauses for a short user-run smoke before S3. *(User
    decision, 2026-12-14.)*
15. **The permission table is data.** S2 records the table (API call → permission →
    required/optional) in `docs/compatibility.md`, and `check-xpi` compares the manifest
    against it. User-configured endpoints use `optional_host_permissions`
    (`https://*/*`, `http://localhost/*`, `http://127.0.0.1/*`). The exact origin is
    requested through `permissions.request()` from a user gesture in an extension page.
16. **Identity semantics.** Virtual-folder entries are never enumerated as sources.
    Copies in distinct real folders are distinct messages. Identical content is
    deduplicated only at the embedding layer, by content hash.
17. **Shared pieces live in `src/application`.** This covers indexing, the summaries
    cache, the job runner, tool and policy plumbing, and the onboarding and settings
    shells.
18. **Pi/MCP ACs are conditional on S2.** "Shipping adapter" means the Pi-based adapter
    if S2 recorded go, and the replacement otherwise.
19. **Live checks never gate.** `tests/live/` is informative only. Gating coverage comes
    from recorded-response tests and the MV rows. Recorded-response tests feed canned
    provider SSE or NDJSON bodies through a mocked `fetch`.
20. **A failed unsigned install escalates.** If unsigned install from file fails on a
    target channel, the epic escalates to the user rather than relaxing the requirement.
21. **Agents never author MV results.** The Checklist ships with steps and empty result
    templates. Results are human-entered and record the SHA-256 of the tested XPI. The
    one exception is the S2 in-VM smoke, which the team records as "automated smoke".

## Technical Approach

The suggested repository layout of §12 is used, with `src/domain`,
`src/application`, `src/adapters/{thunderbird,pi,embeddings,indexeddb,mcp}`,
`src/reference/{chat,filter,classification,semantic-search,briefing}`, `src/ui`,
`src/background` and `src/composition.ts`.

### Build

- Vite builds multiple entry points (event-page background, extension pages, message
  display script) into `build/`.
- `scripts/package.mjs` produces `dist/<name>-<version>.xpi` deterministically.
- `scripts/check-xpi.mjs` lints the XPI: manifest at the root, no `experiment_apis`,
  no source maps, fixtures, secrets or remote script URLs, and no `eval` or
  `new Function`.

### Ports

The ports are plain TypeScript interfaces in `src/domain`:

- `MailAccess` / `MailActions`
- `MailIdentityResolver`
- `ModelClient`
- `AgentRuntime`
- `EmbeddingProvider`
- `VectorStore`
- `RecordStore`
- `PromptExecutor`
- `ToolRegistry`
- `McpClient`
- `ExecutionPolicy`
- `JobStore` / `JobRunner`
- `ResultView`

In-memory test doubles live in `tests/doubles/` and are reused by contract tests that
run against both the double and the real implementation where feasible (fake-indexeddb
for IndexedDB).

### Mail identity

A `MailRef` holds:

- account id
- folder path
- RFC Message-ID, when present
- a fingerprint of date, from, subject and size
- the last seen numeric id

Reconciliation re-queries the current mailbox state. It yields exactly one of
`resolved`, `missing` or `ambiguous`, and only `resolved` permits an action.

### Native results

An extension-owned tag key (`$tbas_result` or similar collision-resistant key) is used.
A persisted projection ledger lists the messages tagged by each run, so cleanup removes
exactly those keywords even after an interruption. Results are shown via
`folders.getTagFolder()` and `mailTabs`.

## Stories

- **S1 — Build, manifest and packaging skeleton**: MV3 manifest, Vite build, packaging
  and XPI lint, reproducible build, license notices. Covers AC-BUILD-*.
- **S2 — Feasibility gate**: bundle and exercise Pi and the MCP client in an extension
  context; record signing and version findings. Covers AC-FEAS-*.
- **S3 — Domain ports, composition root, policy, records and tools**: covers
  AC-ARCH-*, AC-POL-*.
- **S4 — Model access and prompt execution**: covers AC-MODEL-*, AC-PROMPT-*.
- **S5 — Mail adapters and identity resolver**: covers AC-MAIL-*.
- **S6 — Prompt filter with native tag-folder projection**: covers AC-FILT-*, AC-TAG-*.
- **S7 — Agent chat**: covers AC-CHAT-*.
- **S8 — MCP client and auth**: covers AC-MCP-*.
- **S9 — Embeddings, vector store and index jobs**: covers AC-EMB-*, AC-JOB-*.
- **S10 — Onboarding wizard and settings**: covers AC-ONB-*, AC-SET-*.
- **S11 — Semantic search**: covers AC-SRCH-*.
- **S18 — Platform primitives consolidation** (added 2026-12-15, runs after S11): covers
  AC-CONS-1..6. See Amendments, "2026-12-15: course correction".
- **S19 — Codebase hygiene and agent-readable architecture** (added 2026-12-15, runs after
  S18): covers AC-CONS-7..12.
- **S12 — Automatic classification**: covers AC-CLS-*.
- **S13 — Inbox briefing**: covers AC-BRF-*.
- **S14 — UI integrations (Space, toolbar, context menu, inline panel)**: covers AC-UI-*.
- **S15 — Agent-facing docs, skills and UI catalogue**: covers AC-DOC-*.
- **S16 — Release: module-removal matrix, compatibility record, release XPI**: covers
  AC-REL-*.

## Acceptance Criteria

See [`acceptance-criteria.md`](./acceptance-criteria.md).

## Relationship to Other Epics

- None. This is the first epic in the repository. A future epic will add an automated
  real-Thunderbird integration harness (see Out of Scope).

## Non-Goals

Everything listed in §2.2 is a non-goal, namely:

- a browser simulator or a web reproduction of Thunderbird;
- a bundled Qdrant or other heavyweight vector database;
- a native companion process, a bundled Node.js runtime, a Docker requirement, or any
  mandatory backend;
- building or hosting the external coding agent;
- an MCP server, or stdio MCP subprocesses;
- bundled model weights or in-extension inference;
- a visual workflow editor or a generic app builder;
- feedback learning or prompt optimization;
- Experiment APIs in the default XPI;
- project-hosted accounts, telemetry, synchronization or inference.

## Amendments

### 2026-12-14: identity of a copy made after a ref was issued (AC-MAIL-2 row 7, AC-INV-5)

The resolver cannot tell "the original was moved" from "the original was deleted and a copy made after the ref was
issued remains": both leave one message with the ref's Message-ID and fingerprint. Row 2 (a single account-wide match is
a move) and row 7 (a surviving copy is not the deleted one) therefore hold for copies that existed when the ref was
issued, which `MailRef.copies` records, and not for a copy made after issue. For a ref without `copies` (not probed, or
stored before the field existed) the resolver fails closed: a folder miss is `ambiguous`, never `moved`.

Decision (user, 2026-12-14): the remaining case is an accepted limitation, chosen over tracking `messages.onCopied`/
`onMoved`/`onDeleted` events (state that must survive event-page suspension) and over failing closed on every folder miss
(which would make move tracking, row 2, useless). Rationale: the message acted on has the identical Message-ID and
fingerprint, so the action never lands on a different email. Revisit with events if a destructive-class action is added.
AC-INV-5's generator excludes exactly this sequence, a copy made after issue together with the deletion of an original
(in either order); every other sequence is generated.

Content-identical copies that trade folders are indistinguishable from mailbox state; acting on the identical copy that now
occupies the ref's folder (with an unchanged copy count) is accepted. AC-INV-5 asserts this precisely: when an action
touches a message other than the one the ref was issued for, that message sits in the ref's folder at action time and the
class's live copy count equals `ref.copies` (for a class that gained a copy after issue, the count has changed by definition,
so only the folder condition applies). A ref whose message is deleted between the listing and the copy probe is issued
with `copies: 0` (probed, and the message itself was not seen), which the resolver never resolves; a ref without `copies`
(never probed: listings, new mail, selections) resolves only in its own folder, and a folder miss is `ambiguous`.
*(Implementation note (S11 r5): wording aligned with the implementation; not a new decision. See below.)*

Decision (user, 2026-12-14, second question): move-then-copy is part of the same accepted limitation. The original is
moved out of the ref's folder and an identical copy is then made back in it; the action lands on that copy while the
original survives elsewhere. Same rationale: identical Message-ID and fingerprint, never a different email.

### 2026-12-15: copy evidence vs. folder scope (AC-ONB-7, AC-EMB-5)

AC-ONB-7 limits enumeration to the selected folders; AC-EMB-5 requires refs of moved indexed messages to be updated, which
needs a copy count across the account. Decision (user, 2026-12-15):

- A per-message header lookup by Message-ID (`messages.query({accountId, headerMessageId})`), which returns only the
  copies of a message the user already selected and lists no folder, is **not** "enumeration" under AC-ONB-7. Indexing
  records copy evidence this way, so moves of messages with a Message-ID keep being tracked (AC-EMB-5 holds for them).
- For a message **without** a Message-ID, nothing lists folders outside its own: no fingerprint copy count, and no
  account-wide fallback in the identity resolver on a folder miss. Its ref carries no copy count, so a later move resolves
  `ambiguous` (fail closed) and the scan leaves the vector in place. This is an accepted limitation of AC-EMB-5.
- Consequence for AC-INV-5 and the 2026-12-14 limitation above (recorded by the implementation, not a new decision): a ref
  without a Message-ID has no copy count to compare, so the "unchanged copy count" condition cannot be applied to it. Where such
  a message sits in its own folder with exactly one fingerprint match, the action lands on that message, which is always an
  identical email (same date, sender, subject and size), never a different one; the identical-copy cases of the 2026-12-14
  amendment (copies that trade folders, a copy that moves into the folder of a deleted original) are therefore acted on for
  such refs where a ref with a count would be `ambiguous`. A folder miss stays `ambiguous`, never `moved`.

### Implementation note (S11 r5): `copies: 0` vs. an absent `copies` (AC-MAIL-2, AC-INV-5)

Recorded by the implementation, not a new decision. The 2026-12-14 sentence "issued without `copies` ... so it fails closed"
could not be implemented with an ABSENT count: listing refs, new-mail refs and selection refs carry no count either and must
keep resolving in their own folder. The distinct value `copies: 0` therefore means "probed, and the message itself was not
seen" (the same-session observation rule): the resolver never resolves such a ref. An absent `copies` means "never probed"
and resolves only in its own folder; a folder miss is `ambiguous`. For a `copies: 0` ref whose message is still there (its
numeric id changed between the listing and the probe), see the S11 r6 note below.

### Implementation note (S11 r6): a `copies: 0` ref stays unresolvable until a job re-issues it (AC-MAIL-2 row 7, AC-INV-5)

Recorded by the implementation, not a new decision. A probed ref whose own id was not observed (`copies: 0`) stays
unresolvable until a job re-issues it: a rebuild lists the message again and probes it in the same session, which gives it a
new ref under the normal observation rule. There is no inference-based repair. The round-5 scan repair (re-issue the ref
when one header lookup sees exactly one identical message) is removed: that lookup cannot tell "the numeric id changed" from
"this copy was deleted and an identical copy survives". In another folder that would resolve the ref to the survivor, which
row 7 forbids. In the same folder it is the twin case. So a sticky `copies: 0` after a numeric-id change is an accepted
fail-closed limitation: the message shows as ambiguous until the job is rebuilt (docs/compatibility.md "Mail adapters").

### 2026-12-15: coverage notice when only new mail is indexed (AC-SRCH-2)

When the active embedding space has vectors but no initial-indexing job, there is no count of eligible messages. This is the normal state after setup with "no initial indexing, future indexing on". Getting such a count would mean enumerating the selected folders. Decision (user, 2026-12-15): in this case the search view shows "x messages indexed (new mail only)" together with an offer to index existing mail. Results are still shown. Every other partial, running or cancelled state keeps "x of y eligible messages indexed".

### 2026-12-15: course correction, adding stories S18 and S19 (AC-CONS-*)

Decision (user, 2026-12-15): add refactoring to course-correct after the remediation rounds of S10 and S11. The analysis, the data
and the hypotheses are in [`course-correction-2026-12-15.md`](./course-correction-2026-12-15.md).

In short, 59 of the 83 Codex P1 findings since S3 round 6 fall into four families:
- lifecycle invalidation;
- egress authorization;
- stale view / concurrent command;
- multi-step atomicity / conditional writes.

Each family recurs across four to six stories. The cause is that each is enforced at individual call sites by one of at least
12 overlapping mechanisms, not by a single primitive.

Two behaviour-preserving stories are inserted after S11 and before S12:
- **S18, Platform primitives consolidation (AC-CONS-1..6):**
  - four primitives (lifecycle scope, egress authorization, versioned command, conditional transaction) replace the ad-hoc
    mechanisms;
  - a background module host is extracted from S11's search host, and S12 and S13 build on it;
  - `indexing-service.ts` is split.
- **S19, Codebase hygiene and agent-readable architecture (AC-CONS-7..12):**
  - tests are named by behaviour;
  - `docs/architecture.md` is restructured into a short normative part plus a history document;
  - a file-size budget and an unused-code check;
  - the deferred findings are re-triaged so that S16 keeps only release items.

Neither story adds a feature. A known gap that a primitive closes is listed with its own test.

Decision D1 (user, 2026-12-15): make a checkpoint commit to `master` once S11 is accepted and before S18 starts.

Decisions D2 and D3 (user, 2026-12-15, at S11's acceptance):
- **D2:** a Codex P1 in code owned by an already-accepted story does not block the current story unless it falls into a
  blocking harm class. It is routed to S18 or S19, or to the owning story's carry-over, as required.
- **D3:** the blocking harm classes, anywhere in the code, are:
  - (a) data sent without the current consent or to an unapproved destination;
  - (b) user data lost or corrupted;
  - (c) an action applied to the wrong message;
  - (d) credential exposure;
  - (e) a core flow broken in normal single-user use.

  Other interleavings are recorded as required follow-ups.

S11 was accepted under these rules, with one Codex P1 in S9 code: skipped messages are recounted on resume, with no egress
and no data loss. It was routed to S18.

D4, a convergence check after 4 rounds, is still open.

### Amendment — sequential S18 refactoring

The user approved the narrower split below in place of the earlier universal migration.
The numeric IDs retain compatibility with the story schema. The original course correction
remains historical evidence. Keep D2/D3 and the existing review process. D4 was not adopted.
Use focused mutation checks on the new mechanisms and retain existing conditional writes
and displayed-state checks. S19 follows this sequence. S12 and S13 consume it.

- **S18a (S18)** Job authority and concurrency. Register job handlers with their own authority. Share the runner concurrency limit and wake alarm across kinds. Index controls, enumeration, cancellation and deletion must affect only index jobs. Global clearing still stops and removes all kinds. Test mixed jobs, including restart, paused work and isolation of permissions.
- **S18b (S20)** Operation lifecycle. Abort affected work synchronously at clear, prevent new sends and late results, drain owned work and release registrations. Clear index affects search and indexing. Clear all also stops prompts, agents and MCP calls and prevents late log writes. Preserve timeout when an external promise ignores abort. Test cancellation during awaits and after release.
- **S18c (S21)** Background model authorization. Check workflow activation, revision, scope, current mail permission and destination on each unattended generative send including retries, preserving host checks for all transports. Exercise both prompts and agents. Ordinary background agent requests remain refused. Bind unattended tagging to the approved tag and messages. Deny a different extension tag and out-of-scope targets.
- **S18d (S22)** Independent new-mail subscriptions. Capture consent separately per subscriber at arrival. Check eligibility before pagination and between pages, read each page once and isolate subscriber failures and revocation. Test zero continuation without eligible consumers, overlapping scopes and a change during pagination. Keep durable enqueue before model work.
- **S18e (S23)** Background module host. Reuse lifecycle, timeout, cancellation, request registration, trusted routing and settlement for search and a second test consumer. Keep page access read-only. Preserve search tests and truncate queries at a Unicode boundary.
- **S18f (S24)** Indexing service decomposition. Keep the indexing facade. Separate start and batch execution, selection and recovery, scan, coverage and maintenance. Count skipped messages once across resume, deduplicate explicit references before limiting, and count other spaces from a consistent snapshot. Preserve coverage without mailbox enumeration. Verify the assembled chain and ESR smoke.

### Amendment — 2026-12-16: re-plan after S12 (S25)

S12 was accepted after 6 review rounds (5 under the cap plus one exception allowed by an escalation ruling). The Codex P1s were again mostly consent and lifetime races. That trips the course-correction §5.4 tripwire ("5 or more, mostly on A–D: the primitives are incomplete; stop and re-plan"). The user chose to insert a behaviour-preserving platform story, S25, before S13. S25 completes the approval primitive: an approval identity that is never reused across Clear all, a live check of every dependent permission before each unattended send, host-level tracking of in-flight mutations for Clear all, and a failure-safe listener update. It also closes the remaining S12 follow-ups. The ACs are AC-CONS-13 to AC-CONS-17.

### Amendment — 2026-12-16: review bar after S25 (D4 adopted), S26

S25 was accepted after 6 rounds: 5 rounds plus one exception granted by a ruling. Each round found less severe and less reachable problems, but Codex never reached zero. The user decided:

- **D4 is adopted, with D3 as the stopping rule.** From S13 on, a story is accepted when the Opus reviewer is clean and a ruling finds no remaining Codex finding in D3 (a)–(e). Every other Codex finding becomes a required follow-up in `deferred_review_findings`. It does not trigger another round.
- **Cap authority stays as before.** At the 5-round cap, a top-tier ruling agent may allow one narrow extra round per story.
- **S26 is inserted before S13.** It is a test-only story: an enumeration test of approval transitions against approval readers (AC-CONS-18).

## Amendment — 2026-12-17: hardening story S27 before S16

After S15, S16 (the release story) carried 23 required follow-ups. 19 of them were code
fixes from S12 to S15. The user chose to insert S27 (platform hardening follow-ups,
AC-HARD-1 to AC-HARD-7) before S16, so that the release covers code that already has
those fixes. The four removal-test robustness follow-ups from S15 stay in S16, which
builds the AC-REL-1 removal matrix. The review bar is still D4 with the D3 stop rule.

### Amendment — 2026-12-17: what "classified exactly once" means (AC-INV-4, S17 review)

Recorded by S17, round 1, on the review's request. AC-INV-4 counts classifications, not model calls. A message is
classified when the classifier completes for it: its verdict is stored and, when it needs attention, its tag is written.
That happens exactly once per in-scope message across runner restarts. A model call that a restart cuts short has
produced no classification, so the message may be asked again. It may be asked again once for each restart that found
its call in flight, and never otherwise. A later redelivery of a classified message asks nothing.
