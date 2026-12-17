// @vitest-environment jsdom
// The prompt filter hosted in a page composition (the Space, E3'): its view only sends requests, and the background composition runs the model
// calls, the mail reads and the projection. Over the real stack (the shipping model client on a stubbed `fetch`, the fixture mailbox): a run
// bound to the destination the view showed (`changed` sends nothing), Cancel stopping the background, the message-list menu handing the
// selection to the view (AC-UI-2) with the page-ref location check, the tag confirmation asked on the page, and where a selection came from.
import { describe, expect, it } from "vitest";
import { MODEL_SETTINGS_KEYS, READ_PERMISSIONS, TAG_PERMISSIONS, modelSignature } from "../../../src/application";
import type { ThunderbirdMailApi } from "../../../src/adapters/thunderbird/api";
import type { Composition, PageComposition } from "../../../src/composition";
import type { RecordedRequest } from "../../adapters/pi/recorded";
import { sse, streamResponse } from "../../adapters/pi/recorded";
import { ScriptedConfirmation } from "../../doubles/ports";
import { MAX_HANDOFF_REFS } from "../../../src/reference/filter/requests";
import { GEN_URL, refsOf, world, type World } from "../../application/onboarding-rig";

const GEN_ORIGIN = new URL(GEN_URL).origin;
const textReply = (text: string): Response => streamResponse([sse.role(), sse.text(text), sse.finish("stop"), sse.usage(), sse.done()]);
/** The email between the item markers of a model request. */
function itemOf(request: RecordedRequest): string {
  for (const m of (request.body?.messages ?? []) as Array<{ content: unknown }>) {
    const text = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p: { text?: string }) => p.text ?? "").join("") : "";
    const hit = /<item>\n([\s\S]*?)\n<\/item>/.exec(text);
    if (hit) return hit[1]!;
  }
  return "";
}
const subjectOf = (item: string) => /^Subject: (.*)$/m.exec(item)?.[1] ?? "";

/** A model that matches the emails mentioning "invoice"; `hold` keeps each answer back until the request is aborted. `onAsk`: called with the world as each request arrives; `more`: that many further non-matching unread messages; `answer`: another answer to a request about that subject, when it gives one. */
function filterWorld(options: { hold?: boolean; onAsk?: (w: World, asked: readonly string[]) => void; more?: number; answer?: (subject: string) => Response | undefined } = {}) {
  const asked: string[] = [];
  const aborted: string[] = [];
  const responder = (request: RecordedRequest, signal: AbortSignal | undefined): Response | Promise<Response> => {
    const item = itemOf(request);
    asked.push(subjectOf(item));
    options.onAsk?.(w, asked);
    const other = options.answer?.(subjectOf(item));
    if (other !== undefined) return other;
    if (options.hold) return new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => (aborted.push(subjectOf(item)), reject(new DOMException("aborted", "AbortError"))), { once: true }));
    const hit = item.includes("invoice");
    return textReply(JSON.stringify({ matches: hit, reason: hit ? "mentions an invoice" : "no invoice" }));
  };
  const w = world({ inbox: 0, archive: 0, fetchRoutes: { [GEN_ORIGIN]: responder } });
  w.configure(w.defaultGenerative);
  w.origins.granted.add(`${GEN_ORIGIN}/*`);
  for (const p of [...READ_PERMISSIONS, ...TAG_PERMISSIONS]) w.mailPermissions.granted.add(p);
  for (const uid of w.uids.other) w.mailbox.delete(uid);
  const now = Date.UTC(2026, 11, 10, 12);
  w.clock.time = now;
  const add = (subject: string, text: string, i: number) => w.mailbox.add("acct", "/Inbox", { headerMessageId: `f${i}@x.test`, date: now - i * 60_000, author: "Ann <ann@x.test>", subject, size: 100 + i, text, read: false });
  const uids = [add("Invoice 1", "please pay the invoice", 1), add("Lunch", "lunch on friday", 2), add("Invoice 2", "the invoice is overdue", 3)];
  for (let i = 0; i < (options.more ?? 0); i++) uids.push(add(`Note ${i}`, "a note", 4 + i));
  return { w, uids, asked, aborted };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function until(check: () => boolean, rounds = 600): Promise<void> {
  for (let i = 0; i < rounds && !check(); i++) await tick();
  if (!check()) throw new Error("the view did not get there");
}
const $ = <T extends HTMLElement = HTMLElement>(root: ParentNode, selector: string) => root.querySelector<T>(selector)!;
const text = (root: ParentNode, selector: string) => root.querySelector(selector)?.textContent ?? "";

/** The filter view mounted in `page`, once it has shown where mail goes. */
async function mountIn(page: PageComposition) {
  const target = document.createElement("div");
  document.body.append(target);
  const unmount = page.modules.views().find((v) => v.id === "filter")!.mount(target) as unknown as () => void;
  await until(() => text(target, "#filter-destination") !== "");
  return { target, unmount };
}
function runWith(target: HTMLElement, condition: string, scope?: string) {
  $<HTMLTextAreaElement>(target, "#filter-condition").value = condition;
  if (scope !== undefined) $<HTMLSelectElement>(target, "#filter-scope").value = scope;
  $(target, "#filter-run").click();
}
const finished = (target: HTMLElement) => () => /match\(es\)|could not|changed|Stopped|No message/.test(text(target, "#filter-status"));
const menuOf = (c: Composition) => c.modules.moduleMenus().find((m) => m.moduleId === "filter")!.menu;

describe("the filter in a page composition: every model call, read and tag happens in the background", () => {
  it("a run in the page lists the matches; the destination it showed is the one the model calls go to", async () => {
    const { w, asked } = filterWorld();
    w.startBackground();
    const { target } = await mountIn(w.startPage());
    expect(text(target, "#filter-destination")).toContain("gen.example.test");
    runWith(target, "asks for payment of an invoice", "unread");
    await until(finished(target));
    expect(text(target, "#filter-status")).toMatch(/^2 match\(es\), 1 no match, 0 could not be judged\. Nothing was tagged\./);
    expect(asked.sort()).toEqual(["Invoice 1", "Invoice 2", "Lunch"]);
    expect([...target.querySelectorAll("#filter-matches-title + ul li strong")].map((s) => s.textContent).sort()).toEqual(["Invoice 1", "Invoice 2"]);
    expect(w.mailbox.effectCount).toBe(0);
  });

  it("another model configured after the view showed its destination: the run is refused (`changed`), nothing is sent, and the view shows the new one", async () => {
    const { w } = filterWorld();
    w.startBackground();
    const { target } = await mountIn(w.startPage());
    w.configure({ ...w.defaultGenerative, model: "gen-2" });
    runWith(target, "invoice", "unread");
    await until(finished(target));
    expect(text(target, "#filter-status")).toMatch(/model settings changed, so nothing was sent/);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
    await until(() => text(target, "#filter-destination").includes("gen-2"));
  });

  it("the same refusal straight from the background request: a stale destination is `changed`, an unconfigured model `not_configured`", async () => {
    const { w } = filterWorld();
    const c = w.startBackground();
    let n = 0;
    const ask = (payload: Record<string, unknown>) => c.handleModuleMessage({ ...payload, type: "tbas.module.filter.run", id: `f-${++n}` }, true) as Promise<Record<string, unknown>>;
    const stale = { ...(modelSignature(w.defaultGenerative) as unknown as Record<string, unknown>), model: "gen-0" };
    expect(await ask({ condition: "invoice", scope: { kind: "unread" }, destination: stale })).toEqual({ ok: false, error: "changed" });
    w.storage.data.clear();
    expect(await ask({ condition: "invoice", scope: { kind: "unread" }, destination: modelSignature(w.defaultGenerative) as unknown as Record<string, unknown> })).toEqual({ ok: false, error: "not_configured" });
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
  });

  // AC-HARD-1: compared again at the send. The change lands after the run's start check, while it reads the messages.
  it("a model saved after the run started and before its sends is refused as `changed`, and nothing is sent", async () => {
    const { w } = filterWorld();
    const c = w.startBackground();
    const getFull = w.mailbox.messages.getFull;
    w.mailbox.messages.getFull = async (id) => {
      w.configure({ ...w.defaultGenerative, model: "gen-2" });
      return getFull(id);
    };
    const answer = await c.handleModuleMessage({ condition: "invoice", scope: { kind: "unread" }, destination: modelSignature(w.defaultGenerative), type: "tbas.module.filter.run", id: "f-late" }, true);
    expect(answer).toEqual({ ok: false, error: "changed" });
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
  });

  // The configuration removed after the run's start check: the destination shown is gone, so the run is `changed` and the handoff is kept.
  it("a model removed after the run started and before its sends is refused as `changed`, nothing is sent, and the handoff is kept", async () => {
    const { w, uids } = filterWorld();
    const c = w.startBackground();
    await menuOf(c).onClick({ refs: await refsOf(w, [uids[0]!, uids[1]!]), folder: "Inbox" });
    const { handoff } = (await c.handleModuleMessage({ type: "tbas.module.filter.status", id: "s-0" }, true)) as { handoff: { id: string } };
    const getFull = w.mailbox.messages.getFull;
    w.mailbox.messages.getFull = async (id) => {
      w.storage.data.delete(MODEL_SETTINGS_KEYS.generative);
      return getFull(id);
    };
    const answer = await c.handleModuleMessage({ condition: "invoice", scope: { kind: "handoff", id: handoff.id }, destination: modelSignature(w.defaultGenerative), type: "tbas.module.filter.run", id: "f-removed" }, true);
    expect(answer).toEqual({ ok: false, error: "changed" });
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
    expect(await c.handleModuleMessage({ type: "tbas.module.filter.status", id: "s-1" }, true)).toMatchObject({ ok: true, handoff: { id: handoff.id } });
  });

  // A change between two sends of one run: six messages, three asked at once; the change lands once all three are sent, before the next send.
  const changedMidRun = () => filterWorld({ more: 3, onAsk: (w, asked) => void (asked.length === 3 && w.configure({ ...w.defaultGenerative, model: "gen-2" })) });

  it("a model saved between two sends of a run is `changed` with the count already sent, and nothing more is sent", async () => {
    const { w } = changedMidRun();
    const c = w.startBackground();
    const answer = await c.handleModuleMessage({ condition: "invoice", scope: { kind: "unread" }, destination: modelSignature(w.defaultGenerative), type: "tbas.module.filter.run", id: "f-mid" }, true);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(3);
    expect(answer).toEqual({ ok: false, error: "changed", sent: 3 });
  });

  // A message whose first request was answered (a 429) and whose retry was refused reached the model: it is counted.
  it("a message sent once and refused at its retry is counted among those sent", async () => {
    let limited = false;
    const { w } = filterWorld({ answer: (subject) => (subject === "Lunch" && !limited ? ((limited = true), new Response("{}", { status: 429, headers: { "retry-after": "1" } })) : undefined) });
    const c = w.startBackground({ sleep: async () => w.configure({ ...w.defaultGenerative, model: "gen-2" }) });
    const answer = await c.handleModuleMessage({ condition: "invoice", scope: { kind: "unread" }, destination: modelSignature(w.defaultGenerative), type: "tbas.module.filter.run", id: "f-retry" }, true);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(3);
    expect(answer).toEqual({ ok: false, error: "changed", sent: 3 });
  });

  // The model field: another model id of the configured provider. The run is bound to the destination shown with that model id.
  it("a run with a model typed in the view asks that model at the destination shown, and is refused when the configuration shown changed", async () => {
    const { w } = filterWorld();
    w.startBackground();
    const { target } = await mountIn(w.startPage());
    $<HTMLInputElement>(target, "#filter-model").value = " gen-typed ";
    runWith(target, "invoice", "unread");
    await until(finished(target));
    expect(text(target, "#filter-status")).toMatch(/^2 match\(es\)/);
    expect(w.fetchDouble.requests.map((r) => r.body?.model)).toEqual(["gen-typed", "gen-typed", "gen-typed"]);
    w.configure({ ...w.defaultGenerative, model: "gen-typed" });
    runWith(target, "invoice", "unread");
    await until(() => /model settings changed/.test(text(target, "#filter-status")));
    expect(w.fetchDouble.requests).toHaveLength(3);
  });

  it("the view says how many messages may have been sent before the change (a conservative count), and that nothing more was sent", async () => {
    const { w } = changedMidRun();
    w.startBackground();
    const { target } = await mountIn(w.startPage());
    runWith(target, "invoice", "unread");
    await until(finished(target));
    expect(text(target, "#filter-status")).toMatch(/model settings changed during the run\. Up to 3 messages may have been sent; nothing more was sent\./);
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(3);
  });

  it("Cancel aborts the background request: the model call in flight is aborted and no further message is asked about", async () => {
    const { w, asked, aborted } = filterWorld({ hold: true });
    w.startBackground();
    const { target } = await mountIn(w.startPage());
    runWith(target, "invoice", "unread");
    await until(() => asked.length > 0);
    $(target, "#filter-cancel").click();
    await until(finished(target));
    expect(text(target, "#filter-status")).toMatch(/Stopped/);
    await until(() => aborted.length === asked.length);
    const sent = asked.length;
    for (let i = 0; i < 20; i++) await tick();
    expect(asked).toHaveLength(sent);
    expect($(target, "#filter-run").hasAttribute("disabled")).toBe(false);
  });

  it("Tag matches asks the requesting page's confirmation (not the background's), after the tag-sync notice, and tags the background's own matches", async () => {
    const { w, uids } = filterWorld();
    const backgroundDialog = new ScriptedConfirmation(false);
    w.startBackground({ confirmation: backgroundDialog });
    const pageDialog = new ScriptedConfirmation(true);
    const { target } = await mountIn(w.startPage({ confirmation: pageDialog }));
    runWith(target, "invoice", "unread");
    await until(finished(target));
    $(target, "#filter-project").click();
    await until(() => !$(target, "#filter-notice").hasAttribute("hidden"));
    expect(pageDialog.requests).toEqual([]);
    $(target, "#filter-notice-ack").click();
    await until(() => /Tagged/.test(text(target, "#filter-projection-status")));
    expect(pageDialog.requests).toEqual([{ kind: "tag", operation: "add", tagKey: "tbas_result", messageCount: 2 }]);
    expect(backgroundDialog.requests).toEqual([]);
    expect(w.mailbox.tagFolderMembers("tbas_result").sort()).toEqual([uids[0], uids[2]].sort());
    $(target, "#filter-cleanup").click();
    await until(() => /Removed the result tag from 2/.test(text(target, "#filter-projection-status")));
    expect(w.mailbox.tagFolderMembers("tbas_result")).toEqual([]);
  });

  it("Tag matches names a result the background no longer holds: `result_expired`, nothing is tagged", async () => {
    const { w } = filterWorld();
    const c = w.startBackground();
    expect(await c.handleModuleMessage({ type: "tbas.module.filter.project", id: "p-1", resultId: "not-a-result" }, true)).toEqual({ ok: false, error: "result_expired" });
    expect(w.mailbox.effectCount).toBe(0);
  });

  // Thunderbird suspends an idle event page (about 30 s) while the Space stays open; the next request wakes a new background.
  it("Tag matches after the event page was suspended and restarted (no time passing): the result is still tagged", async () => {
    const { w, uids, asked } = filterWorld();
    w.startBackground();
    const { target } = await mountIn(w.startPage());
    runWith(target, "invoice", "unread");
    await until(finished(target));
    const sent = asked.length;
    w.startBackground();
    $(target, "#filter-project").click();
    await until(() => !$(target, "#filter-notice").hasAttribute("hidden"));
    $(target, "#filter-notice-ack").click();
    await until(() => /Tagged|no longer available|failed/.test(text(target, "#filter-projection-status")));
    expect(text(target, "#filter-projection-status")).toMatch(/Tagged/);
    expect(w.mailbox.tagFolderMembers("tbas_result").sort()).toEqual([uids[0], uids[2]].sort());
    expect(asked).toHaveLength(sent);
  });

  it("a result from before Clear all local data is `result_expired` after it, on a restarted background too, and nothing is tagged", async () => {
    const { w } = filterWorld();
    const c = w.startBackground();
    const run = { type: "tbas.module.filter.run", id: "r-1", condition: "invoice", scope: { kind: "unread" }, destination: modelSignature(w.defaultGenerative) as unknown as Record<string, unknown> };
    const { resultId } = (await c.handleModuleMessage(run, true)) as { resultId: string };
    expect(resultId).toEqual(expect.any(String));
    expect(await w.startPage().link.clearAll({ confirmed: true, force: true })).toMatchObject({ status: "cleared" });
    for (const b of [c, w.startBackground()]) expect(await b.handleModuleMessage({ type: "tbas.module.filter.project", id: "p-1", resultId }, true)).toEqual({ ok: false, error: "result_expired" });
    expect(w.mailbox.effectCount).toBe(0);
  });
});

describe("AC-UI-2: the message-list menu hands the selected messages to the filter view", () => {
  it("the click leaves a handoff; the view offers exactly those messages, and a run asks about exactly them, once", async () => {
    const { w, uids, asked } = filterWorld();
    const c = w.startBackground();
    await menuOf(c).onClick({ refs: await refsOf(w, [uids[0]!, uids[1]!]), folder: "Inbox" });
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0); // the click itself sends nothing
    const { target } = await mountIn(w.startPage());
    await until(() => $<HTMLSelectElement>(target, "#filter-scope").value === "handoff");
    expect($<HTMLSelectElement>(target, "#filter-scope").selectedOptions[0]!.textContent).toBe("The 2 messages you selected in Inbox");
    runWith(target, "invoice");
    await until(finished(target));
    expect(asked.sort()).toEqual(["Invoice 1", "Lunch"]);
    expect(text(target, "#filter-status")).toMatch(/^1 match\(es\), 1 no match/);
    // Used up by the completed run: the scope no longer offers it, in this view or the next.
    await until(() => $(target, 'option[value="handoff"]') === null);
    const next = await mountIn(w.startPage());
    expect($(next.target, 'option[value="handoff"]')).toBeNull();
  });

  it("a handed-over message that moved since the click is skipped (the location check) and counted as moved", async () => {
    const { w, uids, asked } = filterWorld();
    const c = w.startBackground();
    await menuOf(c).onClick({ refs: await refsOf(w, [uids[0]!, uids[2]!]), folder: "Inbox" });
    w.mailbox.moveUid(uids[2]!, "acct", "/Archive");
    const { target } = await mountIn(w.startPage());
    await until(() => $<HTMLSelectElement>(target, "#filter-scope").value === "handoff");
    runWith(target, "invoice");
    await until(finished(target));
    expect(asked).toEqual(["Invoice 1"]);
    expect(text(target, "#filter-status")).toMatch(/1 match\(es\), 0 no match, 1 could not be judged\. 1 message\(s\) were moved after you selected them and were skipped\./);
    expect(text(target, "#filter-errors-title + ul")).toMatch(/Invoice 2: moved/);
  });

  it("a handoff does not outlive Clear all local data: the messages are no longer offered, and a run over them is `handoff_expired`", async () => {
    const { w, uids } = filterWorld();
    const c = w.startBackground();
    await menuOf(c).onClick({ refs: await refsOf(w, uids), folder: "Inbox" });
    const before = (await c.handleModuleMessage({ type: "tbas.module.filter.status", id: "s-0" }, true)) as { handoff: { id: string } };
    expect(await w.startPage().link.clearAll({ confirmed: true, force: true })).toMatchObject({ status: "cleared" });
    w.configure(w.defaultGenerative);
    w.origins.granted.add(`${GEN_ORIGIN}/*`);
    const status = (await c.handleModuleMessage({ type: "tbas.module.filter.status", id: "s-1" }, true)) as Record<string, unknown>;
    expect(status).toMatchObject({ ok: true, handoff: null });
    const run = { type: "tbas.module.filter.run", id: "r-1", condition: "invoice", scope: { kind: "handoff", id: before.handoff.id }, destination: modelSignature(w.defaultGenerative) as unknown as Record<string, unknown> };
    expect(await c.handleModuleMessage(run, true)).toEqual({ ok: false, error: "handoff_expired" });
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
  });

  it("a page runs only the selection it showed: after a newer click it is refused (`selection_changed`, nothing sent) and offered the new one, while the page showing it runs", async () => {
    const { w, uids, asked } = filterWorld();
    const c = w.startBackground();
    const offered = (target: HTMLElement) => $<HTMLSelectElement>(target, "#filter-scope").selectedOptions[0]?.textContent ?? "";
    await menuOf(c).onClick({ refs: await refsOf(w, [uids[0]!]), folder: "Inbox" });
    const page1 = await mountIn(w.startPage());
    await until(() => offered(page1.target) === "The 1 messages you selected in Inbox");
    await menuOf(c).onClick({ refs: await refsOf(w, [uids[1]!, uids[2]!]), folder: "Inbox" });
    const page2 = await mountIn(w.startPage());
    await until(() => offered(page2.target) === "The 2 messages you selected in Inbox");

    runWith(page1.target, "invoice");
    await until(() => /selection changed/.test(text(page1.target, "#filter-status")));
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
    expect(asked).toEqual([]);
    // The refusal refreshes the page: it now offers the newer selection.
    await until(() => offered(page1.target) === "The 2 messages you selected in Inbox");

    runWith(page2.target, "invoice");
    await until(finished(page2.target));
    expect(text(page2.target, "#filter-status")).toMatch(/^1 match\(es\), 1 no match/);
    expect(asked.sort()).toEqual(["Invoice 2", "Lunch"]);
  });

  it("a handoff run names the handoff it was offered: a missing id is `invalid_request`, an unknown one `selection_changed`", async () => {
    const { w, uids } = filterWorld();
    const c = w.startBackground();
    await menuOf(c).onClick({ refs: await refsOf(w, [uids[0]!]), folder: "Inbox" });
    const status = (await c.handleModuleMessage({ type: "tbas.module.filter.status", id: "s-1" }, true)) as { handoff: { id: unknown } };
    expect(typeof status.handoff.id).toBe("string");
    const run = (scope: Record<string, unknown>, id: string) => c.handleModuleMessage({ type: "tbas.module.filter.run", id, condition: "invoice", scope, destination: modelSignature(w.defaultGenerative) as unknown as Record<string, unknown> }, true);
    expect(await run({ kind: "handoff" }, "r-1")).toEqual({ ok: false, error: "invalid_request" });
    expect(await run({ kind: "handoff", id: "someone-else" }, "r-2")).toEqual({ ok: false, error: "selection_changed" });
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(0);
  });

  it("a larger selection is handed over up to the cap, and the view says it is only part of it", async () => {
    const { w } = filterWorld();
    const c = w.startBackground();
    const refs = Array.from({ length: MAX_HANDOFF_REFS + 5 }, (_, i) => ({ accountId: "acct", folderPath: "/Inbox", messageId: `many${i}@x.test`, fingerprint: `fp${i}`, lastNumericId: 10_000 + i }));
    await menuOf(c).onClick({ refs, folder: "Inbox" });
    const { target } = await mountIn(w.startPage());
    await until(() => $<HTMLSelectElement>(target, "#filter-scope").value === "handoff");
    expect($<HTMLSelectElement>(target, "#filter-scope").selectedOptions[0]!.textContent).toBe(`The ${MAX_HANDOFF_REFS} messages you selected in Inbox (only the first ones of a larger selection)`);
  });

  it("the latest click replaces the handoff, and one older than its lifetime is no longer offered", async () => {
    const { w, uids } = filterWorld();
    const c = w.startBackground();
    await menuOf(c).onClick({ refs: await refsOf(w, [uids[0]!]), folder: "Inbox" });
    await menuOf(c).onClick({ refs: await refsOf(w, uids), folder: "Inbox" });
    const first = await mountIn(w.startPage());
    await until(() => $<HTMLSelectElement>(first.target, "#filter-scope").value === "handoff");
    expect($<HTMLSelectElement>(first.target, "#filter-scope").selectedOptions[0]!.textContent).toBe("The 3 messages you selected in Inbox");
    w.clock.advanceMinutes(11);
    const late = await mountIn(w.startPage());
    expect($(late.target, 'option[value="handoff"]')).toBeNull();
  });
});

/** The mail API with the Space as the active tab: the window's mail tab (showing Inbox) is not the active one. */
function spaceActive(api: ThunderbirdMailApi): ThunderbirdMailApi {
  const mailTabs = { ...api.mailTabs, query: async (q: { active?: boolean }) => (q.active === true ? [] : [{ id: 1, active: false, lastAccessed: 5, displayedFolder: { accountId: "acct", path: "/Inbox", name: "Inbox" } }]) };
  return new Proxy(api, {
    get: (target, prop) => {
      if (prop === "mailTabs") return mailTabs;
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  }) as ThunderbirdMailApi;
}

describe("S6.1: the view says which mail tab the selection came from", () => {
  async function selectedRun(w: World, active: boolean) {
    w.startBackground(active ? {} : { mailApi: spaceActive(w.mailbox as unknown as ThunderbirdMailApi) });
    const { target } = await mountIn(w.startPage());
    runWith(target, "invoice", "selected");
    await until(finished(target));
    return target;
  }

  it("from a mail tab that is not the active one, the folder it shows is named", async () => {
    const { w, uids } = filterWorld();
    w.mailbox.selected = [w.mailbox.numericId(uids[0]!)];
    const target = await selectedRun(w, false);
    expect(text(target, "#filter-status")).toMatch(/^1 match/);
    expect(text(target, "#filter-source")).toBe("The selected messages were taken from the mail tab showing Inbox: it is not the active tab.");
  });

  it("from the active mail tab, nothing more is said", async () => {
    const { w, uids } = filterWorld();
    w.mailbox.selected = [w.mailbox.numericId(uids[0]!)];
    const target = await selectedRun(w, true);
    expect(text(target, "#filter-status")).toMatch(/^1 match/);
    expect(text(target, "#filter-source")).toBe("");
  });
});
