// The per-turn transcript fit: the task head survives every successful fit, and a successful fit is never over budget.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { TASK_HEAD_FLOOR_CHARS, fitTurn, tokensOf } from "../../../src/adapters/pi/context-fit";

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
