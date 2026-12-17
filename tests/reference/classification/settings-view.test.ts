// @vitest-environment jsdom
// AC-PERM-4: enabling the classifier requests the tag permissions of the permission table through PermissionGate, in the click; a denial leaves it
// off with a user-visible message. The section is mounted in a PAGE composition (E3'): it writes nothing itself and asks the background.
import { describe, expect, it } from "vitest";
import { TAG_PERMISSIONS } from "../../../src/application";
import { CLASSIFIER_MAX_FOLDERS, PERMISSION_DENIED_TEXT } from "../../../src/reference/classification";
import { ARCHIVE, GEN_ORIGIN, classifierWorld, start, status } from "./rig";

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
};

async function mounted(allow: boolean, arrange: (w: ReturnType<typeof classifierWorld>) => void = () => {}) {
  const w = classifierWorld();
  arrange(w);
  for (const p of TAG_PERMISSIONS) w.mailPermissions.granted.delete(p);
  w.mailPermissions.grantRead();
  w.mailPermissions.allow = allow;
  const background = start(w);
  const page = w.startPage();
  const section = page.modules.settingsSections().find((s) => s.id === "classification");
  expect(section?.title).toBe("Automatic classification");
  const target = document.createElement("div");
  document.body.append(target);
  const unmount = section!.mount(target);
  await until(() => target.querySelectorAll("input[type=checkbox]").length > 0);
  const box = [...target.querySelectorAll("label")].find((l) => l.textContent?.includes("(/Archive)"))!.querySelector("input")!;
  box.checked = true;
  const button = [...target.querySelectorAll("button")].find((b) => b.textContent === "Enable classification")!;
  return { w, background, target, button, unmount: unmount as () => void };
}

describe("AC-PERM-4: enabling the classifier requests the tag permissions", () => {
  it("a denial leaves the classifier off and says so", async () => {
    const { w, background, target, button, unmount } = await mounted(false);
    expect(target.textContent).toContain("New mail in the chosen folders is sent to:");
    button.click();
    // Requested synchronously in the click, exactly the permission table's tag permissions.
    expect(w.mailPermissions.requests).toEqual([[...TAG_PERMISSIONS]]);
    await until(() => target.querySelector("[role=alert]")?.textContent === PERMISSION_DENIED_TEXT);
    expect((await status(background)).settings.enabled).toBe(false);
    expect(target.querySelector("[role=status]")?.textContent).toContain("off");
    unmount();
  });

  it("a grant enables it through the background for the chosen folder", async () => {
    const { w, background, target, button, unmount } = await mounted(true);
    button.click();
    expect(w.mailPermissions.requests).toEqual([[...TAG_PERMISSIONS]]);
    await until(() => target.querySelector("[role=status]")?.textContent?.includes("on for 1 folder") === true);
    expect((await status(background)).settings).toMatchObject({ enabled: true, folders: [ARCHIVE] });
    unmount();
  });

  it("without the model endpoint's host permission Enable is refused and says why", async () => {
    const { w, background, target, button, unmount } = await mounted(true);
    w.origins.granted.delete(`${GEN_ORIGIN}/*`);
    button.click();
    await until(() => target.querySelector("[role=alert]")?.textContent?.includes("may not reach the model's endpoint") === true);
    expect((await status(background)).settings.enabled).toBe(false);
    unmount();
  });

  it("asks for nothing when no folder is chosen", async () => {
    const { w, target, button, unmount } = await mounted(true);
    for (const box of target.querySelectorAll("input")) (box as HTMLInputElement).checked = false;
    button.click();
    expect(w.mailPermissions.requests).toEqual([]);
    expect(target.querySelector("[role=alert]")?.textContent).toBe("Choose at least one folder.");
    unmount();
  });
});

describe("AC-CONS-17: the view enforces and explains the limit of folders one approval may cover", () => {
  it("says the limit next to the folder list, and with more folders chosen asks for no permission and sends nothing", async () => {
    const { w, target, button, unmount } = await mounted(true, (world) => {
      for (let i = 0; i < CLASSIFIER_MAX_FOLDERS; i++) world.mailbox.addFolder("acct", `/Project ${i}`);
    });
    expect(target.querySelector("legend")?.textContent).toContain(`at most ${CLASSIFIER_MAX_FOLDERS}`);
    const boxes = [...target.querySelectorAll("input[type=checkbox]")] as HTMLInputElement[];
    expect(boxes.length).toBeGreaterThan(CLASSIFIER_MAX_FOLDERS);
    for (const box of boxes) box.checked = true;
    const sent = w.fetchDouble.requests.length;
    button.click();
    expect(w.mailPermissions.requests).toEqual([]);
    expect(target.querySelector("[role=alert]")?.textContent).toBe(`Choose at most ${CLASSIFIER_MAX_FOLDERS} folders (${boxes.length} are chosen).`);
    expect(w.fetchDouble.requests).toHaveLength(sent);
    unmount();
  });
});

describe("the folder list needs the mail-read permission, which the section asks for in a click", () => {
  it("without it the section offers the request; the click asks synchronously, then the folders are listed", async () => {
    const { READ_PERMISSIONS } = await import("../../../src/application");
    const w = classifierWorld();
    for (const p of READ_PERMISSIONS) w.mailPermissions.granted.delete(p);
    // Without `accountsRead` Thunderbird does not expose the accounts: listing the folders fails.
    const accounts = new Proxy(w.mailbox.accounts, {
      get: (target, key, receiver) => {
        const value = Reflect.get(target, key, receiver) as (...a: unknown[]) => Promise<unknown>;
        return typeof value === "function" ? (...args: unknown[]) => (w.mailPermissions.granted.has("accountsRead") ? value.apply(target, args) : Promise.reject(new Error("accounts is not available"))) : value;
      },
    });
    const mailApi = new Proxy(w.mailbox, { get: (t, k, r) => (k === "accounts" ? accounts : Reflect.get(t, k, r)) }) as never;
    start(w, { mailApi });
    const page = w.startPage();
    const section = page.modules.settingsSections().find((s) => s.id === "classification")!;
    const target = document.createElement("div");
    document.body.append(target);
    const unmount = section.mount(target) as () => void;
    const allow = () => [...target.querySelectorAll("button")].find((b) => b.textContent === "Allow reading mail folders");
    await until(() => allow() !== undefined && !allow()!.hidden);
    expect(target.querySelectorAll("input[type=checkbox]")).toHaveLength(0);
    allow()!.click();
    // Requested in the click, before anything was awaited.
    expect(w.mailPermissions.requests).toEqual([[...READ_PERMISSIONS]]);
    await until(() => target.querySelectorAll("input[type=checkbox]").length > 0);
    expect(allow()!.hidden).toBe(true);
    unmount();
  });
});

describe("a status read that fails after an action leaves the controls usable", () => {
  const onStatus = { ok: true, settings: { enabled: true, revision: 1, folders: [], tagKey: "tbas_attention" }, folders: [], destination: { signature: { provider: "openai", model: "m", endpoint: "https://gen.example.test/v1" }, text: "m" }, tagPermission: true };
  async function section(answers: { status: Array<"ok" | "reject"> }) {
    const { renderClassifierSettings } = await import("../../../src/reference/classification/view");
    const request = async (type: string) => {
      if (type === "status") {
        if (answers.status.shift() === "reject") throw new Error("the background did not answer");
        return onStatus as never;
      }
      return { ok: true, changed: true, settings: { ...onStatus.settings, enabled: false, revision: 2 } } as never;
    };
    const target = document.createElement("div");
    document.body.append(target);
    const unmount = renderClassifierSettings(target, { background: { request }, projection: { enable: async () => ({ enabled: true }) } as never, requestReadAccess: async () => ({ granted: true, message: "" }) });
    const button = (text: string) => [...target.querySelectorAll("button")].find((b) => b.textContent === text)!;
    await until(() => button("Turn off") !== undefined && !button("Turn off").disabled);
    return { target, button, unmount };
  }

  it("Turn off succeeded, then status failed: the notice is shown and Turn off and Save folders are not disabled", async () => {
    const { target, button, unmount } = await section({ status: ["ok", "reject"] });
    button("Turn off").click();
    await until(() => target.querySelector("[role=alert]")?.textContent === "The classifier settings could not be read.");
    expect(button("Turn off").disabled).toBe(false);
    expect(button("Save folders").disabled).toBe(false);
    unmount();
  });

  it("the folder-read request, then status failed: the notice is shown and the controls are not disabled", async () => {
    const { target, button, unmount } = await section({ status: ["ok", "reject"] });
    button("Allow reading mail folders").click();
    await until(() => target.querySelector("[role=alert]")?.textContent === "The classifier settings could not be read.");
    expect(button("Allow reading mail folders").disabled).toBe(false);
    expect(button("Turn off").disabled).toBe(false);
    expect(button("Save folders").disabled).toBe(false);
    unmount();
  });
});

it("offers model setup and a recoverable tag-folder action without enabling automation", async () => {
  const { renderClassifierSettings } = await import("../../../src/reference/classification/view");
  const target = document.createElement("div");
  const unmount = renderClassifierSettings(target, {
    background: { request: async () => ({ ok: true, settings: { enabled: false, folders: [] }, folders: [], destination: null }) } as never,
    requestReadAccess: async () => ({ granted: false, message: "" }),
    projection: { enable: async () => { throw new Error("unexpected"); } },
    openTagged: async () => false,
  });
  await until(() => target.querySelector<HTMLAnchorElement>('[href="#models"]')?.hidden === false);
  const review = [...target.querySelectorAll("button")].find(b => b.textContent === "View tagged messages")!;
  review.click();
  await until(() => target.querySelector("[role=alert]")!.textContent!.includes("could not be opened"));
  expect(review.disabled).toBe(false);
  unmount();
});

it("retains explicit edits across ordinary refreshes without restoring authority or keeping drafts on reset", async () => {
  const { mountModuleSections } = await import("../../../src/ui/settings-view");
  const w = classifierWorld();
  const background = start(w);
  const page = w.startPage();
  const sections = page.modules.settingsSections().filter(s => s.id === "classification");
  const mount = async () => {
    const target = document.createElement("div");
    document.body.append(target);
    const off = mountModuleSections(document, target, sections);
    await until(() => target.querySelector("input") !== null);
    const box = [...target.querySelectorAll("label")].find(l => l.textContent?.includes("(/Archive)"))!.querySelector("input")!;
    return { target, box, off };
  };
  const first = await mount();
  first.box.click();
  expect(first.box.checked).toBe(true);
  first.off(true);
  const second = await mount();
  expect(second.box.checked).toBe(true);
  expect([...second.target.querySelectorAll("p")].some(p => !p.hidden && p.textContent?.includes("Unsaved folder edits"))).toBe(true);
  expect((await status(background)).settings.enabled).toBe(false);
  second.off(false);
  const third = await mount();
  expect(third.box.checked).toBe(false);
  third.off();
});
