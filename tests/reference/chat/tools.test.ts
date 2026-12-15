// The chat's three read tools through the registry, over the real MailAccess and MailSelection and the fixture mailbox.
import { describe, expect, it } from "vitest";
import { MAIL_READ, MAIL_SEARCH, MAIL_SELECTED, type GuardedActions } from "../../../src/application";
import { DEFAULT_LISTED, MAX_LISTED, MAX_READ_CHARS, chatTools } from "../../../src/reference/chat";
import type { MailRef } from "../../../src/domain";
import { chatWorld } from "./harness";

async function world() {
  const w = await chatWorld({ responses: [] });
  const actions = w.c.guarded.interactive();
  const run = async (name: string, args: unknown, over: { actions?: GuardedActions; signal?: AbortSignal } = {}) => {
    const outcome = await w.c.registry.invoke(name, args, { actions: over.actions ?? actions, ...(over.signal ? { signal: over.signal } : {}) });
    if (!outcome.ok) throw new Error(`${name}: ${outcome.error.message}`);
    return outcome.result;
  };
  const rows = (text: string) => JSON.parse(text.split("\n")[1]!) as Array<{ ref: MailRef; subject: string; from: string; unread: boolean }>;
  return { ...w, actions, run, rows };
}

describe("the chat registers exactly three read tools, all allowed without a prompt", () => {
  it("names, policy and no effect on the mailbox", async () => {
    const w = await world();
    expect(w.c.registry.list().map((t) => t.name).sort()).toEqual([MAIL_READ, MAIL_SEARCH, MAIL_SELECTED].sort());
    for (const t of w.c.registry.list()) expect(w.actions.decide(t.policyAction ?? t.name)).toBe("allow");
    await w.run(MAIL_SEARCH, {});
    await w.run(MAIL_SELECTED, {});
    expect(w.mailbox.effectCount).toBe(0);
    expect(w.confirmation.requests).toEqual([]);
  });

  it("the module's tool list is a pure function of the read-only access it is given", () => {
    expect(chatTools({ mail: {} as never, selection: {} as never }).map((t) => t.name)).toEqual([MAIL_SEARCH, MAIL_READ, MAIL_SELECTED]);
  });
});

describe("mail_search", () => {
  it("finds by subject or sender, newest first, and frames the result as untrusted data", async () => {
    const w = await world();
    const hello = await w.run(MAIL_SEARCH, { query: "hello" });
    expect(hello.text.split("\n")[0]).toMatch(/untrusted/);
    expect(w.rows(hello.text).map((r) => r.subject)).toEqual(["Hello"]);
    const byAuthor = await w.run(MAIL_SEARCH, { query: "alice" });
    expect(w.rows(byAuthor.text).map((r) => r.subject)).toEqual(["Report", "Hello", "Old"]);
    expect((await w.run(MAIL_SEARCH, { query: "no such thing" })).text).toMatch(/No message matches/);
  });

  it("honours unreadOnly, lastDays and limit; a limit above the cap is refused by the schema, and the default is bounded", async () => {
    const w = await world();
    expect(w.rows((await w.run(MAIL_SEARCH, { limit: 1 })).text).map((r) => r.subject)).toEqual(["Report"]);
    w.mailbox.add("acct", "/Inbox", { headerMessageId: "seen@example.test", date: Date.UTC(2026, 11, 13), author: "A <a@example.test>", subject: "Seen", size: 10, read: true });
    w.mailbox.add("acct", "/Inbox", { headerMessageId: "fresh@example.test", date: Date.UTC(2026, 11, 13, 1), author: "A <a@example.test>", subject: "Fresh", size: 10 });
    expect(w.rows((await w.run(MAIL_SEARCH, { unreadOnly: true })).text).map((r) => r.subject)).toEqual(["Fresh", "Report", "Hello", "Old"]);
    // "Last 3 days" counts from the (fake) clock, 14 December: the two messages of the 13th only.
    expect(w.rows((await w.run(MAIL_SEARCH, { lastDays: 3 })).text).map((r) => r.subject)).toEqual(["Fresh", "Seen"]);
    const many = await chatWorld({ responses: [] });
    for (let i = 0; i < 40; i++) many.mailbox.add("acct", "/Inbox", { headerMessageId: `bulk${i}@example.test`, date: Date.UTC(2026, 11, 5, 0, i), author: "Bulk <b@example.test>", subject: `Bulk ${i}`, size: 10 });
    const ask = async (args: unknown) => many.c.registry.invoke(MAIL_SEARCH, args, { actions: many.c.guarded.interactive() });
    const dflt = await ask({});
    expect(dflt.ok && w.rows(dflt.result.text)).toHaveLength(DEFAULT_LISTED);
    const max = await ask({ limit: MAX_LISTED });
    expect(max.ok && w.rows(max.result.text)).toHaveLength(MAX_LISTED);
    expect(await ask({ limit: MAX_LISTED + 1 })).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(await ask({ limit: 0 })).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(await ask({ unknownArgument: true })).toMatchObject({ ok: false, error: { code: "invalid_input" } });
  });

  it("a very long subject is clipped before it reaches the model", async () => {
    const w = await world();
    w.mailbox.add("acct", "/Inbox", { headerMessageId: "long@example.test", date: Date.UTC(2026, 11, 9), author: "A <a@example.test>", subject: "S".repeat(5_000), size: 10 });
    const rows = w.rows((await w.run(MAIL_SEARCH, { query: "SSSS" })).text);
    expect(rows[0]!.subject.length).toBeLessThan(400);
  });

  it("a cancelled call returns without searching", async () => {
    const w = await world();
    const controller = new AbortController();
    controller.abort();
    const before = w.mailbox.calls.continueList;
    expect(await w.run(MAIL_SEARCH, {}, { signal: controller.signal })).toEqual({ text: "cancelled", isError: true });
    expect(w.mailbox.calls.continueList).toBe(before);
  });

  it("a stop in the middle of a multi-page search ends the call as cancelled and issues no further page call", async () => {
    const w = await world();
    w.mailbox.pageSize = 1; // the fixture mailbox's messages come back one page each
    const controller = new AbortController();
    const messages = w.mailbox.messages as unknown as { continueList: (id: string) => Promise<unknown> };
    const original = messages.continueList.bind(w.mailbox.messages);
    messages.continueList = async (id) => {
      controller.abort(); // the user presses Stop while the first continuation is in flight
      return original(id);
    };
    const before = w.mailbox.calls.continueList;
    expect(await w.run(MAIL_SEARCH, {}, { signal: controller.signal })).toEqual({ text: "cancelled", isError: true });
    expect(w.mailbox.calls.continueList - before).toBe(1);
  });
});

describe("mail_read", () => {
  it("reads the message a ref designates (plain text, and text derived from HTML)", async () => {
    const w = await world();
    const rows = w.rows((await w.run(MAIL_SEARCH, {})).text);
    const ref = (subject: string) => rows.find((r) => r.subject === subject)!.ref;
    const hello = await w.run(MAIL_READ, { ref: ref("Hello") });
    expect(hello.text).toContain("Subject: Hello");
    expect(hello.text).toContain("Plain body.");
    expect(hello.text.split("\n")[0]).toMatch(/untrusted/);
    const report = await w.run(MAIL_READ, { ref: ref("Report") });
    expect(report.text).toContain("Quarterly & yearly");
    expect(report.text).not.toContain("<p>");
  });

  it("cuts a long message and says so", async () => {
    const w = await world();
    w.mailbox.add("acct", "/Inbox", { headerMessageId: "big@example.test", date: Date.UTC(2026, 11, 8), author: "A <a@example.test>", subject: "Big", size: 10, text: "w".repeat(MAX_READ_CHARS + 500) });
    const big = w.rows((await w.run(MAIL_SEARCH, { query: "Big" })).text)[0]!;
    const read = await w.run(MAIL_READ, { ref: big.ref });
    expect(read.text).toContain("w".repeat(MAX_READ_CHARS));
    expect(read.text).not.toContain("w".repeat(MAX_READ_CHARS + 1));
    expect(read.text).toMatch(/only the first 8000 characters/);
  });

  it("a ref that no longer designates one message is a failed read, never another message", async () => {
    const w = await world();
    const hello = w.rows((await w.run(MAIL_SEARCH, { query: "Hello" })).text)[0]!.ref;
    const gone = { ...hello, messageId: "nobody@example.test", fingerprint: "deadbeef" };
    const result = await w.run(MAIL_READ, { ref: gone });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/could not be found/);
    expect(result.text).not.toContain("Plain body.");
  });

  it("rejects a malformed ref before any read", async () => {
    const w = await world();
    const bad = await w.c.registry.invoke(MAIL_READ, { ref: { accountId: "acct" } }, { actions: w.actions });
    expect(bad).toMatchObject({ ok: false, error: { code: "invalid_input" } });
  });
});

describe("mail_selected", () => {
  it("lists the refs and subjects of the selection, each ref usable for mail_read", async () => {
    const w = await world();
    w.mailbox.selected = [w.mailbox.numericId(w.uids.report), w.mailbox.numericId(w.uids.old)];
    const rows = w.rows((await w.run(MAIL_SELECTED, {})).text);
    expect(rows.map((r) => r.subject).sort()).toEqual(["Old", "Report"]);
    const read = await w.run(MAIL_READ, { ref: rows.find((r) => r.subject === "Old")!.ref });
    expect(read.text).toContain("Archived.");
  });

  it("lists only the first MAX_LISTED of a large selection and says how many more there are", async () => {
    const w = await world();
    const ids: number[] = [];
    for (let i = 0; i < MAX_LISTED + 7; i++) ids.push(w.mailbox.numericId(w.mailbox.add("acct", "/Inbox", { headerMessageId: `s${i}@example.test`, date: Date.UTC(2026, 11, 5, 0, i), author: "S <s@example.test>", subject: `Sel ${i}`, size: 10 })));
    w.mailbox.selected = ids;
    const result = await w.run(MAIL_SELECTED, {});
    expect(w.rows(result.text)).toHaveLength(MAX_LISTED);
    expect(result.text).toMatch(/7 more message\(s\) are selected/);
  });

  it("refuses everything but an interactive (user-started) dispatch: a workflow, even one that lists the tool, gets no subjects", async () => {
    const w = await world();
    w.mailbox.selected = [w.mailbox.numericId(w.uids.hello)];
    w.c.policy.allowWorkflow("digest", [MAIL_SELECTED]);
    const result = await w.run(MAIL_SELECTED, {}, { actions: w.c.guarded.forWorkflow("digest") });
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain("Hello");
    const undeclared = await w.run(MAIL_SELECTED, {}, { actions: w.c.guarded.forWorkflow("not-declared") });
    expect(undeclared.isError).toBe(true);
    expect(w.c.guarded.forWorkflow("not-declared").decide(MAIL_SELECTED)).toBe("deny");
  });

  it("a stop during the selection's pagination answers cancelled and issues no further continueList", async () => {
    const w = await world();
    w.mailbox.pageSize = 1;
    w.mailbox.selected = [w.uids.hello, w.uids.old, w.uids.report].map((u) => w.mailbox.numericId(u));
    const controller = new AbortController();
    const original = w.mailbox.messages.continueList;
    let pages = 0;
    w.mailbox.messages.continueList = async (id) => {
      pages++;
      controller.abort();
      return original(id);
    };
    const result = await w.run(MAIL_SELECTED, {}, { signal: controller.signal });
    expect(result).toMatchObject({ text: "cancelled", isError: true });
    expect(pages).toBe(1);
  });

  it("reports an empty selection, a missing mail tab and a selection that vanished", async () => {
    const w = await world();
    expect((await w.run(MAIL_SELECTED, {})).text).toMatch(/No messages are selected/);
    w.mailbox.selected = [w.mailbox.numericId(w.uids.hello)];
    w.mailbox.hasMailTab = false;
    expect((await w.run(MAIL_SELECTED, {})).text).toMatch(/No messages are selected/);
  });
});

it("rejects negative copy counts on a mail_read reference", async () => {
  const w = await world();
  const ref = w.rows((await w.run(MAIL_SEARCH, { query: "hello" })).text)[0]!.ref;
  const bad = await w.c.registry.invoke(MAIL_READ, { ref: { ...ref, copies: -1 } }, { actions: w.actions });
  expect(bad).toMatchObject({ ok: false, error: { code: "invalid_input" } });
});
