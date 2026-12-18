// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { renderClassifierSettings, PERMISSION_DENIED_TEXT } from "../../../src/reference/classification/view";
import type { ScanProgress } from "../../../src/reference/classification/requests";
import type { ClassifierAccount } from "../../../src/reference/classification/settings";

const rule = { tagKey: "tbas_class_invoice", prompt: "Is this an invoice?", enabled: true };
const archive = { accountId: "work", path: "/Archive" };
const inbox = { accountId: "home", path: "/Inbox" };
const work = { accountId: "work", enabled: true, folders: [archive], rules: [rule] };
const hidden = { accountId: "hidden", enabled: true, folders: [{ accountId: "hidden", path: "/Secret" }], rules: [rule] };
const destination = { signature: { provider: "openai", model: "model", endpoint: "https://example.test/v1" }, text: "model at example.test" };
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  vi.useRealTimers();
});

function mount({
  configs = [] as ClassifierAccount[],
  allow = true,
  hasReadAccess = false,
  scans = [] as ScanProgress[],
  folders = [{ ...archive, name: "Archive", accountName: "Work" }, { ...inbox, name: "Inbox", accountName: "Home" }],
  answer = (_type: string): unknown => ({ ok: true }),
  draft = new Map<string, ClassifierAccount>(),
} = {}) {
  const request = vi.fn(async (type: string, _args?: unknown) => type === "status" ? {
    ok: true, settings: { accounts: configs, revision: 3, enabled: configs.some(config => config.enabled) }, folders, destination, scans,
  } : answer(type)) as ReturnType<typeof vi.fn>;
  const enable = vi.fn(async () => ({ enabled: allow }));
  const requestReadAccess = vi.fn(async () => ({ granted: false, message: "Reading mail is blocked." }));
  const target = document.createElement("div");
  document.body.append(target);
  const dispose = renderClassifierSettings(target, { background: { request: request as never }, accountDraft: draft, projection: { enable: enable as never }, hasReadAccess: async () => hasReadAccess, requestReadAccess });
  const unmount = () => { dispose(); target.remove(); };
  cleanup.push(unmount);
  const button = (text: string, within: ParentNode = target) => [...within.querySelectorAll("button")].find(node => node.textContent === text)!;
  const box = (text: string, within: ParentNode = target) => [...within.querySelectorAll("label")].find(node => node.textContent?.trim() === text)!.querySelector("input")!;
  const account = (id: string) => target.querySelector(`[data-account="${id}"]`)!;
  const set = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    input.value = value;
    input.dispatchEvent(new Event("input"));
  };
  return { target, button, box, account, set, request, enable, requestReadAccess, unmount };
}

it("edits multiple rules and saves independent account configuration without sending hidden accounts", async () => {
  const view = mount({ configs: [work, hidden] });
  await vi.waitFor(() => expect(view.account("work")).toBeTruthy());
  expect(view.account("hidden")).toBeNull();
  expect(view.target.textContent).toContain("retain their saved folders and rules");
  const home = view.account("home");
  view.box("Inbox", home).click();
  view.button("Add rule", home).click();
  const edit = view.account("home");
  view.set(edit.querySelector("input[type=text]")!, "newsletter");
  view.set(edit.querySelector("textarea")!, "Is this a newsletter?");
  expect(edit.textContent).toContain("Tag applied: tbas_class_newsletter");
  view.box("Rule active", edit).click();
  view.button("Add rule", edit).click();
  const second = view.account("home");
  view.set(second.querySelectorAll<HTMLInputElement>("input[type=text]")[1]!, "receipt");
  view.set(second.querySelectorAll("textarea")[1]!, "Is this a receipt?");
  view.button("Save classification settings").click();
  expect(view.enable).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(view.request).toHaveBeenCalledWith("enable", {
    accounts: [work, { accountId: "home", enabled: false, folders: [inbox], rules: [
      { tagKey: "tbas_class_newsletter", prompt: "Is this a newsletter?", enabled: false },
      { tagKey: "tbas_class_receipt", prompt: "Is this a receipt?", enabled: true },
    ] }],
    revision: 3, destination: destination.signature,
  }, expect.anything()));
});

it("asks for tag permissions in the click and reports denial without sending settings", async () => {
  const view = mount({ configs: [work], allow: false });
  await vi.waitFor(() => expect(view.button("Save classification settings").disabled).toBe(false));
  view.button("Save classification settings").click();
  expect(view.enable).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(view.target.querySelector("[role=alert]")?.textContent).toBe(PERMISSION_DENIED_TEXT));
  expect(view.request.mock.calls.some(([type]) => type === "enable")).toBe(false);
});

it("checks enabled accounts have a folder and active rule before asking for permissions", async () => {
  const view = mount();
  await vi.waitFor(() => expect(view.account("work")).toBeTruthy());
  view.box("Classify new mail", view.account("work")).click();
  view.button("Save classification settings").click();
  expect(view.enable).not.toHaveBeenCalled();
  expect(view.target.querySelector("[role=alert]")?.textContent).toContain("Choose at least one folder");
});

it("requests folder read access in a click when no folders are available", async () => {
  const view = mount({ folders: [] });
  await vi.waitFor(() => expect(view.button("Allow reading mail folders").hidden).toBe(false));
  view.button("Allow reading mail folders").click();
  expect(view.requestReadAccess).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(view.target.querySelector("[role=alert]")?.textContent).toBe("Reading mail is blocked."));
});

it("retains explicit edits on settings refresh and discards them when settings close", async () => {
  const draft = new Map<string, ClassifierAccount>();
  const first = mount({ draft });
  await vi.waitFor(() => expect(first.account("work")).toBeTruthy());
  first.box("Archive", first.account("work")).click();
  first.target.dispatchEvent(new Event("settingsrefresh"));
  first.unmount();
  const second = mount({ draft });
  await vi.waitFor(() => expect(second.account("work")).toBeTruthy());
  expect(second.box("Archive", second.account("work")).checked).toBe(true);
  second.unmount();
  expect(draft.size).toBe(0);
});

it("reviews a rescan of saved folders, shows progress, and cancels the submitted job", async () => {
  const job = { id: "job", accountId: "work", total: 5, processed: 2, skipped: 1 };
  const view = mount({ configs: [work], answer: type => ({
    ok: true,
    job: { ...job, state: type === "cancel-scan" ? "cancelled" : "running" },
  }) });
  await vi.waitFor(() => expect(view.button("Rescan existing messages")).toBeTruthy());
  view.button("Rescan existing messages").click();
  expect(view.target.textContent).toContain("from /Archive to model at example.test");
  expect(view.request.mock.calls.some(([type]) => type === "rescan")).toBe(false);
  view.button("Confirm rescan").click();
  expect(view.request).toHaveBeenCalledWith("rescan", { accountId: "work", revision: 3 }, expect.anything());
  await vi.waitFor(() => expect(view.target.textContent).toContain("2 of 5 messages processed, 1 skipped"));
  view.button("Cancel scan").click();
  expect(view.request).toHaveBeenCalledWith("cancel-scan", { jobId: "job" }, expect.anything());
  await vi.waitFor(() => expect(view.target.textContent).toContain("Rescan cancelled for Work."));
});

it("links to account activation when mail-read permission is granted but no folders are visible", async () => {
  const view = mount({ folders: [], hasReadAccess: true });
  const activation = view.target.querySelector<HTMLAnchorElement>('[href="#general"]')!;
  await vi.waitFor(() => expect(activation.hidden).toBe(false));
  expect(view.button("Allow reading mail folders").hidden).toBe(true);
});

it("finds a paused scan after reopening settings and offers cancellation", async () => {
  const job = { id: "paused", accountId: "work", state: "paused", total: 7, processed: 4, skipped: 0 };
  const view = mount({ configs: [work], scans: [job], answer: () => ({ ok: true, job: { ...job, state: "cancelled" } }) });
  await vi.waitFor(() => expect(view.target.textContent).toContain("Rescan paused for Work."));
  expect(view.button("Cancel scan").hidden).toBe(false);
  view.button("Cancel scan").click();
  expect(view.request).toHaveBeenCalledWith("cancel-scan", { jobId: job.id }, expect.anything());
  await vi.waitFor(() => expect(view.target.textContent).toContain("Rescan cancelled for Work."));
});

it("restores nested selections and keeps unavailable folders removable outside branch actions", async () => {
  const child = { ...archive, path: "/Archive/Orders" };
  const missing = { ...archive, path: "/Archive/Gone" };
  const view = mount({
    configs: [{ ...work, folders: [child, missing] }],
    folders: [{ ...child, name: "Orders", accountName: "Work" }, { ...archive, name: "Archive", accountName: "Work" }],
  });
  await vi.waitFor(() => expect(view.account("work")).toBeTruthy());
  expect(view.box("Orders").closest("ul")!.hidden).toBe(false);
  expect(view.box("Archive").checked).toBe(false);
  view.button("Select with subfolders").click();
  expect(view.box("Unavailable folder (/Archive/Gone)").checked).toBe(true);
  view.box("Unavailable folder (/Archive/Gone)").click();
  view.box("Orders").click();
  view.button("Save classification settings").click();
  await vi.waitFor(() => expect(view.request).toHaveBeenCalledWith("enable",
    expect.objectContaining({ accounts: [work] }), expect.anything()));
});
