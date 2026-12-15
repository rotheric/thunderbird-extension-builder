# Course correction after S11: findings, hypotheses and a refactoring plan

- **Date:** 2026-12-15, written during S11 remediation round 7.
- **Status:**
  - The refactoring was approved by the user on 2026-12-15 ("throw in some refactoring … in order to course correct"). It is planned below as stories S18 and S19, which run between S11 and S12.
  - The process changes in §5.3 are proposals that need the user's decision.
- **Data cut-off:** Codex and Opus reviews up to and including S11 round 6.
- **Referenced from:** spec.md, Amendments, "2026-12-15: course correction".

---

## 1. Summary

The epic is producing working, well-tested code. But each story now costs many review-and-fix rounds:

- S10 took 14 rounds.
- S11 is in round 7.
- 55 rounds have been completed in total over S1–S11.

The code also carries the marks of the process that produced it. Three hypotheses explain most of the cost.

1. **Most serious findings are instances of a few platform rules that the platform does not enforce in one place.**
   - Of the 83 serious (P1) findings Codex reported in the review rounds whose logs survive (S3 round 6 onwards), 59 (71%) fall into four families:
     - an operation outlives the thing that should end it;
     - data is sent without the current consent or destination;
     - a command built from an outdated page is applied to newer state;
     - a multi-step store change can interleave or fail partway.
   - Each family recurs across four to six stories.
   - Each time, it was fixed at the call site where Codex happened to look. The next review then found the next call site.
2. **The acceptance signal "Codex reports no P1" is noisy.** Codex reports about five findings per review, whatever the size of the code base. Its severity for the same issue flips between P2 and P1 from one review to the next. "No P1" therefore means "none of the five reported items was rated P1", not "the code has no P1-class problem left".
3. **The process itself adds cost.**
   - Nothing is committed, so every review covers the whole project. Problems in accepted stories therefore surface inside unrelated stories.
   - Some fixes added new features, which produced new findings.
   - Knowledge is recorded as a chronological log rather than as rules.

**Course correction:**
- Two behaviour-preserving stories before S12:
  - S18 consolidates the four families into four small platform primitives and extracts a reusable background host for modules.
  - S19 restores codebase hygiene: tests named by behaviour, a short normative architecture document, file-size budget, unused-code check, and re-triage of the 39 findings deferred to S16.
- Four process changes, which need the user's decision (§5.3).

---

## 2. What happened: the data

### 2.1 Remediation rounds per story

| Story | Rounds | Deferred findings | Adjacent fixes (changes in other stories' code) |
|---|---|---|---|
| S1 Build and packaging | 5 | 5 | 0 |
| S2 Feasibility gate | 3 | 3 | 2 |
| S3 Ports, composition, policy | 8 | 6 | 2 |
| S4 Model access, prompt execution | 4 | 4 | 5 |
| S5 Mail adapters, identity | 2 | 5 | 3 |
| S6 Prompt filter, tag projection | 3 | 7 | 2 |
| S7 Agent chat | 3 | 4 | 2 |
| S8 MCP client and auth | 3 | 5 | 9 |
| S9 Embeddings, vector store, jobs | 4 | 5 | 4 |
| S10 Onboarding and settings | **14** | 8 | 3 |
| S11 Semantic search (in progress) | **6** so far | 0 | **22** |
| **Total** | **55** | **52** | 54 |

- A fix round took between 12 and 33 minutes of architect time in S11 (rounds 2–6, measured).
- Each round is followed by an Opus review (about 3 minutes) and a Codex review.
- S11 has made 22 changes in code owned by other stories, which is the highest of any story.

### 2.2 Codex reports a roughly fixed number of findings per review

- There are 50 Codex review logs, from S3 round 6 to S11 round 6. Together they contain 259 findings.
- That is a mean of 5.2 per review (range 3–11, median 5).
- The number does not grow with the code base: the test suite grew from 312 tests at S3 to 2,808 now, and findings per review stayed level.
- It does not fall with repeated rounds on the same story. S10's per-round P1 counts were 3, 4, 3, 4, 3, 2, 2, 3, 1, 2, 2, 2, 1, 2, 0, which is no decay until the last round.

This is the pattern of a reviewer that reports its top few findings, not an exhaustive list.

### 2.3 Where the P1s were: the current story's code or older code

Each P1 was attributed to the story that created the file it points at, using `files_created` in each story's `result.json`.

| Reviewed story | P1s | In files created by this story | In files created by an earlier story |
|---|---|---|---|
| S3 | 5 | 4 | 1 |
| S4 | 6 | 4 | 2 |
| S5 | 3 | 2 | 1 |
| S6 | 3 | 2 | 1 |
| S7 | 5 | 2 | 3 |
| S8 | 8 | 5 | 3 |
| S9 | 10 | 9 | 1 |
| S10 | 34 | 17 | 16 (1 unattributed) |
| S11 | 9 | 3 | 6 |
| **All** | **83** | **48** | **34 (41%)** |

File attribution is an upper bound for "older code", because a story often adds code to an older story's file. For S11 I also classified the code itself by hand:

- **4 P1s in S11's original code:** the search view, the scan's re-keying, and search versus clear (twice).
- **2 P1s in code that S11's own fix rounds added:** the automatic old-index pruning.
- **3 P1s in earlier stories' code:** S10's MCP tool selection, S10's settings Retry, and S5's copy probe.

### 2.4 What the P1s were about: eight families

Every one of the 83 P1s was assigned to one family. The full list is in Appendix A.

| Family | Meaning |
|---|---|
| **A Lifecycle invalidation** | An operation keeps running, or its result is used, after something that should end it: Clear index, Clear all, an MCP disconnect, revoked authority, or a changed configuration. |
| **B Egress authorization** | Data is (or would be) sent to a destination, a folder scope or under a consent that differs from what the user approved at that moment, or without the required permission. |
| **C Stale view / concurrent command** | A command built from what a page displayed is applied to newer stored state: a second tab, a double click, a rerun. |
| **D Multi-step atomicity / conditional writes** | A read-then-write or a multi-step persistence can interleave with another writer or fail partway. |
| **E Mail identity** | A reference can resolve to the wrong message. |
| **F Cancellation / liveness** | Cancel or a timeout does not stop work, or work can hang. |
| **G Security boundary / input validation** | Credential leakage, a boundary bypass, unsafe input. |
| **H Functional correctness** | Wrong behaviour in the normal single-user path, or untrue UI text. |

| Family | S3 | S4 | S5 | S6 | S7 | S8 | S9 | S10 | S11 | Total |
|---|---|---|---|---|---|---|---|---|---|---|
| A | 1 | · | · | · | 1 | 2 | 2 | 5 | 2 | 13 |
| B | · | 2 | · | · | · | · | 3 | 16 | 1 | 22 |
| C | · | · | · | 1 | 1 | 3 | · | 2 | 3 | 10 |
| D | · | · | · | · | · | 2 | 2 | 8 | 2 | 14 |
| E | · | · | 2 | · | · | · | · | 1 | 1 | 4 |
| F | 2 | 1 | · | 1 | · | · | 1 | · | · | 5 |
| G | 2 | 1 | 1 | · | 1 | · | 2 | 1 | · | 8 |
| H | · | 2 | · | 1 | 2 | 1 | · | 1 | · | 7 |
| **All** | 5 | 6 | 3 | 3 | 5 | 8 | 10 | 34 | 9 | **83** |

Two readings:

- **Classic bugs (F, G, H) were found early and then mostly stopped.** They account for 20 P1s, 15 of them in S3–S8.
- **The interleaving families (A–D) took over once the project gained background work, persistence and multi-page UI.** That happened with S8 (MCP), S9 (indexing) and S10 (onboarding). In S10 they are 31 of 34 P1s; across all stories they are 59 of 83.

S12 (background classification on new mail), S13 (briefing) and S14 (UI integrations) add more of exactly that.

### 2.5 Recurring findings and severity flips

- **The same issue was rated P2, then P1, then P2, then P1.** It concerns MCP tool selection from an out-of-date settings tab:
  - S10 round 12: P2, "Prevent stale MCP tool selections from overwriting newer edits".
  - S10 round 13: P1, "Bind MCP tool revisions to the displayed server snapshot".
  - S10 round 14: P2, deferred to S16 as required.
  - S11 round 2: P1, "Prevent stale settings tabs from re-enabling disabled MCP tools".
- **A deferred Opus finding returned as a Codex P1.** Opus rated "Remove model / Remove server / Disconnect from a stale tab" severity 3 in S10 round 14, and it was deferred to S16. It came back as a Codex P1 in S11 round 3 ("Keep MCP removal bound to the displayed server configuration").
- **The same defect re-flagged in a later story:**
  - Credential redaction with escaped quotes: S3 round 6 and again S5 round 2.
  - Optional host permissions for model endpoints: S6 round 1 and again S7 round 2.

Codex does not see the backlog or the accepted decisions. A deferred P2 is therefore not settled: under a "no P1" bar it can return as a P1 in any later story.

### 2.6 Findings caused by fixes

- **Automatic pruning of old-model vectors.** It was added in S11 rounds 2–3 to address unbounded storage growth. It produced two Codex P1s in round 4, and was removed in round 5.
- **Re-observation of `copies: 0` refs.** Opus proposed it in round 4 and the lead adopted it into the round-5 brief. In round 5 it broke the S5 rule that a deleted copy must never resolve to a surviving copy elsewhere (AC-MAIL-2 row 7, an Opus severity-5 finding). It was removed in round 6.

Both times, a remediation round added a feature, and the feature became the next round's problem. Removing it, so the code fails closed, converged immediately.

### 2.7 State of the code base

| Measure | Value |
|---|---|
| Source | about 21,000 lines in `src/` (23% comment lines) |
| Tests | about 35,900 lines in 186 test files; 2,808 passing, 14 skipped (live provider checks) |
| Files over 600 lines | `indexing-service.ts` 1,526 · `job-runner.ts` 1,033 · `settings-view.ts` 861 · `composition.ts` 729 |
| `IndexingService` | about 20 public methods covering job start, consent cancellation, clear, batch, scan, coverage and old-index removal; the file holds three classes |
| Change-detection identifiers | `revision` 175 · `generation` 156 · `epoch` 144 · `version` 40 · `counter` 34 · `signature` 32 · plus `spaceKey`, `vectorVersion`, `stamp`, `toolsEpoch`, `drawEpoch` and more |
| Distinct "has this changed since I looked?" mechanisms | at least 12, listed below |
| Refusal vocabulary | `'clearing'` 39 · `'stale'` 35 · `'cleared'` 17 · `'changed'` 13 · `'gone'` 11 · `'permission_needed'` 10 · `'busy'` 8 · `'superseded'` 3 · `'conflict'` 3; five different "stale" error classes |
| Tests named after review rounds | 20 files, 2,703 lines, about 139 test cases (`round12-consent.test.ts`, `settings-round9.test.ts`, `remediation-r3.test.ts`, …) |
| `docs/architecture.md` | 793 lines: S11 section 205 lines, "Egress and consent invariants" 442 lines, 24 numbered defect classes |
| Defect-class numerals cited in source comments | more than 100, e.g. `(v)` 28 times, `(xviii)` 10 times |
| Deferred findings | 52 in total; **39 target S16** (the release story); 17 are marked required |
| Git | **0 commits.** The whole project exists only as untracked files in the working tree. |

The "has this changed?" mechanisms, by family:

- **Family A:**
  - the clear latch, with `held()` and its generation (`observeClear`);
  - the indexing generation;
  - per-feature AbortControllers;
  - `keepAliveWhile`;
  - `cancelAll` loops.
- **Family B:**
  - the future-indexing consent `{epoch, destination, folders}`, checked at arrival, at submit, at batch start and at every egress;
  - `expectedDestination` parameters;
  - `DestinationChangedError`;
  - `#stillInScope`.
- **Family C:**
  - the MCP revision (configuration, discovery, tools, enabled set, credentials counter);
  - `shownRevision`;
  - the model signature;
  - the job-control expected status;
  - `activeSpaceKey`;
  - the onboarding review snapshot;
  - page redraw epochs.
- **Family D:**
  - `replaceIf` with `vectorVersion`;
  - JobRunner guarded updates;
  - the `JobHold.previous`/`placedAt` compare-and-set;
  - `setMany`.

Each mechanism is correct for the race it was built to close. They overlap and they don't share code, and each comes with its own refusal word and its own UI handling.

### 2.8 What is sound, and is not cruft

- **Every fix is backed by a test that failed without it.** The architects proved this by reverting each fix from scratchpad copies. These are real regression guards.
- **Several structural rules are good design:**
  - one egress gate (E1);
  - read-only pages (E3′);
  - index writes that check and write in one transaction (`replaceIf`, rule xxi);
  - destructive actions that need direct evidence or explicit consent (rule xxiv).
- **The reference modules are thin.** Chat is 699 lines, the prompt filter 649 and semantic search 340, and they carry little guard logic. The complexity sits in the application layer, which is the right place for it.
- **No leftovers of the removed features were found.** A search for `reobserve`, `SCAN_REOBSERVE`, `retainedSpace`, `pruning` and "removed automatically" finds nothing in `src/`.
- **Almost no source comment refers to a fix round:** one in `html-text.ts`.

### 2.9 Corrections to what I told you earlier today

- I said "about half of S11's serious problems were in S5 or S10 code". The correct figure is **3 of 9** Codex P1s. Two more were caused by S11's own fix rounds, and four were S11's original code.
- I said 13 test files are named after rounds. The correct figure is **20**.
- I said that agents customising modules "must respect many rules". That is mostly wrong for the existing modules, which are thin (§2.8). It is right for modules that start background work of their own, which is exactly what S12 and S13 do, and for anyone changing the platform layer.
- I said leftover code from the removed features is "likely". A search found **none** (§2.8). S19 still runs a general unused-code check.

### 2.10 Method and data gaps

- **Sources:**
  - Codex review outputs saved in the session scratchpad (`codex-s<story>-r<round>.md`);
  - `result.json` of every story (`remediation_rounds`, `files_created`, `deferred_review_findings`, `adjacent_fixes`);
  - `baseline.json` test counts;
  - `grep` and `wc` over `src/`, `tests/` and `docs/`.
- **Missing data:** the Codex logs for S1, S2 and S3 rounds 0–5 are not in the scratchpad, so their P1s are not counted. Opus findings are not part of the P1 tables, except where named.
- **Subjective step:** the family assignment in Appendix A is my own judgement, made from the finding titles and texts. Some findings could sit in two families (for example "copy probes within the selected scope" is B or E); I picked the one whose fix it needed.
- **Line counts:** counts taken while round 7 was running may differ by a few lines from the final state.

---

## 3. Hypotheses

Each hypothesis states the evidence, what speaks against it, and what result would refute it.

### H1: The review loop is discovering missing platform primitives one call site at a time

**Claim.** Families A–D are four cross-cutting rules: lifecycle invalidation, egress authorization, versioned commands and conditional writes.

- Each is documented in `docs/architecture.md`, as E1, E2/E2′, E4, the MCP selection authority and rules (vii), (xv), (xxi) and (xxii).
- Each is enforced at individual call sites rather than by one primitive that every call site must use.
- A reviewer that samples a few findings per pass finds the next unprotected call site each time.
- The loop converges on a family only once a structural rule covers all its call sites. Fixing one call site never makes it converge.

**Evidence.**
- 71% of P1s fall into A–D, and each family recurs in four to six stories (§2.4).
- At least 12 overlapping mechanisms exist, with nine refusal words (§2.7).
- Where a structural rule was introduced, its sub-problem stopped recurring:
  - conditional re-keying in S11 round 2: no further re-key P1;
  - the clear generation in round 3: no further "clear finished mid-search" P1.
- The family then reappeared in another aspect that the rule did not cover: in round 6, a search still sends its query after a clear has started, which round 7 fixes for search only.

**Against.**
- Some A–D findings were genuinely local and would not have been prevented by a primitive, for example onboarding's specific rollback order.
- A primitive does not remove the need to apply it correctly.

**Prediction.** If S12 and S13 are built on today's mechanisms, their reviews will again be dominated by A, B and D. S12 runs a background classifier on new mail, which calls the model and writes tags. S13 calls the model over mail.

**Refuted if:** after S18, S12 or S13 still needs five or more rounds and A–D still make up most of its P1s.

### H2: "Codex reports no P1" is a noisy stopping rule

**Claim.** Codex returns a bounded top-N list (about five) with stochastic severity. "Zero P1" therefore happens when the top five are all rated P2 or lower. It does not mean the pool of P1-class issues is empty. Deferring a P2 does not settle it.

**Evidence.**
- 5.2 findings per review, flat across code size and round count (§2.2).
- The same issue was rated P2, P1, P2 and P1 in consecutive reviews (§2.5).
- S10 was accepted with zero P1 in round 14; two S10 issues then came back as P1s in S11 rounds 2 and 3.

**Against.** Codex's P1s have been real. I have not seen a fixed P1 that turned out to be a false alarm. The signal has high precision; the problem is recall and severity stability.

**Cheap test (experiment X1).** Run Codex twice on the same, unchanged tree right after S11 is accepted, and compare the two lists.
- High overlap would weaken H2.
- Low overlap, or different severities for the same item, would confirm it.

### H3: Whole-tree review places cross-story findings into whatever story is current

**Claim.** With nothing committed, `--scope working-tree` reviews all about 57,000 lines every time. Problems in accepted stories surface inside the current story's rounds. There they are fixed as narrow patches under that story's brief, without the owning story's design context, and they make the round count unpredictable.

**Evidence.**
- 41% of P1s (upper bound) are in files from earlier stories (§2.3).
- S11 made 22 changes to other stories' code.

**Against.** These findings were real, so the effort was not wasted, just misallocated. A review limited to the story's diff would have hidden them.

**Implication.** Keep finding them, but route them to the place where they can be fixed structurally: S18, S19 or the owning story's carry-over. Do not block the current story on them (decision D2).

### H4: Remediation that adds features creates the next round's findings

**Evidence.** Both cases are in §2.6: automatic pruning, and re-observation. Both were removed, and convergence followed.

**Implication.** Fix rounds must not add features. When a fix would need one, prefer failing closed or removing code, and record the limitation. The lead adopts this rule now (R1, §5.2).

### H5: Knowledge is recorded as a log, against the epic's goal of an agent-customisable skeleton

**Evidence.**
- `docs/architecture.md` is 793 lines, organised by story.
- It defines 24 numbered defect classes, cited more than 100 times in source comments as Roman numerals.
- There are 20 round-named test files (§2.7).

**Effect.**
- An agent customising this project has to read about 800 lines and decode numerals before it knows which rules apply.
- A developer looking for, say, the consent tests has to know which fix round wrote them.

**Against.** S15 (agent-facing docs and skills) could write a summary for agents. But it would summarise a log; it is cheaper to restructure the source document once (S19).

### H6: The S16 backlog will turn S16 into the next S10

**Evidence.**
- 39 of 52 deferred findings target S16, and S16 is also the release story.
- Most of those items belong to families A–D.

**Implication.** Re-home them:
- S18 resolves or obsoletes the A–D items.
- Items that belong to a specific story go there.
- S16 keeps only release items (S19).

### H7: There is no safety net for a large refactor

**Evidence.**
- 0 commits in the repository.
- In S10 round 14 an agent truncated `src/ui/page-actions.ts` to 0 bytes. It was recovered only from scratchpad copies and a transcript.

**Implication.** A behaviour-preserving refactor of the application layer should start from a commit, so it can be diffed, reviewed against the commit and reverted (decision D1).

---

## 4. Course correction: two new stories

### 4.1 Overview

- **Order:** S1–S11, then **S18**, then **S19**, then S12–S17. S12 and S13 depend on S18.
- **Why primitives first, hygiene second:**
  - Moving tests, rewriting the architecture document and the unused-code check are each done once, after the primitives exist and the old mechanisms are gone.
  - Splitting `indexing-service.ts` happens inside S18, along the lines the primitives draw.
- **No new features in either story.** Where applying a primitive uniformly closes a gap that is already known (a deferred finding, or an item from S11 round 7's egress-during-clear sweep), the closure is listed and has its own test.

### 4.2 S18: Platform primitives consolidation (owning module: `application`)

**Goal.** Replace the ad-hoc mechanisms of families A–D with four small primitives that have one owner each. Extract the background module host that S12 and S13 will build on.

**Scope.**

1. **Inventory first.** List every mechanism that belongs to families A–D: file:line, family, the race it closes, and its target primitive. Record it in `result.json` and in the architecture document.
2. **Four primitives.** The names and APIs below are indicative; the architect decides.
   - **Lifecycle scope (A).** An operation opens a scope that subscribes to the lifecycle events that must end it: clear-index, clear-all, consent withdrawn, endpoint changed, MCP server disconnected.
     - An event aborts every subscribed scope synchronously, when the event starts.
     - Every await inside the operation observes the scope's signal.
     - Closing a scope waits until all work started under it has settled.
     - It replaces the clear-generation checks at call sites, the per-feature AbortControllers, the `cancelAll` loops and the separate `keepAliveWhile` bookkeeping.
   - **Egress authorization (B).** When a user-approved operation starts, it captures what was approved: destination, consent epoch, folder scope and permission. That snapshot travels with the work to the single egress gate (E1).
     - The gate re-checks the snapshot immediately before every send, retries included.
     - It replaces the consent checks scattered across arrival, submit, batch start and `#egress`, the `expectedDestination` parameters and `#stillInScope`.
   - **Versioned command (C).** A page reads `{value, version}` once.
     - Every command that changes stored state carries the version it was built from, and is applied as a compare-and-set under the resource's serializer.
     - There is one refusal (`stale`, with a reason) and one UI path for it: a notice plus a refresh.
     - It replaces the MCP revision plus credentials counter, `shownRevision`, the model signature, the job-control expected status, `activeSpaceKey` and the onboarding review snapshot.
   - **Conditional transaction (D).** A write that depends on a read checks and writes in one store transaction. This generalises `replaceIf`.
     - Multi-store sequences use one documented pattern: a hold plus a compare-and-set, as `JobHold` does.
     - Unconditional writes remain only where they are documented as blind writes, such as Clear all.
3. **Background module host.** Extract it from S11's `SearchHost`: request registration under a lifecycle scope, egress authorization, timeout, and "all work settled before the scope is released". Semantic search runs on it unchanged. S12 and S13 build their hosts on it, which fulfils the E3′ host requirement already recorded for S12.
4. **Split `indexing-service.ts`** along its responsibilities: job start and batch, scan, coverage, old-index removal. The public behaviour stays the same. Split `job-runner.ts` too if the primitives make that natural.
5. **Migrate every call site** to the primitives and delete the replaced mechanisms.

**Out of scope:** new features, UI changes beyond handling the unified refusal, any S12 work.

**Acceptance criteria:** AC-CONS-1 to AC-CONS-6 in `acceptance-criteria.md`.

### 4.3 S19: Codebase hygiene and agent-readable architecture (owning module: `application`)

S19 touches test files in every directory and `docs/architecture.md`. That is a deliberate exception to one module per story, and it is recorded on the story.

**Scope.**

1. **Tests named by behaviour.**
   - No test file is named after a review round.
   - Round-named tests are merged into the files for the behaviour they test.
   - Exact duplicates may be removed only if listed in `result.json` together with the test they duplicate.
2. **`docs/architecture.md` restructured:**
   - A normative part of 300 lines at most: the primitives, the invariants E1–E4 restated in terms of the primitives, and the rules for module authors.
   - A compact checklist that maps the 24 defect classes onto the primitives and a few residual rules.
   - The chronological per-story material moved to a history document.
3. **Source comments** name invariants and primitives instead of Roman numerals or round numbers.
4. **File-size budget.** No file in `src/` over 600 lines. `composition.ts` may be the documented exception. Split `settings-view.ts` by section.
5. **Unused code.** The type check with `noUnusedLocals` and `noUnusedParameters` is clean, and an unused-export check is clean. The architect picks the tool; it must pass `check:deps`.
6. **Re-triage of the deferred findings.** Every open item is one of:
   - closed by S18 (name the test);
   - moved to the story that owns it;
   - kept for S16 with a reason.

   S16 then keeps only release items.

**Acceptance criteria:** AC-CONS-7 to AC-CONS-12.

### 4.4 Behaviour preservation (both stories)

- The full chain passes: `npm ci`, typecheck, test, build, package, `verify:reproducible`, `check:deps`. The ESR smoke passes.
- Every test that existed before the story still exists. Tests may be moved. Assertions change only where a listed gap closure requires it, with the reason recorded.
- **S18 only:** mutation testing over the primitive modules (`base:mutation-testing`). Every surviving mutant is either killed by a new test or classified as equivalent. The mutant proofs from earlier rounds are tied to the old code, so this replaces them for the primitives.

---

## 5. Process

### 5.1 What the data says about the current rule

"Strict until clean" found real problems and should keep doing so for the classes that matter. Its stopping signal is noisy (H2), though, and it blocks the current story on problems in other stories' code (H3). The changes below keep it strict where harm is possible, and stop it from blocking on interleavings with no harmful outcome.

### 5.2 Rules the lead adopts now (within the lead's remit)

- **R1: Fix rounds don't add features.** If a fix would need one, fail closed or remove code, and record the limitation (H4).
- **R2: Reviewer-suggested fixes are checked against the AC table before they go into a brief,** when they touch identity, consent or deletion. The round-5 re-observation came from a reviewer suggestion that broke AC-MAIL-2 row 7.
- **R3: From S12 on, briefs require new code to use the S18 primitives.** A new ad-hoc mechanism is itself a review finding.
- **R4: Every round report states the P1 families and whether each is new or recurring,** so convergence, or the lack of it, is visible.

### 5.3 Decisions needed from you

- **D1: Checkpoint commit before S18. DECIDED (user, 2026-12-15): commit once S11 is accepted.**
  - **What:** commit the accepted state of S1–S11 to `master` locally, without a push.
  - **Excluded:** your files that were already in the working tree when the epic started (`.clauded.yaml`, `references.md`, `specs/spec.md`), unless you want them in.
  - **Gains:**
    - a safety net for the refactor (H7);
    - reviews that can be limited to the story's diff where that is wanted;
    - a revertible refactor.
  - **Effect on the end-of-epic commit:** I checked the plugin's `auto-commit-epic.sh`. It commits the diff against `HEAD`, minus the files that were already in the working tree, and requires a review hash of exactly that set. So it also works after a checkpoint and would then commit S18 onwards.
  - **Cost:** this departs from the plan of one commit at the end of the epic.
- **D2: Route findings by owner. DECIDED (user, 2026-12-15, at S11's acceptance; D3 likewise).** A Codex P1 in code owned by an already-accepted story does not block the current story, unless it is in a blocking class under D3. It goes to S18 or S19 if it belongs to a family there, otherwise to the owning story's carry-over as required.
- **D3: Calibrate P1 to this project's harms (recommended).**
  - **Blocking**, anywhere in the code:
    - (a) data sent without the current consent or to an unapproved destination;
    - (b) user data lost or corrupted;
    - (c) an action applied to the wrong message;
    - (d) credential exposure;
    - (e) a core flow broken in normal single-user use.
  - **Not blocking** (recorded as required follow-ups): interleavings that need two settings tabs at once or a sub-second window, and that lead to none of (a)–(e).
- **D4: Convergence check (recommended).** If a story still has blocking P1s after 4 rounds, the lead stops and brings you the family analysis instead of starting round 5.

If you decline D2–D4, the rest of this plan still holds. S18 and S19 would then run under "strict until clean", and S18, which touches the whole application layer, could take as many rounds as S10.

### 5.4 How we will know whether this worked

| Signal | Target | If missed |
|---|---|---|
| Distinct A–D mechanisms after S18 | 4 primitives plus documented exceptions (from at least 12 today) | S18 is not done |
| Rounds to acceptance for S12 and for S13 | 3 or fewer each | If either needs 5 or more, mostly on A–D: H1 refuted or the primitives are incomplete; stop and re-plan with you |
| Share of A–D among P1s in S12 and S13 | under 30% (71% today) | as above |
| Deferred items entering S16 | 10 or fewer, release-related (39 today) | S19 not done |
| Experiment X1 (two Codex runs on one tree) | measures the noise behind H2 | informs D3 and D4 |

---

## 6. Risks of the course correction

- **S18 is large.** It touches the whole application layer. Under the current bar it can itself become a 10-round story. D1–D4 are the main mitigation; keeping each primitive small is the other.
- **Behaviour drift.** A refactor can undo a subtle fix from an earlier round. Mitigations:
  - every existing test is kept, moved rather than rewritten;
  - mutation testing on the primitives;
  - the ESR smoke.
- **Over-abstraction.** Four primitives must not grow into a framework. Each stays small, has one owner, and exists only because at least two current call sites need it.
- **Delay.** S18 and S19 come before any further user-visible feature. The payback (fewer rounds in S12–S16) is a prediction, which §5.4 checks.
- **Unmeasured noise.** If experiment X1 shows Codex is stable, H2 weakens, and D3/D4 should be argued on cost alone.

---

## Appendix A: every Codex P1 from S3 round 6 to S11 round 6, with its family

The finding titles are given as Codex reported them. "File created by" comes from `files_created` in each story's `result.json`.

| Story | Round | Codex P1 (title as reported) | Location | File created by | Family |
|---|---|---|---|---|---|
| S3 | r6 | Prevent reference modules from importing the composition root | `scripts/check-deps.mjs:291` | S3 | G |
| S3 | r6 | Redact complete credentials containing escaped quotes | `src/application/logger.ts:35` | S3 | G |
| S3 | r7 | Propagate tool cancellation to guarded mail mutations | `src/application/guarded-actions.ts:133` | S3 | F |
| S3 | r7 | Revoke delegated tool authority when each handler settles | `src/application/module-registration.ts:256` | S3 | A |
| S3 | r8 | Ensure cancellation settles runs with unresponsive tools | `src/adapters/pi/agent-runtime.ts:135` | S2 | F |
| S4 | r0 | Disable Anthropic model fallbacks in the agent runtime | `src/adapters/pi/agent-runtime.ts:63` | S2 | B |
| S4 | r0 | Stop prompt retries after cancellation or timeout | `src/application/prompt-executor.ts:246` | S4 | F |
| S4 | r1 | Preserve the source item when retrying invalid model output | `src/application/prompt-executor.ts:307` | S4 | H |
| S4 | r1 | Include tool and response schemas in the context budget | `src/adapters/pi/model-client.ts:87` | S2 | H |
| S4 | r2 | Prevent model requests from following cross-origin redirects | `src/adapters/models/retrying-fetch.ts:77` | S4 | B |
| S4 | r3 | Keep provider error details out of prompt batch logs | `src/application/prompt-executor.ts:322` | S4 | G |
| S5 | r0 | Preserve copy identity for messages without a Message-ID | `src/adapters/thunderbird/mail-access.ts:46` | S5 | E |
| S5 | r1 | Verify the original message survives the copy probe | `src/adapters/thunderbird/mail-access.ts:78` | S5 | E |
| S5 | r2 | Redact escaped quotes inside serialized credentials | `src/application/logger.ts:35` | S3 | G |
| S6 | r0 | Respect cancellation before removing previous projection tags | `src/application/projection-service.ts:253` | S6 | F |
| S6 | r1 | Declare optional host permissions for model endpoints | `manifest.json:16` | S1 | H |
| S6 | r2 | Prevent overlapping projection requests from removing approved tags | `src/reference/filter/view.ts:207` | S6 | C |
| S7 | r0 | Correlate parallel tool results by call ID rather than name | `src/reference/chat/session.ts:175` | S7 | H |
| S7 | r1 | Reject revoked interactive authority before starting agent runs | `src/application/agent-access.ts:73` | S7 | A |
| S7 | r1 | Restrict plaintext model endpoints to loopback addresses | `src/application/model-settings.ts:82` | S4 | G |
| S7 | r2 | Declare optional host permissions for configured model endpoints | `manifest.json:16` | S1 | H |
| S7 | r2 | Bind tag projection to the result the user selected | `src/reference/filter/view.ts:209` | S6 | C |
| S8 | r0 | Scope MCP delivery traces to individual requests | `src/adapters/mcp/mcp-client.ts:96` | S8 | H |
| S8 | r0 | Invalidate pending MCP connections when configuration changes | `src/adapters/mcp/mcp-client.ts:149` | S8 | A |
| S8 | r0 | Prevent stale discovery from restoring removed MCP servers | `src/application/mcp-service.ts:81` | S8 | C |
| S8 | r1 | Recheck authority after claiming an MCP deduplication key | `src/application/guarded-actions.ts:365` | S3 | D |
| S8 | r1 | Prevent stale OAuth writes from restoring deleted credentials | `src/adapters/mcp/oauth.ts:95` | S8 | C |
| S8 | r1 | Bound MCP session termination before clearing credentials | `src/adapters/mcp/mcp-client.ts:109` | S8 | A |
| S8 | r2 | Bind MCP approval to the server configuration being confirmed | `src/application/guarded-actions.ts:333` | S3 | C |
| S8 | r3 | Request strict durability for writes guarding external effects | `src/adapters/indexeddb/record-store.ts:50` | S3 | D |
| S9 | r0 | Bind the embedding client and space to one settings snapshot | `src/composition.ts:223` | S3 | B |
| S9 | r0 | Prevent callers from bypassing indexing policy and permissions | `src/application/indexing-service.ts:223` | S9 | G |
| S9 | r0 | Preserve the approved message limit across job resumes | `src/application/indexing-service.ts:188` | S9 | D |
| S9 | r1 | Preserve limited selections before the first checkpoint | `src/application/indexing-service.ts:244` | S9 | D |
| S9 | r1 | Distinguish embedding endpoints with different query parameters | `src/adapters/embeddings/provider.ts:16` | S9 | B |
| S9 | r2 | Validate indexing scopes before submitting persistent jobs | `src/application/job-messages.ts:66` | S9 | G |
| S9 | r2 | Prevent immediate job retries when persistence keeps failing | `src/application/job-runner.ts:404` | S9 | F |
| S9 | r3 | Prevent in-flight indexing from restoring cleared vectors | `src/application/indexing-service.ts:280` | S9 | A |
| S9 | r3 | Recheck mail permissions before sending embedding inputs | `src/application/indexing-service.ts:512` | S9 | B |
| S9 | r4 | Invalidate pending index starts when clearing local data | `src/application/indexing-service.ts:282` | S9 | A |
| S10 | r0 | Check embedding host permission before background requests | `src/composition.ts:289` | S3 | B |
| S10 | r0 | Prevent new indexing work throughout local data clearing | `src/application/clear-local-data.ts:72` | S10 | A |
| S10 | r0 | Bind onboarding confirmation to the reviewed embedding endpoint | `src/application/onboarding.ts:253` | S10 | B |
| S10 | r1 | Bind stored model credentials to the actual endpoint origin | `src/application/endpoint-setup.ts:407` | S10 | B |
| S10 | r1 | Build the onboarding review from one configuration snapshot | `src/application/onboarding.ts:240` | S10 | B |
| S10 | r1 | Invalidate page-owned MCP operations on disconnect | `src/application/endpoint-setup.ts:337` | S10 | A |
| S10 | r1 | Check the job destination before probing a resumed provider | `src/application/indexing-service.ts:423` | S9 | B |
| S10 | r2 | Revalidate future indexing jobs against the current folder scope | `src/application/indexing-service.ts:465` | S9 | B |
| S10 | r2 | Stop direct new-mail indexing when consent is withdrawn | `src/application/new-mail-indexer.ts:110` | S10 | B |
| S10 | r2 | Prevent partial onboarding when completion rejects a changed review | `src/application/onboarding.ts:315` | S10 | D |
| S10 | r3 | Keep indexing copy probes within the selected mail scope | `src/adapters/thunderbird/mail-access.ts:125` | S5 | B |
| S10 | r3 | Persist onboarding completion and future consent atomically | `src/application/onboarding-store.ts:123` | S10 | D |
| S10 | r3 | Bind confirmation to the entire reviewed indexing choice | `src/application/onboarding.ts:322` | S10 | B |
| S10 | r3 | Drain pending onboarding writes before clearing local data | `src/application/clear-local-data.ts:86` | S10 | A |
| S10 | r4 | Restrict indexing reconciliation to the approved folders | `src/adapters/thunderbird/identity-resolver.ts:54` | S5 | B |
| S10 | r4 | Commit onboarding before allowing the initial job to execute | `src/composition.ts:481` | S3 | D |
| S10 | r4 | Persist small new-mail deliveries before embedding them | `src/application/new-mail-indexer.ts:115` | S10 | D |
| S10 | r5 | Revalidate message locations immediately before embedding | `src/application/indexing-service.ts:794` | S9 | B |
| S10 | r5 | Cancel outstanding endpoint tests when clearing local data | `src/application/clear-local-data.ts:94` | S10 | A |
| S10 | r6 | Prevent queued jobs from starting during a data clear | `src/application/job-runner.ts:599` | S9 | A |
| S10 | r6 | Qualify the no-indexing promise when rerunning setup | `src/application/onboarding.ts:303` | S10 | H |
| S10 | r7 | Recheck folder consent before retrying embedding requests | `src/application/indexing-service.ts:833` | S9 | B |
| S10 | r7 | Bind probed dimensions to the job after its first batch | `src/application/indexing-service.ts:592` | S9 | D |
| S10 | r7 | Preserve committed onboarding outcomes when revalidation fails | `src/composition.ts:540` | S3 | D |
| S10 | r8 | Bind queued new-mail events to consent at arrival | `src/application/new-mail-indexer.ts:68` | S10 | B |
| S10 | r9 | Capture new-mail consent before reading additional pages | `src/adapters/thunderbird/new-mail.ts:50` | S10 | B |
| S10 | r9 | Reject wildcard hosts before requesting endpoint permissions | `src/domain/endpoint.ts:16` | ? | G |
| S10 | r10 | Roll back partial cancellations when stopping existing indexing fails | `src/application/job-runner.ts:446` | S9 | D |
| S10 | r10 | Schedule recovery for held jobs before attempting their release | `src/application/job-runner.ts:304` | S9 | D |
| S10 | r11 | Show the actual embedding destination before collecting consent | `src/application/onboarding.ts:340` | S10 | B |
| S10 | r11 | Reconcile existing index jobs when narrowing the wizard scope | `src/composition.ts:520` | S3 | B |
| S10 | r12 | Reject Message-ID mismatches for fingerprint-only references | `src/adapters/thunderbird/mail-model.ts:108` | S5 | E |
| S10 | r13 | Bind MCP tool revisions to the displayed server snapshot | `src/application/settings-model.ts:136` | S10 | C |
| S10 | r13 | Preserve current MCP tool selections when saving server settings | `src/application/mcp-service.ts:111` | S8 | C |
| S11 | r0 | Bind semantic searches to the displayed embedding destination | `src/reference/semantic-search/view.ts:182` | S11 | B |
| S11 | r1 | Make vector re-keying conditional within one transaction | `src/application/indexing-service.ts:1215` | S9 | D |
| S11 | r2 | Prevent stale settings tabs from re-enabling disabled MCP tools | `src/application/mcp-service.ts:209` | S8 | C |
| S11 | r2 | Invalidate search results when an index clear finishes mid-query | `src/application/search-access.ts:199` | S11 | A |
| S11 | r3 | Keep MCP removal bound to the displayed server configuration | `src/ui/settings-view.ts:260` | S10 | C |
| S11 | r3 | Require the original message to be present in copy probes | `src/adapters/thunderbird/mail-access.ts:107` | S5 | E |
| S11 | r4 | Bind old-index removal to the effective vector dimensions | `src/application/indexing-service.ts:128` | S9 | C |
| S11 | r4 | Verify index coverage before automatically pruning other spaces | `src/application/indexing-service.ts:391` | S9 | D |
| S11 | r6 | Abort active semantic searches when clearing local data | `src/application/search-access.ts:177` | S11 | A |

Family key: A lifecycle invalidation · B egress authorization · C stale view / concurrent command · D multi-step atomicity / conditional writes · E mail identity · F cancellation / liveness · G security boundary / input validation · H functional correctness.
