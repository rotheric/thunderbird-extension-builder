// The projection service over the REAL mail adapters, identity resolver and GuardedActions, with the fixture mailbox:
// AC-TAG-1 .. AC-TAG-5, AC-PERM-3 (service side) and AC-INV-2 (projection ledger and cleanup under crashes).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CLEANUP_CHUNK, LEDGER_KEY, PROJECTION_COLLECTION, ProjectionServiceImpl, TAG_PERMISSIONS, READ_PERMISSIONS, requestReadAccess, type ProjectOutcome } from "../../src/application";
import { DEFAULT_RESULT_TAG_KEY, type MailRef } from "../../src/domain";
import { FakeMailbox } from "../doubles/mailbox";
import { FakePermissions, capturingLogger, messageBox, projectionHarness, recordingActions, refsFor } from "../doubles/projection";
import { ScriptedConfirmation } from "../doubles/ports";

const TAG = DEFAULT_RESULT_TAG_KEY;

/** Every message's tags, by uid. */
const snapshot = (mailbox: FakeMailbox, uids: number[]): Record<number, string[]> => Object.fromEntries(uids.map((u) => [u, mailbox.tagsOf(u)]));

describe("AC-TAG-1: projection tags exactly the matches and leaves every other tag alone", () => {
  it("adds the result tag to the matching messages only, keeps their other tags, one confirmation, and cleanup restores the original tags", async () => {
    const { mailbox, uids } = messageBox(6, { tags: (i) => (i % 2 === 0 ? ["$label1"] : ["work", "$label3"]) });
    mailbox.setTags(uids[1]!, ["work"]); // not a built-in tag key either: the double knows only $label1..5 and what was created
    const h = projectionHarness({ mailbox });
    const before = snapshot(mailbox, uids);
    const refs = await refsFor(h, [uids[0]!, uids[3]!, uids[4]!]);

    const outcome = await h.projection.project(h.actions, { refs });
    expect(outcome).toMatchObject({ status: "projected", tagKey: TAG, tagged: 3, shown: true });
    expect(mailbox.tagFolderMembers(TAG).sort()).toEqual([uids[0]!, uids[3]!, uids[4]!].sort());
    for (const u of uids) expect(mailbox.tagsOf(u).filter((k) => k !== TAG), `uid ${u}`).toEqual(before[u]);
    // One user-initiated action, one confirmation, whatever the count (AC-POL-2).
    expect(h.confirmation.requests).toEqual([{ kind: "tag", operation: "add", tagKey: TAG, messageCount: 3 }]);

    const cleanup = await h.projection.cleanup(h.actions);
    expect(cleanup).toMatchObject({ removed: 3, missing: 0, ambiguous: 0, failed: 0, remaining: 0 });
    expect(snapshot(mailbox, uids)).toEqual(before);
    expect(await h.projection.ledger()).toEqual([]);
    expect(await h.records.get(PROJECTION_COLLECTION, LEDGER_KEY)).toBeUndefined();
  });

  it("the result tag must be in the extension namespace (the raw double rejects anything else), and nothing is tagged otherwise", async () => {
    const { mailbox, uids } = messageBox(2);
    const h = projectionHarness({ mailbox });
    const refs = await refsFor(h, uids);
    for (const bad of ["result", "Tbas_Result", "tbas result", "$label1", "tbas_"]) {
      expect(await h.projection.project(h.actions, { refs, tagKey: bad }), bad).toMatchObject({ status: "failed" });
    }
    expect(mailbox.effectCount).toBe(0);
    expect(await h.projection.ledger()).toEqual([]);
  });
});

describe("AC-TAG-2: the IMAP tag-sync notice", () => {
  it("projection is refused until the notice is acknowledged; the acknowledgement persists across a restart", async () => {
    const { mailbox, uids } = messageBox(2);
    const h = projectionHarness({ mailbox, acknowledged: false });
    const refs = await refsFor(h, uids);
    expect(await h.projection.tagSyncAcknowledged()).toBe(false);
    expect(await h.projection.project(h.actions, { refs })).toMatchObject({ status: "notice_required" });
    expect(mailbox.effectCount).toBe(0);
    expect(h.confirmation.requests).toEqual([]);

    await h.projection.acknowledgeTagSync();
    const restarted = h.service(); // a fresh background page over the same records
    expect(await restarted.tagSyncAcknowledged()).toBe(true);
    expect(await restarted.project(h.actions, { refs })).toMatchObject({ status: "projected", tagged: 2 });
    // Later projections show only the AC-POL-2 confirmation: still exactly one request per projection.
    expect(h.confirmation.requests).toHaveLength(1);
    expect(await restarted.project(h.actions, { refs })).toMatchObject({ status: "projected", tagged: 2 });
    expect(h.confirmation.requests).toHaveLength(2);
  });
});

describe("AC-TAG-3: the ledger is persisted before the first tag is applied", () => {
  it("at the moment of the first messages.update the durable ledger already names every message that will be tagged", async () => {
    const { mailbox, uids } = messageBox(5);
    const h = projectionHarness({ mailbox });
    const refs = await refsFor(h, uids);
    const seen: MailRef[][] = [];
    mailbox.beforeUpdate = () => {
      // Read the durable record straight from the backing storage, as a restarted page would.
      const text = h.backing.get(PROJECTION_COLLECTION)?.get(LEDGER_KEY);
      seen.push(text === undefined ? [] : (JSON.parse(text) as { refs: MailRef[] }).refs);
    };
    await h.projection.project(h.actions, { refs });
    expect(seen).toHaveLength(5);
    for (const ledger of seen) expect(ledger.map((r) => r.messageId).sort()).toEqual(refs.map((r) => r.messageId).sort());
  });

  it("after a crash mid-projection, a restarted service's cleanup removes the tag from exactly the ledger's messages", async () => {
    const { mailbox, uids } = messageBox(6, { tags: () => ["$label2"] });
    const h = projectionHarness({ mailbox });
    const refs = await refsFor(h, uids.slice(0, 4));
    mailbox.beforeUpdate = (_id, index) => {
      if (index === 2) throw new Error("crash");
    };
    const outcome = await h.projection.project(h.actions, { refs });
    expect(outcome.status).toBe("failed");
    expect(mailbox.tagFolderMembers(TAG)).toHaveLength(2); // a prefix was tagged
    mailbox.beforeUpdate = undefined;

    const restarted = h.service();
    expect(await restarted.ledger()).toHaveLength(4);
    const report = await restarted.cleanup(h.actions);
    expect(report).toMatchObject({ failed: 0, remaining: 0 });
    expect(mailbox.tagFolderMembers(TAG)).toEqual([]);
    for (const u of uids) expect(mailbox.tagsOf(u)).toEqual(["$label2"]);
  });
});

describe("AC-TAG-4: a new projection cleans up the previous run first; no move or copy ever", () => {
  it("the first run's tags are gone before the second run's are applied, and the mailbox sees no move or create call", async () => {
    const { mailbox, uids } = messageBox(6);
    const h = projectionHarness({ mailbox });
    await h.projection.project(h.actions, { refs: await refsFor(h, [uids[0]!, uids[1]!]) });
    expect(mailbox.tagFolderMembers(TAG).sort()).toEqual([uids[0]!, uids[1]!].sort());

    const order: string[] = [];
    mailbox.beforeUpdate = (id) => order.push(`update:${mailbox.uidOfNumeric(id)}`);
    await h.projection.project(h.actions, { refs: await refsFor(h, [uids[4]!, uids[5]!]) });
    // The removals of the first run precede the first tag of the second.
    expect(order.slice(0, 2).sort()).toEqual([`update:${uids[0]}`, `update:${uids[1]}`].sort());
    expect(mailbox.tagFolderMembers(TAG).sort()).toEqual([uids[4]!, uids[5]!].sort());
    expect(mailbox.calls.move).toEqual([]);
    expect(mailbox.calls.create).toEqual([]);
  });

  it("a ledger the previous run left after a crash is cleaned before the new run tags", async () => {
    const { mailbox, uids } = messageBox(4);
    const h = projectionHarness({ mailbox });
    mailbox.beforeUpdate = (_id, i) => {
      if (i === 1) throw new Error("crash");
    };
    await h.projection.project(h.actions, { refs: await refsFor(h, uids.slice(0, 3)) });
    mailbox.beforeUpdate = undefined;
    const outcome = await h.service().project(h.actions, { refs: await refsFor(h, [uids[3]!]) });
    expect(outcome).toMatchObject({ status: "projected", tagged: 1, cleanup: { removed: 3, remaining: 0 } });
    expect(mailbox.tagFolderMembers(TAG)).toEqual([uids[3]!]);
  });
});

describe("AC-TAG-5: the native tag folder is shown with displayedFolderId", () => {
  it("after projection the adapter asks for the tag folder and displays it; the double rejects the unknown displayedFolder property", async () => {
    const { mailbox, uids } = messageBox(3);
    const h = projectionHarness({ mailbox });
    const outcome = await h.projection.project(h.actions, { refs: await refsFor(h, [uids[0]!]) });
    expect(outcome).toMatchObject({ status: "projected", shown: true });
    expect(mailbox.calls.getTagFolder).toEqual([TAG]);
    expect(mailbox.calls.mailTabsUpdate).toEqual([{ displayedFolderId: `tagfolder:${TAG}` }]);
    expect(mailbox.shownFolderId).toBe(`tagfolder:${TAG}`);
  });

  it("a failure to show the folder does not undo the tagging", async () => {
    const { mailbox, uids } = messageBox(2);
    const h = projectionHarness({ mailbox });
    mailbox.folders.getTagFolder = async () => {
      throw new Error("no such folder");
    };
    const outcome = await h.projection.project(h.actions, { refs: await refsFor(h, [uids[0]!]) });
    expect(outcome).toMatchObject({ status: "projected", tagged: 1, shown: false });
    expect(mailbox.tagFolderMembers(TAG)).toEqual([uids[0]!]);
  });
});

describe("AC-PERM-3: tag permissions", () => {
  it("enable() requests exactly the tag permissions from the permissions double; a grant enables projection", async () => {
    const { mailbox } = messageBox(1);
    const permissions = new FakePermissions(true);
    const h = projectionHarness({ mailbox, permissions });
    expect(await h.projection.isEnabled()).toBe(false);
    const result = await h.projection.enable();
    expect(permissions.requests).toEqual([[...TAG_PERMISSIONS]]);
    expect(result.enabled).toBe(true);
    expect(await h.projection.isEnabled()).toBe(true);
  });

  it("the request is issued synchronously, before any await, so it runs inside the user gesture", () => {
    const { mailbox } = messageBox(1);
    const permissions = new FakePermissions(true);
    const h = projectionHarness({ mailbox, permissions });
    void h.projection.enable();
    expect(permissions.requests).toHaveLength(1); // no microtask has run yet
    // Read access is not the projection service's: its own permissions are the tag permissions only.
    expect("requestReadAccess" in h.projection).toBe(false);
    void requestReadAccess(permissions);
    expect(permissions.requests[1]).toEqual([...READ_PERMISSIONS]); // also issued before any await
  });

  it("requestReadAccess reports a grant, a denial and a rejection", async () => {
    expect(await requestReadAccess(new FakePermissions(true))).toMatchObject({ granted: true });
    expect(await requestReadAccess(new FakePermissions(false))).toMatchObject({ granted: false, message: expect.stringMatching(/not allowed/) });
    const rejecting = new FakePermissions(true);
    rejecting.request = () => Promise.reject(new Error("no gesture"));
    expect(await requestReadAccess(rejecting)).toMatchObject({ granted: false });
  });

  it("a denial leaves projection disabled with a user-visible message, and projection and cleanup touch nothing", async () => {
    const { mailbox, uids } = messageBox(2);
    const permissions = new FakePermissions(false);
    const h = projectionHarness({ mailbox, permissions });
    const result = await h.projection.enable();
    expect(result.enabled).toBe(false);
    expect(result.message).toMatch(/not granted/);
    expect(await h.projection.isEnabled()).toBe(false);
    expect(await h.projection.project(h.actions, { refs: await refsFor(h, uids) })).toMatchObject({ status: "permission_denied" });
    expect(await h.projection.cleanup(h.actions)).toMatchObject({ removed: 0 });
    expect(mailbox.effectCount).toBe(0);
    expect(h.confirmation.requests).toEqual([]);
  });

  it("a request that rejects counts as a denial", async () => {
    const { mailbox } = messageBox(1);
    const permissions = new FakePermissions(true);
    permissions.request = () => Promise.reject(new Error("no gesture"));
    const h = projectionHarness({ mailbox, permissions });
    expect(await h.projection.enable()).toMatchObject({ enabled: false });
  });

  it("the permission list equals the Permission table's tag rows plus the read and display permissions it needs", () => {
    expect([...TAG_PERMISSIONS].sort()).toEqual(["accountsRead", "messagesRead", "messagesTags", "messagesTagsList", "messagesUpdate"]);
  });

  it("cleanup after the permissions were revoked keeps the ledger (nothing is lost) and says so", async () => {
    const { mailbox, uids } = messageBox(3);
    const permissions = new FakePermissions(true).grantAll();
    const h = projectionHarness({ mailbox, permissions });
    await h.projection.project(h.actions, { refs: await refsFor(h, uids) });
    permissions.granted.clear();
    const report = await h.projection.cleanup(h.actions);
    expect(report).toMatchObject({ permissionDenied: true, remaining: 3 });
    expect(await h.projection.ledger()).toHaveLength(3);
    permissions.grantAll();
    expect(await h.projection.cleanup(h.actions)).toMatchObject({ removed: 3, remaining: 0 });
  });
});

describe("vanished and moved messages (tag calls are all-or-nothing on identity)", () => {
  it("cleanup tolerates a deleted message: the others are cleaned, the vanished one is recorded as missing", async () => {
    const { mailbox, uids } = messageBox(5);
    const h = projectionHarness({ mailbox });
    await h.projection.project(h.actions, { refs: await refsFor(h, uids) });
    mailbox.delete(uids[2]!);
    const report = await h.projection.cleanup(h.actions);
    expect(report).toMatchObject({ removed: 4, missing: 1, ambiguous: 0, failed: 0, remaining: 0 });
    expect(mailbox.tagFolderMembers(TAG)).toEqual([]);
    expect(await h.projection.ledger()).toEqual([]);
  });

  it("cleanup follows a message that moved to another folder", async () => {
    const { mailbox, uids } = messageBox(3);
    const h = projectionHarness({ mailbox });
    await h.projection.project(h.actions, { refs: await refsFor(h, uids) });
    mailbox.moveUid(uids[1]!, "acct", "/Archive");
    expect(await h.projection.cleanup(h.actions)).toMatchObject({ removed: 3, missing: 0 });
    expect(mailbox.tagFolderMembers(TAG)).toEqual([]);
  });

  it("a ledger bigger than one chunk is cleaned in chunks, and a vanished message costs only its own chunk a per-message pass", async () => {
    const n = CLEANUP_CHUNK * 2 + 7;
    const { mailbox, uids } = messageBox(n);
    const h = projectionHarness({ mailbox });
    await h.projection.project(h.actions, { refs: await refsFor(h, uids) });
    mailbox.delete(uids[CLEANUP_CHUNK + 3]!);
    const report = await h.projection.cleanup(h.actions);
    expect(report).toMatchObject({ removed: n - 1, missing: 1, remaining: 0 });
    expect(mailbox.tagFolderMembers(TAG)).toEqual([]);
  });

  it("an ambiguous message (a second identical copy appeared) is left in the ledger and reported, never guessed", async () => {
    const { mailbox, uids } = messageBox(3);
    const h = projectionHarness({ mailbox });
    await h.projection.project(h.actions, { refs: await refsFor(h, uids) });
    mailbox.copy(uids[0]!, "acct", "/Inbox"); // same Message-ID and fingerprint in the same folder
    const report = await h.projection.cleanup(h.actions);
    expect(report).toMatchObject({ removed: 2, ambiguous: 1, remaining: 1 });
    expect(await h.projection.ledger()).toHaveLength(1);
    expect(mailbox.tagsOf(uids[0]!)).toContain(TAG);
  });

  it("a projection whose match vanished since the filter ran tags the others with ONE confirmation and reports the missing one", async () => {
    const { mailbox, uids } = messageBox(4);
    const h = projectionHarness({ mailbox });
    const refs = await refsFor(h, uids);
    mailbox.delete(uids[1]!);
    const outcome = await h.projection.project(h.actions, { refs });
    expect(outcome).toMatchObject({ status: "projected", tagged: 3, missing: 1 });
    expect(h.confirmation.requests).toEqual([{ kind: "tag", operation: "add", tagKey: TAG, messageCount: 3 }]);
    expect(mailbox.tagFolderMembers(TAG)).toHaveLength(3);
  });

  it("a message that vanishes between the check and the tag call is dropped on a retry; the user is asked once", async () => {
    const { mailbox, uids } = messageBox(4);
    const h = projectionHarness({ mailbox });
    const refs = await refsFor(h, uids);
    // Delete a message while the service writes its ledger: after its reconcile, before the guarded tag call.
    const put = h.records.put.bind(h.records);
    let armed = true;
    h.records.put = async (c, k, v) => {
      await put(c, k, v);
      if (armed && k === LEDGER_KEY) {
        armed = false;
        mailbox.delete(uids[2]!);
      }
    };
    const outcome = await h.projection.project(h.actions, { refs });
    expect(outcome).toMatchObject({ status: "projected", tagged: 3, missing: 1 });
    expect(h.confirmation.requests).toHaveLength(1);
    expect(mailbox.tagFolderMembers(TAG)).toHaveLength(3);
  });

  it("when every match is gone nothing is asked and nothing is written", async () => {
    const { mailbox, uids } = messageBox(2);
    const h = projectionHarness({ mailbox });
    const refs = await refsFor(h, uids);
    for (const u of uids) mailbox.delete(u);
    expect(await h.projection.project(h.actions, { refs })).toMatchObject({ status: "projected", tagged: 0, missing: 2 });
    expect(h.confirmation.requests).toEqual([]);
    expect(await h.projection.ledger()).toEqual([]);
  });
});

describe("a message that vanishes while the confirmation is open (AC-POL-2: one confirmation per user action)", () => {
  it("the user is asked exactly once; nothing is tagged, the ledger returns to what it was, and the outcome says a message changed", async () => {
    const { mailbox, uids } = messageBox(4);
    const confirmation = new ScriptedConfirmation(async () => {
      mailbox.delete(uids[2]!); // gone while the dialog is open: the guard's post-approval reconcile denies
      return true;
    });
    const h = projectionHarness({ mailbox, confirmation });
    const outcome = await h.projection.project(h.actions, { refs: await refsFor(h, uids) });
    expect(confirmation.requests).toHaveLength(1);
    expect(outcome).toMatchObject({ status: "denied", reason: "missing", message: expect.stringMatching(/changed while you were deciding/) });
    expect(mailbox.calls.update).toEqual([]);
    expect(mailbox.tagFolderMembers(TAG)).toEqual([]);
    expect(await h.projection.ledger()).toEqual([]);
  });

  it("the same holds when the message turns ambiguous (a second identical copy appears) while the dialog is open", async () => {
    const { mailbox, uids } = messageBox(3);
    const confirmation = new ScriptedConfirmation(async () => {
      mailbox.copy(uids[1]!, "acct", "/Inbox");
      return true;
    });
    const h = projectionHarness({ mailbox, confirmation });
    const outcome = await h.projection.project(h.actions, { refs: await refsFor(h, uids) });
    expect(confirmation.requests).toHaveLength(1);
    expect(outcome).toMatchObject({ status: "denied", reason: "ambiguous" });
    expect(mailbox.calls.update).toEqual([]);
  });

  it("a denial BEFORE the user is asked is still retried without any prompt for the vanished one", async () => {
    const { mailbox, uids } = messageBox(3);
    const h = projectionHarness({ mailbox });
    const refs = await refsFor(h, uids);
    const put = h.records.put.bind(h.records);
    let armed = true;
    h.records.put = async (c, k, v) => {
      await put(c, k, v);
      if (armed && k === LEDGER_KEY) {
        armed = false;
        mailbox.delete(uids[0]!);
      }
    };
    expect(await h.projection.project(h.actions, { refs })).toMatchObject({ status: "projected", tagged: 2 });
    expect(h.confirmation.requests).toHaveLength(1);
  });
});

describe("missing and ambiguous counts accumulate over every reconcile pass", () => {
  it("one match missing from the start and one vanishing before the tag call are both counted", async () => {
    const { mailbox, uids } = messageBox(5);
    const h = projectionHarness({ mailbox });
    const refs = await refsFor(h, uids);
    mailbox.delete(uids[1]!); // already gone when the projection starts
    const put = h.records.put.bind(h.records);
    let armed = true;
    h.records.put = async (c, k, v) => {
      await put(c, k, v);
      if (armed && k === LEDGER_KEY) {
        armed = false;
        mailbox.delete(uids[3]!); // gone after the first reconcile, before the guarded tag call
      }
    };
    const outcome = await h.projection.project(h.actions, { refs });
    expect(outcome).toMatchObject({ status: "projected", tagged: 3, missing: 2, ambiguous: 0 });
    expect(h.confirmation.requests).toHaveLength(1);
  });
});

describe("cancellation: a cancelled projection makes zero mailbox mutations and keeps the previous ledger", () => {
  it("stops reconciliation at the first in-flight ref when cancelled", async () => {
    const { mailbox, uids } = messageBox(3);
    const h = projectionHarness({ mailbox });
    const refs = await refsFor(h, uids);
    const original = h.resolver.resolve.bind(h.resolver);
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { reached = resolve; });
    let calls = 0;
    const controller = new AbortController();
    h.resolver.resolve = async (ref, options) => { expect(options?.signal).toBe(controller.signal); calls++; reached(); await gate; return original(ref); };
    const run = h.projection.project(h.actions, { refs, signal: controller.signal });
    await started;
    controller.abort();
    release();
    expect(await run).toMatchObject({ status: "denied", reason: "cancelled" });
    expect(calls).toBe(1);
    expect(mailbox.effectCount).toBe(0);
    expect(await h.projection.ledger()).toEqual([]);
  });
  it("a signal that has fired before project() starts calls neither removeTag nor addTag, and leaves the ledger and the tags as they were", async () => {
    const { mailbox, uids } = messageBox(6);
    const h = projectionHarness({ mailbox });
    await h.projection.project(h.actions, { refs: await refsFor(h, [uids[0]!, uids[1]!]) });
    const ledgerBefore = await h.projection.ledger();
    const tagsBefore = snapshot(mailbox, uids);
    const writesBefore = mailbox.calls.update.length;
    expect(ledgerBefore).toHaveLength(2);

    const meter = recordingActions(h.actions);
    const controller = new AbortController();
    controller.abort();
    const recordWrites: string[] = [];
    const put = h.records.put.bind(h.records);
    const del = h.records.delete.bind(h.records);
    h.records.put = async (c, k, v) => (recordWrites.push(`put:${k}`), put(c, k, v));
    h.records.delete = async (c, k) => (recordWrites.push(`delete:${k}`), del(c, k));
    const outcome = await h.projection.project(meter.actions, { refs: await refsFor(h, [uids[4]!, uids[5]!]), signal: controller.signal });
    expect(outcome).toMatchObject({ status: "denied", reason: "cancelled", message: "Cancelled; no message was changed." });
    expect(recordWrites).toEqual([]); // the durable ledger was not even rewritten
    expect(meter.calls.filter((c) => c === "mail.removeTag" || c === "mail.addTag" || c === "mail.showTagFolder")).toEqual([]);
    expect(mailbox.calls.update).toHaveLength(writesBefore);
    expect(snapshot(mailbox, uids)).toEqual(tagsBefore);
    expect(await h.projection.ledger()).toEqual(ledgerBefore);
    expect(h.confirmation.requests).toHaveLength(1); // the first projection's only
  });

  it("cleanup with a signal that has fired reads nothing, removes nothing and keeps the whole ledger (it rejects with the signal's reason)", async () => {
    const { mailbox, uids } = messageBox(3);
    const h = projectionHarness({ mailbox });
    await h.projection.project(h.actions, { refs: await refsFor(h, uids) });
    const controller = new AbortController();
    const reason = new Error("cancelled");
    controller.abort(reason);
    await expect(h.projection.cleanup(h.actions, { signal: controller.signal })).rejects.toBe(reason);
    expect(await h.projection.ledger()).toHaveLength(3);
    expect(mailbox.tagFolderMembers(TAG)).toHaveLength(3);
  });

  it("aborting during cleanup stops between chunks: the entries not yet processed stay in the ledger, and a later cleanup finishes them", async () => {
    const n = CLEANUP_CHUNK + 5;
    // Cleanup's first chunk is one message (chunks then double, see `cleanupChunks`): the abort below lands in it.
    const FIRST = 1;
    const { mailbox, uids } = messageBox(n);
    const h = projectionHarness({ mailbox });
    const refs = await refsFor(h, uids);
    await h.projection.project(h.actions, { refs });
    const controller = new AbortController();
    // The first chunk's removal is already past its checks when the signal fires: it completes; the next chunk never starts.
    mailbox.beforeUpdate = (_id, index) => {
      if (index === mailbox.calls.update.length) controller.abort();
    };
    const meter = recordingActions(h.actions);
    const report = await h.projection.cleanup(meter.actions, { signal: controller.signal });
    mailbox.beforeUpdate = undefined;
    expect(report).toMatchObject({ cancelled: true, removed: FIRST, remaining: n - FIRST });
    expect(meter.calls.filter((c) => c === "mail.removeTag")).toHaveLength(1); // the second chunk never reached the guard
    expect((await h.projection.ledger()).map((r) => r.messageId)).toEqual(refs.slice(FIRST).map((r) => r.messageId));
    expect(mailbox.tagFolderMembers(TAG).sort()).toEqual(uids.slice(FIRST).sort());

    expect(await h.projection.cleanup(h.actions)).toMatchObject({ removed: n - FIRST, remaining: 0 });
    expect(mailbox.tagFolderMembers(TAG)).toEqual([]);
  });

  it("aborting while a projection cleans the previous run tags nothing and keeps what cleanup had not reached in the ledger", async () => {
    const { mailbox, uids } = messageBox(CLEANUP_CHUNK + 4 + 2);
    const FIRST = 1; // cleanup's first chunk (see `cleanupChunks`): the abort lands in it
    const left = CLEANUP_CHUNK + 4 - FIRST;
    const h = projectionHarness({ mailbox });
    const first = await refsFor(h, uids.slice(0, CLEANUP_CHUNK + 4));
    await h.projection.project(h.actions, { refs: first });
    const controller = new AbortController();
    mailbox.beforeUpdate = (_id, index) => {
      if (index === mailbox.calls.update.length) controller.abort();
    };
    const outcome = await h.projection.project(h.actions, { refs: await refsFor(h, uids.slice(CLEANUP_CHUNK + 4)), signal: controller.signal });
    mailbox.beforeUpdate = undefined;
    // Cancelled after cleanup removed the first chunk: the outcome must not claim that nothing changed.
    expect(outcome).toMatchObject({ status: "denied", reason: "cancelled", message: `Cancelled; 1 earlier tag was removed, ${left} remain.` });
    expect((outcome as { message: string }).message).not.toMatch(/no message was changed/i);
    // Nothing of the new run was tagged; the previous run's last entries are still named by the ledger.
    expect(mailbox.tagFolderMembers(TAG).sort()).toEqual(uids.slice(FIRST, CLEANUP_CHUNK + 4).sort());
    expect((await h.projection.ledger()).map((r) => r.messageId)).toEqual(first.slice(FIRST).map((r) => r.messageId));
  });
});

describe("declining the confirmation", () => {
  it("tags nothing, leaves the ledger as it was (the previous run's leftovers only), and says so", async () => {
    const { mailbox, uids } = messageBox(3);
    const h = projectionHarness({ mailbox, confirmation: new ScriptedConfirmation(false) });
    const outcome = await h.projection.project(h.actions, { refs: await refsFor(h, uids) });
    expect(outcome).toMatchObject({ status: "declined" });
    expect(mailbox.effectCount).toBe(0);
    expect(await h.projection.ledger()).toEqual([]);
  });
});

describe("logging: structured counts only", () => {
  it("never logs a subject, an address, a body sentinel, a Message-ID or a tag's message list", async () => {
    const logs = capturingLogger();
    const { mailbox, uids } = messageBox(4);
    const h = projectionHarness({ mailbox, logger: logs.logger });
    await h.projection.project(h.actions, { refs: await refsFor(h, uids) });
    mailbox.delete(uids[0]!);
    await h.projection.cleanup(h.actions);
    expect(logs.lines.length).toBeGreaterThan(0);
    const text = logs.lines.join("\n");
    for (const forbidden of ["Subject ", "BODY-SENTINEL", "alice@example.test", "example.test", "keyword-"]) expect(text, forbidden).not.toContain(forbidden);
  });
});

describe("overlapping projections", () => {
  /** A confirmation dialog the test holds open until `release(answer)`. */
  const heldConfirmation = () => {
    let release!: (answer: boolean) => void;
    const confirmation = new ScriptedConfirmation(() => new Promise<boolean>((resolve) => (release = resolve)));
    return { confirmation, release: (answer: boolean) => release(answer) };
  };

  it("a second project() while one is in flight is refused: one confirmation, and the approved tags stay (never cleaned up by the second)", async () => {
    const { mailbox, uids } = messageBox(4);
    const held = heldConfirmation();
    const h = projectionHarness({ mailbox, confirmation: held.confirmation });
    const a = await refsFor(h, [uids[0]!, uids[1]!]);
    const b = await refsFor(h, [uids[2]!, uids[3]!]);
    const first = h.projection.project(h.actions, { refs: a });
    await new Promise((r) => setTimeout(r, 20)); // the first is now waiting for the user
    expect(h.confirmation.requests).toHaveLength(1);
    const second = await h.projection.project(h.actions, { refs: b });
    expect(second).toMatchObject({ status: "busy", message: expect.stringMatching(/already running/) });
    held.release(true);
    expect(await first).toMatchObject({ status: "projected", tagged: 2 });
    expect(h.confirmation.requests).toHaveLength(1); // the refused call asked nobody
    expect(mailbox.tagFolderMembers(TAG).sort()).toEqual([uids[0]!, uids[1]!].sort());
    expect((await h.projection.ledger()).length).toBe(2);
  });

  it("the refusal ends with the first projection, also when it fails: a later project() runs normally", async () => {
    const { mailbox, uids } = messageBox(2);
    const h = projectionHarness({ mailbox, confirmation: new ScriptedConfirmation(false) });
    const refs = await refsFor(h, uids);
    const [declined, refused] = await Promise.all([h.projection.project(h.actions, { refs }), h.projection.project(h.actions, { refs })]);
    expect(declined.status).toBe("declined");
    expect(refused.status).toBe("busy");
    const again = await h.projection.project(h.actions, { refs });
    expect(again.status).toBe("declined"); // asked again: not stuck on busy
    expect(h.confirmation.requests).toHaveLength(2);
  });

  it("the in-flight flag clears when project() rejects: the ledger write throws once, and the next project() runs instead of returning busy", async () => {
    const { mailbox, uids } = messageBox(2);
    const h = projectionHarness({ mailbox });
    let failures = 0;
    const flaky = {
      ...h.records,
      put: async (collection: string, key: string, value: Parameters<typeof h.records.put>[2]) => {
        if (collection === PROJECTION_COLLECTION && key === LEDGER_KEY && failures++ === 0) throw new Error("ledger write failed");
        return h.records.put(collection, key, value);
      },
    };
    const service = new ProjectionServiceImpl({ records: flaky, resolver: h.resolver, permissions: h.permissions, clock: h.clock });
    const refs = await refsFor(h, uids);
    await expect(service.project(h.actions, { refs })).rejects.toThrow("ledger write failed");
    expect(failures).toBe(1);
    const again = await service.project(h.actions, { refs });
    expect(again.status).not.toBe("busy");
    expect(again).toMatchObject({ status: "projected", tagged: 2 });
  });

  it("projections one after the other each clean the previous one", async () => {
    const { mailbox, uids } = messageBox(4);
    const h = projectionHarness({ mailbox });
    expect((await h.projection.project(h.actions, { refs: await refsFor(h, [uids[0]!, uids[1]!]) })).status).toBe("projected");
    expect(await h.projection.project(h.actions, { refs: await refsFor(h, [uids[2]!, uids[3]!]) })).toMatchObject({ status: "projected", cleanup: { removed: 2 } });
    expect(mailbox.tagFolderMembers(TAG).sort()).toEqual([uids[2]!, uids[3]!].sort());
  });
});

describe("permissions API unavailable (a synchronous throw from the gate)", () => {
  const throwing = () => {
    const permissions = new FakePermissions(true);
    permissions.request = () => {
      throw new Error("browser.permissions is not available in this context");
    };
    return permissions;
  };

  it("enable() resolves to the denial message instead of throwing", async () => {
    const { mailbox } = messageBox(1);
    const h = projectionHarness({ mailbox, permissions: throwing() });
    let asked: Promise<{ enabled: boolean; message: string }> | undefined;
    expect(() => (asked = h.projection.enable())).not.toThrow();
    expect(await asked).toMatchObject({ enabled: false, message: expect.stringMatching(/not granted/) });
  });

  it("requestReadAccess() resolves to the denial message instead of throwing", async () => {
    let asked: Promise<{ granted: boolean; message: string }> | undefined;
    expect(() => (asked = requestReadAccess(throwing()))).not.toThrow();
    expect(await asked).toMatchObject({ granted: false, message: expect.stringMatching(/not allowed/) });
  });

  it("isEnabled() rejects rather than throws, so projection reports permission_denied", async () => {
    const { mailbox, uids } = messageBox(1);
    const permissions = new FakePermissions(true);
    permissions.has = () => {
      throw new Error("browser.permissions is not available in this context");
    };
    const h = projectionHarness({ mailbox, permissions });
    await expect(h.projection.isEnabled()).rejects.toThrow();
    expect(await h.projection.project(h.actions, { refs: await refsFor(h, uids) })).toMatchObject({ status: "permission_denied" });
  });
});

// ---- AC-INV-2 ---------------------------------------------------------------------------------------------------

const TAG_POOL = ["$label1", "$label2", "work", TAG, "tbas_other"];
const N = 6;

describe("AC-INV-2: projection ledger and cleanup under a crash at any point (property)", () => {
  /** Where the projection crashes: never, before the ledger is durable, or at the k-th tag write (the ledger is durable by then). */
  type Crash = { kind: "none" } | { kind: "ledger" } | { kind: "update"; at: number };
  const crashArb = fc.oneof(fc.constant<Crash>({ kind: "none" }), fc.constant<Crash>({ kind: "ledger" }), fc.nat({ max: N }).map((at): Crash => ({ kind: "update", at })));
  /** A first cleanup attempt may crash too (at the k-th removal); a second one then finishes the job. */
  const cleanupCrashArb = fc.option(fc.nat({ max: N }), { nil: undefined });

  it("after a crash and a restart, cleanup leaves the result tag on no ledger message, changes no message outside the ledger and no non-result tag", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.subarray(TAG_POOL), { minLength: N, maxLength: N }),
        fc.array(fc.boolean(), { minLength: N, maxLength: N }),
        crashArb,
        cleanupCrashArb,
        async (preTags, matchFlags, crash, cleanupCrash) => {
          // Pre-existing tags are arbitrary, the result tag included: a message that carries it from before and is NOT in the
          // ledger is not this run's to clean.
          const { mailbox, uids } = messageBox(N, { tags: (i) => preTags[i]! });
          const h = projectionHarness({ mailbox });
          const refs = await refsFor(h, uids.filter((_, i) => matchFlags[i]));
          const initial = snapshot(mailbox, uids);

          let updates = 0;
          mailbox.beforeUpdate = () => {
            if (crash.kind === "update" && updates++ === crash.at) throw new Error("crash");
          };
          const put = h.records.put.bind(h.records);
          if (crash.kind === "ledger") {
            h.records.put = async (c, k, v) => {
              if (k === LEDGER_KEY) throw new Error("crash before the ledger is durable");
              await put(c, k, v);
            };
          }
          await h.projection.project(h.actions, { refs }).catch(() => undefined);
          mailbox.beforeUpdate = undefined;
          h.records.put = put;

          // The restarted page reads the durable ledger. Whatever the crash point, it names every message that carries the tag
          // because of this run.
          const ledger = new Set((await h.service().ledger()).map((r) => r.messageId!));
          const crashed = snapshot(mailbox, uids);
          uids.forEach((u, i) => {
            const addedByRun = crashed[u]!.includes(TAG) && !initial[u]!.includes(TAG);
            if (addedByRun) expect(ledger.has(`m${i}@example.test`), `message ${i} was tagged but is not in the ledger`).toBe(true);
          });

          if (cleanupCrash !== undefined) {
            let removals = 0;
            mailbox.beforeUpdate = () => {
              if (removals++ === cleanupCrash) throw new Error("crash during cleanup");
            };
            await h.service().cleanup(h.actions);
            mailbox.beforeUpdate = undefined;
          }
          const report = await h.service().cleanup(h.actions);
          expect(report.failed).toBe(0);
          expect(report.remaining).toBe(0);
          expect(await h.service().ledger()).toEqual([]);

          const after = snapshot(mailbox, uids);
          uids.forEach((u, i) => {
            const inLedger = ledger.has(`m${i}@example.test`);
            // The result tag remains on no ledger message.
            if (inLedger) expect(after[u], `ledger message ${i} still has the result tag`).not.toContain(TAG);
            // A message outside the ledger had its tags changed by nothing: not by the crash, not by the cleanup.
            else expect(after[u], `message ${i} outside the ledger changed`).toEqual(initial[u]);
            // No non-result tag changed on any message.
            expect(after[u]!.filter((k) => k !== TAG), `message ${i} lost or gained a non-result tag`).toEqual(initial[u]!.filter((k) => k !== TAG));
          });
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("cleanup idempotence and key namespace (properties)", () => {
  it("cleanup twice is the same as once", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.subarray(TAG_POOL), { minLength: N, maxLength: N }), fc.array(fc.boolean(), { minLength: N, maxLength: N }), async (preTags, flags) => {
        const { mailbox, uids } = messageBox(N, { tags: (i) => preTags[i]! });
        const h = projectionHarness({ mailbox });
        await h.projection.project(h.actions, { refs: await refsFor(h, uids.filter((_, i) => flags[i])) });
        await h.projection.cleanup(h.actions);
        const once = snapshot(mailbox, uids);
        const writes = mailbox.calls.update.length;
        const second = await h.projection.cleanup(h.actions);
        expect(snapshot(mailbox, uids)).toEqual(once);
        expect(mailbox.calls.update).toHaveLength(writes);
        expect(second).toMatchObject({ removed: 0, remaining: 0 });
      }),
      { numRuns: 60 },
    );
  });

  it("over arbitrary keys: projection accepts exactly the extension namespace, and a tag outside it is never added or removed by it", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ maxLength: 12 }), async (key) => {
        const { mailbox, uids } = messageBox(2, { tags: () => ["$label1"] });
        const h = projectionHarness({ mailbox });
        const outcome = await h.projection.project(h.actions, { refs: await refsFor(h, uids), tagKey: key });
        const owned = /^tbas_[a-z0-9_]+$/.test(key);
        if (!owned) {
          expect(outcome.status).toBe("failed");
          expect(mailbox.effectCount).toBe(0);
        } else {
          expect((outcome as ProjectOutcome).status).toBe("projected");
          expect(mailbox.tagFolderMembers(key)).toHaveLength(2);
        }
        for (const u of uids) expect(mailbox.tagsOf(u)).toContain("$label1");
      }),
      { numRuns: 80 },
    );
  });
});
