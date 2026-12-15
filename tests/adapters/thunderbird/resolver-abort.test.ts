// Class (vi): an await of an extension promise, with no cancellation, while a caller waits (and a lock or latch above it is held). Every host call the mail adapters
// make for a caller that gave a signal ends with that signal even when the Thunderbird promise never settles. Without a signal nothing changes (the existing suites).
import { describe, expect, it } from "vitest";
import { createIdentityResolver, createMailAccess, createMailSelection } from "../../../src/adapters/thunderbird";
import { FakeMailbox, issueRefs } from "../../doubles/mailbox";

const never = <T>(): Promise<T> => new Promise<T>(() => {});
const msg = (n: number, headerMessageId = `m${n}@example.test`) => ({ headerMessageId, date: 1_000 + n, author: "a@x.test", subject: `s${n}`, size: 10 + n, text: "body" });

/** Whether `promise` settled (either way) within `ms`. */
const settlesWithin = (promise: Promise<unknown>, ms = 1_000): Promise<boolean> =>
  Promise.race([promise.then(() => true, () => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);

/** Aborts `controller` once the host call under test has been made (`started`), then reports whether `work` ended. */
async function endsWithSignal(started: Promise<void>, work: Promise<unknown>, controller: AbortController): Promise<{ ended: boolean; error: unknown }> {
  const outcome: { error: unknown } = { error: undefined };
  const tracked = work.catch((error: unknown) => void (outcome.error = error));
  await started;
  controller.abort(new Error("stopped"));
  return { ended: await settlesWithin(tracked), error: outcome.error };
}

function mailbox() {
  const mb = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
  return mb;
}

/** Makes `target[name]` never settle and resolves `started` when it is first called. */
function hang<K extends string, O extends Record<K, (...args: never[]) => Promise<unknown>>>(target: O, name: K): Promise<void> {
  return new Promise<void>((resolve) => {
    (target as Record<string, unknown>)[name] = () => {
      resolve();
      return never();
    };
  });
}

describe("the identity resolver ends with its signal when a Thunderbird promise never settles", () => {
  it("messages.query (the own-folder Message-ID read) never settles: resolve rejects promptly once the signal fires", async () => {
    const mb = mailbox();
    const uid = mb.add("acct", "/Inbox", msg(1));
    const ref = (await issueRefs(mb)).get(uid)!;
    const started = hang(mb.messages, "query");
    const controller = new AbortController();
    const { ended, error } = await endsWithSignal(started, createIdentityResolver(mb).resolve(ref, { signal: controller.signal }), controller);
    expect(ended).toBe(true);
    expect(error).toMatchObject({ message: "stopped" });
  });

  it.each([
    ["accounts.list (the folder listing)", (mb: FakeMailbox) => hang(mb.accounts, "list")],
    ["messages.list (a ref without a Message-ID reads its folder)", (mb: FakeMailbox) => hang(mb.messages, "list")],
  ])("%s never settles: resolve ends with the signal", async (name, install) => {
    const mb = mailbox();
    const uid = mb.add("acct", "/Inbox", msg(1, name.startsWith("messages.list") ? "" : "m1@example.test"));
    const ref = (await issueRefs(mb)).get(uid)!;
    const started = install(mb);
    const controller = new AbortController();
    const { ended } = await endsWithSignal(started, createIdentityResolver(mb).resolve(ref, { signal: controller.signal }), controller);
    expect(ended).toBe(true);
  });

  it("messages.continueList (a second page) never settles: resolve ends with the signal", async () => {
    const mb = mailbox();
    mb.pageSize = 1;
    // Two copies with one Message-ID in the ref's folder: the own-folder query has two pages.
    const uid = mb.add("acct", "/Inbox", msg(1));
    mb.copy(uid, "acct", "/Inbox");
    const ref = (await issueRefs(mb)).get(uid)!;
    const started = hang(mb.messages, "continueList");
    const controller = new AbortController();
    const { ended } = await endsWithSignal(started, createIdentityResolver(mb).resolve(ref, { signal: controller.signal }), controller);
    expect(ended).toBe(true);
  });

  it("the account-wide Message-ID lookup (the message left its folder) never settles: resolve ends with the signal", async () => {
    const mb = mailbox();
    const uid = mb.add("acct", "/Inbox", msg(1));
    const ref = (await issueRefs(mb)).get(uid)!;
    mb.copy(uid, "acct", "/Archive");
    mb.delete(uid);
    const query = mb.messages.query;
    let calls = 0;
    let startedNow!: () => void;
    const started = new Promise<void>((resolve) => (startedNow = resolve));
    mb.messages.query = (q) => (++calls === 1 ? query(q) : (startedNow(), never()));
    const controller = new AbortController();
    const { ended } = await endsWithSignal(started, createIdentityResolver(mb).resolve(ref, { signal: controller.signal }), controller);
    expect(ended).toBe(true);
    expect(calls).toBe(2);
  });

  it("without a signal the resolver answers exactly as before", async () => {
    const mb = mailbox();
    const uid = mb.add("acct", "/Inbox", msg(1));
    const ref = (await issueRefs(mb)).get(uid)!;
    expect(await createIdentityResolver(mb).resolve(ref)).toMatchObject({ status: "resolved" });
  });
});

describe("the other mail adapters end with the signal of a call that takes one", () => {
  it("read: messages.get after the resolution never settles", async () => {
    const mb = mailbox();
    const uid = mb.add("acct", "/Inbox", msg(1));
    const ref = (await issueRefs(mb)).get(uid)!;
    const access = createMailAccess(mb, { resolver: createIdentityResolver(mb) });
    const started = hang(mb.messages, "get");
    const controller = new AbortController();
    const { ended } = await endsWithSignal(started, access.read(ref, { signal: controller.signal }), controller);
    expect(ended).toBe(true);
  });

  it("read: messages.getFull never settles", async () => {
    const mb = mailbox();
    const uid = mb.add("acct", "/Inbox", msg(1));
    const ref = (await issueRefs(mb)).get(uid)!;
    const access = createMailAccess(mb, { resolver: createIdentityResolver(mb) });
    const started = hang(mb.messages, "getFull");
    const controller = new AbortController();
    const { ended } = await endsWithSignal(started, access.read(ref, { signal: controller.signal }), controller);
    expect(ended).toBe(true);
  });

  it("search over a scope: accounts.list never settles", async () => {
    const mb = mailbox();
    mb.add("acct", "/Inbox", msg(1));
    const access = createMailAccess(mb, { resolver: createIdentityResolver(mb) });
    const started = hang(mb.accounts, "list");
    const controller = new AbortController();
    const { ended } = await endsWithSignal(started, access.search({ accountIds: ["acct"] }, undefined, undefined, { signal: controller.signal }), controller);
    expect(ended).toBe(true);
  });

  it("search over a scope: the copy probe (messages.query) never settles", async () => {
    const mb = mailbox();
    mb.add("acct", "/Inbox", msg(1));
    const access = createMailAccess(mb, { resolver: createIdentityResolver(mb) });
    const started = hang(mb.messages, "query");
    const controller = new AbortController();
    const { ended } = await endsWithSignal(started, access.search({ accountIds: ["acct"] }, undefined, undefined, { signal: controller.signal }), controller);
    expect(ended).toBe(true);
  });

  it("selectedRefs: mailTabs.query never settles", async () => {
    const mb = mailbox();
    const started = hang(mb.mailTabs, "query");
    const controller = new AbortController();
    const { ended } = await endsWithSignal(started, createMailSelection(mb).selectedRefs({ signal: controller.signal }), controller);
    expect(ended).toBe(true);
  });

  it("selectedRefs: mailTabs.getSelectedMessages never settles", async () => {
    const mb = mailbox();
    const started = hang(mb.mailTabs, "getSelectedMessages");
    const controller = new AbortController();
    const { ended } = await endsWithSignal(started, createMailSelection(mb).selectedRefs({ signal: controller.signal }), controller);
    expect(ended).toBe(true);
  });
});
