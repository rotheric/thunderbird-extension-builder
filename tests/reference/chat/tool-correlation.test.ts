// @vitest-environment jsdom
// Tool calls are paired with their results by the model's call id, not by tool name or arrival order (parallel calls finish in
// any order), and a turn that ends stopped or failed leaves no tool entry "running".
import { afterEach, describe, expect, it } from "vitest";
import type { AgentAccess, GuardedActions } from "../../../src/application";
import type { AgentEvent, AgentRun } from "../../../src/domain";
import { ChatSession, renderChatView, type ChatUpdate } from "../../../src/reference/chat";
import { scriptedBackground, sendReady, settle, until } from "./harness";

/** A run whose events the test pushes one at a time. */
function controlled(): { run: AgentRun; push: (e: AgentEvent) => void; end: () => void; cancels: () => number } {
  const pending: AgentEvent[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  let cancels = 0;
  return {
    cancels: () => cancels,
    push: (e) => {
      pending.push(e);
      wake?.();
    },
    end: () => {
      closed = true;
      wake?.();
    },
    run: {
      result: new Promise(() => {}),
      cancel: () => void cancels++,
      events: (async function* () {
        for (;;) {
          while (pending.length > 0) yield pending.shift()!;
          if (closed) return;
          await new Promise<void>((r) => (wake = r));
        }
      })(),
    },
  };
}
const accessOf = (...runs: AgentRun[]): AgentAccess => {
  let n = 0;
  return { start: async () => runs[n++]! };
};
const actions = {} as GuardedActions;
const read = (id: string, ref: string): AgentEvent => ({ type: "tool_start", toolCallId: id, name: "mail_read", args: { ref } });
const readEnd = (id: string, text: string, isError = false): AgentEvent => ({ type: "tool_end", toolCallId: id, name: "mail_read", text, isError });

afterEach(() => document.body.replaceChildren());

describe("a tool result is shown under the call it answers", () => {
  it("session: two parallel calls of one tool whose results arrive in reverse order each end under their own start", async () => {
    const c = controlled();
    const session = new ChatSession({ agent: accessOf(c.run), actions });
    const updates: ChatUpdate[] = [];
    session.subscribe((u) => updates.push(u));
    const sent = session.send("read both");
    await settle();
    for (const e of [read("call_A", "first"), read("call_B", "second"), readEnd("call_B", "text of second"), readEnd("call_A", "text of first"), { type: "final", text: "done" } as AgentEvent]) c.push(e);
    await sent;
    const starts = updates.filter((u) => u.type === "tool_start") as Extract<ChatUpdate, { type: "tool_start" }>[];
    const ends = updates.filter((u) => u.type === "tool_end") as Extract<ChatUpdate, { type: "tool_end" }>[];
    const idOf = (ref: string) => starts.find((s) => s.args.ref === ref)!.id;
    expect(ends.map((e) => [e.id, e.text])).toEqual([
      [idOf("second"), "text of second"],
      [idOf("first"), "text of first"],
    ]);
  });

  it("view: each result is displayed in the entry that shows its own arguments", async () => {
    const { background, turns } = scriptedBackground();
    const target = document.createElement("div");
    document.body.append(target);
    renderChatView(target, { background, requestReadAccess: async () => ({ granted: true, message: "" }) }, actions);
    await sendReady(target);
    (target.querySelector("#chat-input") as HTMLTextAreaElement).value = "read both";
    target.querySelector("#chat-send")!.dispatchEvent(new Event("click", { bubbles: true }));
    await until(() => turns.length === 1);
    for (const e of [read("call_A", "first"), read("call_B", "second"), readEnd("call_B", "text of second"), readEnd("call_A", "text of first", true), { type: "final", text: "done" } as AgentEvent]) turns[0]!.push(e);
    await until(() => target.querySelector("#chat-status")?.getAttribute("data-status") === "done");
    const entries = [...target.querySelectorAll<HTMLElement>('.chat-entry[data-role="tool"]')];
    const byArgs = (needle: string) => entries.find((n) => n.querySelector(".chat-args")!.textContent!.includes(needle))!;
    expect(byArgs("first").querySelector(".chat-result")!.textContent).toBe("Failed: text of first");
    expect(byArgs("first").getAttribute("data-state")).toBe("error");
    expect(byArgs("second").querySelector(".chat-result")!.textContent).toBe("Result: text of second");
    expect(byArgs("second").getAttribute("data-state")).toBe("ok");
  });
});

describe("a turn that ends stopped or failed leaves no tool entry running", () => {
  const mount = () => {
    const { background, turns } = scriptedBackground();
    const target = document.createElement("div");
    document.body.append(target);
    renderChatView(target, { background, requestReadAccess: async () => ({ granted: true, message: "" }) }, actions);
    const send = async (text: string) => {
      await sendReady(target);
      (target.querySelector("#chat-input") as HTMLTextAreaElement).value = text;
      target.querySelector("#chat-send")!.dispatchEvent(new Event("click", { bubbles: true }));
    };
    const tools = () => [...target.querySelectorAll<HTMLElement>('.chat-entry[data-role="tool"]')];
    const status = () => target.querySelector("#chat-status")!.getAttribute("data-status");
    /** The background side of the `n`th turn, once the page has sent it. */
    const turn = async (n: number) => {
      await until(() => turns.length > n);
      return turns[n]!;
    };
    return { target, send, tools, status, turn };
  };

  it("stop while a tool runs: the entry shows stopped, and the next turn starts clean", async () => {
    const { target, send, tools, status, turn } = mount();
    await send("one");
    const first = await turn(0);
    first.push(read("call_1", "stale"));
    await until(() => tools().length === 1);
    expect(tools()[0]!.getAttribute("data-state")).toBe("running");
    target.querySelector("#chat-stop")!.dispatchEvent(new Event("click", { bubbles: true }));
    expect(status()).toBe("stopped");
    expect(tools()[0]!.getAttribute("data-state")).toBe("stopped");
    expect(tools()[0]!.querySelector(".chat-result")!.textContent).not.toMatch(/Running/);
    // The next turn: its own call is shown running and then done; a later failed turn does not touch the stopped entry again.
    expect(first.signal?.aborted).toBe(true); // the background is asked to cancel the turn
    await send("two");
    const second = await turn(1);
    second.push(read("call_2", "fresh"));
    await until(() => tools().length === 2);
    expect(tools()[0]!.getAttribute("data-state")).toBe("stopped");
    expect(tools()[1]!.getAttribute("data-state")).toBe("running");
    second.push(readEnd("call_2", "fresh text"));
    second.push({ type: "final", text: "ok" });
    await until(() => status() === "done");
    expect(tools().map((n) => n.getAttribute("data-state"))).toEqual(["stopped", "ok"]);
    await send("three");
    const third = await turn(2);
    third.push({ type: "error", message: "boom" });
    await until(() => status() === "failed");
    expect(tools().map((n) => n.getAttribute("data-state"))).toEqual(["stopped", "ok"]);
  });

  it("a turn that fails while a tool runs: the entry shows failed", async () => {
    const { send, tools, status, turn } = mount();
    await send("one");
    const c = await turn(0);
    c.push(read("call_1", "x"));
    await until(() => tools().length === 1);
    c.push({ type: "error", message: "the provider went away" });
    await until(() => status() === "failed");
    expect(tools()[0]!.getAttribute("data-state")).toBe("failed");
    expect(tools()[0]!.querySelector(".chat-result")!.textContent).not.toMatch(/Running/);
  });
});
