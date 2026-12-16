// `GuardedActionsHost.untagScope` (Clear all's per-module tag cleanup) over the shipping policy: the only thing it allows is removing the tags it
// was minted for. Its context is `cleanup`, which no model or agent path accepts, and a child behaves the same way; after `revoke` both are dead.
import { describe, expect, it } from "vitest";
import { AgentAccessImpl, AgentRefusedError, INDEX_EMBED, MAIL_OPEN, MAIL_READ, MAIL_SEARCH, MAIL_SELECTED, MAIL_SHOW_TAG_FOLDER, MAIL_TAG, MAIL_UNTAG, SEARCH_SEMANTIC, type GuardedActions } from "../../src/application";
import { mcpAction } from "../../src/domain";
import { messageBox, projectionHarness, refsFor } from "../doubles/projection";

const OWN = "tbas_x";

async function scoped() {
  const { mailbox, uids } = messageBox(2, { tags: () => [OWN, "tbas_result"] });
  const h = projectionHarness({ mailbox });
  const refs = await refsFor(h, uids);
  const scope = h.guarded.untagScope([OWN]);
  return { h, mailbox, uids, refs, scope };
}

/** Everything the narrowed actions must refuse, by what they answer. */
async function refusals(actions: GuardedActions, refs: Awaited<ReturnType<typeof scoped>>["refs"]) {
  return {
    otherKey: (await actions.mail.removeTag(refs, "tbas_result")).status,
    tag: (await actions.mail.addTag(refs, OWN)).status,
    move: (await actions.mail.move(refs[0]!, { accountId: "acct", path: "/Archive" })).status,
    open: (await actions.mail.open(refs[0]!)).status,
    folder: (await actions.mail.showTagFolder(OWN)).status,
    create: (await actions.mail.createFolder({ accountId: "acct", path: "/Inbox" }, "x")).status,
    mcp: (await actions.mcp.callTool("server", "tool", {})).status,
  };
}

const DENIED = { otherKey: "denied", tag: "denied", move: "denied", open: "denied", folder: "denied", create: "denied", mcp: "denied" };

describe("untagScope", () => {
  it("allows removing only its own tag: every other action and every other key is denied", async () => {
    const { mailbox, uids, refs, scope } = await scoped();
    expect(scope.actions.context.kind).toBe("cleanup");
    for (const action of [MAIL_TAG, MAIL_READ, MAIL_SEARCH, MAIL_SELECTED, "mail_move", MAIL_OPEN, MAIL_SHOW_TAG_FOLDER, "mail_create_folder", SEARCH_SEMANTIC, INDEX_EMBED, mcpAction("server", "tool")]) expect(scope.actions.decide(action), action).toBe("deny");
    expect(scope.actions.decide(MAIL_UNTAG)).toBe("allow");
    expect(await refusals(scope.actions, refs)).toEqual(DENIED);
    expect((await scope.actions.mail.removeTag(refs, OWN)).status).toBe("ok");
    for (const uid of uids) expect(mailbox.tagsOf(uid)).toEqual(["tbas_result"]);
  });

  it("a child is narrowed the same way, and after revoke both answer revoked", async () => {
    const { refs, scope } = await scoped();
    const child = scope.child();
    expect(child.actions.context.kind).toBe("cleanup");
    expect(await refusals(child.actions, refs)).toEqual(DENIED);
    scope.revoke();
    for (const actions of [scope.actions, child.actions]) {
      expect(actions.isLive()).toBe(false);
      expect(await actions.mail.removeTag(refs, OWN)).toMatchObject({ status: "denied", reason: "revoked" });
    }
  });

  it("no agent path accepts it", async () => {
    const { h, scope } = await scoped();
    const agent = new AgentAccessImpl({ registry: { list: () => [], get: () => undefined } as never, bind: async () => { throw new Error("never bound"); } });
    await expect(agent.start({ prompt: "x", actions: scope.actions })).rejects.toBeInstanceOf(AgentRefusedError);
    expect(h.guarded.owns(scope.actions)).toBe(true);
  });
});
