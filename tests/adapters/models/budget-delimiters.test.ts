// A cut to the context budget never emits a partial delimiter: when the room is too small for the whole opening delimiter,
// the truncation marker, the closing delimiter and some content, the answer is tooLarge (context_exceeded).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MIN_CONTENT_CHARS, TRUNCATION_MARKER, estimateTokens, fitToBudget } from "../../../src/adapters/models";
import type { ChatMessage } from "../../../src/domain";

const opening = "<item>\n";
const closing = "\n</item>";
const item = (body: string): ChatMessage => ({ role: "user", text: `${opening}${body}${closing}`, opening, closing });

describe("fitToBudget keeps the item delimiters whole", () => {
  it("room for the marker and the closing delimiter but not for the opening delimiter plus content: tooLarge, no partial <item> tag", () => {
    const tail = TRUNCATION_MARKER + closing;
    // `room` is one token past the tail: before the fix this emitted "<i" + marker + closing.
    for (const extra of [1, 2, 3, 4]) {
      const budget = estimateTokens(tail) + extra;
      expect(fitToBudget({ messages: [item("x".repeat(5000))] }, budget, 0), `extra=${extra}`).toEqual({ tooLarge: true });
    }
  });

  it("with room for the opening delimiter, MIN_CONTENT_CHARS of content, the marker and the closing delimiter it is a fit", () => {
    const needChars = opening.length + MIN_CONTENT_CHARS + TRUNCATION_MARKER.length + closing.length + 1;
    const fit = fitToBudget({ messages: [item("y".repeat(5000))] }, Math.ceil(needChars / 3.5) + 2, 0);
    if ("tooLarge" in fit) throw new Error("expected a fit");
    const text = fit.messages[0]!.text;
    expect(text.startsWith(`${opening}yyyyyyyyyyyyyyyy`)).toBe(true);
    expect(text.endsWith(TRUNCATION_MARKER + closing)).toBe(true);
    expect(fit.truncated).toBe(true);
  });

  it("property: every successful fit keeps a complete opening and closing delimiter on every item, whatever the budget", () => {
    fc.assert(
      fc.property(
        fc.option(fc.string({ maxLength: 300 }), { nil: undefined }),
        fc.array(fc.string({ maxLength: 4000 }), { minLength: 1, maxLength: 5 }),
        fc.integer({ min: 1, max: 2500 }),
        fc.integer({ min: 0, max: 200 }),
        fc.integer({ min: 0, max: 100 }),
        (systemPrompt, bodies, budget, reserve, fixed) => {
          const messages = bodies.map(item);
          const fit = fitToBudget({ ...(systemPrompt === undefined ? {} : { systemPrompt }), messages }, budget, reserve, fixed);
          if ("tooLarge" in fit) return true;
          expect(fit.messages.length).toBeGreaterThan(0);
          for (const m of fit.messages) {
            expect(m.text.startsWith(opening), "opening").toBe(true);
            expect(m.text.endsWith(closing), "closing").toBe(true);
          }
          return true;
        },
      ),
      { numRuns: 1000 },
    );
  });
});
