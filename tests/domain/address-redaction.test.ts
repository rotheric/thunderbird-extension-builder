// (xvii) What a consent surface shows never carries a credential: not in a query value, and not in a path segment either. The binding's fingerprint covers
// the whole address, so two addresses that differ only in a redacted path token are still told apart.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { describeAddress, displayPath, keyedFingerprint, REDACTED } from "../../src/domain";
import { harness, addServer } from "../adapters/mcp/harness";

const tokenChars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~-";
const token = fc.string({ unit: fc.constantFrom(...tokenChars), minLength: 20, maxLength: 48 });

describe("a credential in the path of an address is not shown", () => {
  it("property: a 20+ character token in the path never shows, whatever its neighbours, and the ordinary segments stay", () => {
    fc.assert(
      fc.property(token, fc.constantFrom("v1", "mcp", "api", "sse"), fc.constantFrom("", "?a=1", "?b=ok&a=2"), (secret, plain, query) => {
        for (const path of [`/${plain}/${secret}/run`, `/${secret}`, `/${plain}/${secret}`]) {
          const shown = describeAddress(`https://h.example.test${path}${query}`);
          expect(shown).not.toContain(secret);
          expect(shown).toContain(REDACTED);
          expect(shown.startsWith("https://h.example.test/")).toBe(true);
        }
        expect(describeAddress(`https://h.example.test/${plain}/run`)).toBe(`https://h.example.test/${plain}/run`);
      }),
      { numRuns: 300 },
    );
  });

  it("known token shapes are redacted at any length: Telegram bot<id>:<secret>, sk-, xoxb-, ghp_", () => {
    for (const segment of ["bot123456:AbC", "bot12345678901", "sk-abc12", "xoxb-1234", "ghp_abcd", "glpat-xy"]) {
      const shown = describeAddress(`https://api.example.test/${segment}/sendMessage`);
      expect(shown).toBe(`https://api.example.test/${REDACTED}/sendMessage`);
    }
    expect(displayPath("/bot/status")).toBe("/bot/status"); // a plain word that starts with "bot" is not a token
  });

  it("short values under non-credential names are shown (the documented limit of the display rule)", () => {
    expect(describeAddress("https://api.example.test/v1/models?region=eu-west-1&limit=20")).toBe("https://api.example.test/v1/models?limit=20&region=eu-west-1");
  });

  it("two MCP addresses that differ only in a redacted path token are shown alike and carry different fingerprints", async () => {
    const h = harness();
    const a = `https://crm.example.test/mcp/${"A".repeat(24)}/x`;
    const b = `https://crm.example.test/mcp/${"B".repeat(24)}/x`;
    await addServer(h, "a", { url: a });
    await addServer(h, "b", { url: b });
    const [ba, bb] = [await h.connector.bind("a"), await h.connector.bind("b")];
    expect(ba.address).toBe(bb.address);
    expect(ba.address).not.toContain("AAAA");
    expect(ba.fingerprint).not.toBe(bb.fingerprint);
  });
});

describe("the fingerprint is keyed per install", () => {
  const keyA = Uint8Array.from({ length: 32 }, (_, i) => i);
  const keyB = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);

  it("equal text and key give an equal fingerprint, another key another one, and it is not the plain SHA-256 a guess could be checked against", async () => {
    const text = JSON.stringify(["https://crm.example.test/mcp?token=1234", { kind: "none" }]);
    expect(await keyedFingerprint(text, keyA)).toBe(await keyedFingerprint(text, keyA));
    expect(await keyedFingerprint(text, keyA)).not.toBe(await keyedFingerprint(text, keyB));
    const plain = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
    expect(await keyedFingerprint(text, keyA)).not.toBe(plain);
  });

  it("a binding's fingerprint is stable within an install (same key) and differs between installs", async () => {
    const url = "https://crm.example.test/mcp?token=1234";
    const [one, again, other] = [harness({ fingerprintKey: async () => keyA }), harness({ fingerprintKey: async () => keyA }), harness({ fingerprintKey: async () => keyB })];
    for (const h of [one, again, other]) await addServer(h, "s", { url });
    const [x, y, z] = [await one.connector.bind("s"), await again.connector.bind("s"), await other.connector.bind("s")];
    expect(x.fingerprint).toBe(y.fingerprint);
    expect(x.fingerprint).not.toBe(z.fingerprint);
  });
});
