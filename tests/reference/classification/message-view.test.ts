// @vitest-environment jsdom
// The classifier's analysis popup view and its inline-panel insight (AC-UI-2): the cached verdict of the displayed message, or a click that
// classifies that one message on the interactive path (never the workflow grant, never a tag), bound to the model the view showed and to the
// folder the message was displayed in. The inline panel reads the cache only.
import { afterEach, describe, expect, it } from "vitest";
import { modelSignature } from "../../../src/application";
import type { MailRef, UiHost } from "../../../src/domain";
import { CACHE_COLLECTION } from "../../../src/reference/classification";
import { CACHE_MAX_AGE_MS } from "../../../src/reference/classification/classifier";
import { refsOf } from "../../application/onboarding-rig";
import { ARCHIVE, GEN_ORIGIN, classifierWorld, enable, textReply, type ClassifierWorld } from "./rig";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function until(check: () => boolean, rounds = 400): Promise<void> {
  for (let i = 0; i < rounds && !check(); i++) await tick();
  if (!check()) throw new Error(`the view did not get there: ${document.body.textContent}`);
}

afterEach(() => document.body.replaceChildren());

/** A UI host whose tabs all display `shown()`: what the inline panel's question is answered for. */
const displaying = (shown: () => MailRef[]): UiHost => ({
  ensureSpace: async () => {},
  setMenus: async () => {},
  clickedMessages: async () => [],
  clickOf: () => undefined,
  displayedIn: async () => shown(),
  registerDisplayScript: async () => {},
  openPage: async () => {},
});

async function popup(options: { configureRules?: boolean; subject?: string; text?: string; responder?: NonNullable<Parameters<typeof classifierWorld>[0]>["responder"] } = {}) {
  const w: ClassifierWorld = classifierWorld({ inbox: 0, archive: 0, ...(options.responder ? { responder: options.responder } : {}) });
  w.mailPermissions.grantRead();
  const uid = w.mailbox.add("acct", "/Inbox", { headerMessageId: "pop@x.test", date: Date.UTC(2026, 10, 1), author: "A <a@x.test>", subject: options.subject ?? "Please reply", size: 120, text: options.text ?? "URGENT: answer by noon" });
  const [ref] = await refsOf(w, [uid]);
  const c = w.startBackground({ uiHost: displaying(() => [structuredClone(ref!)]) });
  if (options.configureRules !== false) await enable(w, c, [ARCHIVE]);
  const page = w.startPage();
  const mount = () => {
    const target = document.body.appendChild(document.createElement("div"));
    const view = page.modules.messageViews().find((v) => v.title === "Classification")!;
    const unmount = view.mount(target, { ref: structuredClone(ref!) });
    return { target, unmount };
  };
  return { w, c, uid, ref: ref!, mount, fetches: () => w.fetchDouble.count(GEN_ORIGIN) };
}

const statusOf = (target: Element) => target.querySelector('[role="status"]')?.textContent ?? "";
/** The offer, once it is shown and can be clicked. */
const classifyButton = (target: Element) => [...target.querySelectorAll("button")].find((b) => b.textContent === "Classify this message" && !b.hidden && !b.disabled);

describe("AC-UI-2: the classifier's view of the displayed message", () => {
  it("points to Automation when the displayed account has no rules", async () => {
    const { mount, fetches } = await popup({ configureRules: false });
    const { target } = mount();
    await until(() => statusOf(target).includes("Automation"));
    expect(classifyButton(target)).toBeUndefined();
    expect(fetches()).toBe(0);
  });

  it("offers to classify an unclassified message, classifies it on click without tagging, and the next mount shows the cached verdict", async () => {
    const { w, uid, mount, fetches } = await popup();
    const first = mount();
    await until(() => classifyButton(first.target) !== undefined);
    expect(first.target.textContent).toContain("Not classified yet");
    expect(first.target.textContent).toContain("gen.example.test");
    expect(fetches()).toBe(0);

    classifyButton(first.target)!.click();
    await until(() => statusOf(first.target).includes("Matching tags: tbas_attention"));
    expect(fetches()).toBe(1);
    expect(classifyButton(first.target)).toBeUndefined();
    // A verdict computed in the popup is a dry verdict: the message is not tagged.
    expect(w.mailbox.tagsOf(uid)).not.toContain("tbas_attention");
    expect(w.mailbox.calls.update).toEqual([]);
    first.unmount();

    const second = mount();
    await until(() => statusOf(second.target).includes("Matching tags: tbas_attention"));
    expect(classifyButton(second.target)).toBeUndefined();
    expect(fetches()).toBe(1);
  });

  it("an expired verdict is not shown, nor in the inline panel, and classifying asks the model again", async () => {
    const { w, c, mount, fetches } = await popup();
    const first = mount();
    await until(() => classifyButton(first.target) !== undefined);
    classifyButton(first.target)!.click();
    await until(() => statusOf(first.target).includes("Matching tags: tbas_attention"));
    first.unmount();
    expect(await c.ui.handleInlineMessage(1)).toMatchObject({ insights: [{ text: "Matching tags: tbas_attention" }] });
    w.clock.time += CACHE_MAX_AGE_MS + 1;
    expect(await c.ui.handleInlineMessage(1)).toEqual({ ok: true, insights: [] });
    const second = mount();
    await until(() => classifyButton(second.target) !== undefined);
    expect(second.target.textContent).toContain("Not classified yet");
    classifyButton(second.target)!.click();
    await until(() => statusOf(second.target).includes("Matching tags: tbas_attention"));
    expect(fetches()).toBe(2);
  });

  it("unmounting cancels its request in flight: the model call is aborted and nothing is cached", async () => {
    const calls: Array<AbortSignal | undefined> = [];
    const { c, mount } = await popup({ responder: (_request, signal) => {
      calls.push(signal);
      return new Promise<Response>((_resolve, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
    } });
    const { target, unmount } = mount();
    await until(() => classifyButton(target) !== undefined);
    classifyButton(target)!.click();
    await until(() => calls.length === 1);
    unmount();
    await until(() => calls[0]?.aborted === true);
    expect(await c.records.listKeys(CACHE_COLLECTION)).toEqual([]);
  });

  it("a verdict is shown only for the model configured now: another model shows the message as not classified yet", async () => {
    const { w, mount } = await popup();
    const first = mount();
    await until(() => classifyButton(first.target) !== undefined);
    classifyButton(first.target)!.click();
    await until(() => statusOf(first.target).includes("Matching tags: tbas_attention"));
    w.configure({ ...w.defaultGenerative, model: "gen-2" });
    const second = mount();
    await until(() => classifyButton(second.target) !== undefined);
    expect(second.target.textContent).toContain("Not classified yet");
  });

  it("refuses (changed) when another model is configured than the one the view showed: nothing is sent", async () => {
    const { w, mount, fetches } = await popup();
    const { target } = mount();
    await until(() => classifyButton(target) !== undefined);
    w.configure({ ...w.defaultGenerative, model: "gen-2" });
    classifyButton(target)!.click();
    await until(() => statusOf(target).includes("model settings changed"));
    expect(statusOf(target)).toMatch(/so nothing was sent/);
    expect(fetches()).toBe(0);
  });

  // The first answer does not validate; another model is saved while it is answered, so the re-ask is refused at its send.
  it("a change after the message was sent once, before the re-ask, says that nothing more was sent", async () => {
    const holder: { w?: ClassifierWorld } = {};
    const { w, mount, fetches } = await popup({ responder: () => (holder.w!.configure({ ...holder.w!.defaultGenerative, model: "gen-2" }), textReply("not json")) });
    holder.w = w;
    const { target } = mount();
    await until(() => classifyButton(target) !== undefined);
    classifyButton(target)!.click();
    await until(() => statusOf(target).includes("message or model changed"));
    expect(statusOf(target)).toMatch(/No further rules ran/);
    expect(fetches()).toBe(1);
  });

  it("refuses (moved) when the message is no longer in the folder it was displayed in: the model is never called", async () => {
    const { w, uid, mount, fetches } = await popup();
    const { target } = mount();
    await until(() => classifyButton(target) !== undefined);
    w.mailbox.moveUid(uid, "acct", "/Archive");
    classifyButton(target)!.click();
    await until(() => statusOf(target).includes("moved"));
    expect(fetches()).toBe(0);
  });

  it("an answer that does not validate is no verdict: nothing is cached and the offer stays", async () => {
    const { mount, fetches } = await popup({ text: "GARBAGE" });
    const { target } = mount();
    await until(() => classifyButton(target) !== undefined);
    classifyButton(target)!.click();
    await until(() => statusOf(target).includes("could not be read"));
    expect(classifyButton(target)).toBeDefined();
    // Asked once more after the invalid answer (the executor's one retry), then nothing: the next mount asks no model.
    const spent = fetches();
    expect(spent).toBe(2);
    const again = mount();
    await until(() => classifyButton(again.target) !== undefined);
    expect(fetches()).toBe(spent);
  });

  it("renders model and mail text as text: a model answer carrying markup creates no element", async () => {
    const { mount } = await popup({ responder: () => textReply(JSON.stringify({ matches: false, reason: '<img src=x onerror="alert(1)">' })) });
    const { target } = mount();
    await until(() => classifyButton(target) !== undefined);
    classifyButton(target)!.click();
    await until(() => statusOf(target).includes("No rules matched."));
    expect(target.querySelector("img")).toBeNull();
  });
});

describe("AC-UI-2: the classifier's popup requests refuse what the page could not have shown", () => {
  it("a malformed ref or destination is refused without reading or sending anything", async () => {
    const { w, c, ref, fetches } = await popup();
    const ask = (type: string, payload: Record<string, unknown>) => c.handleModuleMessage({ ...payload, type: `tbas.module.classification.${type}`, id: `m-${type}` }, true);
    const signature = modelSignature(w.defaultGenerative);
    for (const payload of [{ ref: { ...ref, folderPath: "Inbox" }, destination: signature }, { ref, destination: { provider: "nope" } }, { destination: signature }]) {
      expect(await ask("message-classify", payload)).toEqual({ ok: false, error: "invalid_request" });
    }
    expect(await ask("message-cached", { ref: "x" })).toEqual({ ok: false, error: "invalid_request" });
    expect(fetches()).toBe(0);
  });
  // AC-HARD-1: compared again at the send. The change lands after the request's start check, while it reads the message.
  it("a model saved after message-classify started and before its send is refused as changed, and nothing is sent", async () => {
    const { w, c, ref, fetches } = await popup();
    const getFull = w.mailbox.messages.getFull;
    w.mailbox.messages.getFull = async (id) => {
      w.configure({ ...w.defaultGenerative, model: "gen-2" });
      return getFull(id);
    };
    const answer = await c.handleModuleMessage({ ref, destination: modelSignature(w.defaultGenerative), type: "tbas.module.classification.message-classify", id: "m-late" }, true);
    expect(answer).toEqual({ ok: false, error: "changed" });
    expect(fetches()).toBe(0);
  });
});

describe("AC-UI-2: the classifier's inline-panel insight is read from the cache only", () => {
  it("answers nothing for an unclassified message (no model call) and the cached verdict once the popup classified it", async () => {
    const { c, mount, fetches } = await popup();
    expect(await c.ui.handleInlineMessage(1)).toEqual({ ok: true, insights: [] });
    expect(fetches()).toBe(0);
    const { target } = mount();
    await until(() => classifyButton(target) !== undefined);
    classifyButton(target)!.click();
    await until(() => statusOf(target).includes("Matching tags: tbas_attention"));
    expect(await c.ui.handleInlineMessage(1)).toEqual({ ok: true, insights: [{ title: "Classification", text: "Matching tags: tbas_attention" }] });
    expect(fetches()).toBe(1);
  });
});
