// AC-MODEL-6: the prompt is cut to the context budget, oldest messages first, never silently; and the pure helpers under it.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { TRUNCATION_MARKER, estimateTokens, fitText, fitToBudget, parseRetryAfter } from "../../../src/adapters/models";
import type { ChatMessage } from "../../../src/domain";

const message = fc.record({ role: fc.constantFrom<"user" | "assistant">("user", "assistant"), text: fc.string({ maxLength: 3000 }) });
const tokensOf = (system: string | undefined, messages: ChatMessage[]) => estimateTokens(system ?? "") + messages.reduce((n, m) => n + estimateTokens(m.text), 0);

describe("fitToBudget", () => {
  it("leaves a request that fits untouched", () => {
    const messages: ChatMessage[] = [{ role: "user", text: "hello" }];
    expect(fitToBudget({ systemPrompt: "s", messages }, 1000, 100)).toEqual({ systemPrompt: "s", messages, truncated: false });
  });

  it("property: the result fits the available budget; it is flagged truncated exactly when something was cut; the newest message always survives (its head)", () => {
    fc.assert(
      fc.property(fc.option(fc.string({ maxLength: 500 }), { nil: undefined }), fc.array(message, { minLength: 1, maxLength: 6 }), fc.integer({ min: 700, max: 4000 }), fc.integer({ min: 0, max: 300 }), (systemPrompt, messages, budget, reserve) => {
        const fit = fitToBudget({ ...(systemPrompt === undefined ? {} : { systemPrompt }), messages }, budget, reserve);
        const available = Math.max(1, budget - reserve);
        if ("tooLarge" in fit) return estimateTokens(systemPrompt ?? "") >= available - estimateTokens(TRUNCATION_MARKER) - 1 || tokensOf(systemPrompt, messages) > available;
        const fitsAlready = tokensOf(systemPrompt, messages) <= available;
        expect(fit.truncated).toBe(!fitsAlready);
        expect(fit.systemPrompt).toBe(systemPrompt);
        if (fitsAlready) return fit.messages === messages;
        expect(tokensOf(fit.systemPrompt, fit.messages)).toBeLessThanOrEqual(available);
        const newest = messages.at(-1)!;
        const kept = fit.messages.at(-1)!;
        return kept.role === newest.role && (kept.text === newest.text || (kept.text.endsWith(TRUNCATION_MARKER) && newest.text.startsWith(kept.text.slice(0, -TRUNCATION_MARKER.length))));
      }),
      { numRuns: 300 },
    );
  });

  it("drops the oldest messages first and keeps the order of the rest", () => {
    const messages: ChatMessage[] = ["first", "second", "third", "fourth"].map((word) => ({ role: "user" as const, text: `${word} ${"x".repeat(700)}` }));
    const fit = fitToBudget({ messages }, 450, 0);
    if ("tooLarge" in fit) throw new Error("fits");
    expect(fit.truncated).toBe(true);
    expect(fit.messages.map((m) => m.text.split(" ")[0])).toEqual(["third", "fourth"]);
  });

  it("is tooLarge when the instructions leave no room", () => {
    expect(fitToBudget({ systemPrompt: "q".repeat(5000), messages: [{ role: "user", text: "hi" }] }, 500, 100)).toEqual({ tooLarge: true });
  });
});

describe("fitToBudget: a reserve that leaves no room for the prompt", () => {
  const messages = [{ role: "user" as const, text: "hi" }];
  it("is tooLarge, never clamped to a one-token prompt, when the reserve equals or exceeds the budget", () => {
    expect(fitToBudget({ messages }, 1024, 2048)).toEqual({ tooLarge: true });
    expect(fitToBudget({ messages }, 1024, 1024)).toEqual({ tooLarge: true });
    expect(fitToBudget({ messages: [] }, 1024, 2048)).toEqual({ tooLarge: true });
  });
  it("one token of room is still a fit", () => {
    expect(fitToBudget({ messages: [{ role: "user", text: "h" }] }, 1025, 1024)).toMatchObject({ truncated: false });
  });
});

describe("fitText", () => {
  it("keeps the head of an over-long text and flags it; leaves a short one alone", () => {
    expect(fitText("short", 100)).toEqual({ text: "short", truncated: false });
    const cut = fitText("abc".repeat(1000), 10);
    expect(cut.truncated).toBe(true);
    expect(cut.text.length).toBeLessThanOrEqual(35);
    expect("abc".repeat(1000).startsWith(cut.text)).toBe(true);
  });
});

describe("parseRetryAfter", () => {
  const headers = (init: Record<string, string>) => new Headers(init);
  it("reads seconds, an HTTP date and retry-after-ms (which wins); absent or garbage is undefined", () => {
    expect(parseRetryAfter(headers({ "retry-after": "7" }))).toBe(7000);
    expect(parseRetryAfter(headers({ "retry-after": "0" }))).toBe(0);
    expect(parseRetryAfter(headers({ "retry-after": "1.5" }))).toBe(1500);
    expect(parseRetryAfter(headers({ "retry-after-ms": "250", "retry-after": "9" }))).toBe(250);
    expect(parseRetryAfter(headers({ "retry-after": new Date(10_000).toUTCString() }), () => 4_000)).toBe(6000);
    expect(parseRetryAfter(headers({ "retry-after": new Date(1_000).toUTCString() }), () => 4_000)).toBe(0);
    for (const bad of ["", "soon", "-3"]) expect(parseRetryAfter(headers({ "retry-after": bad }))).toBeUndefined();
    expect(parseRetryAfter(headers({}))).toBeUndefined();
  });
});
