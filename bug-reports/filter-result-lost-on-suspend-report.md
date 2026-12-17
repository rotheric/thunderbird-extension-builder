# Filter result and context-menu handoff are lost when the event page suspends

## Description

In the prompt filter, "Tag matches" answers "This result is too old to tag. Run the filter again." when the user
waits a few minutes (well under `RESULT_LIFETIME_MS` = 30 min, `src/reference/filter/requests.ts:24`) between Run and
Tag matches.

Suspected root cause: `src/reference/filter/requests.ts:89` keeps run results in an in-memory `Map` in the MV3 event page
(background). Thunderbird suspends an idle event page (about 30 s) even while the Space tab is open, so the `Map` is lost
and `resultOf()` returns `null`, giving `result_expired`. The context-menu handoff (`:88`, `HANDOFF_LIFETIME_MS` 10 min) is
held the same way. The view message (`src/reference/filter/view.ts:352`) then wrongly blames age.

## Environment

Thunderbird 162.0 (aarch64, macOS), release XPI from commit 420ccd2, local Ollama (`qwen4:35b-a3b-q4_K_M`). Found in the
manual walkthrough of MV-2 step 2.

## Steps to reproduce

1. Select messages, run the prompt filter from the Space (or the context menu).
2. Wait a few minutes (longer than the event-page idle timeout) without touching the extension.
3. Click "Tag matches".

## Expected

The result stays taggable as long as it is still valid. A result should not expire merely by age (mail content is
immutable). What can actually change is re-checked at tag time: the message location/ID after a move (already
reconciled by `GuardedActions`), the configured model, and the Clear all epoch. The result survives event-page
suspension (persisted, e.g. in the extension's record store), and is bounded in count, not by wall-clock time.

## Actual

"This result is too old to tag. Run the filter again." after a few minutes. Reproduced twice by the user.

## Constraints (keep)

- Tag matches tags only the background's own matches of the named result, never page-supplied refs.
- The Clear all barrier/epoch: nothing held before a clear is used after it; Clear all removes the persisted results.
- Projection enable, the IMAP tag-sync notice, and the confirm dialog stay as they are.

## Scope check

Check whether other modules (handoff, briefing, semantic search, chat) hold user-visible state in event-page memory
the same way, and include those with the same defect.

## Impact

Tagging after reviewing a result is effectively unusable in a real Thunderbird: any pause longer than about 30 s
loses the result.
