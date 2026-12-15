// Gate remediation, round 3: the replayed thinking blocks (content and signature) count in the transcript estimate.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CHARS_PER_TOKEN } from "../../../src/adapters/models";
import { fitTurn, tokensOf } from "../../../src/adapters/pi/context-fit";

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
