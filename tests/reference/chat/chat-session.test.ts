// The chat over the real stack: the shipping Pi AgentRuntime fed recorded provider streams, the real tool registry, policy and
// guarded actions, and the fixture mailbox. AC-CHAT-1, AC-CHAT-2, AC-CHAT-5 and the authority and egress rules around them.
import { describe, expect, it } from "vitest";
import { AgentRefusedError, MAIL_SEARCH } from "../../../src/application";
import type { ModelConfig } from "../../../src/domain";
import { ChatSession, chatInstructions, type ChatUpdate } from "../../../src/reference/chat";
import { sse, streamResponse } from "../../adapters/pi/recorded";
import type { Responder } from "../../adapters/models/fetch-double";
import { OLLAMA_CONFIG, chatWorld, deltasOf, settle, textTurn, toolTurn, until } from "./harness";

const types = (updates: ChatUpdate[]) => updates.map((u) => u.type).filter((t) => t !== "status");
const userTexts = (body: any): string[] => body.messages.filter((m: any) => m.role === "user").map((m: any) => (typeof m.content === "string" ? m.content : m.content.map((c: any) => c.text).join("")));
const assistantTexts = (body: any): string[] => body.messages.filter((m: any) => m.role === "assistant").map((m: any) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c: any) => c.text).join("")));

describe("AC-CHAT-1: a chat turn over the shipping AgentRuntime and a recorded stream", () => {
  it("renders the streamed deltas in order, executes the allowed mail_search through the registry, and renders the final answer", async () => {
    const w = await chatWorld({ responses: [toolTurn("mail_search", { query: "Hello" }, ["Let me ", "check. "]), textTurn(["You have ", "one ", "mail."])] });
    const session = w.session();
    const updates = w.updates(session);
    await session.send("Find the hello mail");

    expect(deltasOf(updates)).toEqual(["Let me ", "check. ", "You have ", "one ", "mail."]);
    expect(types(updates)).toEqual(["user", "assistant_start", "assistant_delta", "assistant_delta", "assistant_end", "tool_start", "tool_end", "assistant_start", "assistant_delta", "assistant_delta", "assistant_delta", "assistant_end"]);
    // The tool call and its result are in the transcript, with the arguments the model sent.
    const start = updates.find((u) => u.type === "tool_start");
    expect(start).toMatchObject({ name: MAIL_SEARCH, args: { query: "Hello" } });
    const end = updates.find((u) => u.type === "tool_end") as Extract<ChatUpdate, { type: "tool_end" }>;
    expect(end.ok).toBe(true);
    expect(end.text).toContain('"subject":"Hello"'); // the real MailAccess search over the fixture mailbox
    expect(end.text).not.toContain("Report");
    // The final answer is rendered and the status is done.
    const finals = updates.filter((u) => u.type === "assistant_end") as Extract<ChatUpdate, { type: "assistant_end" }>[];
    expect(finals.at(-1)).toMatchObject({ text: "You have one mail.", outcome: "complete" });
    expect(session.status).toBe("done");
    // The tool result went back to the model in the second request (the loop ran), through the provider's own wire.
    expect(w.net.requests).toHaveLength(2);
    expect(JSON.stringify(w.net.requests[1]!.body.messages)).toContain("Hello");
    expect(w.net.requests[0]!.body.tools.map((t: any) => t.function.name).sort()).toEqual(["mail_read", "mail_search", "mail_selected"]);
    expect(w.net.requests[0]!.url).toBe("http://localhost:11434/v1/chat/completions");
  });

  it("the chat instructions are the system prompt of the request", async () => {
    const w = await chatWorld({ responses: [textTurn(["hi"])] });
    await w.session().send("hello");
    expect(w.net.requests[0]!.body.messages[0]).toEqual({ role: "system", content: chatInstructions() });
  });

  it("the tool runs under interactive actions: the interactive-only mail_selected answers, the same tool under a workflow's actions does not", async () => {
    const w = await chatWorld({ responses: [toolTurn("mail_selected", {}), textTurn(["ok"])] });
    w.mailbox.selected = [w.mailbox.numericId(w.uids.hello)];
    const session = w.session();
    const updates = w.updates(session);
    await session.send("what is selected?");
    const end = updates.find((u) => u.type === "tool_end") as Extract<ChatUpdate, { type: "tool_end" }>;
    expect(end.ok).toBe(true);
    expect(end.text).toContain('"subject":"Hello"');
    // The same registry tool, dispatched for a background workflow (even one that lists it): the handler refuses, nothing is read.
    w.c.policy.allowWorkflow("bg", ["mail_selected"]);
    const background = await w.c.registry.invoke("mail_selected", {}, { actions: w.c.guarded.forWorkflow("bg") });
    expect(background).toMatchObject({ ok: true, result: { isError: true } });
    expect((background as { ok: true; result: { text: string } }).result.text).toMatch(/only to a chat turn the user started/);
    expect((background as { ok: true; result: { text: string } }).result.text).not.toContain("Hello");
  });

  it("a tool the policy does not allow is not offered to the model at all", async () => {
    const w = await chatWorld({ responses: [textTurn(["hi"])] });
    w.c.modules.register({ id: "probe", tools: [{ name: "mail_forward_probe", description: "no policy entry", inputSchema: { type: "object", properties: {} }, handler: async () => ({ text: "x" }) }] });
    await w.session().send("hello");
    expect(w.net.requests[0]!.body.tools.map((t: any) => t.function.name)).not.toContain("mail_forward_probe");
  });

  it("the gate re-checks every call: a tool the policy allowed when it was offered but denies when called is blocked and never runs", async () => {
    const w = await chatWorld({ responses: [toolTurn("mail_search", {}), textTurn(["ok"])] });
    const real = w.c.guarded.interactive();
    // The policy answers as usual until the model has been asked once (the offer), and denies from then on (the call).
    const decide = w.c.policy.decide.bind(w.c.policy);
    w.c.policy.decide = (request) => w.net.requests.length > 0 ? "deny" : decide(request);
    const session = new ChatSession({ agent: w.c.context.agent, actions: real });
    const updates = w.updates(session);
    await session.send("search");
    expect(w.net.requests[0]!.body.tools.map((t: any) => t.function.name)).toContain("mail_search"); // it was offered
    const end = updates.find((u) => u.type === "tool_end") as Extract<ChatUpdate, { type: "tool_end" }>;
    expect(end).toMatchObject({ ok: false, failure: { source: "tool", name: "mail_search" } });
    expect(end.text).toMatch(/not permitted by policy: mail_search/);
    expect(end.failure!.hint).toMatch(/execution policy/);
  });

  it("a tool the model asks for that does not exist is reported as a failed tool call and the run goes on", async () => {
    const w = await chatWorld({ responses: [toolTurn("delete_everything", {}), textTurn(["I cannot do that."])] });
    const session = w.session();
    const updates = w.updates(session);
    await session.send("delete all mail");
    const end = updates.find((u) => u.type === "tool_end") as Extract<ChatUpdate, { type: "tool_end" }>;
    expect(end).toMatchObject({ ok: false, name: "delete_everything", failure: { source: "tool", name: "delete_everything" } });
    expect(end.failure!.hint).toMatch(/does not exist/);
    expect(w.mailbox.effectCount).toBe(0);
    expect(session.status).toBe("done");
  });

  it("arguments the tool schema rejects never reach the handler; the failure is shown and the model is told", async () => {
    const w = await chatWorld({ responses: [toolTurn("mail_search", { limit: 0 }), textTurn(["sorry"])] });
    const session = w.session();
    const updates = w.updates(session);
    await session.send("search");
    const end = updates.find((u) => u.type === "tool_end") as Extract<ChatUpdate, { type: "tool_end" }>;
    expect(end.ok).toBe(false);
    expect(end.failure!.hint).toMatch(/arguments/);
    expect(JSON.stringify(w.net.requests[1]!.body.messages)).toMatch(/limit/);
  });
});

describe("AC-CHAT-2: stop cancels the run", () => {
  /** A model that streams two deltas and then holds the connection open until `release` (and then sends a late one). */
  const gated = () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let signal: AbortSignal | undefined;
    const responder: Responder = (_req, s) => {
      signal = s;
      return streamResponse([sse.role(), sse.text("one "), sse.text("two ")], { gate, afterGate: [sse.text("LATE "), sse.finish("stop"), sse.done()] });
    };
    return { responder, release, signal: () => signal };
  };

  it("no further deltas render after stop, the status is stopped, and the model request was aborted", async () => {
    const model = gated();
    const w = await chatWorld({ responses: [model.responder] });
    const session = w.session();
    const updates = w.updates(session);
    const turn = session.send("tell me a story");
    await until(() => deltasOf(updates).length === 2);

    session.stop();
    expect(session.status).toBe("stopped");
    const seen = updates.length;
    model.release(); // the provider keeps talking after the user stopped
    await turn;
    await settle(30);
    expect(deltasOf(updates)).toEqual(["one ", "two "]);
    expect(updates.slice(seen)).toEqual([]); // not one update after the stop
    expect(updates.at(-1)).toMatchObject({ type: "status", status: "stopped" });
    expect(updates.filter((u) => u.type === "assistant_end")).toEqual([{ type: "assistant_end", id: 1, text: "one two ", outcome: "stopped" }]);
    expect(model.signal()?.aborted).toBe(true); // cancellation reached the model fetch
    expect(session.history).toEqual([]); // a stopped turn is not part of the conversation
  });

  it("stop reaches a running tool: its signal aborts, and nothing it returns later is rendered", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    let toolSignal: AbortSignal | undefined;
    let finish!: () => void;
    const w = await chatWorld({ responses: [toolTurn("slow_lookup", {}, ["Looking. "]), textTurn(["LATE ANSWER"])] });
    w.c.modules.register({
      id: "probe",
      tools: [
        {
          name: "slow_lookup",
          description: "a slow read",
          policyAction: MAIL_SEARCH,
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          handler: async (_args, { signal }) => {
            toolSignal = signal;
            started();
            await new Promise<void>((resolve) => {
              finish = resolve;
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
            return { text: signal.aborted ? "aborted" : "LATE TOOL RESULT" };
          },
        },
      ],
    });
    const session = w.session();
    const updates = w.updates(session);
    const turn = session.send("look it up");
    await running;
    expect(toolSignal?.aborted).toBe(false);

    session.stop();
    await turn;
    await settle(30);
    finish?.();
    expect(toolSignal?.aborted).toBe(true); // cancellation reached the running tool
    expect(session.status).toBe("stopped");
    expect(JSON.stringify(updates)).not.toMatch(/LATE/);
    expect(w.net.requests).toHaveLength(1); // the model was never asked again
    expect(updates.filter((u) => u.type === "tool_end")).toEqual([]); // the stopped tool's result is not rendered
  });

  it("stop while the run is still starting renders nothing of it, and the run that then starts is cancelled, not left running", async () => {
    let signal: AbortSignal | undefined;
    const responder: Responder = (_req, s) => {
      signal = s;
      return streamResponse([sse.role(), sse.text("never shown")], { gate: new Promise<void>(() => {}) });
    };
    const w = await chatWorld({ responses: [responder] });
    const session = w.session();
    const updates = w.updates(session);
    const turn = session.send("hello");
    session.stop(); // before `agent.start` resolved
    await turn;
    await settle(40);
    expect(deltasOf(updates)).toEqual([]);
    expect(session.status).toBe("stopped");
    expect(updates.at(-1)).toMatchObject({ status: "stopped" });
    // Either the request was never made, or it was made and aborted: nothing keeps talking to the provider.
    expect(signal === undefined || signal.aborted).toBe(true);
  });

  it("stop while the model binding is still being read sends nothing to the model, and the status is stopped", async () => {
    const w = await chatWorld({ responses: [textTurn(["never asked"])] });
    const session = w.session();
    const updates = w.updates(session);
    const turn = session.send("hello");
    session.stop(); // `agent.start` is awaiting the model binding
    await turn;
    await settle(60);
    expect(w.net.requests).toHaveLength(0);
    expect(session.status).toBe("stopped");
    expect(updates.at(-1)).toMatchObject({ type: "status", status: "stopped" });
    expect(updates.filter((u) => u.type === "error")).toEqual([]);
    expect(session.busy).toBe(false);
    // The session is usable right after: the next turn does reach the model.
    await session.send("again");
    expect(w.net.requests).toHaveLength(1);
  });

  it("stop is idempotent, ignored when idle, and a new turn can start right after a stop", async () => {
    const model = gated();
    const w = await chatWorld({ responses: [model.responder, textTurn(["fresh answer"])] });
    const session = w.session();
    const updates = w.updates(session);
    session.stop();
    expect(session.status).toBe("idle");
    const first = session.send("one");
    await until(() => deltasOf(updates).length === 2);
    session.stop();
    session.stop();
    expect(session.busy).toBe(false);
    await session.send("two");
    model.release();
    await first;
    await settle(30);
    expect(deltasOf(updates)).toEqual(["one ", "two ", "fresh answer"]);
    expect(session.status).toBe("done");
  });
});

describe("AC-CHAT-5: the second turn carries the first", () => {
  it("the second request holds the first turn's user and assistant messages, then the new question", async () => {
    const w = await chatWorld({ responses: [textTurn(["First ", "answer."]), textTurn(["Second answer."])] });
    const session = w.session();
    await session.send("First question?");
    expect(session.history).toEqual([{ role: "user", text: "First question?" }, { role: "assistant", text: "First answer." }]);
    await session.send("Second question?");
    const body = w.net.requests[1]!.body;
    expect(userTexts(body)).toEqual(["First question?", "Second question?"]);
    expect(assistantTexts(body)).toEqual(["First answer."]);
    const order = body.messages.map((m: any) => m.role);
    expect(order).toEqual(["system", "user", "assistant", "user"]);
  });

  it("a turn that failed or was stopped is not carried; the conversation continues from the completed ones", async () => {
    const w = await chatWorld({ responses: [textTurn(["Good answer."]), () => new Response("{}", { status: 500 }), textTurn(["Third."])] });
    const session = w.session();
    await session.send("Q1");
    await session.send("Q2 (fails)");
    expect(session.status).toBe("failed");
    await session.send("Q3");
    expect(userTexts(w.net.requests[2]!.body)).toEqual(["Q1", "Q3"]);
  });

  it("an answer with no text is not carried into the conversation (no empty assistant message)", async () => {
    const w = await chatWorld({ responses: [() => streamResponse([sse.role(), sse.finish("stop"), sse.usage(), sse.done()]), textTurn(["next"])] });
    const session = w.session();
    await session.send("Q1");
    expect(session.history).toEqual([]);
    await session.send("Q2");
    expect(assistantTexts(w.net.requests[1]!.body)).toEqual([]);
    expect(userTexts(w.net.requests[1]!.body)).toEqual(["Q2"]);
  });

  it("new chat clears the conversation", async () => {
    const w = await chatWorld({ responses: [textTurn(["a"]), textTurn(["b"])] });
    const session = w.session();
    await session.send("Q1");
    session.reset();
    expect(session.history).toEqual([]);
    await session.send("Q2");
    expect(userTexts(w.net.requests[1]!.body)).toEqual(["Q2"]);
  });

  it("under a tight context budget the newest question reaches the model whole even after a large tool result", async () => {
    const config: ModelConfig = { ...OLLAMA_CONFIG, contextBudget: 1_500, capabilities: { maxOutputTokens: 100 } };
    const w = await chatWorld({ config, responses: [textTurn(["A".repeat(5_000)]), toolTurn("big_read", {}), textTurn(["done"])] });
    w.c.modules.register({ id: "probe", tools: [{ name: "big_read", description: "reads a lot", policyAction: MAIL_SEARCH, inputSchema: { type: "object", properties: {}, additionalProperties: false }, handler: async () => ({ text: "R".repeat(60_000) }) }] });
    const session = w.session();
    await session.send("Q1 the first question");
    await session.send("Q2 the NEWEST question, kept whole");
    expect(session.status).toBe("done");
    const afterTool = JSON.stringify(w.net.requests[2]!.body.messages);
    expect(afterTool).toContain("Q2 the NEWEST question, kept whole");
    expect(afterTool).not.toContain("A".repeat(5_000));
    expect(afterTool).not.toContain("Q1 the first question"); // the old answer went, and its question with it: no question is left standing without its answer
  });

  describe("mail_selected exposes the refs and subjects of the messages selected in the current mail tab", () => {
    it("lists the selection's MailRefs and subjects (and only those)", async () => {
      const w = await chatWorld({ responses: [toolTurn("mail_selected", {}), textTurn(["ok"])] });
      w.mailbox.selected = [w.mailbox.numericId(w.uids.hello), w.mailbox.numericId(w.uids.report)];
      const session = w.session();
      const updates = w.updates(session);
      await session.send("summarise the selected mails");
      const end = updates.find((u) => u.type === "tool_end") as Extract<ChatUpdate, { type: "tool_end" }>;
      const listed = JSON.parse(end.text.split("\n")[1]!) as Array<{ ref: { accountId: string; folderPath: string; messageId: string; lastNumericId: number }; subject: string }>;
      expect(listed.map((m) => m.subject).sort()).toEqual(["Hello", "Report"]);
      expect(listed.map((m) => m.ref.messageId).sort()).toEqual(["hello@example.test", "report@example.test"]);
      for (const m of listed) expect(m.ref).toMatchObject({ accountId: "acct", folderPath: "/Inbox" });
      expect(JSON.stringify(w.net.requests[1]!.body.messages)).toContain("Report");
    });

    it("says so when nothing is selected or there is no mail tab", async () => {
      const w = await chatWorld({ responses: [toolTurn("mail_selected", {}), textTurn(["ok"]), toolTurn("mail_selected", {}), textTurn(["ok"])] });
      const session = w.session();
      const updates = w.updates(session);
      await session.send("what is selected?");
      w.mailbox.hasMailTab = false;
      await session.send("and now?");
      const ends = updates.filter((u) => u.type === "tool_end") as Extract<ChatUpdate, { type: "tool_end" }>[];
      expect(ends).toHaveLength(2);
      for (const end of ends) expect(end.text).toMatch(/No messages are selected/);
    });

    it("a ref from mail_selected reads the message through mail_read", async () => {
      const w = await chatWorld({ responses: [textTurn(["unused"])] });
      w.mailbox.selected = [w.mailbox.numericId(w.uids.hello)];
      const [summary] = await w.c.context.mail.search({}, "Hello");
      const read = await w.c.registry.invoke("mail_read", { ref: summary!.ref }, { actions: w.c.guarded.interactive() });
      expect(read).toMatchObject({ ok: true, result: { text: expect.stringContaining("Plain body.") } });
    });
  });
});

describe("egress and logging", () => {
  it("a workflow or background caller cannot start an agent run through ModuleContext.agent: no model fetch, nothing offered", async () => {
    const w = await chatWorld({ responses: [textTurn(["must not be requested"])] });
    for (const actions of [w.c.guarded.forWorkflow("digest"), w.c.guarded.workflowScope("digest").actions]) {
      await expect(w.c.context.agent.start({ prompt: "classify my mail", actions })).rejects.toBeInstanceOf(AgentRefusedError);
      await expect(new ChatSession({ agent: w.c.context.agent, actions }).send("hello")).resolves.toBeUndefined(); // the session reports it as a failed turn
    }
    expect(w.net.requests).toHaveLength(0);
  });

  it("no model call and no mail read happens until the user sends a message (nothing in the module runs by itself)", async () => {
    const w = await chatWorld({ responses: [textTurn(["x"])] });
    const mounted = w.c.modules.views().find((v) => v.id === "chat")!;
    expect(mounted).toBeDefined();
    w.c.modules.contexts(); // building the composition and the module started nothing
    await settle(30);
    expect(w.net.requests).toEqual([]);
    expect(w.mailbox.effectCount).toBe(0);
    const chat = w.c.modules.modules().find((m) => m.id === "chat")!;
    expect(([chat.workflows, chat.handlers, chat.menus, chat.settingsSections, chat.wizardSteps] as Array<readonly unknown[] | undefined>).flatMap((x) => x ?? [])).toEqual([]);
  });

  it("the logger never carries the question, the answer or mail text", async () => {
    const lines: string[] = [];
    const logger = { debug: (m: string, f?: unknown) => lines.push(m + JSON.stringify(f ?? {})), info: (m: string, f?: unknown) => lines.push(m + JSON.stringify(f ?? {})), warn: (m: string, f?: unknown) => lines.push(m + JSON.stringify(f ?? {})), error: (m: string, f?: unknown) => lines.push(m + JSON.stringify(f ?? {})) };
    const w = await chatWorld({ logger, responses: [toolTurn("mail_search", { query: "Hello" }), textTurn(["SECRET-ANSWER-TEXT"]), () => new Response("SECRET-PROVIDER-BODY", { status: 500 })] });
    const session = w.session(logger);
    await session.send("SECRET-QUESTION-TEXT about Hello");
    await session.send("SECOND-SECRET-QUESTION");
    expect(session.status).toBe("failed");
    const logged = lines.join("\n");
    expect(logged).toContain("chat turn started"); // not vacuous: the session did log
    for (const secret of ["SECRET-QUESTION-TEXT", "SECRET-ANSWER-TEXT", "SECOND-SECRET-QUESTION", "Plain body", "Hello", "alice@example.test", "SECRET-PROVIDER-BODY"]) expect(logged, secret).not.toContain(secret);
  });
});
