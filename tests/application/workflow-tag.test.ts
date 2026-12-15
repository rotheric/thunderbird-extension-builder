import { describe, expect, it } from "vitest";
import { DefaultExecutionPolicy, createGuardedActions } from "../../src/application";
import { RecordingMailActions, RecordingMailOpener, RecordingMcpClient, ScriptedConfirmation, passThroughResolver, refs } from "../doubles/ports";
import type { MailIdentityResolver } from "../../src/domain";

function setup(resolver: MailIdentityResolver = passThroughResolver) {
  const policy = new DefaultExecutionPolicy();
  policy.allowWorkflow("wf", ["mail_tag", "mail_untag", "mail_move", "mail_open", "mail_show_tag_folder", "mcp:server:tool"]);
  const mail = new RecordingMailActions();
  const host = createGuardedActions({ policy, mail, resolver, confirmation: new ScriptedConfirmation(true), mcp: new RecordingMcpClient(), opener: new RecordingMailOpener() });
  return { host, mail };
}

describe("restricted workflow tagging", () => {
  it("permits only approved messages and tag, including in delegated children", async () => {
    const { host, mail } = setup();
    const approved = refs(2);
    const original = structuredClone(approved);
    const scope = host.workflowScope("wf", { tagKey: "tbas_ok", refs: approved, current: async () => true });
    approved[0]!.folderPath = "/changed";
    const actions = host.delegate(scope.actions).actions;
    expect(host.owns(actions)).toBe(true);
    expect(host.owns({ ...actions })).toBe(false);
    expect(await actions.mail.addTag([original[0]!], "tbas_ok")).toMatchObject({ status: "ok" });
    expect(await actions.mail.addTag(original, "tbas_other")).toMatchObject({ status: "denied" });
    expect(await actions.mail.addTag([{ ...original[0]!, folderPath: "/elsewhere" }], "tbas_ok")).toMatchObject({ status: "denied" });
    expect(await actions.mail.removeTag([], "tbas_ok")).toMatchObject({ status: "denied" });
    expect(await actions.mail.open(original[0]!)).toMatchObject({ status: "denied" });
    expect(actions.decide("mail_move")).toBe("deny");
    expect(actions.decide("mcp:server:tool")).toBe("deny");
    expect(mail.calls).toHaveLength(1);
  });

  it("rejects a resolved message moved out of its approved folder", async () => {
    const { host, mail } = setup({ resolve: async (ref) => ({ status: "resolved", ref: { ...ref, folderPath: "/moved" }, moved: true }) });
    const approved = refs(1);
    const actions = host.workflowScope("wf", { tagKey: "tbas_ok", refs: approved, current: async () => true }).actions;
    expect(await actions.mail.addTag(approved, "tbas_ok")).toMatchObject({ status: "denied" });
    expect(mail.calls).toHaveLength(0);
  });

  it("rechecks consent immediately before effect and fails closed on errors or revocation", async () => {
    const { host, mail } = setup();
    const approved = refs(1);
    for (const current of [async () => false, async () => { throw new Error("offline"); }]) {
      const actions = host.workflowScope("wf", { tagKey: "tbas_ok", refs: approved, current }).actions;
      expect(await actions.mail.addTag(approved, "tbas_ok")).toMatchObject({ status: "denied" });
    }
    let release!: (value: boolean) => void;
    const scope = host.workflowScope("wf", { tagKey: "tbas_ok", refs: approved, current: () => new Promise((resolve) => { release = resolve; }) });
    const pending = scope.actions.mail.addTag(approved, "tbas_ok");
    await viWait(() => release !== undefined);
    scope.revoke();
    release(true);
    expect(await pending).toMatchObject({ status: "denied", reason: "revoked" });
    expect(mail.calls).toHaveLength(0);
  });
});

async function viWait(ready: () => boolean) {
  for (let i = 0; i < 20 && !ready(); i++) await Promise.resolve();
  expect(ready()).toBe(true);
}
