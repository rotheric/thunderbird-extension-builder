// @vitest-environment jsdom
// The briefing's analysis popup view and its inline-panel insight (AC-UI-2): the cached summary of the displayed message (the briefing's own
// summary cache), or a click that summarizes that one message on the interactive path, bound to the model the view showed and to the folder the
// message was displayed in. The inline panel reads the cache only.
import { afterEach, describe, expect, it } from "vitest";
import type { MailRef, UiHost } from "../../../src/domain";
import { refsOf } from "../../application/onboarding-rig";
import { GEN_ORIGIN, NOW, ask, briefingWorld, destination, gate, type BriefingModelOptions } from "./rig";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function until(check: () => boolean, rounds = 400): Promise<void> {
  for (let i = 0; i < rounds && !check(); i++) await tick();
  if (!check()) throw new Error(`the view did not get there: ${document.body.textContent}`);
}
afterEach(() => document.body.replaceChildren());

const displaying = (shown: () => MailRef[]): UiHost => ({
  ensureSpace: async () => {},
  setMenus: async () => {},
  clickedMessages: async () => [],
  clickOf: () => undefined,
  displayedIn: async () => shown(),
  registerDisplayScript: async () => {},
  openPage: async () => {},
});

async function popup(options: BriefingModelOptions & { subject?: string; text?: string } = {}) {
  const { subject, text, ...model } = options;
  const w = briefingWorld(model);
  const uid = w.add({ subject: subject ?? "Quarterly numbers", date: NOW - 60_000, ...(text === undefined ? {} : { text }) });
  const [ref] = await refsOf(w, [uid]);
  const c = w.startBackground({ uiHost: displaying(() => [structuredClone(ref!)]) });
  const page = w.startPage();
  const mount = () => {
    const target = document.body.appendChild(document.createElement("div"));
    const view = page.modules.messageViews().find((v) => v.title === "Summary")!;
    return { target, unmount: view.mount(target, { ref: structuredClone(ref!) }) };
  };
  return { w, c, uid, ref: ref!, mount, fetches: () => w.fetchDouble.count(GEN_ORIGIN) };
}

const statusOf = (target: Element) => target.querySelector('[role="status"]')?.textContent ?? "";
const summaryOf = (target: Element) => target.querySelector(".message-summary")?.textContent ?? "";
const summarizeButton = (target: Element) => [...target.querySelectorAll("button")].find((b) => b.textContent === "Summarize this message" && !b.hidden && !b.disabled);

describe("AC-UI-2: the briefing's view of the displayed message", () => {
  it("offers to summarize, summarizes on click, and the next mount shows the cached summary without a model call", async () => {
    const { w, mount, fetches } = await popup();
    const first = mount();
    await until(() => summarizeButton(first.target) !== undefined);
    expect(statusOf(first.target)).toContain("Not summarized yet");
    expect(first.target.textContent).toContain("gen.example.test");
    expect(fetches()).toBe(0);

    summarizeButton(first.target)!.click();
    await until(() => summaryOf(first.target) !== "");
    expect(summaryOf(first.target)).toBe("summary of Quarterly numbers");
    expect(w.model.summaries).toHaveLength(1);
    expect(summarizeButton(first.target)).toBeUndefined();
    first.unmount();

    const second = mount();
    await until(() => summaryOf(second.target) !== "");
    expect(summaryOf(second.target)).toBe("summary of Quarterly numbers");
    expect(summarizeButton(second.target)).toBeUndefined();
    expect(fetches()).toBe(1);
  });

  it("shares the briefing's summary cache: a summary the briefing made is shown, and one made here is reused by the briefing", async () => {
    const { w, c, ref, mount, fetches } = await popup();
    const first = mount();
    await until(() => summarizeButton(first.target) !== undefined);
    summarizeButton(first.target)!.click();
    await until(() => summaryOf(first.target) !== "");
    // The popup's summary is the briefing's map-step entry for the same message and model: no second call.
    const plan = await ask(c, "plan", { scope: { kind: "unread" } });
    const step = await ask(c, "summarize", { planId: plan.plan.id, refs: [ref], destination: destination(w) });
    expect(step).toEqual({ ok: true, outcomes: ["cached"] });
    expect(fetches()).toBe(1);
  });

  it("refuses (changed) when another model is configured than the one the view showed: nothing is sent", async () => {
    const { w, mount, fetches } = await popup();
    const { target } = mount();
    await until(() => summarizeButton(target) !== undefined);
    w.configure({ ...w.defaultGenerative, model: "gen-2" });
    summarizeButton(target)!.click();
    await until(() => statusOf(target).includes("model settings changed"));
    expect(statusOf(target)).toMatch(/so nothing was sent/);
    expect(fetches()).toBe(0);
    // The view now shows the new destination.
    expect(target.textContent).toContain('"gen-2"');
  });

  // AC-HARD-1: compared again at the send. The change lands after the request's start check, while it reads the message.
  it("a model saved after message-summarize started and before its send is refused as changed, and nothing is sent", async () => {
    const { w, c, ref, fetches } = await popup();
    const getFull = w.mailbox.messages.getFull;
    w.mailbox.messages.getFull = async (id) => {
      w.configure({ ...w.defaultGenerative, model: "gen-2" });
      return getFull(id);
    };
    expect(await ask(c, "message-summarize", { ref, destination: destination(w) })).toEqual({ ok: false, error: "changed" });
    expect(fetches()).toBe(0);
  });

  // The first answer does not validate; another model is saved while it is answered, so the re-ask is refused at its send.
  it("a change after the message was sent once, before the re-ask, says that nothing more was sent", async () => {
    const holder: { configure?: () => void } = {};
    const { w, mount, fetches } = await popup({ text: "GARBAGE", hold: async () => holder.configure?.() });
    holder.configure = () => w.configure({ ...w.defaultGenerative, model: "gen-2" });
    const { target } = mount();
    await until(() => summarizeButton(target) !== undefined);
    summarizeButton(target)!.click();
    await until(() => statusOf(target).includes("model settings changed"));
    expect(statusOf(target)).toMatch(/after the message may already have been sent; nothing more was sent/);
    expect(fetches()).toBe(1);
    expect(target.textContent).toContain('"gen-2"');
  });

  it("refuses (moved) when the message is no longer in the folder it was displayed in: the model is never called", async () => {
    const { w, uid, mount, fetches } = await popup();
    const { target } = mount();
    await until(() => summarizeButton(target) !== undefined);
    w.mailbox.moveUid(uid, "acct", "/Archive");
    summarizeButton(target)!.click();
    await until(() => statusOf(target).includes("moved"));
    expect(fetches()).toBe(0);
  });

  it("renders a summary as text: a summary carrying markup creates no element", async () => {
    const { mount } = await popup({ subject: '<img src=x onerror="alert(1)">' });
    const { target } = mount();
    await until(() => summarizeButton(target) !== undefined);
    summarizeButton(target)!.click();
    await until(() => summaryOf(target) !== "");
    expect(summaryOf(target)).toBe('summary of <img src=x onerror="alert(1)">');
    expect(target.querySelector("img")).toBeNull();
  });

  it("refuses a malformed ref or destination without reading or sending anything", async () => {
    const { w, c, ref, fetches } = await popup();
    for (const payload of [{ ref: { ...ref, folderPath: "Inbox" }, destination: destination(w) }, { ref, destination: { provider: "nope" } }, { destination: destination(w) }]) {
      expect(await ask(c, "message-summarize", payload)).toEqual({ ok: false, error: "invalid_request" });
    }
    expect(await ask(c, "message-cached", { ref: "x" })).toEqual({ ok: false, error: "invalid_request" });
    expect(fetches()).toBe(0);
  });
});

describe("the popup view abandoned mid-summary", () => {
  it("unmount aborts its request: the model call in flight is cancelled and nothing is stored", async () => {
    const held = gate();
    const { c, mount, fetches } = await popup({ hold: held.hold });
    const { target, unmount } = mount();
    await until(() => summarizeButton(target) !== undefined);
    summarizeButton(target)!.click();
    await until(() => held.signals.length === 1);
    (unmount as unknown as () => void)();
    await until(() => held.signals[0]?.aborted === true);
    held.open();
    for (let i = 0; i < 50; i++) await tick();
    expect(fetches()).toBe(1);
    expect(await c.records.listKeys("briefing-summaries")).toEqual([]);
  });
});

describe("a summary made from part of a long message (its body cut to 6,000 characters)", () => {
  const LONG = `${"x".repeat(6_500)} THE-END`;

  it("is marked as such in the popup, made or cached, and in the inline panel", async () => {
    const { c, mount } = await popup({ text: LONG });
    const first = mount();
    await until(() => summarizeButton(first.target) !== undefined);
    summarizeButton(first.target)!.click();
    await until(() => summaryOf(first.target) !== "");
    expect(statusOf(first.target)).toContain("made from part of the message");
    (first.unmount as unknown as () => void)();
    const second = mount();
    await until(() => summaryOf(second.target) !== "");
    expect(statusOf(second.target)).toContain("made from part of the message");
    expect(await c.ui.handleInlineMessage(1)).toEqual({ ok: true, insights: [{ title: "Summary (made from part of the message)", text: "summary of Quarterly numbers" }] });
    // Stored with its flag, as the briefing's map step stores a cut summary.
    const [key] = await c.records.listKeys("briefing-summaries");
    expect(await c.records.get("briefing-summaries", key!)).toMatchObject({ truncated: true });
  });
});

describe("AC-UI-2: the briefing's inline-panel insight is read from the cache only", () => {
  it("answers nothing for an unsummarized message (no model call), and the cached summary once the popup made it", async () => {
    const { c, mount, fetches } = await popup();
    expect(await c.ui.handleInlineMessage(1)).toEqual({ ok: true, insights: [] });
    expect(fetches()).toBe(0);
    const { target } = mount();
    await until(() => summarizeButton(target) !== undefined);
    summarizeButton(target)!.click();
    await until(() => summaryOf(target) !== "");
    expect(await c.ui.handleInlineMessage(1)).toEqual({ ok: true, insights: [{ title: "Summary", text: "summary of Quarterly numbers" }] });
    expect(fetches()).toBe(1);
  });

  it("a summary made for another model is not shown", async () => {
    const { w, c, mount } = await popup();
    const { target } = mount();
    await until(() => summarizeButton(target) !== undefined);
    summarizeButton(target)!.click();
    await until(() => summaryOf(target) !== "");
    w.configure({ ...w.defaultGenerative, model: "gen-2" });
    expect(await c.ui.handleInlineMessage(1)).toEqual({ ok: true, insights: [] });
  });
});
