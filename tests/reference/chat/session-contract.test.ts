// The session against a scripted AgentAccess: what it does with runs that end in ways the recorded provider streams do not
// produce (a final text that differs from the deltas, no terminal event, a runtime that ignores cancel and never ends).
import { describe, expect, it } from "vitest";
import type { AgentAccess, AgentStart, GuardedActions } from "../../../src/application";
import { ModelError, type AgentEvent, type AgentRun, type AgentRunResult } from "../../../src/domain";
import { ChatSession, type ChatUpdate } from "../../../src/reference/chat";
import { settle } from "./harness";

/** A run that yields `events` and then ends (or hangs when `hang`). `cancels` counts `cancel()` calls. */
function scripted(events: AgentEvent[], options: { hang?: boolean } = {}): { run: AgentRun; cancels: () => number } {
  let cancels = 0;
  const result: AgentRunResult = { status: "completed", text: "" };
  return {
    cancels: () => cancels,
    run: {
      result: Promise.resolve(result),
      cancel: () => void cancels++,
      events: (async function* () {
        for (const e of events) yield e;
        if (options.hang) await new Promise<never>(() => {});
      })(),
    },
  };
}
const access = (make: (request: AgentStart) => AgentRun | Promise<AgentRun>): AgentAccess & { requests: AgentStart[] } => {
  const requests: AgentStart[] = [];
  return { requests, start: async (request) => (requests.push(request), make(request)) };
};
const actions = {} as GuardedActions;
const sessionOf = (agent: AgentAccess) => {
  const session = new ChatSession({ agent, actions });
  const updates: ChatUpdate[] = [];
  session.subscribe((u) => updates.push(u));
  return { session, updates };
};

describe("ChatSession against scripted runs", () => {
  it("shows the final answer as it was finally given when the streamed deltas do not add up to it, and carries that answer", async () => {
    const agent = access(() => scripted([{ type: "delta", text: "abc" }, { type: "final", text: "xyz" }]).run);
    const { session, updates } = sessionOf(agent);
    await session.send("q");
    expect(updates.filter((u) => u.type === "assistant_end")).toEqual([{ type: "assistant_end", id: 1, text: "xyz", outcome: "complete" }]);
    expect(session.history).toEqual([{ role: "user", text: "q" }, { role: "assistant", text: "xyz" }]);
  });

  it("a final answer with no streamed delta is still shown", async () => {
    const { session, updates } = sessionOf(access(() => scripted([{ type: "final", text: "whole answer" }]).run));
    await session.send("q");
    expect(updates.map((u) => u.type).filter((t) => t !== "status")).toEqual(["user", "assistant_start", "assistant_end"]);
    expect(session.status).toBe("done");
  });

  it("a run that ends without a terminal event is a failure the user is told about", async () => {
    const { session, updates } = sessionOf(access(() => scripted([{ type: "delta", text: "half" }]).run));
    await session.send("q");
    expect(session.status).toBe("failed");
    const error = updates.find((u) => u.type === "error") as Extract<ChatUpdate, { type: "error" }>;
    expect(error.error).toMatchObject({ cause: expect.stringMatching(/without an answer/), hint: expect.stringMatching(/again/) });
    expect(updates.filter((u) => u.type === "assistant_end")).toEqual([{ type: "assistant_end", id: 1, text: "half", outcome: "failed" }]);
    expect(session.history).toEqual([]);
  });

  it("an error event without a structured failure is shown with its message and a hint", async () => {
    const { session, updates } = sessionOf(access(() => scripted([{ type: "error", message: "something odd" }]).run));
    await session.send("q");
    const error = updates.find((u) => u.type === "error") as Extract<ChatUpdate, { type: "error" }>;
    expect(error.error).toMatchObject({ source: "unexpected", cause: "something odd" });
    expect(error.error.hint).not.toBe("");
  });

  it("a runtime that ignores cancel and never ends its event stream cannot keep a stopped turn alive", async () => {
    const run = scripted([{ type: "delta", text: "one" }], { hang: true });
    const { session, updates } = sessionOf(access(() => run.run));
    const turn = session.send("q");
    while (!updates.some((u) => u.type === "assistant_delta")) await settle(2);
    session.stop();
    await Promise.race([turn, settle(500).then(() => Promise.reject(new Error("send() did not end after stop")))]);
    expect(run.cancels()).toBe(1);
    expect(session.status).toBe("stopped");
    expect(session.busy).toBe(false);
  });

  it("a cancelled event the user did not ask for ends the turn as stopped", async () => {
    const { session } = sessionOf(access(() => scripted([{ type: "delta", text: "x" }, { type: "cancelled" }]).run));
    await session.send("q");
    expect(session.status).toBe("stopped");
    expect(session.history).toEqual([]);
  });

  it("a start that is refused (a ModelError before anything is sent) is shown and leaves the session usable", async () => {
    let n = 0;
    const agent = access(() => {
      if (n++ === 0) throw new ModelError({ kind: "unsupported_capability", provider: "ollama", message: "no tools" });
      return scripted([{ type: "final", text: "fine" }]).run;
    });
    const { session, updates } = sessionOf(agent);
    await session.send("q1");
    expect(session.status).toBe("failed");
    expect(updates.find((u) => u.type === "error")).toMatchObject({ error: { source: "model", name: "Ollama" } });
    expect(session.busy).toBe(false);
    await session.send("q2");
    expect(session.status).toBe("done");
    expect(agent.requests[1]!.history).toEqual([]); // the refused turn was not carried
  });

  it("a second message while a turn runs is ignored, and so is an empty one", async () => {
    const run = scripted([{ type: "delta", text: "x" }], { hang: true });
    const agent = access(() => run.run);
    const { session } = sessionOf(agent);
    const turn = session.send("first");
    await session.send("second");
    await session.send("   ");
    expect(agent.requests).toHaveLength(1);
    session.stop();
    await turn;
  });

  it("a listener that throws does not break the turn or the other listeners", async () => {
    const { session, updates } = sessionOf(access(() => scripted([{ type: "delta", text: "a" }, { type: "final", text: "a" }]).run));
    session.subscribe(() => {
      throw new Error("listener bug");
    });
    await session.send("q");
    expect(session.status).toBe("done");
    expect(updates.some((u) => u.type === "assistant_end")).toBe(true);
  });

  it("the request carries the instructions, the history, the new question and the caller's actions", async () => {
    const agent = access(() => scripted([{ type: "final", text: "a1" }]).run);
    const { session } = sessionOf(agent);
    await session.send("  q1  ");
    await session.send("q2");
    expect(agent.requests[0]).toMatchObject({ prompt: "q1", history: [], actions });
    expect(agent.requests[1]).toMatchObject({ prompt: "q2", history: [{ role: "user", text: "q1" }, { role: "assistant", text: "a1" }], actions });
    expect(agent.requests[0]!.systemPrompt).toMatch(/Thunderbird/);
  });
});
