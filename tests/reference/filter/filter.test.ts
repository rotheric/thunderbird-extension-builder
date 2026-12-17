// AC-FILT-1, AC-FILT-2 (at the run level) and the "no background model call" guarantee, with the REAL PromptExecutor,
// a keyword-answering model double and the fixture mailbox.
import { IDBFactory } from "fake-indexeddb";
import { allowAllOrigins } from "../../doubles/origins";
import { describe, expect, it } from "vitest";
import { PromptExecutorImpl } from "../../../src/application";
import { compose } from "../../../src/composition";
import { DEFAULT_LIMIT, runFilter, filterModule, type FilterRequest } from "../../../src/reference/filter";
import { FakeMailbox } from "../../doubles/mailbox";
import { itemOf, keywordModel } from "../../doubles/filter-model";
import { FakeAlarms, FakeClock } from "../../doubles/ports";
import { capturingLogger, FakePermissions, messageBox, projectionHarness, refsFor } from "../../doubles/projection";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 14, 12);

/** Ten messages: subjects 0..9; those in `invoices` mention "invoice" in the body. Newest = highest index. */
function fixture(invoices: number[]) {
  const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
  const uids: number[] = [];
  for (let i = 0; i < 10; i++) {
    uids.push(
      mailbox.add("acct", i < 8 ? "/Inbox" : "/Archive", {
        headerMessageId: `m${i}@example.test`,
        date: NOW - (10 - i) * DAY,
        author: "Bob <bob@example.test>",
        subject: `Subject ${i}`,
        size: 100 + i,
        read: i % 2 === 0,
        text: invoices.includes(i) ? `BODY-SENTINEL-${i} please pay the invoice` : `BODY-SENTINEL-${i} lunch on friday`,
      }),
    );
  }
  return { mailbox, uids };
}

const harnessFor = (invoices: number[]) => {
  const { mailbox, uids } = fixture(invoices);
  const h = projectionHarness({ mailbox });
  (h.clock as FakeClock).time = NOW;
  return { ...h, uids };
};

const deps = (h: ReturnType<typeof harnessFor>, model = keywordModel("invoice"), logger = capturingLogger().logger) => ({
  model,
  deps: { executor: new PromptExecutorImpl({ models: async () => model }), mail: h.mail, selection: h.selection, logger },
});

const base: FilterRequest = { condition: "The email asks for payment of an invoice", scope: { kind: "lastDays", days: 365 } };

describe("AC-FILT-1: the filter over the fixture mailbox produces exactly the matching set", () => {
  it("returns {matches, reason} for the messages the keyword model matches, and nothing else", async () => {
    const h = harnessFor([1, 4, 8]);
    const { deps: d } = deps(h);
    const result = await runFilter(d, base);
    expect(result.status).toBe("completed");
    expect(result.total).toBe(10);
    expect(result.matches.map((m) => m.subject).sort()).toEqual(["Subject 1", "Subject 4", "Subject 8"]);
    expect(result.nonMatches).toBe(7);
    expect(result.errors).toEqual([]);
    for (const m of result.matches) expect(m.reason).toBe("mentions invoice");
    // The refs are the ones the adapter issued: the projection can act on them.
    expect(result.matches.map((m) => h.mailbox.uidOfNumeric(m.ref.lastNumericId)).sort()).toEqual([h.uids[1]!, h.uids[4]!, h.uids[8]!].sort());
  });

  it("an empty matching set is a completed run with no matches", async () => {
    const h = harnessFor([]);
    const result = await runFilter(deps(h).deps, base);
    expect(result).toMatchObject({ status: "completed", matches: [], nonMatches: 10, errors: [] });
  });

  it("per-item errors are listed separately from matches and non-matches, and never abort the batch", async () => {
    const h = harnessFor([1, 4, 8]);
    const model = keywordModel("invoice", { garbage: (item) => item.includes("Subject 4"), fail: (item) => item.includes("Subject 2") });
    const result = await runFilter(deps(h, model).deps, base);
    expect(result.status).toBe("completed");
    expect(result.matches.map((m) => m.subject).sort()).toEqual(["Subject 1", "Subject 8"]);
    expect(result.errors.map((e) => [e.subject, e.kind]).sort()).toEqual([["Subject 2", "provider_error"], ["Subject 4", "invalid_output"]]);
    expect(result.nonMatches).toBe(10 - 2 - 2);
    // matches + non-matches + errors account for every message asked about.
    expect(result.matches.length + result.nonMatches + result.errors.length).toBe(result.total);
  });

  it("a message deleted between the listing and the read is reported as an error, not dropped silently", async () => {
    const h = harnessFor([1]);
    const { deps: d } = deps(h);
    const read = d.mail.read.bind(d.mail);
    let first = true;
    d.mail = {
      ...d.mail,
      read: async (r) => {
        if (first) {
          first = false;
          h.mailbox.delete(h.uids[9]!); // the newest, read first
        }
        return read(r);
      },
    };
    const result = await runFilter(d, { ...base });
    expect(result.errors.map((e) => e.kind)).toContain("gone");
    expect(result.matches.map((m) => m.subject)).toEqual(["Subject 1"]);
  });

  it("a message whose read throws is a read_failed error; the others are still judged, and the log carries the error kind only", async () => {
    const h = harnessFor([1, 4, 8]);
    const logs = capturingLogger();
    const { deps: d } = deps(h, keywordModel("invoice"), logs.logger);
    const read = d.mail.read.bind(d.mail);
    d.mail = {
      ...d.mail,
      read: async (r, o) => {
        if (h.mailbox.uidOfNumeric(r.lastNumericId) === h.uids[4]!) throw new TypeError("SECRET-MAIL-TEXT could not be decoded");
        return read(r, o);
      },
    };
    const result = await runFilter(d, base);
    expect(result.status).toBe("completed");
    expect(result.errors).toEqual([expect.objectContaining({ subject: "Subject 4", kind: "read_failed", message: "The message could not be read." })]);
    expect(result.matches.map((m) => m.subject).sort()).toEqual(["Subject 1", "Subject 8"]);
    expect(result.nonMatches).toBe(7);
    expect(result.matches.length + result.nonMatches + result.errors.length + result.cancelled).toBe(result.total);
    const text = logs.lines.join("\n");
    expect(text).toContain("TypeError");
    expect(text).not.toContain("SECRET-MAIL-TEXT");
  });

  it("a run issues no per-message copy probe: reading asks only for the text (the search already counted the copies)", async () => {
    const h = harnessFor([1]);
    const { deps: d } = deps(h);
    let reading = false;
    const probes: unknown[] = [];
    const query = h.mailbox.messages.query.bind(h.mailbox.messages);
    h.mailbox.messages.query = async (q) => {
      // A copy probe is the account-wide Message-ID query; the resolver's own check is scoped to the ref's folder.
      if (reading && q.accountId !== undefined && q.folderId === undefined && q.headerMessageId !== undefined) probes.push(q);
      return query(q);
    };
    const read = d.mail.read.bind(d.mail);
    d.mail = {
      ...d.mail,
      read: (r, o) => {
        reading = true;
        return read(r, o);
      },
    };
    const result = await runFilter(d, base);
    expect(result.total).toBe(10);
    expect(reading).toBe(true);
    expect(probes).toEqual([]);
  });

  it("the message is delimited as data, with its closing </item>, and the instructions carry the user's condition", async () => {
    const h = harnessFor([1]);
    const { deps: d, model } = deps(h);
    await runFilter(d, { ...base, scope: { kind: "unread" } });
    expect(model.requests.length).toBeGreaterThan(0);
    const request = model.requests[0]!;
    expect(request.systemPrompt).toContain("The email asks for payment of an invoice");
    expect(request.systemPrompt).toContain("data");
    expect(request.messages[0]!.text).toMatch(/^<item>\n[\s\S]*\n<\/item>$/);
    expect(itemOf(request)).toMatch(/^Subject: Subject \d\nFrom: /);
  });

  it("the run is bounded: only the newest `limit` messages are asked about, and the result says it was cut", async () => {
    const h = harnessFor([0, 9]);
    const result = await runFilter(deps(h).deps, { ...base, limit: 3 });
    expect(result.total).toBe(3);
    expect(result.truncated).toBe(true);
    expect(result.matches.map((m) => m.subject)).toEqual(["Subject 9"]);
    expect(DEFAULT_LIMIT).toBeGreaterThan(10);
  });
});

describe("scopes", () => {
  it("unread, last N days, selected messages and the current folder each reach the matching messages only", async () => {
    const h = harnessFor([]);
    const { deps: d, model } = deps(h);
    const subjectsAsked = () => model.requests.map((r) => /Subject: (Subject \d)/.exec(itemOf(r))![1]!).sort();
    const reset = () => (model.requests.length = 0);

    await runFilter(d, { ...base, scope: { kind: "unread" } });
    expect(subjectsAsked()).toEqual(["Subject 1", "Subject 3", "Subject 5", "Subject 7", "Subject 9"]);

    reset();
    await runFilter(d, { ...base, scope: { kind: "lastDays", days: 3 } }); // dated NOW-3d (i=7) is exactly on the line; 8 and 9 are newer
    expect(subjectsAsked()).toEqual(["Subject 7", "Subject 8", "Subject 9"]);

    reset();
    h.mailbox.selected = [h.mailbox.numericId(h.uids[2]!), h.mailbox.numericId(h.uids[5]!)];
    await runFilter(d, { ...base, scope: { kind: "selected" } });
    expect(subjectsAsked()).toEqual(["Subject 2", "Subject 5"]);

    reset();
    h.mailbox.displayed = [{ accountId: "acct", path: "/Archive" }];
    await runFilter(d, { ...base, scope: { kind: "folder" } });
    expect(subjectsAsked()).toEqual(["Subject 8", "Subject 9"]);
  });

  it("nothing selected or no folder displayed is an `empty` result with a message and zero model calls", async () => {
    const h = harnessFor([]);
    const { deps: d, model } = deps(h);
    expect(await runFilter(d, { ...base, scope: { kind: "selected" } })).toMatchObject({ status: "empty", message: expect.stringContaining("No message is selected") });
    expect(await runFilter(d, { ...base, scope: { kind: "folder" } })).toMatchObject({ status: "empty" });
    expect(model.requests).toEqual([]);
  });

  it("an empty condition or a bad day count is refused before any mail is read or any model is called", async () => {
    const h = harnessFor([]);
    const { deps: d, model } = deps(h);
    expect(await runFilter(d, { ...base, condition: "   " })).toMatchObject({ status: "invalid" });
    expect(await runFilter(d, { ...base, scope: { kind: "lastDays", days: 0 } })).toMatchObject({ status: "invalid" });
    expect(await runFilter(d, { ...base, scope: { kind: "lastDays", days: Number.NaN } })).toMatchObject({ status: "invalid" });
    expect(model.requests).toEqual([]);
  });
});

describe("cancellation and concurrency (PromptExecutor contract)", () => {
  it("cancel stops the batch: finished verdicts are kept, the rest is counted as cancelled, no more calls are made", async () => {
    const h = harnessFor([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const model = keywordModel("invoice", { delayMs: 30 });
    const controller = new AbortController();
    const running = runFilter(deps(h, model).deps, { ...base, signal: controller.signal });
    await new Promise((r) => setTimeout(r, 45));
    controller.abort();
    const result = await running;
    expect(result.status).toBe("cancelled");
    expect(result.cancelled).toBeGreaterThan(0);
    const calls = model.requests.length;
    await new Promise((r) => setTimeout(r, 80));
    expect(model.requests.length).toBe(calls);
    expect(result.matches.length + result.nonMatches + result.errors.length + result.cancelled).toBe(result.total);
  });

  it("cancelling during the first reads of a 200-message run counts every message without a verdict, the never-started ones included", async () => {
    const { mailbox } = messageBox(200);
    const h = projectionHarness({ mailbox });
    const model = keywordModel("keyword-7");
    const controller = new AbortController();
    const d = { executor: new PromptExecutorImpl({ models: async () => model }), mail: h.mail, selection: h.selection, logger: capturingLogger().logger };
    const read = d.mail.read.bind(d.mail);
    let reads = 0;
    d.mail = {
      ...d.mail,
      read: async (r, o) => {
        if (++reads === 6) controller.abort(); // a few reads have finished, the rest never start
        return read(r, o);
      },
    };
    const result = await runFilter(d, { condition: "any", scope: { kind: "unread" }, signal: controller.signal });
    expect(result.status).toBe("cancelled");
    expect(result.total).toBe(200);
    expect(model.requests).toEqual([]); // cancelled before the model phase
    const finished = result.matches.length + result.nonMatches + result.errors.length;
    expect(result.cancelled).toBe(200 - finished);
    expect(result.cancelled).toBeGreaterThan(150);
  });

  it("at most the executor's default concurrency of model calls are in flight", async () => {
    const h = harnessFor([]);
    const model = keywordModel("invoice", { delayMs: 5 });
    await runFilter(deps(h, model).deps, base);
    expect(model.maxInFlight).toBeLessThanOrEqual(3);
    expect(model.maxInFlight).toBeGreaterThan(1);
  });
});

describe("a run is a dry run and logs no mail text", () => {
  it("makes zero mail effects, and its log lines hold counts only (no subject, body, address or the user's condition)", async () => {
    const h = harnessFor([1, 4]);
    const logs = capturingLogger();
    const { deps: d } = deps(h, keywordModel("invoice"), logs.logger);
    await runFilter(d, { ...base, condition: "SECRET-CONDITION about invoices" });
    expect(h.mailbox.effectCount).toBe(0);
    expect(h.confirmation.requests).toEqual([]);
    const text = logs.lines.join("\n");
    expect(logs.lines.length).toBeGreaterThan(0);
    for (const forbidden of ["Subject ", "BODY-SENTINEL", "bob@example.test", "SECRET-CONDITION", "invoice"]) expect(text, forbidden).not.toContain(forbidden);
  });
});

describe("the filter never starts a model call by itself (S12 owns background gating)", () => {
  it("in the default composition the filter has no workflow, handler or tool, nothing is scheduled and no request is sent", async () => {
    const requests: string[] = [];
    const clock = new FakeClock();
    const alarms = new FakeAlarms(new Map(), clock);
    const { mailbox } = fixture([1]);
    const c = compose({ alarms, clock, indexedDB: new IDBFactory(), mailApi: mailbox, permissions: new FakePermissions(true).grantAll(), origins: allowAllOrigins, fetch: async (url) => (requests.push(String(url)), new Response("{}")), logger: { debug() {}, info() {}, warn() {}, error() {} } });
    const filter = c.modules.modules().find((m) => m.id === "filter")!;
    // A view and a message-list menu: the menu only hands the selection to the view, whose Run click asks the model.
    expect(Object.keys(filter).sort()).toEqual(["features", "id", "menus", "views"]);
    expect(c.modules.handlers("new-mail")).toEqual([]);
    clock.advanceMinutes(24 * 60);
    await c.scheduler.idle();
    expect(alarms.store.size).toBe(0);
    expect(requests).toEqual([]);
    expect(typeof filterModule).toBe("function");
  });
});

describe("attachment parts never reach the model", () => {
  it("an unnamed text/plain part with Content-Disposition: attachment is excluded from the model input and cannot make a message match", async () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
    mailbox.add("acct", "/Inbox", {
      headerMessageId: "att@example.test",
      date: NOW - DAY,
      author: "Bob <bob@example.test>",
      subject: "Lunch",
      size: 10,
      structure: {
        contentType: "multipart/mixed",
        parts: [
          { contentType: "text/plain", partName: "1.1", body: "lunch on friday" },
          { contentType: "text/plain", partName: "1.2", body: "ATTACHED-SECRET please pay the invoice", headers: { "content-disposition": ["attachment"] } },
        ],
      },
    });
    const h = projectionHarness({ mailbox });
    (h.clock as FakeClock).time = NOW;
    const { model, deps: d } = deps({ ...h, uids: [] } as ReturnType<typeof harnessFor>);
    const result = await runFilter(d, base);
    expect(result).toMatchObject({ status: "completed", total: 1, matches: [], nonMatches: 1 });
    expect(model.requests.length).toBeGreaterThan(0);
    for (const r of model.requests) expect(JSON.stringify(r)).not.toContain("ATTACHED-SECRET");
  });
});

describe("truncation of message text is reported apart from the message-count limit", () => {
  const withBodies = (bodies: string[]) => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
    bodies.forEach((text, i) => mailbox.add("acct", "/Inbox", { headerMessageId: `t${i}@example.test`, date: NOW - (bodies.length - i) * DAY, author: "Bob <bob@example.test>", subject: `Subject ${i}`, size: 10 + i, text }));
    const h = projectionHarness({ mailbox });
    (h.clock as FakeClock).time = NOW;
    return h;
  };
  const run = (h: ReturnType<typeof withBodies>, model = keywordModel("invoice")) =>
    runFilter({ executor: new PromptExecutorImpl({ models: async () => model }), mail: h.mail, selection: h.selection }, base);

  it("a body longer than MAX_BODY_CHARS is counted as partly evaluated, and the count limit is not involved", async () => {
    const h = withBodies(["short invoice", `${"filler ".repeat(2000)} invoice`, "lunch"]);
    const result = await run(h);
    expect(result.truncated).toBe(false);
    expect(result.partlyEvaluated).toBe(1);
    expect(result.total).toBe(3);
  });

  it("the match whose body was cut says so; a short match does not", async () => {
    const h = withBodies([`invoice ${"filler ".repeat(2000)}`, "short invoice"]);
    const result = await run(h);
    const bySubject = Object.fromEntries(result.matches.map((m) => [m.subject, m.partial]));
    expect(bySubject).toEqual({ "Subject 0": true, "Subject 1": false });
    expect(result.partlyEvaluated).toBe(1);
  });

  it("an item the executor cut to the context budget (the reply's `truncated` flag) is partly evaluated too", async () => {
    const h = withBodies(["short invoice", "lunch"]);
    const inner = keywordModel("invoice");
    const model = { ...inner, complete: async (r: Parameters<typeof inner.complete>[0]) => ({ ...(await inner.complete(r)), truncated: itemOf(r).includes("short invoice") }) };
    const result = await run(h, model as typeof inner);
    expect(result.partlyEvaluated).toBe(1);
    expect(result.matches.map((m) => [m.subject, m.partial])).toEqual([["Subject 0", true]]);
    expect(result.truncated).toBe(false);
  });

  it("nothing cut: partlyEvaluated is 0 and the message-count limit still reports `truncated` on its own", async () => {
    const h = withBodies(["a invoice", "b", "c"]);
    const result = await runFilter({ executor: new PromptExecutorImpl({ models: async () => keywordModel("invoice") }), mail: h.mail, selection: h.selection }, { ...base, limit: 2 });
    expect(result).toMatchObject({ truncated: true, partlyEvaluated: 0 });
  });
});

describe("the current-folder scope: identical copies, repeated folders and the limit", () => {
  const twins = () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox").addFolder("acct", "/Archive");
    const copy = { headerMessageId: "twin@example.test", date: NOW - 2 * DAY, author: "Bob <bob@example.test>", subject: "Twin", size: 50, text: "twin invoice" };
    const a = mailbox.add("acct", "/Inbox", copy);
    const b = mailbox.add("acct", "/Inbox", copy);
    const other = mailbox.add("acct", "/Inbox", { headerMessageId: "solo@example.test", date: NOW - DAY, author: "Bob <bob@example.test>", subject: "Solo", size: 60, text: "solo invoice" });
    const h = projectionHarness({ mailbox });
    (h.clock as FakeClock).time = NOW;
    return { ...h, a, b, other };
  };
  const folder: FilterRequest = { ...base, scope: { kind: "folder" } };

  it("identical copies in one folder are reported as one ambiguous error per message and are not asked about; others are judged", async () => {
    const h = twins();
    h.mailbox.displayed = [{ accountId: "acct", path: "/Inbox" }];
    const { deps: d, model } = deps(h as unknown as ReturnType<typeof harnessFor>);
    const result = await runFilter(d, folder);
    expect(result.total).toBe(3);
    expect(result.errors.filter((e) => e.kind === "ambiguous").map((e) => e.subject)).toEqual(["Twin", "Twin"]);
    expect(result.errors[0]!.message).toMatch(/identical|cannot be told apart/);
    expect(result.matches.map((m) => m.subject)).toEqual(["Solo"]);
    expect(model.requests).toHaveLength(1);
    expect(result.cancelled).toBe(0);
  });

  it("only a folder listed twice is collapsed: the same folder repeated adds no message, the twins stay two", async () => {
    const h = twins();
    h.mailbox.displayed = [{ accountId: "acct", path: "/Inbox" }, { accountId: "acct", path: "/Inbox" }];
    const { deps: d } = deps(h as unknown as ReturnType<typeof harnessFor>);
    const result = await runFilter(d, folder);
    expect(result.total).toBe(3);
    expect(result.errors.filter((e) => e.kind === "ambiguous")).toHaveLength(2);
  });

  it("the limit applies after deduplication, and truncated is set when messages were left out", async () => {
    const h = twins();
    h.mailbox.displayed = [{ accountId: "acct", path: "/Inbox" }, { accountId: "acct", path: "/Inbox" }];
    const { deps: d } = deps(h as unknown as ReturnType<typeof harnessFor>);
    // Three distinct messages: with a limit of 3 nothing is left out even though the folder was listed twice (6 rows before deduplication).
    expect(await runFilter(d, { ...folder, limit: 3 })).toMatchObject({ total: 3, truncated: false });
    // A limit of 2 leaves the oldest out.
    const cut = await runFilter(d, { ...folder, limit: 2 });
    expect(cut).toMatchObject({ total: 2, truncated: true });
    expect(cut.matches.map((m) => m.subject)).toEqual(["Solo"]);
  });
});

describe("cancellation reaches the mail reads: a stop is a cancellation, never a failure", () => {
  const hostCalls = (h: ReturnType<typeof harnessFor>, controller: AbortController, abortOn: "list" | "get") => {
    const counts = { list: 0, get: 0 };
    const messages = h.mailbox.messages as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const key of ["list", "get"] as const) {
      const original = messages[key]!.bind(h.mailbox.messages);
      messages[key] = async (...args) => {
        counts[key]++;
        if (key === abortOn && counts[key] === 1) controller.abort();
        return original(...args);
      };
    }
    return counts;
  };

  it("cancelling during an account-wide search issues no further host call and the outcome is cancelled", async () => {
    const h = harnessFor([1, 4, 8]);
    const { deps: d, model } = deps(h);
    const controller = new AbortController();
    const counts = hostCalls(h, controller, "list");
    const result = await runFilter(d, { ...base, scope: { kind: "unread" }, signal: controller.signal });
    expect(result).toMatchObject({ status: "cancelled", matches: [], errors: [] });
    expect(counts).toEqual({ list: 1, get: 0 }); // the second folder is never listed, no message is fetched
    expect(model.requests).toEqual([]);
  });

  it("the current-folder scope forwards the signal too: the second displayed folder is not searched", async () => {
    const h = harnessFor([]);
    h.mailbox.displayed = [{ accountId: "acct", path: "/Inbox" }, { accountId: "acct", path: "/Archive" }];
    const controller = new AbortController();
    const counts = hostCalls(h, controller, "list");
    const result = await runFilter(deps(h).deps, { ...base, scope: { kind: "folder" }, signal: controller.signal });
    expect(result.status).toBe("cancelled");
    expect(counts.list).toBe(1);
  });

  it("a stop during the reads is not reported as a read failure, and no read is logged as failed", async () => {
    const h = harnessFor([1, 4, 8]);
    const capture = capturingLogger();
    const { deps: d, model } = deps(h, keywordModel("invoice"), capture.logger);
    const controller = new AbortController();
    hostCalls(h, controller, "get"); // the first header fetch of the reads fires the stop
    const result = await runFilter(d, { ...base, signal: controller.signal });
    expect(result.status).toBe("cancelled");
    expect(result.errors.filter((e) => e.kind === "read_failed")).toEqual([]);
    expect(capture.lines.join("\n")).not.toMatch(/could not read a message/);
    expect(result.cancelled + result.matches.length + result.nonMatches + result.errors.length).toBe(result.total);
    expect(model.requests).toEqual([]);
  });
});

describe("unresolved messages are reported, not skipped or relabelled", () => {
  const twinWorld = () => {
    const mailbox = new FakeMailbox().addAccount("acct").addFolder("acct", "/Inbox");
    const copy = { headerMessageId: "twin@example.test", date: NOW - 2 * DAY, author: "Bob <bob@example.test>", subject: "Twin", size: 50, text: "twin invoice" };
    const a = mailbox.add("acct", "/Inbox", copy);
    const b = mailbox.add("acct", "/Inbox", copy);
    const solo = mailbox.add("acct", "/Inbox", { headerMessageId: "solo@example.test", date: NOW - DAY, author: "Bob <bob@example.test>", subject: "Solo", size: 60, text: "solo invoice" });
    const h = projectionHarness({ mailbox });
    (h.clock as FakeClock).time = NOW;
    return { ...h, a, b, solo };
  };

  it("a stop during the selected scope's pagination is a cancellation and issues no further continueList", async () => {
    const h = twinWorld();
    h.mailbox.pageSize = 1;
    h.mailbox.selected = [h.a, h.solo, h.b].map((u) => h.mailbox.numericId(u));
    const controller = new AbortController();
    const original = h.mailbox.messages.continueList;
    let pages = 0;
    h.mailbox.messages.continueList = async (id) => {
      pages++;
      controller.abort();
      return original(id);
    };
    const { deps: d, model } = deps(h as unknown as ReturnType<typeof harnessFor>);
    const result = await runFilter(d, { ...base, scope: { kind: "selected" }, signal: controller.signal });
    expect(result.status).toBe("cancelled");
    expect(pages).toBe(1);
    expect(model.requests).toEqual([]);
  });

  it("a selection of only identical same-folder copies yields one ambiguous error per copy, not `nothing in scope`", async () => {
    const h = twinWorld();
    h.mailbox.selected = [h.mailbox.numericId(h.a), h.mailbox.numericId(h.b)];
    const { deps: d, model } = deps(h as unknown as ReturnType<typeof harnessFor>);
    const result = await runFilter(d, { ...base, scope: { kind: "selected" } });
    expect(result.status).toBe("completed");
    expect(result.message ?? "").not.toMatch(/No message is in that scope/);
    expect(result.errors.map((e) => e.kind)).toEqual(["ambiguous", "ambiguous"]);
    expect(result.errors[0]!.message).toMatch(/identical|cannot be told apart/);
    expect(result).toMatchObject({ matches: [], nonMatches: 0, cancelled: 0 });
    expect(model.requests).toEqual([]);
  });

  it("in a mixed selection the resolvable message is judged and the identical copies are listed as ambiguous", async () => {
    const h = twinWorld();
    h.mailbox.selected = [h.mailbox.numericId(h.a), h.mailbox.numericId(h.solo), h.mailbox.numericId(h.b)];
    const { deps: d } = deps(h as unknown as ReturnType<typeof harnessFor>);
    const result = await runFilter(d, { ...base, scope: { kind: "selected" } });
    expect(result.matches.map((m) => m.subject)).toEqual(["Solo"]);
    expect(result.errors.map((e) => e.kind)).toEqual(["ambiguous", "ambiguous"]);
    expect(result.cancelled).toBe(0);
    expect(result.matches.length + result.nonMatches + result.errors.length).toBe(3);
  });

  it("a copy just outside the limit window is reported as ambiguous, not as `gone`", async () => {
    const h = twinWorld();
    h.mailbox.displayed = [{ accountId: "acct", path: "/Inbox" }];
    const { deps: d, model } = deps(h as unknown as ReturnType<typeof harnessFor>);
    // Newest first: Solo, Twin, Twin. With a limit of 2 the window holds Solo and ONE Twin: counting copies inside the window sees no twin.
    const result = await runFilter(d, { ...base, scope: { kind: "folder" }, limit: 2 });
    expect(result.truncated).toBe(true);
    expect(result.total).toBe(2);
    expect(result.errors.map((e) => [e.subject, e.kind])).toEqual([["Twin", "ambiguous"]]);
    expect(result.matches.map((m) => m.subject)).toEqual(["Solo"]);
    expect(model.requests).toHaveLength(1);
  });

  it("a message that really vanished between listing and reading is still `gone`", async () => {
    const h = twinWorld();
    h.mailbox.displayed = [{ accountId: "acct", path: "/Inbox" }];
    const { deps: d } = deps(h as unknown as ReturnType<typeof harnessFor>);
    const search = d.mail.search.bind(d.mail);
    d.mail = {
      ...d.mail,
      search: async (...args) => {
        const listed = await search(...args);
        h.mailbox.delete(h.solo); // deleted after it was listed
        return listed;
      },
    };
    const result = await runFilter(d, { ...base, scope: { kind: "folder" } });
    expect(result.errors.filter((e) => e.subject === "Solo").map((e) => e.kind)).toEqual(["gone"]);
    expect(result.errors.filter((e) => e.subject === "Twin").map((e) => e.kind)).toEqual(["ambiguous", "ambiguous"]);
  });
});

describe("a pinned scope (the context-menu handoff) asks only about messages still where they were picked", () => {
  it("one found elsewhere at the listing, and one moved between the listing and the read, are both skipped as moved; the rest is judged", async () => {
    const h = harnessFor([1, 2, 3]);
    const { model, deps: d } = deps(h);
    const refs = await refsFor(h, [h.uids[1]!, h.uids[2]!, h.uids[3]!]);
    h.mailbox.moveUid(h.uids[1]!, "acct", "/Archive");
    // Message 2 moves after the listing, while its text is read.
    const mail = { ...d.mail, search: d.mail.search.bind(d.mail), read: async (ref: Parameters<typeof d.mail.read>[0], options?: Parameters<typeof d.mail.read>[1]) => {
      if (ref.fingerprint === refs[1]!.fingerprint) h.mailbox.moveUid(h.uids[2]!, "acct", "/Archive");
      return d.mail.read(ref, options);
    } };
    const result = await runFilter({ ...d, mail }, { ...base, scope: { kind: "refs", refs } });
    expect(result).toMatchObject({ status: "completed", total: 2, moved: 2, nonMatches: 0 });
    expect(result.matches.map((m) => m.subject)).toEqual(["Subject 3"]);
    expect(result.errors.map((e) => [e.subject, e.kind]).sort()).toEqual([["Subject 1", "moved"], ["Subject 2", "moved"]]);
    expect(model.requests.map(itemOf).map((i) => /^Subject: (.*)$/m.exec(i)![1])).toEqual(["Subject 3"]);
  });

  it("the other scopes never report moved messages", async () => {
    const h = harnessFor([1]);
    const { deps: d } = deps(h);
    expect((await runFilter(d, base)).moved).toBeUndefined();
  });
});
