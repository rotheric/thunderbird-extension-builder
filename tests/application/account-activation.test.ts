import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { AccountActivation } from "../../src/application/account-activation";
import { ClearLatch } from "../../src/application/clear-latch";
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

describe("account activation during a toggle", () => {
  /** Reads and writes are held until released, so a read can be in flight while a write starts or finishes. */
  class SlowStorage extends MemorySettingsStorage {
    #held: (() => void)[] = [];
    holdReads = false;
    releaseWrite: () => void = () => undefined;
    override async get(key: string) {
      const value = await super.get(key);
      if (this.holdReads) await new Promise<void>(resolve => this.#held.push(resolve));
      return value;
    }
    releaseReads() {
      this.holdReads = false;
      for (const resolve of this.#held.splice(0)) resolve();
    }
    override async set(key: string, value: unknown) {
      await new Promise<void>(resolve => { this.releaseWrite = resolve; });
      return super.set(key, value);
    }
  }
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));

  it.each([["switched on", "c", true, ["a", "b", "c"]], ["switched off", "b", false, ["a"]]] as const)(
    "keeps other accounts active while one is %s", async (_label, id, active, after) => {
      const storage = new SlowStorage(["a", "b"]);
      const accounts = new AccountActivation(storage, async () => [{ id: "a", name: "A" }, { id: "b", name: "B" }, { id: "c", name: "C" }], new ClearLatch());

      // Overlaps the generation bump at the start of the write.
      storage.holdReads = true;
      const across = accounts.isActive("a");
      const toggle = accounts.set(id, active);
      await tick();
      storage.releaseReads();
      await tick();
      // Overlaps the bump at the end of the write.
      storage.holdReads = true;
      const atEnd = accounts.isActive("a");
      await tick();
      storage.releaseWrite();
      await tick();
      storage.releaseReads();
      await toggle;

      expect(await across).toBe(true);
      expect(await atEnd).toBe(true);
      expect((await accounts.activeIds()).sort()).toEqual(after);
    });
});
