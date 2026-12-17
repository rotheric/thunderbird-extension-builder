// S25 over the classifier: the corrections of the shared approval primitive seen from the module that tripped them. A delivery captured under one
// grant is never classified under a later grant with the same revision (AC-CONS-13), and a tag permission revoked mid-batch stops the next send
// before any removal hook runs (AC-CONS-14).
import { describe, expect, it } from "vitest";
import type { MailFolderRef, MailRef, NewMailEvent, NewMailSource } from "../../../src/domain";
import { GRANTS_COLLECTION } from "../../../src/application";
import { CLASSIFIER_WORKFLOW_ID } from "../../../src/reference/classification";
import type { RecordedRequest } from "../../adapters/pi/recorded";
import { refsOf } from "../../application/onboarding-rig";
import { ARCHIVE, GEN_ORIGIN, classifierWorld, deliver, enable, quiesce, start, status, textReply } from "./rig";

/** The event's refs carry no copy count (the adapter issues them from the event's headers). */
const uncounted = ({ copies: _uncounted, ...r }: MailRef): MailRef => r;

/**
 * A new-mail source whose deliveries are paged as Thunderbird's are: the arrival is taken synchronously when the event fires, and the listener is
 * called once the later page was read (`release`), after `beforePage` let it go on.
 */
function pagedSource() {
  let subscription: { listener: (e: NewMailEvent, arrival: unknown) => void; arrival?: () => unknown; beforePage?: (folder: MailFolderRef, arrival: unknown) => Promise<boolean> } | undefined;
  const source: NewMailSource = {
    subscribe(listener, options = {}) {
      subscription = { listener: listener as never, ...(options.arrival ? { arrival: options.arrival as () => unknown } : {}), ...(options.beforePage ? { beforePage: options.beforePage as never } : {}) };
      return true;
    },
    update: () => true,
  };
  /** Fires the event now; the second page is read when the returned `release` is called. */
  const fire = (event: NewMailEvent) => {
    const s = subscription!;
    const arrival = s.arrival?.();
    let release!: () => void;
    const page = new Promise<void>((r) => (release = r));
    const delivered = (async () => {
      await page;
      if (s.beforePage && !(await s.beforePage(event.folder, arrival))) return;
      s.listener(event, arrival);
    })();
    return { release, delivered };
  };
  return { source, fire };
}

describe("AC-CONS-13: a delivery captured under one grant is never accepted under a later grant with the same revision", () => {
  it("a paginated delivery pending across Clear all and a re-enable is not classified", async () => {
    const w = classifierWorld();
    const urgent = w.uids.archive[0]!;
    w.mailbox.setText(urgent, "URGENT");
    const paged = pagedSource();
    const c = start(w, { newMail: paged.source });
    expect(await enable(w, c, [ARCHIVE])).toMatchObject({ ok: true });
    const before = (await status(c)).settings.revision;
    const [ref] = await refsOf(w, [urgent]);
    // Thunderbird fires the event under the first grant; its second page is still being read.
    const pending = paged.fire({ folder: ARCHIVE, refs: [uncounted(ref!)] });

    expect(await w.startPage().link.clearAll({ confirmed: true })).toMatchObject({ status: "cleared" });
    // The user sets everything up again: the same model, the same folder. The revision restarts and comes out the same.
    await w.startPage().setAccountActive("acct", true);
    w.configure(w.defaultGenerative);
    w.origins.granted.add(`${GEN_ORIGIN}/*`);
    expect(await enable(w, c, [ARCHIVE])).toMatchObject({ ok: true });
    expect((await status(c)).settings.revision).toBe(before);

    pending.release();
    await pending.delivered;
    await quiesce(c);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
    expect((await c.jobs.list()).filter((j) => j.kind === CLASSIFIER_WORKFLOW_ID)).toEqual([]);
  });

  it("a delivery fired under the re-enabled grant is classified (the check refuses only the earlier grant)", async () => {
    const w = classifierWorld();
    const urgent = w.uids.archive[0]!;
    w.mailbox.setText(urgent, "URGENT");
    const paged = pagedSource();
    const c = start(w, { newMail: paged.source });
    await enable(w, c, [ARCHIVE]);
    expect(await w.startPage().link.clearAll({ confirmed: true })).toMatchObject({ status: "cleared" });
    await w.startPage().setAccountActive("acct", true);
    w.configure(w.defaultGenerative);
    w.origins.granted.add(`${GEN_ORIGIN}/*`);
    await enable(w, c, [ARCHIVE]);
    const [ref] = await refsOf(w, [urgent]);
    const later = paged.fire({ folder: ARCHIVE, refs: [uncounted(ref!)] });
    later.release();
    await later.delivered;
    await quiesce(c);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(1);
  });
});

describe("C4: the classifier counts only a grant of its own tag", () => {
  it("a host record naming another tag is off for it: status shows off and new mail is not sent", async () => {
    const w = classifierWorld();
    const urgent = w.uids.archive[0]!;
    w.mailbox.setText(urgent, "URGENT");
    const c = start(w);
    await enable(w, c, [ARCHIVE]);
    await c.records.update(GRANTS_COLLECTION, CLASSIFIER_WORKFLOW_ID, (raw) => ({ ...(raw as object), tagKey: "tbas_other" }));
    expect((await c.workflowGrants.status(CLASSIFIER_WORKFLOW_ID)).active).toBe(true);
    expect((await status(c)).settings.enabled).toBe(false);
    await deliver(w, [urgent]);
    await quiesce(c);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
  });
});

describe("AC-CONS-14: a tag permission revoked mid-batch stops the next send before the removal hook runs", () => {
  it("one model call at a time: the permission goes during the first message's call, with no event; the second message is not sent", async () => {
    const w = classifierWorld({
      responder: (_request: RecordedRequest) => {
        // Revoked while the first call is answered; `permissions.onRemoved` is never delivered, so no hook switches the classifier off.
        w.mailPermissions.granted.delete("messagesTags");
        return textReply(JSON.stringify({ matches: false, reason: "only informs" }));
      },
    });
    const [first, second] = w.uids.archive as [number, number];
    w.mailbox.setText(first, "first");
    w.mailbox.setText(second, "second");
    const c = start(w, { backgroundModelConcurrency: 1 });
    await enable(w, c, [ARCHIVE]);
    const refs = await refsOf(w, [first, second]);
    // Both messages in ONE delivery, so one batch: the job's own permission check at the start of a batch cannot see the removal.
    w.newMail.emit({ folder: ARCHIVE, refs: refs.map(uncounted) });
    await quiesce(c);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(1);
  });
});
