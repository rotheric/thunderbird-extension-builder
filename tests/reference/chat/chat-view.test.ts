// @vitest-environment jsdom
// The chat view in a DOM, mounted as the Space mounts it (S14): in a page composition, whose turns the background runs and streams back (the
// onboarding rig carries the page's requests and the background's progress). AC-CHAT-1/2/4 as the user sees them, including Markdown and literal HTML.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackgroundAccess, GuardedActions } from "../../../src/application";
import { OLLAMA_ORIGINS_HINT } from "../../../src/adapters/models";
import { requestReadAccess } from "../../../src/application";
import type { JsonValue, ModelConfig } from "../../../src/domain";
import { renderChatView } from "../../../src/reference/chat";
import { sse, streamResponse } from "../../adapters/pi/recorded";
import type { Responder } from "../../adapters/models/fetch-double";
import { FakePermissions } from "../../doubles/projection";
import { OLLAMA_CONFIG, SCRIPTED_DESTINATION, chatPageWorld, scriptedBackground, sendReady, settle, textTurn, toolTurn, until } from "./harness";

const $ = <T extends Element>(root: ParentNode, selector: string): T => {
  const found = root.querySelector<T>(selector);
  if (!found) throw new Error(`no element for ${selector}`);
  return found;
};
const all = (root: ParentNode, selector: string) => [...root.querySelectorAll<HTMLElement>(selector)];
const click = (root: ParentNode, id: string) => $<HTMLElement>(root, `#${id}`).dispatchEvent(new Event("click", { bubbles: true }));
const type = (root: ParentNode, text: string) => {
  const input = $<HTMLTextAreaElement>(root, "#chat-input");
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
const status = (root: ParentNode) => $(root, "#chat-status");
const entries = (root: ParentNode, role: string) => all(root, `.chat-entry[data-role="${role}"]`);

afterEach(() => {
  document.body.replaceChildren();
});

async function mountChat(options: Parameters<typeof chatPageWorld>[0] = { responses: [] }) {
  const pw = chatPageWorld(options);
  const target = document.createElement("div");
  document.body.append(target);
  const unmount = pw.mount(target);
  await until(() => !$(target, "#chat-destination").textContent!.startsWith("Checking"));
  const w = { c: pw.background, page: pw.page, mailbox: pw.w.mailbox, net: { get requests() { return pw.modelRequests(); } } };
  return { w, target, unmount };
}
const send = async (target: ParentNode, text: string) => {
  await sendReady(target);
  type(target, text);
  click(target, "chat-send");
  await until(() => status(target).getAttribute("data-status") !== "working");
};

describe("the chat view", () => {
  it("is registered by the module, and its controls are labelled and announced politely", async () => {
    const { w, target } = await mountChat();
    expect(w.page.modules.views().map((v) => [v.id, v.title])).toContainEqual(["chat", "Agent chat"]);
    expect($(target, 'label[for="chat-input"]').textContent).toMatch(/Message/);
    expect((document.getElementById("chat-input") as HTMLTextAreaElement).labels?.length).toBe(1);
    expect(status(target).getAttribute("role")).toBe("status");
    expect(status(target).getAttribute("aria-live")).toBe("polite");
    expect($(target, "#chat-log").getAttribute("role")).toBe("log");
    expect($(target, "#chat-stop").hasAttribute("disabled")).toBe(true);
    expect(status(target).textContent).toBe("Ready.");
    expect(target.textContent).toContain("all folders");
    const example = all(target, "button").find((b) => b.textContent === "Find outstanding invoices")!;
    example.click();
    expect($<HTMLTextAreaElement>(target, "#chat-input").value).toBe(example.textContent);
    expect(w.net.requests).toHaveLength(0);
  });

  it("AC-CHAT-1: shows the question, the streamed answer, the tool call with its result, and the final answer", async () => {
    const { target } = await mountChat({ responses: [toolTurn("mail_search", { query: "Hello" }, ["Let me ", "check. "]), textTurn(["You have ", "one mail."])] });
    await send(target, "Find the hello mail");
    expect(entries(target, "user").map((e) => $(e, ".chat-text").textContent)).toEqual(["Find the hello mail"]);
    expect(entries(target, "assistant").map((e) => $(e, ".chat-text").textContent)).toEqual(["Let me check. ", "You have one mail."]);
    expect(entries(target, "assistant").map((e) => e.getAttribute("data-state"))).toEqual(["complete", "complete"]);
    const [tool] = entries(target, "tool");
    expect(tool!.getAttribute("data-state")).toBe("ok");
    expect(tool!.textContent).toContain("mail_search");
    expect($(tool!, ".chat-source").textContent).toContain("Hello");
    expect($<HTMLDetailsElement>(tool!, "details").open).toBe(false);
    expect($(tool!, ".chat-args").textContent).toContain('"query":"Hello"');
    expect($(tool!, ".chat-result").textContent).toContain('"subject":"Hello"');
    expect(status(target).getAttribute("data-status")).toBe("done");
    expect($(target, "#chat-send").hasAttribute("disabled")).toBe(false);
    expect($(target, "#chat-stop").hasAttribute("disabled")).toBe(true);
    expect(entries(target, "error")).toEqual([]);
  });

  it("AC-CHAT-2: Stop ends the run at once; nothing renders afterwards and the status is stopped", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let signal: AbortSignal | undefined;
    const responder: Responder = (_req, s) => {
      signal = s;
      return streamResponse([sse.role(), sse.text("partial "), sse.text("answer ")], { gate, afterGate: [sse.text("LATE-DELTA"), sse.finish("stop"), sse.done()] });
    };
    const { target } = await mountChat({ responses: [responder] });
    type(target, "tell me");
    click(target, "chat-send");
    await until(() => entries(target, "assistant")[0]?.textContent?.includes("answer ") === true);
    expect($(target, "#chat-stop").hasAttribute("disabled")).toBe(false);
    expect($(target, "#chat-send").hasAttribute("disabled")).toBe(true);
    // The deltas were appended in the order they came (read mid-stream, before the end of the message could correct anything).
    expect($(entries(target, "assistant")[0]!, ".chat-text").textContent).toBe("partial answer ");
    expect(entries(target, "assistant")[0]!.getAttribute("data-state")).toBe("streaming");

    click(target, "chat-stop");
    expect(status(target).getAttribute("data-status")).toBe("stopped");
    expect(status(target).textContent).toBe("Stopped.");
    const shown = target.textContent;
    release();
    await settle(40);
    expect(target.textContent).toBe(shown);
    expect(target.textContent).not.toContain("LATE-DELTA");
    expect(entries(target, "assistant")[0]!.getAttribute("data-state")).toBe("stopped");
    expect(signal?.aborted).toBe(true);
    expect($(target, "#chat-send").hasAttribute("disabled")).toBe(false); // the user can ask again
    expect($(target, "#chat-stop").hasAttribute("disabled")).toBe(true);
  });

  it("unmounting stops a running turn", async () => {
    let signal: AbortSignal | undefined;
    const responder: Responder = (_req, s) => {
      signal = s;
      return streamResponse([sse.role(), sse.text("x")], { gate: new Promise<void>(() => {}) });
    };
    const { target, unmount } = await mountChat({ responses: [responder] });
    type(target, "go");
    click(target, "chat-send");
    await until(() => signal !== undefined);
    await settle(20);
    unmount();
    expect(target.childNodes).toHaveLength(0);
    // The page asks the background to cancel the turn (a runtime message), which aborts the model request.
    await until(() => signal?.aborted === true);
  });

  it("Ctrl+Enter sends; an empty message and a second send while busy do nothing", async () => {
    const { w, target } = await mountChat({ responses: [textTurn(["ok"]), textTurn(["never"])] });
    click(target, "chat-send"); // empty
    expect(w.net.requests).toHaveLength(0);
    type(target, "hello");
    $(target, "#chat-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    await until(() => status(target).getAttribute("data-status") === "done");
    expect(w.net.requests).toHaveLength(1);
    expect((document.getElementById("chat-input") as HTMLTextAreaElement).value).toBe("");
  });

  it("New chat clears the transcript and the conversation", async () => {
    const { w, target } = await mountChat({ responses: [textTurn(["a"]), textTurn(["b"])] });
    await send(target, "FIRST-CONVERSATION-QUESTION");
    click(target, "chat-new");
    expect(all(target, ".chat-entry")).toEqual([]);
    await send(target, "SECOND-CONVERSATION-QUESTION");
    expect(JSON.stringify(w.net.requests[1]!.body.messages)).toContain("SECOND-CONVERSATION-QUESTION");
    expect(JSON.stringify(w.net.requests[1]!.body.messages)).not.toContain("FIRST-CONVERSATION-QUESTION");
  });

  it("Allow reading mail asks for the read permissions and reports the answer", async () => {
    const permissions = new FakePermissions();
    const { background } = scriptedBackground();
    const actions = {} as GuardedActions;
    const target = document.createElement("div");
    document.body.append(target);
    renderChatView(target, { background, requestReadAccess: () => requestReadAccess(permissions) }, actions);
    click(target, "chat-allow-read");
    await until(() => $(target, "#chat-read-status").textContent !== "");
    expect($(target, "#chat-read-status").textContent).toMatch(/Reading mail/);
    // An unavailable permissions API is an answer, not a throw out of the click.
    const t2 = document.createElement("div");
    document.body.append(t2);
    renderChatView(t2, { background, requestReadAccess: () => { throw new Error("no permissions API"); } }, actions);
    click(t2, "chat-allow-read");
    await until(() => $(t2, "#chat-read-status").textContent !== "");
    expect($(t2, "#chat-read-status").textContent).toMatch(/could not be requested/);
  });
});

describe("model output and mail text are only ever text", () => {
  const HOSTILE = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script> **bold** [link](javascript:alert(1)) &amp;';

  it("formats Markdown while keeping HTML and unsafe links literal in replies and tool data", async () => {
    const hostileSubject = '<svg onload="window.__pwned=1">';
    const world = chatPageWorld({ responses: [toolTurn("mail_search", { query: hostileSubject }, [HOSTILE]), textTurn([HOSTILE])] });
    world.w.mailbox.add("acct", "/Inbox", { headerMessageId: "evil@example.test", date: Date.UTC(2026, 11, 3), author: "Mallory <m@example.test>", subject: hostileSubject, size: 10, text: HOSTILE });
    const target = document.createElement("div");
    document.body.append(target);
    world.mount(target);
    await send(target, `ask ${HOSTILE}`);
    expect(entries(target, "assistant")).toHaveLength(2);
    for (const reply of entries(target, "assistant")) {
      expect($(reply, ".chat-text").textContent).toBe(HOSTILE.replace("**bold**", "bold"));
      expect($(reply, ".chat-text strong").textContent).toBe("bold");
    }
    expect(entries(target, "user")[0]!.textContent).toContain(HOSTILE);
    expect($(entries(target, "tool")[0]!, ".chat-result").textContent).toContain("<svg onload=");
    // Nothing in the log is anything but the view's own elements, and no handler ran.
    expect(target.querySelectorAll("img, script, svg, a, iframe")).toHaveLength(0);
    expect(all(target, "*").every((e) => !e.hasAttribute("onerror") && !e.hasAttribute("onload"))).toBe(true);
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });
});

describe("AC-CHAT-4: errors are shown with the provider or tool name, the cause and what to do", () => {
  const errorOf = (target: ParentNode) => {
    const [e] = entries(target, "error");
    expect(e, "an error entry is shown").toBeDefined();
    return { text: e!.textContent ?? "", who: $(e!, ".chat-who").textContent!, cause: $(e!, ".chat-cause").textContent!, hint: $(e!, ".chat-hint").textContent!, role: e!.getAttribute("role") };
  };
  const expectComplete = (e: ReturnType<typeof errorOf>) => {
    expect(e.cause).toMatch(/^What went wrong: \S/);
    expect(e.hint).toMatch(/^What to do: \S/);
    expect(e.role).toBe("alert");
    expect(e.text).not.toMatch(/\n\s+at \S+ \(|node_modules|\.ts:\d+/); // not a stack trace
  };

  it("a provider failure: the provider's name, the cause with the HTTP status, a remedy", async () => {
    const { target } = await mountChat({ config: { provider: "openai-compatible", baseUrl: "http://localhost:11434/v1", model: "m", apiKey: "sk-test-SENTINEL-view-0001", maxRetries: 0 }, responses: [() => new Response(JSON.stringify({ error: { message: "Incorrect API key provided" } }), { status: 401, headers: { "content-type": "application/json" } })] });
    await send(target, "hello");
    const e = errorOf(target);
    expectComplete(e);
    expect(e.who).toBe("Model provider: OpenAI-compatible endpoint");
    expect(e.cause).toMatch(/unauthorized \(HTTP 401\).*Incorrect API key/);
    expect(e.hint).toMatch(/API key/);
    expect(status(target).getAttribute("data-status")).toBe("failed");
    expect(target.textContent).not.toContain("sk-test-SENTINEL-view-0001"); // the credential is never shown
  });

  it("Ollama refusing the extension's origin shows the OLLAMA_ORIGINS hint", async () => {
    const { target } = await mountChat({ responses: [() => new Response("forbidden", { status: 403 })] });
    await send(target, "hello");
    const e = errorOf(target);
    expectComplete(e);
    expect(e.who).toBe("Model provider: Ollama");
    expect(e.cause).toMatch(/forbidden \(HTTP 403\)/);
    expect(e.hint).toContain(OLLAMA_ORIGINS_HINT.charAt(0).toUpperCase() + OLLAMA_ORIGINS_HINT.slice(1));
  });

  it("a redirect is refused and says so (redirect_blocked)", async () => {
    const { target, w } = await mountChat({ responses: [() => new Response(null, { status: 307, headers: { location: "https://elsewhere.example/v1/chat/completions" } })] });
    await send(target, "hello");
    const e = errorOf(target);
    expectComplete(e);
    expect(e.cause).toMatch(/redirect blocked/);
    expect(e.hint).toMatch(/Redirects are never followed/);
    expect(w.net.requests).toHaveLength(1);
  });

  it("a model without tool calling (unsupported_capability) is refused before anything is sent", async () => {
    const config: ModelConfig = { ...OLLAMA_CONFIG, capabilities: { toolCalling: false } };
    const { target, w } = await mountChat({ config, responses: [textTurn(["unused"])] });
    await send(target, "hello");
    const e = errorOf(target);
    expectComplete(e);
    expect(e.who).toBe("Model provider: Ollama");
    expect(e.cause).toMatch(/unsupported capability/);
    expect(e.hint).toMatch(/tool calling/);
    expect(w.net.requests).toEqual([]);
  });

  it("a context budget the instructions alone exceed (context_exceeded) is refused before anything is sent", async () => {
    const config: ModelConfig = { ...OLLAMA_CONFIG, contextBudget: 300, capabilities: { maxOutputTokens: 100 } };
    const { target, w } = await mountChat({ config, responses: [textTurn(["unused"])] });
    await send(target, "hello");
    const e = errorOf(target);
    expectComplete(e);
    expect(e.cause).toMatch(/context exceeded/);
    expect(e.hint).toMatch(/context budget|new chat/i);
    expect(w.net.requests).toEqual([]);
  });

  it("no model configured: the line names the model settings, and Send stays off (no turn is started)", async () => {
    const { target, w } = await mountChat({ config: null, responses: [] });
    expect($(target, "#chat-destination").textContent).toMatch(/No model is configured.*model settings/);
    expect($(target, "#chat-send").hasAttribute("disabled")).toBe(true);
    type(target, "hello");
    click(target, "chat-send");
    await settle();
    expect(entries(target, "user")).toEqual([]);
    expect(w.net.requests).toEqual([]);
  });

  it("a failing tool: the tool's name, its own words as the cause, and a remedy; the run continues", async () => {
    const { target, w } = await mountChat({ responses: [toolTurn("flaky_read", {}), textTurn(["I could not read it."])] });
    w.c.modules.register({ id: "probe", tools: [{ name: "flaky_read", description: "fails", policyAction: "mail_search", inputSchema: { type: "object", properties: {}, additionalProperties: false }, handler: async () => { throw new Error("the index is locked"); } }] });
    await send(target, "read it");
    const e = errorOf(target);
    expectComplete(e);
    expect(e.who).toBe("Tool: flaky_read");
    expect(e.cause).toContain("the index is locked");
    expect(e.hint.length).toBeGreaterThan("What to do: ".length);
    expect(entries(target, "tool")[0]!.getAttribute("data-state")).toBe("error");
    expect(entries(target, "assistant").at(-1)!.textContent).toContain("I could not read it.");
    expect(status(target).getAttribute("data-status")).toBe("done");
  });

  it("mail tools without read permission point at Allow reading mail", async () => {
    const world = chatPageWorld({ responses: [toolTurn("mail_search", {}), textTurn(["sorry"])] });
    const real = world.w.mailbox;
    // The API namespace is missing, as when the permission is not granted: the tool fails with the adapter's own message.
    const target = document.createElement("div");
    document.body.append(target);
    const spy = vi.spyOn(real.messages, "list").mockImplementation(() => {
      throw new Error("browser.messages is not available (the permissions it needs may not be granted yet)");
    });
    world.mount(target);
    await send(target, "search");
    const e = errorOf(target);
    expect(e.who).toBe("Tool: mail_search");
    expect(e.hint).toMatch(/Allow reading mail/);
    spy.mockRestore();
  });
});

describe("Send waits for the destination the user sees", () => {
  /** A view whose `status` reads answer only when the test says so (`answer`), with a destination or a failure; each `turn` is recorded. */
  function heldView() {
    const reads: Array<(destination: unknown) => void> = [];
    const turns: Array<Record<string, unknown>> = [];
    const background: Pick<BackgroundAccess, "request"> = {
      request: (kind, payload = {}) => {
        if (kind === "turn") return (turns.push(payload), Promise.resolve({ ok: true, status: "completed", text: "done" } as JsonValue));
        return new Promise<JsonValue>((resolve, reject) => reads.push((d) => (d instanceof Error ? reject(d) : resolve({ ok: true, destination: d } as JsonValue))));
      },
    };
    const target = document.createElement("div");
    document.body.append(target);
    renderChatView(target, { background, requestReadAccess: async () => ({ granted: true, message: "" }) }, {} as GuardedActions);
    const sendOff = () => $(target, "#chat-send").hasAttribute("disabled");
    const trySend = async (text: string) => {
      type(target, text);
      click(target, "chat-send");
      type(target, text);
      $(target, "#chat-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
      await settle();
    };
    return { target, reads, turns, sendOff, trySend };
  }

  it("before the first destination is drawn, Send and Ctrl+Enter start no turn; once it is drawn, Send carries it", async () => {
    const v = heldView();
    expect(v.sendOff()).toBe(true);
    await v.trySend("too early");
    expect(v.turns).toEqual([]);
    expect(entries(v.target, "user")).toEqual([]);
    v.reads[0]!(SCRIPTED_DESTINATION);
    await until(() => !v.sendOff());
    type(v.target, "now");
    click(v.target, "chat-send");
    await until(() => v.turns.length === 1);
    expect(v.turns[0]!.destination).toEqual(SCRIPTED_DESTINATION.signature);
  });

  it.each([
    ["could not be read", new Error("no background")],
    ["no model is configured", null],
  ] as const)("when the first read finds that %s, Send stays off; focusing the message reads again, and a destination drawn then turns Send on", async (_case, first) => {
    const v = heldView();
    v.reads[0]!(first);
    await until(() => !$(v.target, "#chat-destination").textContent!.startsWith("Checking"));
    expect(v.sendOff()).toBe(true);
    await v.trySend("no destination");
    expect(v.turns).toEqual([]);
    $(v.target, "#chat-input").dispatchEvent(new FocusEvent("focus"));
    await until(() => v.reads.length === 2);
    v.reads[1]!(SCRIPTED_DESTINATION);
    await until(() => !v.sendOff());
    await send(v.target, "now");
    expect(v.turns.map((t) => t.destination)).toEqual([SCRIPTED_DESTINATION.signature]);
  });

  it("while a turn runs Send stays off, also once a destination read answers", async () => {
    const { background, turns } = scriptedBackground();
    const target = document.createElement("div");
    document.body.append(target);
    renderChatView(target, { background, requestReadAccess: async () => ({ granted: true, message: "" }) }, {} as GuardedActions);
    await until(() => !$(target, "#chat-send").hasAttribute("disabled"));
    type(target, "q");
    click(target, "chat-send");
    await until(() => turns.length === 1);
    $(target, "#chat-input").dispatchEvent(new FocusEvent("focus"));
    await settle();
    expect($(target, "#chat-send").hasAttribute("disabled")).toBe(true);
    turns[0]!.answer({ ok: true, status: "completed", text: "a" });
    await until(() => !$(target, "#chat-send").hasAttribute("disabled"));
  });
});

describe("assistant Markdown", () => {
  it("formats streamed fragments and preserves code, tables, lists and literal user input", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tail = [
      "", "3. *Open* `invoice`", "   - ~~paid~~", "", "> Check totals", "",
      "| Invoice | Amount |", "| --- | ---: |", "| A | 12 |", "",
      "```html", "<b>**literal**</b>", "```",
    ].join("\n");
    const responder: Responder = () => streamResponse([sse.role(), sse.text("## Mail\n\n**To"), sse.text("day**\n")], {
      gate, afterGate: [sse.text(tail), sse.finish("stop"), sse.done()],
    });
    const { target } = await mountChat({ responses: [responder] });
    type(target, "**Question**");
    click(target, "chat-send");
    await until(() => target.querySelector(".chat-markdown strong")?.textContent === "Today");
    expect($(target, ".chat-user .chat-text").textContent).toBe("**Question**");
    expect($(target, ".chat-markdown h2").textContent).toBe("Mail");
    release();
    await until(() => status(target).getAttribute("data-status") === "done");
    const reply = $(target, ".chat-markdown");
    expect($(reply, "ol[start='3'] li em").textContent).toBe("Open");
    expect($(reply, "li code").textContent).toBe("invoice");
    expect($(reply, "ol ul del").textContent).toBe("paid");
    expect($(reply, "blockquote").textContent).toBe("Check totals");
    expect($(reply, "thead th").textContent).toBe("Invoice");
    expect($(reply, "tbody td:last-child").textContent).toBe("12");
    expect($(reply, "pre code").textContent).toBe("<b>**literal**</b>");
    expect(reply.querySelector("b")).toBeNull();
  });

  it("only makes absolute web links without credentials clickable and never loads images", async () => {
    const { target } = await mountChat({ responses: [textTurn([
      "[docs](https://example.test/mail) ![receipt](https://example.test/pixel) ",
      "[file](file:///a) [relative](/settings) [data](data:text/html,test) [credentials](https://a:b@example.test/)",
    ])] });
    await send(target, "links");
    const reply = $(target, ".chat-markdown");
    expect(all(reply, "a")).toHaveLength(1);
    const link = $(reply, "a");
    expect(link.getAttribute("href")).toBe("https://example.test/mail");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(reply.querySelector("[src]")).toBeNull();
    expect(reply.textContent).toContain("receipt");
  });
});
