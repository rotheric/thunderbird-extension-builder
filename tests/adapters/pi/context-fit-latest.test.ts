// The per-turn transcript fit in a conversation (AC-CHAT-5): earlier turns are question/answer units that give way whole,
// oldest first; the question being answered, the latest user message, is the only pinned one (the first user message is just
// the oldest question there). A single-turn run keeps its task pinned.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { TASK_HEAD_FLOOR_CHARS, fitTurn, tokensOf } from "../../../src/adapters/pi/context-fit";

interface M {
  role: string;
  content: unknown;
  toolCallId?: string;
}
const user = (text: string): M => ({ role: "user", content: text });
const assistant = (text: string): M => ({ role: "assistant", content: [{ type: "text", text }] });
const call = (id: string, argChars: number): M => ({ role: "assistant", content: [{ type: "toolCall", id, name: "lookup", arguments: { q: "x".repeat(argChars) } }] });
const result = (id: string, n: number): M => ({ role: "toolResult", toolCallId: id, content: [{ type: "text", text: "r".repeat(n) }] });
const system = (): M => ({ role: "system", content: "be brief" });
const textOf = (m: M): string => (typeof m.content === "string" ? m.content : (m.content as { text?: string }[]).map((c) => c.text ?? "").join(""));
const total = (ms: M[]) => ms.reduce((n, m) => n + tokensOf(m), 0);

/** A conversation: earlier turns (a question, optional tool exchange, an answer), then the latest question and this turn's tool exchange. */
const conversation = fc.record({
  turns: fc.array(fc.record({ q: fc.integer({ min: 1, max: 5_000 }), a: fc.integer({ min: 0, max: 6_000 }) }), { maxLength: 5 }),
  latest: fc.integer({ min: 1, max: 6_000 }),
  tail: fc.array(fc.record({ args: fc.integer({ min: 0, max: 400 }), out: fc.integer({ min: 0, max: 5_000 }) }), { maxLength: 3 }),
  budget: fc.integer({ min: 1, max: 5_000 }),
});
type Conv = { turns: { q: number; a: number }[]; latest: number; tail: { args: number; out: number }[]; budget: number };
const build = (t: Conv): { messages: M[]; latestUser: number } => {
  const messages: M[] = [system()];
  t.turns.forEach((turn, i) => messages.push(user(`Q${i}:`.padEnd(turn.q, "q")), assistant(`A${i}:`.padEnd(turn.a + 3, "a"))));
  // With no earlier turn the latest user message IS the first one (a single-turn run).
  const latestUser = messages.length;
  messages.push(user("LATEST:".padEnd(t.latest, "l")));
  t.tail.forEach((u, i) => messages.push(call(`c${i}`, u.args), result(`c${i}`, u.out)));
  return { messages, latestUser };
};

describe("fitTurn in a conversation", () => {
  it("property: in any transcript that fits successfully, the latest user message survives with at least its head floor, tool calls stay paired with their results and the turn still ends with this turn's exchange", () => {
    fc.assert(
      fc.property(conversation, (t) => {
        const { messages, latestUser } = build(t);
        const fit = fitTurn(messages, t.budget);
        if ("tooLarge" in fit) return;
        expect(total(fit.messages)).toBeLessThanOrEqual(t.budget);
        const latest = fit.messages.filter((m) => m.role === "user").at(-1)!;
        expect(textOf(latest).startsWith(textOf(messages[latestUser]!).slice(0, TASK_HEAD_FLOOR_CHARS))).toBe(true);
        const ids = fit.messages.flatMap((m) => (Array.isArray(m.content) ? (m.content as { type?: string; id?: string }[]).filter((c) => c.type === "toolCall").map((c) => c.id) : []));
        expect(ids.sort()).toEqual(fit.messages.filter((m) => m.role === "toolResult").map((m) => m.toolCallId).sort());
        if (t.tail.length > 0) expect(fit.messages.at(-1)!.role).toBe("toolResult");
      }),
      { numRuns: 500 },
    );
  });

  it("property: every successful fit is whole question/answer pairs (a contiguous suffix of the earlier turns), then the latest user message, then this turn's units", () => {
    fc.assert(
      fc.property(conversation, (t) => {
        const { messages } = build(t);
        const fit = fitTurn(messages, t.budget);
        if ("tooLarge" in fit) return;
        const kept = fit.messages.filter((m) => m.role !== "system");
        const at = kept.findIndex((m) => m.role === "user" && textOf(m).startsWith("LATEST:"));
        expect(at).toBeGreaterThanOrEqual(0);
        // Before the latest question: pairs, each answer directly after its own question, consecutive and ending at the newest earlier turn.
        const before = kept.slice(0, at);
        expect(before.length % 2).toBe(0);
        const turns = t.turns.length;
        const firstKept = turns - before.length / 2;
        for (let i = 0; i < before.length; i += 2) {
          const n = firstKept + i / 2;
          expect(before[i]!.role).toBe("user");
          expect(textOf(before[i]!).startsWith(`Q${n}:`)).toBe(true);
          expect(before[i + 1]!.role).toBe("assistant");
          expect(textOf(before[i + 1]!).startsWith(`A${n}:`)).toBe(true);
        }
        // After it: this turn's exchanges, whole (a call and its result), the newest ones.
        const after = kept.slice(at + 1);
        expect(after.length % 2).toBe(0);
        const firstTail = t.tail.length - after.length / 2;
        for (let i = 0; i < after.length; i += 2) {
          const id = `c${firstTail + i / 2}`;
          expect((after[i]!.content as { id?: string }[])[0]!.id).toBe(id);
          expect(after[i + 1]!.toolCallId).toBe(id);
        }
        // Nothing but a question opens the conversation.
        expect(kept[0]!.role).toBe("user");
      }),
      { numRuns: 500 },
    );
  });

  it("property: what is kept is a subsequence of the transcript (nothing reordered), with the system message first", () => {
    fc.assert(
      fc.property(conversation, (t) => {
        const { messages } = build(t);
        const fit = fitTurn(messages, t.budget);
        if ("tooLarge" in fit) return;
        let at = 0;
        for (const kept of fit.messages) {
          const found = messages.findIndex((m, i) => i >= at && m.role === kept.role && (m.toolCallId === kept.toolCallId) && JSON.stringify(m.content).slice(0, 12) === JSON.stringify(kept.content).slice(0, 12));
          expect(found).toBeGreaterThanOrEqual(at);
          at = found + 1;
        }
        expect(fit.messages[0]!.role).toBe("system");
      }),
      { numRuns: 300 },
    );
  });

  it("a tight budget drops the older turns whole, answer with question, and keeps the latest question intact, including under this turn's large tool result", () => {
    const messages = [system(), user("first question"), assistant("a".repeat(6_000)), user("second question, please"), call("c0", 20), result("c0", 20_000)];
    const fit = fitTurn(messages, 1_500);
    if ("tooLarge" in fit) throw new Error("expected a fit");
    expect(fit.messages.filter((m) => m.role === "user").map(textOf)).toEqual(["second question, please"]); // the first question went with its answer
    expect(fit.messages.some((m) => m.role === "assistant" && textOf(m).startsWith("aaa"))).toBe(false);
    expect(fit.truncated).toBe(true);
    expect(total(fit.messages)).toBeLessThanOrEqual(1_500);
  });

  it("with no tool exchange yet, an oversized earlier answer is dropped with its question rather than failing the run, and the new question is kept", () => {
    const messages = [system(), user("first question"), assistant("a".repeat(30_000)), user("and now?")];
    const fit = fitTurn(messages, 800);
    if ("tooLarge" in fit) throw new Error("expected a fit");
    expect(fit.messages.map(textOf)).toEqual(["be brief", "and now?"]);
  });

  it("an earlier turn that fits stays, whole, in front of the latest question", () => {
    const messages = [system(), user("first question"), assistant("first answer"), user("L".repeat(6_000))];
    const fit = fitTurn(messages, 2_000);
    if ("tooLarge" in fit) throw new Error("expected a fit");
    expect(fit.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(textOf(fit.messages[1]!)).toBe("first question");
    expect(textOf(fit.messages[3]!).startsWith("L".repeat(TASK_HEAD_FLOOR_CHARS))).toBe(true);
  });

  it("only the latest question is pinned: it is cut to its head floor when it alone is too big, the first question is not kept for the task's sake", () => {
    const messages = [system(), user("F".repeat(6_000)), assistant("ok"), user("L".repeat(6_000))];
    const fit = fitTurn(messages, 700);
    if ("tooLarge" in fit) throw new Error("expected a fit");
    expect(fit.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(textOf(fit.messages[1]!).startsWith("L".repeat(TASK_HEAD_FLOOR_CHARS))).toBe(true);
  });

  it("when the latest question's head plus the newest exchange cannot fit the budget, the fit says so instead of cutting them", () => {
    const messages = [system(), user("F".repeat(6_000)), assistant("ok"), user("L".repeat(6_000))];
    expect(fitTurn(messages, 500)).toEqual({ tooLarge: true });
  });

  describe("no assistant message follows a user message it did not answer", () => {
    const probe = (): M[] => [user("Q1"), assistant("A1"), user("Q2:".padEnd(4_000, "q")), assistant("A2 short"), user("Q3 latest")];
    /** The answer each question was given in the transcript. */
    const answerOf: Record<string, string> = { Q1: "A1", "Q2:": "A2 short" };
    const unanswered = (messages: M[]): string[] => {
      const bad: string[] = [];
      messages.forEach((m, i) => {
        if (m.role !== "assistant") return;
        const asked = messages[i - 1];
        const question = asked?.role === "user" ? Object.keys(answerOf).find((q) => textOf(asked).startsWith(q)) : undefined;
        if (question === undefined || answerOf[question] !== textOf(m)) bad.push(textOf(m));
      });
      return bad;
    };

    it.each([300, 1_100])("budget %i", (budget) => {
      const messages = probe();
      expect(total(messages)).toBeGreaterThan(budget);
      const fit = fitTurn(messages, budget);
      if ("tooLarge" in fit) throw new Error("expected a fit");
      expect(unanswered(fit.messages)).toEqual([]);
      expect(fit.messages[0]!.role).toBe("user");
      expect(textOf(fit.messages.at(-1)!)).toBe("Q3 latest");
    });
  });

  it("a single-turn transcript (the first user message is the latest) behaves as before", () => {
    const messages = [system(), user("T".repeat(5_000)), call("a", 10), result("a", 8_000), call("b", 10), result("b", 3_000)];
    const fit = fitTurn(messages, 2_000);
    if ("tooLarge" in fit) throw new Error("expected a fit");
    expect(textOf(fit.messages[1]!)).toBe("T".repeat(5_000));
    expect(fit.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "toolResult"]);
  });
});
