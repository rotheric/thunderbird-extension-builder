// A ref issued with `copies: 0` (its copy probe did not see the message itself: the same-session observation rule, class xxiii) is never resolved, and
// nothing re-establishes its identity from inferred evidence (class xxiv). "Exactly one identical message seen now" cannot tell "its numeric id changed"
// from "this copy was deleted and an identical copy elsewhere survives" (AC-MAIL-2 row 7), so the scan leaves such a ref `ambiguous` for good. The repair is a
// rebuild of the job, which lists the message again and probes it in the same session (docs/compatibility.md "Mail adapters", spec.md "Implementation note (S11 r6)").
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { UNOBSERVED_COPIES, createIdentityResolver, createMailAccess } from "../../src/adapters/thunderbird";
import { INDEX_WORKFLOW_ID } from "../../src/application";
import type { MailRef, VectorRecord } from "../../src/domain";
import type { ThunderbirdMailApi } from "../../src/adapters/thunderbird/api";
import type { FakeMailbox } from "../doubles/mailbox";
import { rig } from "./index-rig";

/** The mailbox's API with `hook` run right before the first `messages.query` (a listing search's first copy probe). */
const beforeFirstProbe = (mailbox: FakeMailbox, hook: () => void): ThunderbirdMailApi => {
  let calls = 0;
  const query = mailbox.messages.query;
  return { accounts: mailbox.accounts, folders: mailbox.folders, messageDisplay: mailbox.messageDisplay, mailTabs: mailbox.mailTabs, messages: { ...mailbox.messages, query: async (q: never) => (++calls === 1 && hook(), query(q)) } } as ThunderbirdMailApi;
};

/** Replaces the ref of every stored vector by the one `issued` holds for the same message (Message-ID and fingerprint). */
async function storeRefs(r: ReturnType<typeof rig>, issued: MailRef[]): Promise<void> {
  const byKey = new Map(issued.map((ref) => [JSON.stringify([ref.messageId, ref.fingerprint]), ref]));
  const stored = await r.vectors.list({ limit: 1000 });
  await r.vectors.upsert(stored.map((v): VectorRecord => {
    const ref = v.metadata.ref as unknown as MailRef;
    const next = byKey.get(JSON.stringify([ref.messageId, ref.fingerprint]));
    return next === undefined ? v : { ...v, metadata: { ...v.metadata, ref: next as never } };
  }));
}

const storedRefs = async (r: ReturnType<typeof rig>): Promise<MailRef[]> => (await r.vectors.list({ limit: 1000 })).map((v) => v.metadata.ref as unknown as MailRef);

describe("a copies: 0 ref is never re-established from inferred evidence (AC-MAIL-2 row 7, AC-INV-5)", () => {
  it("copies in F and G; F's copy is deleted between the listing and the probe: no scan run ever makes the ref resolve to G", async () => {
    const r = rig();
    const [inF] = r.addMessages(1, "/Inbox");
    const inG = r.mailbox.copy(inF!, "acct", "/Archive");
    await r.indexing.start({ scope: r.scope(["/Inbox"]) }, r.interactive());
    await r.jobs.idle();
    await r.flush();
    // A listing of F whose copy probe runs after F's copy was deleted: the probe sees only G's copy, which is not the listed message, so the ref is copies 0.
    const api = beforeFirstProbe(r.mailbox, () => r.mailbox.delete(inF!));
    const issued = (await createMailAccess(api, { resolver: createIdentityResolver(api) }).search({ folders: [{ accountId: "acct", path: "/Inbox" }] })).map((s) => s.ref);
    expect(issued).toHaveLength(1);
    expect(issued[0]!.copies).toBe(UNOBSERVED_COPIES);
    await storeRefs(r, issued);

    const actions = r.guarded.forWorkflow(INDEX_WORKFLOW_ID);
    for (let run = 0; run < 4; run++) {
      const report = run % 2 === 0 ? await r.indexing.scanChunk({ actions }) : await r.indexing.scan({ actions });
      expect(report).toMatchObject({ checked: 1, ambiguous: 1, moved: 0, deleted: 0 });
      const [ref] = await storedRefs(r);
      expect(ref).toEqual(issued[0]); // not re-issued, not re-keyed to G
      const outcome = await r.resolver.resolve(ref!);
      expect(outcome.status).not.toBe("resolved");
    }
    expect(r.mailbox.has(inG)).toBe(true);
  });

  it("property: whatever the scan runs and mailbox changes after issue, a ref whose copy was deleted before its probe never resolves", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom("scan", "scanChunk", "restart", "moveSurvivor", "copySurvivor"), { maxLength: 8 }),
        async (steps) => {
          const r = rig();
          const [inF] = r.addMessages(1, "/Inbox");
          const inG = r.mailbox.copy(inF!, "acct", "/Archive");
          await r.indexing.start({ scope: r.scope(["/Inbox"]) }, r.interactive());
          await r.jobs.idle();
          await r.flush();
          const api = beforeFirstProbe(r.mailbox, () => r.mailbox.delete(inF!));
          const issued = (await createMailAccess(api, { resolver: createIdentityResolver(api) }).search({ folders: [{ accountId: "acct", path: "/Inbox" }] })).map((s) => s.ref);
          await storeRefs(r, issued);
          const actions = r.guarded.forWorkflow(INDEX_WORKFLOW_ID);
          for (const step of steps) {
            if (step === "scan") await r.indexing.scan({ actions });
            else if (step === "scanChunk") await r.indexing.scanChunk({ actions });
            else if (step === "restart") r.mailbox.restart();
            else if (step === "moveSurvivor") r.mailbox.moveUid(inG, "acct", r.mailbox.folderOf(inG)!.path === "/Inbox" ? "/Archive" : "/Inbox");
            else r.mailbox.copy(inG, "acct", "/Archive");
            for (const ref of await storedRefs(r)) expect((await r.resolver.resolve(ref)).status).not.toBe("resolved");
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});

describe("Rebuild re-issues a copies: 0 ref of a message that is still there", () => {
  it("the numeric ids changed between the listing and the probe; the scan leaves the ref; a rebuild issues it again under the observation rule", async () => {
    const r = rig();
    const uids = r.addMessages(2);
    await r.indexing.start({ scope: r.scope() }, r.interactive());
    await r.jobs.idle();
    await r.flush();
    const [job] = await r.jobs.list();
    // A listing whose copy probes run after a restart renumbered every message: each probe sees its message under another id, so every ref is copies 0.
    const api = beforeFirstProbe(r.mailbox, () => r.mailbox.restart());
    const issued = (await createMailAccess(api, { resolver: createIdentityResolver(api) }).search({})).map((s) => s.ref);
    expect(issued.every((ref) => ref.copies === UNOBSERVED_COPIES)).toBe(true);
    await storeRefs(r, issued);
    expect(await r.indexing.scan({ actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID) })).toMatchObject({ checked: 2, ambiguous: 2 });

    await r.jobs.rebuild(job!.id);
    await r.jobs.idle();
    await r.flush();
    const after = await storedRefs(r);
    expect(after).toHaveLength(2);
    for (const ref of after) {
      expect(ref.copies).toBe(1);
      const outcome = await r.resolver.resolve(ref);
      expect(outcome.status).toBe("resolved");
      const uid = r.mailbox.uidOfNumeric((outcome as { ref: MailRef }).ref.lastNumericId);
      expect(uids).toContain(uid);
      expect(ref.lastNumericId).toBe(r.mailbox.numericId(uid!)); // its own current id, observed by the rebuild's listing
    }
  });
});
