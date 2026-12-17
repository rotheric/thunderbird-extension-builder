import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { compose } from "../../src/composition";
import { FakeAlarms } from "../doubles/ports";
import { standardMailbox } from "../doubles/mailbox";
import { MemorySettingsStorage } from "../doubles/settings-storage";

describe("account activation", () => {
  it("defaults off and enforces the setting for both extension pages and background mail", async () => {
    const { mailbox } = standardMailbox();
    const settingsStorage = new MemorySettingsStorage();
    const common = { alarms: new FakeAlarms(), indexedDB: new IDBFactory(), mailApi: mailbox, settingsStorage };
    const background = compose(common);
    const page = compose({ ...common, role: "page", send: message => background.handleSetupMessage(message, true) });

    expect(await background.context.mail.search({})).toEqual([]);
    expect(await background.handleSetupMessage({ type: "tbas.setup.account-active", id: "acct", active: true }, false)).toEqual({ ok: false, error: "forbidden" });
    await page.setAccountActive("acct", true);
    expect(await background.context.mail.listFolders()).not.toHaveLength(0);
    const [message] = await background.context.mail.search({});
    expect(message?.ref.accountId).toBe("acct");

    mailbox.addAccount("new").addFolder("new", "/Inbox");
    expect((await background.context.mail.listFolders()).every(folder => folder.accountId === "acct")).toBe(true);
    await page.setAccountActive("acct", false);
    expect(await background.context.mail.read(message!.ref)).toBeNull();
    expect(await background.context.resolver.resolve(message!.ref)).toEqual({ status: "ambiguous", candidates: [] });
    expect(await background.context.mail.search({ refs: [message!.ref] })).toEqual([]);

    await page.setAccountActive("acct", true);
    expect(await background.context.mail.read(message!.ref)).toMatchObject({ subject: message!.subject });
  });
});
