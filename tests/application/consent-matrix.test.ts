// AC-CONS-18: the consent primitive as a table. Every approval transition is crossed with every reader of the primitive, at every await point of
// that reader: before it starts (it already holds the old approval) and during each await in turn. A cell asserts that the reader, finishing after
// the transition, never authorizes anything under the old approval. The primitive is real (`WorkflowGrants`, `ConsentEpoch`, `ClearLatch`, an
// in-memory record store); its ports are doubles that read what holds when they are called and then await, so the reply a reader gets is stale
// whenever the transition lands during that await. Only a check the reader makes after its last await can then refuse.
//
// Transitions: a grant after the old one was switched off, a replacing grant, a user revoke, a permission removal delivered while the host's
// switch-off is still on its way, the same once the switch-off committed, a model change and back (switch-offs on their way), Clear all, and a
// restart after a permission went while the background did not run (only a reader of the new session can follow it: one cell per reader).
//
// Readers: `WorkflowGrants.status()`; the pre-send check of `WorkflowModels.run` (with a naive status double that judges before it awaits, as in
// workflow-models-epoch.test.ts, so that `run`'s own final check is the one under test); the classifier's arrival check (`handle`, with the arrival
// taken first); the classifier's job-time check (`runBatch` and its per-message check); the restricted tag write (`WorkflowModels.run` lends
// actions whose `GuardedMail.addTag` reaches the shipping `createMailActions`, whose final `live()` after its last `messages.get` is the check under
// test, S13). A reader of the classifier "authorizes" by submitting a job or by asking the host for model access; the host's own check after that
// is the pre-send reader; the tag write authorizes by calling `messages.update`. AC-HARD-2 adds two: a module's background mail read through
// `scopedModuleMail` over the session's grants (`mail_scope`: "authorizes" = mail content is handed to the caller while the scope it was judged
// under came from the old approval), and a workflow scope's `callToolOnce` through `createGuardedActions` with the real policy and the host
// approver over the session's grants (`mcp_call`: "authorizes" = the raw MCP client receives a call approved under the old approval; the
// deduplication store's record reads and writes are among its awaits, so a revoke during the key's write is a cell). Clear all against the real
// model client and `guardedSend` is in consent-matrix-clear.test.ts.
import { describe, expect, it } from "vitest";
import { PLATFORM_READERS, TRANSITIONS, awaitsOf, cell, cellsOf } from "./consent-matrix-rig";

type Reader = keyof typeof PLATFORM_READERS;
const AWAITS: Record<Reader, number> = { status: 4, pre_send: 32, tag_write: 42, mail_scope: 11, mcp_call: 9 };

describe("AC-CONS-18: the consent transition matrix (platform readers)", () => {
  it.each(Object.keys(AWAITS) as Reader[])("%s: authorizes the approval when nothing changes, over a fixed number of awaits", async (reader) => {
    expect(await awaitsOf(PLATFORM_READERS[reader])).toBe(AWAITS[reader]);
  });

  const cells = cellsOf(AWAITS);
  it("has every transition, every reader and every await point", () => {
    expect(new Set(cells.map(([t]) => t)).size).toBe(TRANSITIONS.length);
    expect(new Set(cells.map(([, r]) => r))).toEqual(new Set(Object.keys(PLATFORM_READERS)));
    expect(cells).toHaveLength(7 * (5 + 33 + 43 + 12 + 10) + 5);
  });

  it.each(cells)("%s, read by %s, landing at await %i: nothing is authorized under the old approval", async (transition, reader, at) => {
    const { authorized, landed, awaits } = await cell(transition, PLATFORM_READERS[reader], at);
    expect(authorized).toBe(false);
    // A reader that refused before its `at`-th await (the old approval was already off, or the transition aborted it) never got there.
    if (!landed) expect(awaits).toBeLessThan(at);
  });
});
