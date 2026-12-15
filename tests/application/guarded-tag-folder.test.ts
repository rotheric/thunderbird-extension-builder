// GuardedMail.showTagFolder: the display of an extension-owned tag folder, and the tag key rules of S6's guarded tag calls.
import { describe, expect, it } from "vitest";
import { DefaultExecutionPolicy, MAIL_SHOW_TAG_FOLDER, createGuardedActions } from "../../src/application";
import { RecordingMailActions, RecordingMailOpener, RecordingMcpClient, ScriptedConfirmation, passThroughResolver, refs } from "../doubles/ports";

function setup(confirm = true) {
  const policy = new DefaultExecutionPolicy();
  const opener = new RecordingMailOpener();
  const mail = new RecordingMailActions();
  const confirmation = new ScriptedConfirmation(confirm);
  const host = createGuardedActions({ policy, confirmation, mail, mcp: new RecordingMcpClient(), opener, resolver: passThroughResolver });
  return { policy, opener, mail, confirmation, host };
}

describe("showTagFolder", () => {
  it("shows an extension-owned tag folder interactively, without a prompt and without touching a message", async () => {
    const { host, opener, confirmation } = setup();
    expect(await host.interactive().mail.showTagFolder("tbas_result")).toEqual({ status: "ok", value: undefined });
    expect(opener.tagFolders).toEqual(["tbas_result"]);
    expect(confirmation.requests).toEqual([]);
  });

  it("denies any key outside the extension namespace, in every context, with zero opener calls", async () => {
    const { host, opener, policy } = setup();
    policy.allowWorkflow("wf", [MAIL_SHOW_TAG_FOLDER]);
    for (const key of ["$label1", "work", "TBAS_result", "tbas_", "", "tbas result"]) {
      expect(await host.interactive().mail.showTagFolder(key), key).toMatchObject({ status: "denied", reason: "policy" });
      expect(await host.forWorkflow("wf").mail.showTagFolder(key), key).toMatchObject({ status: "denied", reason: "policy" });
    }
    expect(opener.tagFolders).toEqual([]);
  });

  it("a background workflow needs the action on its allow-list", async () => {
    const { host, opener, policy } = setup();
    policy.allowWorkflow("without", ["mail_tag"]);
    policy.allowWorkflow("with", [MAIL_SHOW_TAG_FOLDER]);
    expect(await host.forWorkflow("without").mail.showTagFolder("tbas_result")).toMatchObject({ status: "denied", reason: "policy" });
    expect(await host.forWorkflow("with").mail.showTagFolder("tbas_result")).toMatchObject({ status: "ok" });
    expect(opener.tagFolders).toEqual(["tbas_result"]);
  });

  it("revoked actions and an aborted call never reach the opener", async () => {
    const { host, opener } = setup();
    const scope = host.interactiveScope();
    scope.revoke();
    expect(await scope.actions.mail.showTagFolder("tbas_result")).toMatchObject({ status: "denied", reason: "revoked" });
    const controller = new AbortController();
    controller.abort();
    expect(await host.interactive().mail.showTagFolder("tbas_result", { signal: controller.signal })).toMatchObject({ status: "denied", reason: "cancelled" });
    expect(opener.tagFolders).toEqual([]);
  });
});

describe("tag key rules (S3, exercised by S6's projection)", () => {
  it("background addTag only for extension-owned keys; removeTag only for owned keys in any context; interactive addTag of any key needs one confirmation", async () => {
    const { host, mail, policy, confirmation } = setup(true);
    policy.allowWorkflow("wf", ["mail_tag", "mail_untag"]);
    const wf = host.forWorkflow("wf");
    const approved = host.workflowScope("wf", { tagKey: "tbas_result", refs: refs(2), current: async () => true }).actions;
    expect(await approved.mail.addTag(refs(2), "tbas_result")).toMatchObject({ status: "ok" });
    expect(await wf.mail.addTag(refs(2), "$label1")).toMatchObject({ status: "denied", reason: "policy" });
    expect(await wf.mail.removeTag(refs(2), "$label1")).toMatchObject({ status: "denied", reason: "policy" });
    expect(await host.interactive().mail.removeTag(refs(2), "work")).toMatchObject({ status: "denied", reason: "policy" });
    expect(await host.interactive().mail.removeTag(refs(2), "tbas_result")).toMatchObject({ status: "ok" });
    expect(confirmation.requests).toEqual([]);
    expect(await host.interactive().mail.addTag(refs(5), "$label1")).toMatchObject({ status: "ok" });
    expect(confirmation.requests).toEqual([{ kind: "tag", operation: "add", tagKey: "$label1", messageCount: 5 }]);
    expect(mail.calls.map((c) => c.method)).toEqual(["addTag", "removeTag", "addTag"]);
  });
});
