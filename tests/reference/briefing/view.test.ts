// @vitest-environment jsdom
// The briefing view in a DOM. AC-BRF-6: over three threads and a recorded synthesis response, mounted in a page composition whose requests the
// background answers, the briefing is grouped by development, an item cites two or more messages, and a source opens its message through the
// resolver (`GuardedMail.open`, then `messageDisplay.open`). Also: the destination is shown before anything is sent, coverage is never overstated,
// a refusal stops the run, and an answer of an abandoned run is never drawn.
import { describe, expect, it, vi } from "vitest";
import type { GuardedActions } from "../../../src/application";
import { coverageText, renderBriefingView } from "../../../src/reference/briefing";
import { SUMMARIZE_CHUNK } from "../../../src/reference/briefing/briefing";
import { FULL_BODY_LIMIT } from "../../../src/reference/briefing";
import { GEN_ORIGIN, NOW, briefingWorld, gate } from "./rig";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function until(check: () => boolean, rounds = 400): Promise<void> {
  for (let i = 0; i < rounds && !check(); i++) await tick();
  if (!check()) throw new Error("the view did not get there");
}
const text = (root: ParentNode, selector: string) => root.querySelector(selector)?.textContent ?? "";

/** Three threads, newest first: [1] Re: Budget, [2] Offsite, [3] Re: Outage, [4] Budget, [5] Outage, [6] Re: Offsite. */
const RECORDED = JSON.stringify({ developments: [
  { title: "Budget 2027", items: [{ text: "Finance approved the 2027 budget after Ann's request.", sources: [4, 1] }] },
  { title: "Server outage", items: [{ text: "The outage was reported and then resolved.", sources: [5, 3] }, { text: "A follow-up review is planned.", sources: [3] }] },
  { title: "Team offsite", items: [{ text: "The offsite moved to May.", sources: [2, 6] }] },
] });

function threeThreads() {
  const w = briefingWorld({ synthesis: () => RECORDED });
  const subjects = ["Re: Budget 2027", "Team offsite", "Re: Server outage", "Budget 2027", "Server outage", "Re: Team offsite"];
  const uids = subjects.map((subject, i) => w.add({ subject, date: NOW - (i + 1) * 60_000 }));
  return { w, uids };
}

describe("AC-BRF-6: the briefing grouped by development, with sources that open through the resolver", () => {
  it("renders the recorded synthesis by development, cites several messages in one item, and opens a source by its ref", async () => {
    const { w, uids } = threeThreads();
    w.startBackground();
    const page = w.startPage();
    const view = page.modules.views().find((v) => v.id === "briefing")!;
    const target = document.createElement("div");
    const unmount = view.mount(target) as unknown as () => void;
    const generate = target.querySelector<HTMLButtonElement>("#briefing-generate")!;
    await until(() => !generate.hasAttribute("disabled"));
    expect(text(target, "#briefing-destination")).toContain("gen.example.test");
    const scope = target.querySelector<HTMLSelectElement>("#briefing-scope")!;
    const dayField = target.querySelector("#briefing-days")!.parentElement!;
    expect(dayField.hidden).toBe(true);
    scope.value = "recent";
    scope.dispatchEvent(new Event("change"));
    expect(dayField.hidden).toBe(false);
    scope.value = "unread";
    scope.dispatchEvent(new Event("change"));
    // Nothing was sent before the click.
    expect(w.model.syntheses).toHaveLength(0);
    generate.click();
    await until(() => text(target, "#briefing-coverage") !== "");
    expect(text(target, "#briefing-coverage")).toBe("All 6 messages in scope are covered.");
    expect(w.model.summaries).toEqual([]);
    expect(w.model.syntheses).toHaveLength(1);

    const developments = [...target.querySelectorAll(".briefing-development")];
    expect(developments.map((d) => d.querySelector("h3")!.textContent)).toEqual(["Budget 2027", "Server outage", "Team offsite"]);
    const budget = developments[0]!.querySelectorAll(".briefing-source");
    expect([...budget].map((b) => b.textContent)).toEqual(["Budget 2027 (Ann <ann@x.test>)", "Re: Budget 2027 (Ann <ann@x.test>)"]);
    expect(developments[1]!.querySelectorAll(".briefing-item")).toHaveLength(2);

    // The second source of the budget item is message [1], "Re: Budget 2027": it opens that very message.
    (budget[1] as HTMLButtonElement).click();
    await until(() => w.mailbox.calls.open.length > 0);
    expect(w.mailbox.calls.open).toEqual([{ messageId: w.mailbox.numericId(uids[0]!) }]);
    unmount();
  });

  it("a source whose message moved is followed by the resolver; one that is gone opens nothing and says so", async () => {
    const { w, uids } = threeThreads();
    w.startBackground();
    const target = document.createElement("div");
    w.startPage().modules.views().find((v) => v.id === "briefing")!.mount(target);
    const generate = target.querySelector<HTMLButtonElement>("#briefing-generate")!;
    await until(() => !generate.hasAttribute("disabled"));
    generate.click();
    await until(() => target.querySelectorAll(".briefing-source").length > 0);
    const [first, second] = [...target.querySelectorAll<HTMLButtonElement>(".briefing-development")[2]!.querySelectorAll<HTMLButtonElement>(".briefing-source")];
    // [2] "Team offsite" moves to the archive; [6] "Re: Team offsite" is deleted.
    w.mailbox.moveUid(uids[1]!, "acct", "/Archive");
    w.mailbox.delete(uids[5]!);
    first!.click();
    await until(() => w.mailbox.calls.open.length > 0);
    expect(w.mailbox.calls.open).toEqual([{ messageId: w.mailbox.numericId(uids[1]!) }]);
    second!.click();
    await until(() => second!.textContent!.includes("could not be opened"));
    expect(w.mailbox.calls.open).toHaveLength(1);
  });
});

describe("an abandoned briefing stops in the background too", () => {
  it("Cancel during the map step cancels the background request: the model calls in flight are aborted and no further one starts", async () => {
    const held = gate();
    const w = briefingWorld({ hold: held.hold });
    for (let i = 1; i <= FULL_BODY_LIMIT + 1; i++) w.add({ subject: `m ${i}`, date: NOW - i * 60_000 });
    const c = w.startBackground();
    const target = document.createElement("div");
    const unmount = w.startPage().modules.views().find((v) => v.id === "briefing")!.mount(target) as unknown as () => void;
    const generate = target.querySelector<HTMLButtonElement>("#briefing-generate")!;
    await until(() => !generate.hasAttribute("disabled"));
    generate.click();
    await until(() => held.signals.length === SUMMARIZE_CHUNK);
    const calls = w.fetchDouble.count(GEN_ORIGIN);
    target.querySelector<HTMLButtonElement>("#briefing-cancel")!.click();
    await until(() => held.signals.every((s) => s?.aborted === true));
    held.open();
    for (let i = 0; i < 50; i++) await tick();
    expect(w.fetchDouble.count(GEN_ORIGIN)).toBe(calls);
    // Nothing of the cancelled chunk was stored.
    expect(await c.records.listKeys("briefing-summaries")).toEqual([]);
    unmount();
  });
});

/** A background double: each request waits until the test answers it; `signal` is the one the view passed. */
function heldBackground() {
  const pending: Array<{ type: string; payload: Record<string, unknown>; signal: AbortSignal | undefined; answer: (value: unknown) => void }> = [];
  const request = vi.fn((type: string, payload: Record<string, unknown> = {}, options: { signal?: AbortSignal } = {}) => new Promise((answer) => pending.push({ type, payload, signal: options.signal, answer })));
  return { background: { request } as never, pending, request };
}
const DESTINATION = { signature: { provider: "openai-compatible", model: "gen-1", endpoint: "https://gen.example.test/v1" }, text: "gen-1 at https://gen.example.test/v1", permitted: true };
const PLAN = { id: "p-1", scope: { kind: "unread" }, since: null, asOf: NOW, total: 1, omitted: 0, mode: "bodies", messages: [{ ref: { accountId: "a", folderPath: "/Inbox", fingerprint: "f", lastNumericId: 1 }, subject: "s", from: "f", date: "d", unread: true }] };
const BRIEFING = { developments: [{ title: "T", items: [{ text: "x", sources: [0] }] }], messages: [{ ...PLAN.messages[0], unread: undefined }], counts: { total: 1, processed: 1, omitted: 0, failed: 0 }, fullCoverage: true, mode: "bodies" };

async function mounted() {
  const held = heldBackground();
  const target = document.createElement("div");
  const requestReadAccess = vi.fn(async () => ({ granted: true, message: "" }));
  const unmount = renderBriefingView(target, { background: held.background, requestReadAccess }, { mail: { open: vi.fn() } } as unknown as GuardedActions);
  await until(() => held.pending.length === 1);
  held.pending.shift()!.answer({ ok: true, destination: DESTINATION, watermark: null });
  await until(() => !target.querySelector("#briefing-generate")!.hasAttribute("disabled"));
  return { ...held, target, unmount, requestReadAccess };
}

describe("the briefing view's steps", () => {
  it("asks for the read permissions first in the click, sends the shown destination with each step, and drives the map step in chunks of SUMMARIZE_CHUNK", async () => {
    const { target, pending, requestReadAccess } = await mounted();
    target.querySelector<HTMLButtonElement>("#briefing-generate")!.click();
    expect(requestReadAccess).toHaveBeenCalledTimes(1);
    await until(() => pending.length === 1);
    expect(pending[0]!.type).toBe("plan");
    const refs = Array.from({ length: 2 * SUMMARIZE_CHUNK + 1 }, (_, i) => ({ ...PLAN.messages[0]!.ref, lastNumericId: i }));
    pending.shift()!.answer({ ok: true, plan: { ...PLAN, total: 12, omitted: 3, mode: "summaries", messages: refs.map((ref) => ({ ...PLAN.messages[0], ref })) } });
    for (const size of [SUMMARIZE_CHUNK, SUMMARIZE_CHUNK, 1]) {
      await until(() => pending.length === 1);
      const step = pending.shift()!;
      expect(step.type).toBe("summarize");
      expect((step.payload.refs as unknown[]).length).toBe(size);
      expect(step.payload).toMatchObject({ planId: "p-1", destination: DESTINATION.signature });
      step.answer({ ok: false, error: "timeout" });
    }
    await until(() => pending.length === 1);
    expect(pending[0]!.type).toBe("synthesize");
    // Only the plan's id: its total, time and messages stay in the background.
    expect(pending[0]!.payload).toEqual({ planId: "p-1", destination: DESTINATION.signature });
  });

  it("a Generate that finds no permitted destination says what is missing, not that the scope is wrong", async () => {
    const held = heldBackground();
    const target = document.createElement("div");
    renderBriefingView(target, { background: held.background, requestReadAccess: async () => ({ granted: true, message: "" }) }, { mail: { open: vi.fn() } } as unknown as GuardedActions);
    await until(() => held.pending.length === 1);
    held.pending.shift()!.answer({ ok: true, destination: { ...DESTINATION, permitted: false }, watermark: null });
    const generate = target.querySelector<HTMLButtonElement>("#briefing-generate")!;
    await until(() => text(target, "#briefing-destination").includes("gen-1"));
    expect(generate.hasAttribute("disabled")).toBe(true);
    generate.removeAttribute("disabled"); // a click that a stale enabled state let through
    generate.click();
    await until(() => text(target, "#briefing-status") !== "");
    expect(text(target, "#briefing-status")).toContain("permission denied");
    expect(held.request.mock.calls.map(([type]) => type)).toEqual(["status"]);
  });

  it("a refusal of the destination stops the briefing with its reason, and nothing more is asked", async () => {
    const { target, pending, request } = await mounted();
    target.querySelector<HTMLButtonElement>("#briefing-generate")!.click();
    await until(() => pending.length === 1);
    pending.shift()!.answer({ ok: true, plan: { ...PLAN, total: 12, mode: "summaries", messages: Array.from({ length: 8 }, () => PLAN.messages[0]) } });
    await until(() => pending.length === 1);
    pending.shift()!.answer({ ok: false, error: "changed" });
    await until(() => pending.length === 1);
    pending.shift()!.answer({ ok: true, destination: DESTINATION, watermark: null });
    await until(() => text(target, "#briefing-status").includes("settings changed"));
    for (let i = 0; i < 20; i++) await tick();
    // Only the status is read again (to show the destination as it is now); nothing more is sent.
    expect(request.mock.calls.map(([type]) => type)).toEqual(["status", "plan", "summarize", "status"]);
  });

  it("an answer of an abandoned run (Cancel, a newer Generate, unmount) is never drawn, and its request is aborted", async () => {
    const { target, pending, unmount, request } = await mounted();
    target.querySelector<HTMLButtonElement>("#briefing-generate")!.click();
    await until(() => pending.length === 1);
    expect(pending[0]!.signal?.aborted).toBe(false);
    pending.shift()!.answer({ ok: true, plan: PLAN });
    await until(() => pending.length === 1);
    target.querySelector<HTMLButtonElement>("#briefing-cancel")!.click();
    expect(text(target, "#briefing-status")).toBe("Briefing cancelled.");
    expect(pending[0]!.signal?.aborted).toBe(true);
    pending.shift()!.answer({ ok: true, briefing: BRIEFING });
    for (let i = 0; i < 20; i++) await tick();
    expect(target.querySelectorAll(".briefing-development")).toHaveLength(0);
    // A newer Generate abandons the run before it: its pending request is aborted, and its late answer is not drawn.
    target.querySelector<HTMLButtonElement>("#briefing-generate")!.click();
    await until(() => pending.length === 1);
    const older = pending.shift()!;
    target.querySelector<HTMLButtonElement>("#briefing-generate")!.click();
    await until(() => pending.length === 1);
    expect(older.signal?.aborted).toBe(true);
    expect(pending[0]!.signal?.aborted).toBe(false);
    older.answer({ ok: true, plan: PLAN });
    pending.shift()!.answer({ ok: false, error: "invalid_request" });
    for (let i = 0; i < 20; i++) await tick();
    expect(target.querySelectorAll(".briefing-development")).toHaveLength(0);
    // Unmounted mid-run: the late answer draws nothing either.
    target.querySelector<HTMLButtonElement>("#briefing-generate")!.click();
    await until(() => pending.length === 1);
    pending.shift()!.answer({ ok: true, plan: PLAN });
    await until(() => pending.length === 1);
    unmount();
    expect(pending[0]!.signal?.aborted).toBe(true);
    pending.shift()!.answer({ ok: true, briefing: BRIEFING });
    for (let i = 0; i < 20; i++) await tick();
    expect(target.querySelectorAll(".briefing-development")).toHaveLength(0);
    // Neither discarded result is accepted, so neither moves "since last briefing" on.
    expect(request.mock.calls.map(([type]) => type)).not.toContain("accept");
  });

  it("a drawn briefing is accepted by its plan id, and only then is the status read again", async () => {
    const { target, pending } = await mounted();
    target.querySelector<HTMLButtonElement>("#briefing-generate")!.click();
    await until(() => pending.length === 1);
    pending.shift()!.answer({ ok: true, plan: PLAN });
    await until(() => pending.length === 1);
    pending.shift()!.answer({ ok: true, briefing: BRIEFING });
    await until(() => pending.length === 1);
    expect(target.querySelectorAll(".briefing-development")).toHaveLength(1);
    expect(pending[0]!.type).toBe("accept");
    expect(pending[0]!.payload).toEqual({ planId: "p-1" });
    pending.shift()!.answer({ ok: true });
    await until(() => pending.length === 1);
    expect(pending[0]!.type).toBe("status");
  });
});

describe("a briefing whose input was cut to fit the model", () => {
  it("is drawn with the partial-coverage line, and is not accepted: the status is read again at once", async () => {
    const { target, pending, request } = await mounted();
    target.querySelector<HTMLButtonElement>("#briefing-generate")!.click();
    await until(() => pending.length === 1);
    pending.shift()!.answer({ ok: true, plan: PLAN });
    await until(() => pending.length === 1);
    pending.shift()!.answer({ ok: true, briefing: { ...BRIEFING, counts: { total: 9, processed: 6, omitted: 2, failed: 1 }, fullCoverage: false, truncated: true } });
    await until(() => pending.length === 1);
    expect(pending[0]!.type).toBe("status");
    // AC-BRF-2: the counts stay, the warning follows them.
    expect(text(target, "#briefing-coverage")).toMatch(/^Covers 6 of 9 messages in scope: 2 omitted .*, 1 failed\. .*cut to fit the model/);
    expect(text(target, "#briefing-coverage")).not.toContain("are covered.");
    expect(target.querySelectorAll(".briefing-development")).toHaveLength(1);
    expect(request.mock.calls.map(([type]) => type)).not.toContain("accept");
  });
});

describe("a changed destination", () => {
  it("reads the status again, so the view shows where mail would go now before it invites another Generate", async () => {
    const { target, pending } = await mounted();
    target.querySelector<HTMLButtonElement>("#briefing-generate")!.click();
    await until(() => pending.length === 1);
    pending.shift()!.answer({ ok: true, plan: PLAN });
    await until(() => pending.length === 1);
    pending.shift()!.answer({ ok: false, error: "changed" });
    await until(() => pending.length === 1);
    expect(pending[0]!.type).toBe("status");
    pending.shift()!.answer({ ok: true, destination: { ...DESTINATION, text: "gen-2 at https://other.example.test/v1" }, watermark: null });
    await until(() => text(target, "#briefing-destination").includes("gen-2"));
    expect(text(target, "#briefing-status")).toContain("settings changed");
  });
});

describe("coverageText (AC-BRF-2)", () => {
  it("claims full coverage only when nothing was omitted or failed", () => {
    expect(coverageText({ total: 60, processed: 23, omitted: 35, failed: 2 }, false)).toBe("Covers 23 of 60 messages in scope: 35 omitted (only the newest are processed), 2 failed. Not every message in scope is covered.");
    expect(coverageText({ total: 3, processed: 3, omitted: 0, failed: 0 }, true)).toBe("All 3 messages in scope are covered.");
    expect(coverageText({ total: 0, processed: 0, omitted: 0, failed: 0 }, true)).toBe("No messages in scope.");
    // Cut to fit the model: never full coverage, whatever the counts; the counts are kept and the warning follows them.
    expect(coverageText({ total: 4, processed: 4, omitted: 0, failed: 0 }, true, true)).toBe("Covers 4 of 4 messages in scope: 0 omitted (only the newest are processed), 0 failed. Part of the briefing's input was cut to fit the model, so some of these messages may be missing from it, in part or whole. Not every message in scope is covered.");
    expect(coverageText({ total: 60, processed: 23, omitted: 35, failed: 2 }, false, true)).toBe("Covers 23 of 60 messages in scope: 35 omitted (only the newest are processed), 2 failed. Part of the briefing's input was cut to fit the model, so some of these messages may be missing from it, in part or whole. Not every message in scope is covered.");
  });
});
