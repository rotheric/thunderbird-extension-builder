import { describe, expect, it, vi } from "vitest";
import { modelSignature } from "../../../src/application";
import { ARCHIVE, classifierWorld, deliver, quiesce, start, status, tagsOf, testAccounts } from "./rig";

function setup(delayMs = 0) {
  const w = classifierWorld({ delayMs });
  const c = start(w);
  const account = testAccounts([ARCHIVE])[0]!;
  account.rules = [
    { tagKey: "tbas_class_invoice", prompt: "Match invoices", enabled: true },
    { tagKey: "tbas_class_urgent", prompt: "Match urgent requests", enabled: true },
    { tagKey: "tbas_class_paused", prompt: "Match receipts", enabled: false },
  ];
  const request = async (type: string, payload: object) => c.handleModuleMessage({
    type: "tbas.module.classification." + type, id: crypto.randomUUID(), ...payload,
  }, true) as Promise<any>;
  const save = async () => request("enable", { accounts: [account], revision: (await status(c)).settings.revision, destination: modelSignature(w.defaultGenerative) });
  const scan = (revision: number) => request("rescan", { revision, accountId: account.accountId });
  return { w, c, account, request, save, scan };
}

describe("user rules and manual classification", () => {
  it("adds every matching tag, binds the cache to each prompt and clears both ledger entries", async () => {
    const { w, c, save, account } = setup();
    const uid = w.uids.archive[0]!;
    w.mailbox.setText(uid, "URGENT invoice");
    expect(await save()).toMatchObject({ ok: true, settings: { accounts: [account] } });
    await deliver(w, [uid]);
    await quiesce(c);
    expect(tagsOf(w, uid).sort()).toEqual(["tbas_class_invoice", "tbas_class_urgent"]);
    expect(w.model.state.calls).toBe(2);
    account.rules[0]!.prompt = "Match invoices due tomorrow";
    expect((await save()).ok).toBe(true);
    await deliver(w, [uid]);
    await quiesce(c);
    expect(w.model.state.calls).toBe(3);
    expect(await w.startPage().link.clearAll({ confirmed: true })).toMatchObject({ status: "cleared", tagsLeft: 0 });
    expect(tagsOf(w, uid)).toEqual([]);
  });

  it("lists existing messages only in approved folders and reports progress to completion", async () => {
    const { w, c, request, save, scan } = setup();
    const uid = w.uids.archive[0]!;
    w.mailbox.setText(uid, "URGENT invoice");
    w.mailbox.setText(w.uids.inbox[0]!, "URGENT out of scope");
    const { settings } = await save();
    expect(await scan(settings.revision - 1)).toMatchObject({ ok: false });
    expect(w.model.state.calls).toBe(0);
    const { job } = await scan(settings.revision);
    await quiesce(c);
    expect(await request("scan-status", { jobId: job.id })).toMatchObject({ job: {
      state: "completed", accountId: "acct", total: w.uids.archive.length, processed: w.uids.archive.length, skipped: 0,
    } });
    expect(w.model.state.items.some(item => item.includes("out of scope"))).toBe(false);
    expect(tagsOf(w, uid)).toHaveLength(2);
  });

  it("cancels a durable rescan and keeps disabled rules and folders for reactivation", async () => {
    const { w, c, account, save, scan, request } = setup(500);
    const { settings } = await save();
    const { job } = await scan(settings.revision);
    expect(await request("cancel-scan", { jobId: job.id })).toMatchObject({ job: { state: "cancelled" } });
    await quiesce(c);
    account.enabled = false;
    expect(await save()).toMatchObject({ settings: { enabled: false, accounts: [account] } });
    expect((await status(c)).settings.accounts).toEqual([account]);
    expect((await scan(settings.revision)).ok).toBe(false);
    expect(tagsOf(w, w.uids.archive[0]!)).toEqual([]);
  });

  it("does not reactivate an account by saving rules elsewhere, and restores its configuration", async () => {
    const { w, c, account, save, request, scan } = setup();
    const uid = w.uids.archive[0]!;
    w.mailbox.setText(uid, "URGENT invoice");
    const { settings } = await save();
    const page = w.startPage();
    await page.setAccountActive("acct", false);
    expect(await scan(settings.revision)).toMatchObject({ ok: false });
    await deliver(w, [uid]);
    await quiesce(c);
    expect(w.model.state.calls).toBe(0);
    const second = testAccounts([{ accountId: "other", path: "/Inbox" }]);
    expect(await request("enable", { accounts: second, revision: settings.revision, destination: modelSignature(w.defaultGenerative) })).toMatchObject({ ok: true });
    expect((await status(c)).folders.every((f: { accountId: string }) => f.accountId !== "acct")).toBe(true);
    await page.setAccountActive("acct", true);
    expect((await status(c)).settings.accounts).toContainEqual(account);
    await deliver(w, [uid]);
    await quiesce(c);
    expect(tagsOf(w, uid)).toHaveLength(2);
  });

  it("preserves omitted accounts on a stale tab and saves all-off settings without tag permissions", async () => {
    const { w, c, account, save, request } = setup();
    account.enabled = false;
    w.mailPermissions.granted.delete("messagesUpdate");
    const { settings } = await save();
    expect(settings.enabled).toBe(false);
    const second = testAccounts([{ accountId: "other", path: "/Inbox" }]);
    second[0]!.enabled = false;
    expect(await request("enable", { accounts: second, revision: settings.revision, destination: modelSignature(w.defaultGenerative) })).toMatchObject({ ok: true });
    expect((await status(c)).settings.accounts).toContainEqual(account);
    expect(w.model.state.calls).toBe(0);
  });

  it("never attaches a fresh scan to a prior approval", async () => {
    const { c, account, save, scan, request } = setup(250);
    const first = await scan((await save()).settings.revision);
    account.rules[0]!.prompt = "Match overdue invoices";
    const second = await scan((await save()).settings.revision);
    expect(second.job.id).not.toBe(first.job.id);
    await request("cancel-scan", { jobId: second.job.id });
    await quiesce(c);
  });

  it("aborts in-flight classification and prevents the next rule from sending on deactivation", async () => {
    const { w, c, save } = setup(1500);
    const uid = w.uids.archive[0]!;
    w.mailbox.setText(uid, "URGENT invoice");
    await save();
    await deliver(w, [uid]);
    await vi.waitFor(() => expect(w.model.state.inFlight).toBe(1));
    await w.startPage().setAccountActive("acct", false);
    await quiesce(c);
    expect(w.model.state.calls).toBe(1);
    expect(w.model.state.items).toEqual([]);
    expect(tagsOf(w, uid)).toEqual([]);
  });

  it("binds the permitted tag keys to their own account, even for a request made directly to the host", async () => {
    const { w, c, account, request } = setup();
    const [other] = testAccounts([{ accountId: "other", path: "/Inbox" }]);
    await request("enable", { accounts: [account, other], revision: 0, destination: modelSignature(w.defaultGenerative) });
    const grant = (await c.workflowGrants.read("classification"))!;
    const [ref] = await c.context.mail.search({ folders: [ARCHIVE] });
    const result = await c.workflowModels.run({
      workflowId: "classification", approvalId: grant.approvalId, refs: [ref!.ref], signal: new AbortController().signal,
    }, async ({ actions }) => actions.mail.addTag([ref!.ref], other!.rules[0]!.tagKey));
    expect(result).toMatchObject({ status: "denied", reason: "policy" });
  });

  it("refuses empty criteria, unrelated or duplicate tag keys, and cross-account folders", async () => {
    const { account, save } = setup();
    const rule = account.rules[0]!;
    for (const tagKey of ["$label1", "tbas_result", "tbas_class_urgent", "tbas_other"]) {
      rule.tagKey = tagKey;
      expect((await save()).ok).toBe(false);
    }
    rule.tagKey = "tbas_class_invoice";
    rule.prompt = " ";
    expect((await save()).ok).toBe(false);
    rule.prompt = "Match invoice";
    account.folders = [{ accountId: "different", path: "/Archive" }];
    expect((await save()).ok).toBe(false);
  });
});

it("runs only the confirmed rule on existing messages and leaves new-mail rules intact", async () => {
  const { w, c, account, request, save } = setup();
  const uid = w.uids.archive[0]!;
  w.mailbox.setText(uid, "URGENT invoice");
  const { settings } = await save();
  const scope = { accountId: account.accountId, revision: settings.revision, approvalId: settings.approvalId };
  const ruleTag = account.rules[1]!.tagKey;
  for (const invalid of [{}, { ruleTag: null }, { ruleTag: "missing" }, { ruleTag: account.rules[2]!.tagKey },
    { ruleTag, approvalId: "old" }, { ruleTag, revision: settings.revision - 1 }, { ruleTag, accountId: "other" }]) {
    expect(await request("run-rule", { ...scope, ...invalid })).toMatchObject({ ok: false });
  }
  expect(w.model.state.calls).toBe(0);
  const { job } = await request("run-rule", { ...scope, ruleTag });
  expect(job).toMatchObject({ ruleTag, accountId: account.accountId });
  await quiesce(c);
  expect(await request("scan-status", { jobId: job.id })).toMatchObject({ job: {
    state: "completed", ruleTag, processed: w.uids.archive.length, skipped: 0,
  } });
  expect(w.model.state.calls).toBe(w.uids.archive.length);
  expect(tagsOf(w, uid)).toEqual([ruleTag]);
  await deliver(w, [uid]);
  await quiesce(c);
  expect(tagsOf(w, uid).sort()).toEqual(["tbas_class_invoice", "tbas_class_urgent"]);
});

it("keeps a running single-rule scan distinct from other scopes and supports cancellation", async () => {
  const { c, account, save, request, scan } = setup(500);
  const { settings } = await save();
  const scope = { accountId: account.accountId, revision: settings.revision, approvalId: settings.approvalId };
  const run = (ruleTag: string) => request("run-rule", { ...scope, ruleTag });
  const { job } = await run("tbas_class_invoice");
  expect(await run("tbas_class_invoice")).toMatchObject({ job: { id: job.id } });
  expect(await run("tbas_class_urgent")).toEqual({ ok: false, error: "busy" });
  expect(await scan(settings.revision)).toEqual({ ok: false, error: "busy" });
  expect(await request("cancel-scan", { jobId: job.id })).toMatchObject({ job: { state: "cancelled" } });
  await quiesce(c);
});
