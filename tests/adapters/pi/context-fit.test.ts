import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { TASK_HEAD_FLOOR_CHARS, fitTurn, tokensOf } from "../../../src/adapters/pi/context-fit";
import { CHARS_PER_TOKEN } from "../../../src/adapters/models";

describe("Message retention", () => {
  // The per-turn transcript fit: the task head survives every successful fit, and a successful fit is never over budget.


  interface M {
    role: string;
    content: unknown;
    toolCallId?: string;
  }
  const task = (n: number): M => ({ role: "user", content: "T".repeat(n) });
  const call = (id: string, argChars: number): M => ({ role: "assistant", content: [{ type: "toolCall", id, name: "lookup", arguments: { q: "x".repeat(argChars) } }] });
  const result = (id: string, n: number): M => ({ role: "toolResult", toolCallId: id, content: [{ type: "text", text: "r".repeat(n) }] });
  const textOf = (m: M): string => (typeof m.content === "string" ? m.content : (m.content as { text?: string }[]).map((c) => c.text ?? "").join(""));
  const total = (ms: M[]) => ms.reduce((n, m) => n + tokensOf(m), 0);

  const transcript = fc.record({
    taskChars: fc.integer({ min: 0, max: 9_000 }),
    units: fc.array(fc.record({ args: fc.integer({ min: 0, max: 600 }), out: fc.integer({ min: 0, max: 6_000 }) }), { maxLength: 6 }),
    budget: fc.integer({ min: 1, max: 4_000 }),
  });
  const build = (t: { taskChars: number; units: { args: number; out: number }[] }): M[] => [task(t.taskChars), ...t.units.flatMap((u, i) => [call(`c${i}`, u.args), result(`c${i}`, u.out)])];

  describe("fitTurn", () => {
    it(`property: a successful fit is within budget, keeps the task head (${TASK_HEAD_FLOOR_CHARS} chars) and keeps tool calls paired with their results`, () => {
      fc.assert(
        fc.property(transcript, (t) => {
          const messages = build(t);
          const fit = fitTurn(messages, t.budget);
          if ("tooLarge" in fit) return;
          expect(total(fit.messages)).toBeLessThanOrEqual(t.budget);
          const head = textOf(messages[0]!).slice(0, TASK_HEAD_FLOOR_CHARS);
          expect(textOf(fit.messages[0]!).startsWith(head)).toBe(true);
          const calls = fit.messages.flatMap((m) => (m.role === "assistant" ? ((m.content as { id: string }[]).map((c) => c.id)) : []));
          const answers = fit.messages.filter((m) => m.role === "toolResult").map((m) => m.toolCallId);
          expect(calls.sort()).toEqual(answers.sort());
          if (t.units.length > 0) expect(fit.messages.at(-1)!.role).toBe("toolResult"); // the newest unit is kept
        }),
        { numRuns: 400 },
      );
    });

    it("property: what fits is returned as it is, and tooLarge happens only when something pinned cannot be cut", () => {
      fc.assert(
        fc.property(transcript, (t) => {
          const messages = build(t);
          const fit = fitTurn(messages, t.budget);
          if (total(messages) <= t.budget) {
            expect(fit).toEqual({ messages, truncated: false });
            return;
          }
          if ("tooLarge" in fit) {
            // the floor of the task plus the newest unit's arguments (the parts that are never cut) really exceed the budget
            const last = t.units.at(-1);
            const floor = tokensOf({ role: "user", content: "T".repeat(Math.min(t.taskChars, TASK_HEAD_FLOOR_CHARS)) }) + (last ? tokensOf(call("c", last.args)) + tokensOf(result("c", 0)) : 0);
            expect(floor).toBeGreaterThan(t.budget - 40); // the markers of the cut parts account for the slack
          }
        }),
        { numRuns: 400 },
      );
    });

    it("the task is cut last: tool results give way first, and the task keeps its whole text while they can", () => {
      const messages = [task(5_000), call("a", 10), result("a", 8_000), call("b", 10), result("b", 3_000)];
      const fit = fitTurn(messages, 2_000);
      if ("tooLarge" in fit) throw new Error("expected a fit");
      expect(textOf(fit.messages[0]!)).toBe("T".repeat(5_000));
      expect(fit.truncated).toBe(true);
      expect(fit.messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult"]);
    });

    it("the task is cut to its floor and no further; if floor + the newest unit cannot fit, tooLarge", () => {
      const messages = [task(9_000), call("a", 10), result("a", 200)];
      const fit = fitTurn(messages, 700); // the floor alone is ~573 tokens + the unit
      if ("tooLarge" in fit) throw new Error("expected a fit");
      expect(textOf(fit.messages[0]!).startsWith("T".repeat(TASK_HEAD_FLOOR_CHARS))).toBe(true);
      expect(textOf(fit.messages[0]!).length).toBeLessThan(9_000);
      expect(fitTurn(messages, 300)).toEqual({ tooLarge: true });
    });

    it("oversized pinned tool-call arguments: tooLarge, never an oversized transcript", () => {
      expect(fitTurn([task(10), call("a", 20_000), result("a", 10)], 1_000)).toEqual({ tooLarge: true });
    });
  });
});

describe("Transcript accounting", () => {
  // Gate remediation, round 3: the replayed thinking blocks (content and signature) count in the transcript estimate.


  interface M {
    role: string;
    content: unknown;
    toolCallId?: string;
  }
  const task: M = { role: "user", content: "find my mail" };
  const thinking = (chars: number, signatureChars: number, redacted = false) => ({ type: "thinking", thinking: redacted ? "" : "t".repeat(chars), thinkingSignature: "s".repeat(signatureChars), ...(redacted ? { redacted: true } : {}) });
  const turn = (id: string, think: ReturnType<typeof thinking>): M[] => [
    { role: "assistant", content: [think, { type: "toolCall", id, name: "lookup", arguments: { q: "x" } }] },
    { role: "toolResult", toolCallId: id, content: [{ type: "text", text: "ok" }] },
  ];
  /** The cost of a transcript from its raw character counts, independent of the module's own estimate. */
  const charTokens = (ms: M[]): number =>
    ms.reduce((n, m) => {
      const parts = Array.isArray(m.content) ? (m.content as Record<string, unknown>[]) : [{ type: "text", text: m.content }];
      const chars = parts.reduce((c, p) => c + (p.type === "thinking" ? String(p.thinking ?? "").length + String(p.thinkingSignature ?? "").length : p.type === "toolCall" ? String(p.name).length + JSON.stringify(p.arguments).length : String(p.text ?? "").length), 0);
      return n + Math.ceil(chars / CHARS_PER_TOKEN) + 4;
    }, 0);

  describe("replayed thinking blocks are counted", () => {
    it("an assistant message's cost includes its thinking content and its signature", () => {
      const [assistant] = turn("c1", thinking(7_000, 3_500));
      expect(tokensOf(assistant!)).toBeGreaterThanOrEqual(Math.ceil(10_500 / CHARS_PER_TOKEN));
    });

    it("a redacted thinking block costs its opaque payload (the signature)", () => {
      const [assistant] = turn("c1", thinking(0, 7_000, true));
      expect(tokensOf(assistant!)).toBeGreaterThanOrEqual(Math.ceil(7_000 / CHARS_PER_TOKEN));
    });

    it("a transcript that is small except for its thinking blocks is cut: older units go whole, the tool pairs stay intact, and what is kept fits", () => {
      const messages = [task, ...turn("c1", thinking(6_000, 1_000)), ...turn("c2", thinking(6_000, 1_000)), ...turn("c3", thinking(6_000, 1_000)), ...turn("c4", thinking(600, 100))];
      const budget = Math.ceil(9_000 / CHARS_PER_TOKEN); // room for the task and the two newest units, not for four
      const fit = fitTurn(messages, budget);
      if ("tooLarge" in fit) throw new Error("expected a fit");
      expect(fit.truncated).toBe(true);
      expect(charTokens(fit.messages)).toBeLessThanOrEqual(budget);
      const calls = fit.messages.filter((m) => m.role === "assistant").map((m) => (m.content as { type: string; id?: string }[]).find((c) => c.type === "toolCall")!.id);
      const answers = fit.messages.filter((m) => m.role === "toolResult").map((m) => m.toolCallId);
      expect(calls).toEqual(answers);
      expect(calls).toContain("c4"); // the newest unit is kept
      expect(calls).not.toContain("c1"); // the oldest went first
      expect(fit.messages[0]).toBe(task);
    });

    it("when the newest unit's thinking alone cannot fit, the fit says so instead of sending an oversized request", () => {
      expect(fitTurn([task, ...turn("c1", thinking(40_000, 0))], 500)).toEqual({ tooLarge: true });
    });

    it("property: with thinking blocks of any size a successful fit is within the budget, by raw character count", () => {
      const unit = fc.record({ think: fc.integer({ min: 0, max: 3_000 }), sig: fc.integer({ min: 0, max: 1_500 }), redacted: fc.boolean() });
      fc.assert(
        fc.property(fc.array(unit, { maxLength: 6 }), fc.integer({ min: 50, max: 4_000 }), (units, budget) => {
          const messages = [task, ...units.flatMap((u, i) => turn(`c${i}`, thinking(u.think, u.sig, u.redacted)))];
          const fit = fitTurn(messages, budget);
          if ("tooLarge" in fit) return;
          expect(charTokens(fit.messages)).toBeLessThanOrEqual(budget);
          expect(fit.messages.filter((m) => m.role === "assistant")).toHaveLength(fit.messages.filter((m) => m.role === "toolResult").length);
        }),
        { numRuns: 300 },
      );
    });
  });
});
