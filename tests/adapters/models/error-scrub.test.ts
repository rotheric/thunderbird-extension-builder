// A configured credential never reaches a model error, whatever its length: settings accept a key of any length, so the
// error mapping redacts every non-empty one (a 1-character key too), and a key that contains another is cut out whole.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { failureFromTrace, httpFailure, networkFailure, scrub } from "../../../src/adapters/models";

const ctx = (secrets: string[]) => ({ provider: "openai-compatible" as const, secrets });

describe("model errors redact the configured credentials", () => {
  it.each([
    ["a 1-character key", "Q"],
    ["a 3-character key", "Q7z"],
    ["a 4-character key", "Q7zW"],
  ])("%s is redacted in HTTP, network and stream failures", (_name, key) => {
    const detail = `invalid api key ${key} (got ${key})`;
    for (const error of [
      httpFailure(ctx([key]), 401, detail),
      networkFailure(ctx([key]), new Error(detail)),
      failureFromTrace(ctx([key]), { status: 200 }, detail, false),
    ]) {
      expect(error.message).not.toContain(key);
      expect(error.message).toContain("[redacted]");
    }
  });

  it("a key that contains another configured key is removed whole, not around the shorter one", () => {
    expect(scrub("got abcd and ab", ["ab", "abcd"])).toBe("got [redacted] and [redacted]");
  });

  it("the marker text itself is left alone when a short key is one of its letters", () => {
    expect(scrub("bad e", ["e"])).toBe("bad [redacted]");
  });

  it("empty and missing credentials change nothing", () => {
    expect(scrub("nothing secret", ["", undefined])).toBe("nothing secret");
  });

  it("property: no configured credential of any length survives in the scrubbed text", () => {
    const key = fc.string({ minLength: 1, maxLength: 12, unit: fc.constantFrom("Q", "X", "Z", "J", "q", "x", "\\", "$", ".", "*", "(") });
    fc.assert(
      fc.property(fc.array(key, { minLength: 1, maxLength: 3 }), fc.string({ maxLength: 20 }), (keys, around) => {
        const out = scrub(`${around}${keys.join(" ")}${around}`, keys);
        for (const k of keys) expect(out).not.toContain(k);
      }),
    );
  });
});
