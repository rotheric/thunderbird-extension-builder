// @vitest-environment jsdom
// The semantic search view in a DOM: AC-SRCH-1 (ranked results, open by ref), AC-SRCH-2 (coverage and setup per index state),
// AC-SRCH-3 (unresolved results offer nothing to open), and invariant S3 (a stale answer or open outcome is never drawn).
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CoverageOutcome, GuardedActions, IndexCoverage, SearchAccess, SearchResultItem, SearchViewOutcome } from "../../../src/application";
import type { MailRef } from "../../../src/domain";
import { UNRESOLVED_RESULT_TEXT, renderSearchView } from "../../../src/reference/semantic-search/view";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const settle = () => new Promise((r) => setTimeout(r, 0));
const $ = <T extends Element>(root: ParentNode, selector: string): T => {
  const found = root.querySelector<T>(selector);
  if (!found) throw new Error(`no element for ${selector}`);
  return found;
};
const click = (el: Element) => el.dispatchEvent(new Event("click", { bubbles: true }));
const isHidden = (root: ParentNode, id: string) => $(root, `#${id}`).hasAttribute("hidden");
const text = (root: ParentNode, id: string) => $(root, `#${id}`).textContent;

const cov = (state: IndexCoverage["state"], indexed: number, eligible?: number, inIndex = indexed): IndexCoverage => ({ state, indexed, inIndex, ...(eligible === undefined ? {} : { eligible }) });
/** The space key the fakes answer with (the view sends back the one it shows). */
const SPACE_KEY = "space-1";
const COMPLETE = cov("complete", 10, 10);
const okCoverage = (coverage: IndexCoverage, destination = "provider X, model Y", space = SPACE_KEY): CoverageOutcome => ({ status: "ok", coverage, destination, space });
const ok = (results: SearchResultItem[], coverage: IndexCoverage = COMPLETE, destination = "provider X, model Y", space = SPACE_KEY): SearchViewOutcome => ({ status: "ok", results, coverage, destination, space });

const ref = (n: number): MailRef => ({ accountId: "acct", folderPath: "/Inbox", messageId: `m${n}@example.test`, fingerprint: `fp${n}`, lastNumericId: n, copies: 1 }) as MailRef;
const resolved = (n: number, score: number, over: Partial<{ subject: string; from: string; date: string }> = {}): SearchResultItem => ({
  id: `id${n}`,
  score,
  status: "resolved",
  ref: ref(n),
  subject: `Subject ${n}`,
  from: `sender${n}@example.test`,
  date: `2026-01-0${n}`,
  ...over,
});

interface Call {
  request: { query: string; space: string };
  signal: AbortSignal;
  answer: Deferred<SearchViewOutcome>;
}
/** A SearchAccess whose every query is held open until the test answers it. */
function fakeSearch(coverage: Promise<CoverageOutcome> = Promise.resolve(okCoverage(COMPLETE))) {
  const calls: Call[] = [];
  const openSetup = vi.fn(async () => undefined);
  const access: SearchAccess = {
    search(request, options) {
      const answer = deferred<SearchViewOutcome>();
      calls.push({ request, signal: options!.signal!, answer });
      return answer.promise;
    },
    coverage: () => coverage,
    openSetup,
  };
  return { access, calls, openSetup };
}
/** A SearchAccess answering every query at once with `outcome`. */
const answering = (outcome: SearchViewOutcome, coverage?: Promise<CoverageOutcome>) => {
  const f = fakeSearch(coverage);
  f.access.search = async () => outcome;
  return f;
};

const OPENED = { status: "ok", value: undefined } as const;
function fakeActions(open: (r: MailRef) => unknown = async () => OPENED) {
  const mailOpen = vi.fn(open);
  return { actions: { mail: { open: mailOpen } } as unknown as GuardedActions, mailOpen };
}

const mounted: Array<() => void> = [];
afterEach(() => {
  for (const u of mounted.splice(0)) u();
  document.body.replaceChildren();
});
function mount(access: SearchAccess, actions: GuardedActions = fakeActions().actions) {
  const target = document.createElement("div");
  document.body.append(target);
  const unmount = renderSearchView(target, { search: access }, actions);
  mounted.push(unmount);
  return { target, unmount };
}
async function search(target: Element, query = "invoice") {
  await settle(); // the coverage answer of the mount (or of a refresh) is drawn first: a query is bound to the space it shows
  $<HTMLInputElement>(target, "#search-query").value = query;
  click($(target, "#search-run"));
  await settle();
}
const items = (target: Element) => [...target.querySelectorAll("#search-results > li")];

describe("AC-SRCH-1: ranked results that open by their ref", () => {
  it("shows subject, sender, date and score of each result in the given order", async () => {
    const f = answering(ok([resolved(2, 0.9812), resolved(1, 0.5), resolved(3, 0.25, { subject: "" })]));
    const { target } = mount(f.access);
    await search(target);
    const lis = items(target);
    expect(lis).toHaveLength(3);
    expect(lis[0]!.querySelector("details")?.open).toBe(false);
    expect(text(target, "index-count")).toBe("10 messages indexed");
    expect($(target, "#search-query").hasAttribute("data-draft")).toBe(true);
    expect(lis[0]!.textContent).toContain("Subject 2");
    expect(lis[0]!.textContent).toContain("sender2@example.test");
    expect(lis[0]!.textContent).toContain("2026-01-02");
    expect(lis[0]!.textContent).toContain("similarity 0.981");
    expect(lis[1]!.textContent).toContain("Subject 1");
    expect(lis[1]!.textContent).toContain("similarity 0.500");
    expect(lis[2]!.querySelector("button")!.textContent).toBe("(no subject)");
    expect(text(target, "search-status")).toBe("3 result(s).");
  });

  it("clicking a result's button opens exactly that result's ref (copies included) and says Opened.", async () => {
    const f = answering(ok([resolved(1, 0.9), resolved(2, 0.8)]));
    const { actions, mailOpen } = fakeActions();
    const { target } = mount(f.access, actions);
    await search(target);
    click(items(target)[1]!.querySelector("button")!);
    await settle();
    expect(mailOpen).toHaveBeenCalledTimes(1);
    expect(mailOpen.mock.calls[0]![0]).toEqual(ref(2));
    expect((mailOpen.mock.calls[0]![0] as MailRef & { copies: number }).copies).toBe(1);
    expect(items(target)[1]!.textContent).toContain("Opened.");
    expect(items(target)[0]!.textContent).not.toContain("Opened.");
  });
});

describe("AC-SRCH-2: coverage and setup per index state", () => {
  it.each([["empty"], ["reindex_required"]] as const)("no_index with coverage %s: no results, setup offered with the reason, and clicking it opens the setup once", async (state) => {
    const f = answering({ status: "no_index", coverage: cov(state, 0) });
    const { target } = mount(f.access);
    await search(target);
    expect(items(target)).toHaveLength(0);
    expect(isHidden(target, "search-setup")).toBe(false);
    expect(text(target, "search-status")).toMatch(state === "empty" ? /Nothing has been indexed yet/ : /another embedding model or endpoint/);
    click($(target, "#search-setup"));
    await settle();
    expect(f.openSetup).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["running", cov("running", 3, 12), "3 of 12 eligible messages indexed"],
    ["cancelled", cov("cancelled", 4, 12), "4 of 12 eligible messages indexed"],
    ["partial", cov("partial", 5, 12), "5 of 12 eligible messages indexed"],
  ] as const)("ok with coverage %s: results shown and the coverage line says how much is indexed", async (_state, coverage, expected) => {
    const f = answering(ok([resolved(1, 0.9)], coverage));
    const { target } = mount(f.access);
    await search(target);
    expect(items(target)).toHaveLength(1);
    expect(text(target, "search-coverage")).toContain(expected);
    expect(isHidden(target, "search-setup")).toBe(true);
  });

  it("new mail only (vectors, no job of existing mail): results shown, '<x> messages indexed (new mail only)' and the offer to index existing mail", async () => {
    const f = answering(ok([resolved(1, 0.9)], cov("new_mail_only", 7)));
    const { target } = mount(f.access);
    await search(target);
    expect(items(target)).toHaveLength(1);
    expect(text(target, "search-coverage")).toContain("7 messages indexed (new mail only)");
    expect(text(target, "search-coverage")).not.toContain(" of ");
    expect(isHidden(target, "search-setup")).toBe(false);
    expect(text(target, "search-setup")).toBe("Index existing mail");
    expect(text(target, "search-status")).toBe("1 result(s).");
    click($(target, "#search-setup"));
    await settle();
    expect(f.openSetup).toHaveBeenCalledTimes(1);
  });

  it("a complete index has an empty coverage line", async () => {
    const f = answering(ok([resolved(1, 0.9)], COMPLETE));
    const { target } = mount(f.access);
    await search(target);
    expect(text(target, "search-coverage")).toBe("");
    expect(isHidden(target, "search-setup")).toBe(true);
  });

  it("no_index while a job is running (zero vectors): no results, a progress notice, setup not offered", async () => {
    const f = answering({ status: "no_index", coverage: cov("running", 0, 20) });
    const { target } = mount(f.access);
    await search(target);
    expect(items(target)).toHaveLength(0);
    expect(text(target, "search-coverage")).toContain("0 of 20 eligible messages indexed");
    expect(text(target, "search-status")).toMatch(/nothing has been indexed so far/);
    expect(isHidden(target, "search-setup")).toBe(true);
  });

  it("not_configured offers the setup", async () => {
    const f = answering({ status: "not_configured" });
    const { target } = mount(f.access);
    await search(target);
    expect(isHidden(target, "search-setup")).toBe(false);
    expect(text(target, "search-status")).toMatch(/No embedding connection is configured/);
  });
});

describe("AC-SRCH-3: results that cannot be opened", () => {
  it.each(["missing", "ambiguous"] as const)("a %s result shows its reason and has no button", async (status) => {
    const f = answering(ok([{ id: "u", score: 0.4, status, date: "2026-02-02" }, resolved(1, 0.3)]));
    const { target } = mount(f.access);
    await search(target);
    const [unresolved, openable] = items(target);
    expect(unresolved!.textContent).toContain(UNRESOLVED_RESULT_TEXT[status]);
    expect(unresolved!.textContent).toContain("similarity 0.400");
    expect(unresolved!.querySelector("button")).toBeNull();
    expect(openable!.querySelector("button")).not.toBeNull();
  });

  it("the ambiguous reason does not claim that the message has several copies (the resolver also says ambiguous for a lost or changed copy count)", async () => {
    expect(UNRESOLVED_RESULT_TEXT.ambiguous).not.toMatch(/more than one place|copies|copy/i);
    const f = answering(ok([{ id: "u", score: 0.4, status: "ambiguous", date: "2026-02-02" }]));
    const { target } = mount(f.access);
    await search(target);
    expect(items(target)[0]!.textContent).toContain("can't be identified uniquely any more");
    expect(items(target)[0]!.textContent).not.toMatch(/more than one place|copies/i);
  });

  it("an open click answered denied/missing shows the missing reason and never says Opened.", async () => {
    const f = answering(ok([resolved(1, 0.9)]));
    const { actions, mailOpen } = fakeActions(async () => ({ status: "denied", reason: "missing", action: "mail_open", message: "gone" }));
    const { target } = mount(f.access, actions);
    await search(target);
    click(items(target)[0]!.querySelector("button")!);
    await settle();
    expect(mailOpen).toHaveBeenCalledTimes(1);
    expect(items(target)[0]!.textContent).toContain(UNRESOLVED_RESULT_TEXT.missing);
    expect(target.textContent).not.toContain("Opened.");
  });
});

describe("invariant S3: stale answers are never drawn", () => {
  it("answers arriving out of order: only the newest query's results are shown, and the older query is aborted", async () => {
    const f = fakeSearch();
    const { target } = mount(f.access);
    await search(target, "A");
    await search(target, "B");
    expect(f.calls.map((c) => c.request.query)).toEqual(["A", "B"]);
    expect(f.calls[0]!.signal.aborted).toBe(true);
    expect(f.calls[1]!.signal.aborted).toBe(false);
    f.calls[1]!.answer.resolve(ok([resolved(2, 0.9)]));
    await settle();
    f.calls[0]!.answer.resolve(ok([resolved(1, 0.8)]));
    await settle();
    expect(items(target).map((li) => li.textContent)).toEqual([expect.stringContaining("Subject 2")]);
    expect(target.textContent).not.toContain("Subject 1");
  });

  it("an older answer arriving while the newer one is still pending draws nothing", async () => {
    const f = fakeSearch();
    const { target } = mount(f.access);
    await search(target, "A");
    await search(target, "B");
    f.calls[0]!.answer.resolve(ok([resolved(1, 0.8)]));
    await settle();
    expect(items(target)).toHaveLength(0);
    expect(text(target, "search-status")).toBe("Searching...");
  });

  it("Cancel aborts the in-flight signal, says so, and a late answer is not drawn", async () => {
    const f = fakeSearch();
    const { target } = mount(f.access);
    expect($(target, "#search-cancel").hasAttribute("disabled")).toBe(true);
    await search(target);
    expect($(target, "#search-cancel").hasAttribute("disabled")).toBe(false);
    click($(target, "#search-cancel"));
    expect(f.calls[0]!.signal.aborted).toBe(true);
    expect(text(target, "search-status")).toBe("Search cancelled.");
    f.calls[0]!.answer.resolve(ok([resolved(1, 0.8)]));
    await settle();
    expect(items(target)).toHaveLength(0);
    expect(text(target, "search-status")).toBe("Search cancelled.");
    expect($(target, "#search-cancel").hasAttribute("disabled")).toBe(true);
  });

  it("unmounting aborts the in-flight signal and a late answer changes nothing", async () => {
    const f = fakeSearch();
    const { target, unmount } = mount(f.access);
    await search(target);
    unmount();
    expect(f.calls[0]!.signal.aborted).toBe(true);
    f.calls[0]!.answer.resolve(ok([resolved(1, 0.8)]));
    await settle();
    expect(items(target)).toHaveLength(0);
    expect(text(target, "search-status")).toBe("Searching...");
  });

  it("an open outcome arriving after a newer query replaced the list is not drawn anywhere", async () => {
    const f = fakeSearch();
    const openAnswer = deferred<unknown>();
    const { actions, mailOpen } = fakeActions(() => openAnswer.promise);
    const { target } = mount(f.access, actions);
    await search(target, "A");
    f.calls[0]!.answer.resolve(ok([resolved(1, 0.9)]));
    await settle();
    const replacedItem = items(target)[0]!;
    click(replacedItem.querySelector("button")!);
    await settle();
    expect(mailOpen).toHaveBeenCalledTimes(1);
    await search(target, "B");
    f.calls[1]!.answer.resolve(ok([resolved(2, 0.7)]));
    await settle();
    openAnswer.resolve(OPENED);
    await settle();
    expect(document.body.textContent).not.toContain("Opened.");
    // Not even into the item of the replaced list (a detached node a stale handler could still write to).
    expect(replacedItem.textContent).not.toContain("Opened.");
    expect(items(target)).toHaveLength(1);
  });
});

describe("the initial coverage answer", () => {
  it("draws the destination, and for an empty index the setup offer", async () => {
    const f = fakeSearch(Promise.resolve(okCoverage(cov("empty", 0), "provider P, model M")));
    const { target } = mount(f.access);
    await settle();
    expect(text(target, "search-destination")).toContain("Your query is sent to provider P, model M.");
    expect(isHidden(target, "search-setup")).toBe(false);
    expect(text(target, "search-status")).toMatch(/Nothing has been indexed yet/);
  });

  it("a complete index offers no setup", async () => {
    const f = fakeSearch(Promise.resolve(okCoverage(COMPLETE)));
    const { target } = mount(f.access);
    await settle();
    expect(isHidden(target, "search-setup")).toBe(true);
  });

});

describe("every non-result outcome has its own status text", () => {
  it.each<[string, SearchViewOutcome, RegExp]>([
    ["clearing", { status: "clearing" }, /Local data is being cleared/],
    ["changed", { status: "changed" }, /embedding settings changed/],
    ["cancelled", { status: "cancelled" }, /^Search cancelled\.$/],
    ["timeout", { status: "timeout" }, /took too long/],
    ["invalid", { status: "invalid", message: "Enter something to search for." }, /^Enter something to search for\.$/],
    ["denied", { status: "denied" }, /not allowed by the execution policy/],
    ["failed", { status: "failed", message: "The search failed." }, /^The search failed\.$/],
    ["permission_denied mail", { status: "permission_denied", what: "mail" }, /Reading mail is not allowed/],
    ["permission_denied embedding", { status: "permission_denied", what: "embedding" }, /embedding endpoint may not be contacted/],
  ])("%s", async (_name, outcome, expected) => {
    const f = answering(outcome);
    const { target } = mount(f.access);
    await search(target);
    expect(text(target, "search-status")).toMatch(expected);
    expect(items(target)).toHaveLength(0);
    expect($(target, "#search-run").hasAttribute("disabled")).toBe(false);
  });

  it("a rejected search is reported as failed instead of leaving the view busy", async () => {
    const f = fakeSearch();
    f.access.search = () => Promise.reject(new Error("boom"));
    const { target } = mount(f.access);
    await search(target);
    expect(text(target, "search-status")).toBe("The search failed.");
  });
});

describe("mail text is drawn as text", () => {
  it("a subject and sender with markup produce no elements", async () => {
    const f = answering(ok([resolved(1, 0.9, { subject: "<img src=x onerror=alert(1)>", from: "<b>evil</b>" })]));
    const { target } = mount(f.access);
    await search(target);
    expect(target.querySelector("img")).toBeNull();
    expect(target.querySelector("b")).toBeNull();
    expect(items(target)[0]!.querySelector("button")!.textContent).toBe("<img src=x onerror=alert(1)>");
  });
});

describe("a query is bound to the space the view shows (S2, structural rule)", () => {
  it("each query carries the key of the space shown; with none shown yet nothing is sent and the current one is fetched", async () => {
    const late = deferred<CoverageOutcome>();
    const f = fakeSearch(late.promise);
    let coverageCalls = 0;
    const coverage = f.access.coverage;
    f.access.coverage = () => (coverageCalls++, coverageCalls === 1 ? coverage() : Promise.resolve(okCoverage(COMPLETE, "provider X", "space-A")));
    const { target } = mount(f.access);
    await search(target, "A");
    expect(f.calls).toHaveLength(0);
    expect(text(target, "search-status")).toMatch(/nothing was sent/);
    expect(text(target, "search-destination")).toContain("provider X");
    await search(target, "B");
    expect(f.calls[0]!.request.space).toBe("space-A");
    f.calls[0]!.answer.resolve(ok([resolved(1, 0.9)], COMPLETE, "provider X", "space-A2"));
    await settle();
    await search(target, "C");
    expect(f.calls[1]!.request.space).toBe("space-A2");
    late.resolve(okCoverage(COMPLETE, "stale", "space-stale"));
    await settle();
    expect(text(target, "search-destination")).not.toContain("stale");
  });

  it("changed: the destination and coverage shown are dropped, the current ones are fetched and shown, and the next query carries the new key", async () => {
    let coverage: CoverageOutcome = okCoverage(COMPLETE, "endpoint A", "space-A");
    const f = fakeSearch();
    f.access.coverage = async () => coverage;
    const { target } = mount(f.access);
    await settle();
    expect(text(target, "search-destination")).toContain("endpoint A");
    // Another tab saves endpoint B (which has an index of its own, built by new mail only).
    coverage = okCoverage(cov("new_mail_only", 4), "endpoint B", "space-B");
    await search(target, "q1");
    expect(f.calls[0]!.request.space).toBe("space-A");
    f.calls[0]!.answer.resolve({ status: "changed" });
    await settle();
    expect(items(target)).toHaveLength(0);
    expect(text(target, "search-status")).toMatch(/embedding settings changed/);
    expect(text(target, "search-destination")).toContain("endpoint B");
    expect(text(target, "search-destination")).not.toContain("endpoint A");
    expect(text(target, "search-coverage")).toContain("4 messages indexed (new mail only)");
    await search(target, "q2");
    expect(f.calls[1]!.request.space).toBe("space-B");
  });

  it("a refresh after changed that arrives after a newer one is not drawn (iv)", async () => {
    const answers = [Promise.resolve(okCoverage(COMPLETE, "endpoint A", "space-A")), deferred<CoverageOutcome>(), deferred<CoverageOutcome>()] as const;
    let n = 0;
    const f = fakeSearch();
    f.access.coverage = () => {
      const a = answers[n++]!;
      return a instanceof Promise ? a : a.promise;
    };
    const { target } = mount(f.access);
    await search(target, "q1");
    f.calls[0]!.answer.resolve({ status: "changed" }); // refresh 1 starts
    await settle();
    await search(target, "q2"); // nothing shown, so nothing sent: refresh 2 starts
    expect(f.calls).toHaveLength(1);
    (answers[2] as Deferred<CoverageOutcome>).resolve(okCoverage(COMPLETE, "endpoint C", "space-C"));
    await settle();
    (answers[1] as Deferred<CoverageOutcome>).resolve(okCoverage(COMPLETE, "endpoint B", "space-B"));
    await settle();
    expect(text(target, "search-destination")).toContain("endpoint C");
    await search(target, "q3");
    expect(f.calls[1]!.request.space).toBe("space-C");
  });
});

describe("AC-SRCH-2: the coverage notice is true for every state", () => {
  it.each<[IndexCoverage, string | undefined, boolean]>([
    [cov("empty", 0), undefined, true],
    [cov("reindex_required", 0), undefined, true],
    [cov("running", 0, 20), "Indexing is in progress: 0 of 20 eligible messages indexed.", false],
    [cov("running", 3, 12), "Indexing is in progress: 3 of 12 eligible messages indexed.", false],
    [cov("cancelled", 4, 12), "Indexing was cancelled: 4 of 12 eligible messages indexed.", false],
    [cov("partial", 5, 12), "5 of 12 eligible messages indexed.", false],
    [cov("partial", 5, 12, 9), "5 of 12 eligible messages indexed (9 messages in the index in all).", false],
    [cov("complete", 10, 10), undefined, false],
    [cov("complete", 10, 10, 14), undefined, false],
    [cov("new_mail_only", 7), "7 messages indexed (new mail only).", true],
  ])("%j", async (coverage, notice, setupOffered) => {
    const { coverageNotice, offersSetup } = await import("../../../src/reference/semantic-search/view");
    const actual = coverageNotice(coverage);
    if (notice === undefined) expect(actual).toBeUndefined();
    else expect(actual).toContain(notice);
    expect(offersSetup(coverage)).toBe(setupOffered);
    // Never more indexed than eligible in an "x of y" (one population).
    const m = actual === undefined ? null : /(\d+) of (\d+) eligible/.exec(actual);
    if (m) expect(Number(m[1])).toBeLessThanOrEqual(Number(m[2]));
  });

  it("the initial coverage of new mail only shows the notice and the offer, and no 'nothing indexed' status", async () => {
    const f = fakeSearch(Promise.resolve(okCoverage(cov("new_mail_only", 3))));
    const { target } = mount(f.access);
    await settle();
    expect(text(target, "search-coverage")).toContain("3 messages indexed (new mail only)");
    expect(text(target, "search-setup")).toBe("Index existing mail");
    expect(isHidden(target, "search-setup")).toBe(false);
    expect(text(target, "search-status")).toBe("");
  });
});

describe("a coverage read that fails is said, with a Retry (ix, viii; S11 round 7)", () => {
  /** A SearchAccess whose coverage answers come from `answers` in order (a function: a rejection). */
  function scriptedCoverage(answers: Array<CoverageOutcome | (() => Promise<CoverageOutcome>)>) {
    const f = fakeSearch();
    let n = 0;
    f.access.coverage = vi.fn(async () => {
      const next = answers[Math.min(n++, answers.length - 1)]!;
      return typeof next === "function" ? next() : next;
    });
    return f;
  }

  for (const [name, first] of [
    ["a failed answer", { status: "failed", message: "The index state could not be read." } as CoverageOutcome],
    ["a rejected coverage promise", () => Promise.reject(new Error("no answer"))],
  ] as const) {
    it(`${name}: the message and Retry are shown, no destination, Search disabled; a successful Retry shows the destination and enables Search`, async () => {
      const f = scriptedCoverage([first, okCoverage(COMPLETE, "provider R, model S")]);
      const { target } = mount(f.access);
      await settle();
      expect(text(target, "search-status")).toBe("The index can't be read right now.");
      expect(isHidden(target, "search-retry")).toBe(false);
      expect(text(target, "search-destination")).toBe("");
      expect($(target, "#search-run").hasAttribute("disabled")).toBe(true);
      expect(isHidden(target, "search-setup")).toBe(true);
      // Enter in the field is no way around the disabled button: nothing is sent while the destination is unknown.
      $<HTMLInputElement>(target, "#search-query").value = "q";
      $(target, "#search-query").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      await settle();
      expect(f.calls).toHaveLength(0);
      click($(target, "#search-retry"));
      await settle();
      expect(f.access.coverage).toHaveBeenCalledTimes(2); // the mount and the Retry: the Enter did nothing
      expect(text(target, "search-destination")).toContain("provider R, model S");
      expect(isHidden(target, "search-retry")).toBe(true);
      expect($(target, "#search-run").hasAttribute("disabled")).toBe(false);
      await search(target, "q");
      expect(f.calls.map((c) => c.request)).toEqual([{ query: "q", space: SPACE_KEY }]);
    });
  }

  it("a Retry answered clearing keeps the Retry on offer and Search disabled (the index state is still unknown)", async () => {
    const f = scriptedCoverage([{ status: "failed", message: "x" }, { status: "clearing" }, okCoverage(COMPLETE)]);
    const { target } = mount(f.access);
    await settle();
    click($(target, "#search-retry"));
    await settle();
    expect(text(target, "search-status")).toMatch(/being cleared/);
    expect(isHidden(target, "search-retry")).toBe(false);
    expect($(target, "#search-run").hasAttribute("disabled")).toBe(true);
    click($(target, "#search-retry"));
    await settle();
    expect($(target, "#search-run").hasAttribute("disabled")).toBe(false);
    expect(text(target, "search-destination")).toContain("provider X, model Y");
  });

  it("a Retry that fails again keeps the message and the Retry, and Search stays disabled", async () => {
    const f = scriptedCoverage([{ status: "failed", message: "x" }]);
    const { target } = mount(f.access);
    await settle();
    click($(target, "#search-retry"));
    await settle();
    expect(text(target, "search-status")).toBe("The index can't be read right now.");
    expect(isHidden(target, "search-retry")).toBe(false);
    expect($(target, "#search-run").hasAttribute("disabled")).toBe(true);
    expect(text(target, "search-destination")).toBe("");
  });
});
