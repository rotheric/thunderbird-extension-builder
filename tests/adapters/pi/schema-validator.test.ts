import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { formats } from "@earendil-works/pi-schema/formats";
import { createJsonSchemaValidator } from "../../../src/adapters/pi";

const schema = {
  type: "object",
  properties: { query: { type: "string", minLength: 1 }, limit: { type: "integer", minimum: 1, maximum: 50 }, tags: { type: "array", items: { type: "string" } } },
  required: ["query"],
  additionalProperties: false,
};

describe("JsonSchemaValidator (pi-schema): the CSP-safe validator ADR-001 chose", () => {
  const v = createJsonSchemaValidator();

  it("accepts a valid value and coerces the way models send arguments", () => {
    expect(v.validate(schema, { query: "inbox", limit: "3", tags: "a" })).toEqual({ ok: true, value: { query: "inbox", limit: 3, tags: ["a"] } });
  });

  it("rejects an invalid value with a path and keyword per error", () => {
    const r = v.validate(schema, { query: "", limit: 0, extra: 1 });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.map((e) => `${e.path}:${e.keyword}`)).toEqual(expect.arrayContaining(["/query:minLength", "/limit:minimum"]));
      expect(r.errors.length).toBeGreaterThanOrEqual(3);
    }
  });

  it("rejects an unresolved $ref instead of fetching it", () => {
    expect(() => v.validate({ $ref: "https://example.invalid/schema.json" }, 1)).not.toThrow();
    expect(v.validate({ $ref: "https://example.invalid/schema.json" }, 1).ok).toBe(false);
  });

  it("property: for any JSON value, a value the schema accepts is returned unchanged by a second pass (idempotent coercion)", () => {
    fc.assert(
      fc.property(fc.record({ query: fc.string({ minLength: 1 }), limit: fc.integer({ min: 1, max: 50 }) }), (value) => {
        const once = v.validate(schema, value);
        expect(once.ok).toBe(true);
        if (once.ok) expect(v.validate(schema, once.value)).toEqual(once);
      }),
    );
  });

  it("property: never throws and never accepts a value of the wrong top-level type", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.constant(null), fc.array(fc.integer())), (value) => {
        const r = v.validate(schema, value);
        expect(r.ok).toBe(false);
      }),
    );
  });

  it("runs with code generation from strings disabled (no new Function / eval)", () => {
    const script = `
      const { compile } = await import("@earendil-works/pi-schema");
      let blocked = false;
      try { new Function("return 1"); } catch { blocked = true; }
      if (!blocked) throw new Error("code generation was not disabled");
      const v = compile({ type: "object", properties: { n: { type: "integer" } }, required: ["n"] }, { coerce: true });
      const ok = v.parse({ n: "7" });
      const bad = v.parse({ n: "x" });
      if (!ok.ok || ok.value.n !== 7 || bad.ok) throw new Error("unexpected result");
      console.log("ok");
    `;
    const r = spawnSync(process.execPath, ["--disallow-code-generation-from-strings", "--input-type=module", "-e", script], { cwd: process.cwd(), encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe("ok");
  });
});

// Carry-over from S2: the validator must be configured exactly like the one Pi's agent loop uses
// (validateToolArguments), formats included; otherwise a tool accepts in the registry what the loop
// rejects, or the other way round.
describe("JsonSchemaValidator parity with Pi's validateToolArguments (formats registry)", () => {
  const v = createJsonSchemaValidator();
  const piResult = (schema: Record<string, unknown>, args: unknown) => {
    try {
      return { ok: true as const, value: validateToolArguments({ name: "t", description: "", parameters: schema } as never, { type: "toolCall", id: "1", name: "t", arguments: args } as never) };
    } catch {
      return { ok: false as const };
    }
  };
  const formatNames = Object.keys(formats);

  it("pi-schema ships format checks (the registry is not empty)", () => {
    expect(formatNames).toEqual(expect.arrayContaining(["uuid", "email", "date-time"]));
  });

  it("rejects 'not-a-uuid' for format uuid, as the agent loop does, and accepts a real uuid", () => {
    const s = { type: "object", properties: { id: { type: "string", format: "uuid" } }, required: ["id"] };
    expect(v.validate(s, { id: "not-a-uuid" }).ok).toBe(false);
    expect(piResult(s, { id: "not-a-uuid" }).ok).toBe(false);
    expect(v.validate(s, { id: "123e4567-e89b-12d3-a456-426614174000" })).toEqual({ ok: true, value: { id: "123e4567-e89b-12d3-a456-426614174000" } });
  });

  it("property: for every registered format and any string, accept/reject and the coerced value equal Pi's", () => {
    const samples = ["", "not-a-uuid", "123e4567-e89b-12d3-a456-426614174000", "a@b.co", "a@", "2026-12-14T08:43:56Z", "2026-13-40", "https://example.com/x", "::1", "127.0.0.1", "999.1.1.1", "P1D"];
    fc.assert(
      fc.property(fc.constantFrom(...formatNames), fc.oneof(fc.constantFrom(...samples), fc.string()), (format, text) => {
        const schema = { type: "object", properties: { v: { type: "string", format } }, required: ["v"] };
        const ours = v.validate(schema, { v: text });
        const pi = piResult(schema, { v: text });
        expect(ours.ok, `${format} ${JSON.stringify(text)}`).toBe(pi.ok);
        if (ours.ok && pi.ok) expect(ours.value).toEqual(pi.value);
      }),
      { numRuns: 400 },
    );
  });

  it("agrees with Pi on coercion next to a format (number from string, single value to array)", () => {
    const s = { type: "object", properties: { n: { type: "integer" }, ids: { type: "array", items: { type: "string", format: "uuid" } } }, required: ["n", "ids"] };
    const good = { n: "3", ids: "123e4567-e89b-12d3-a456-426614174000" };
    const bad = { n: "3", ids: ["x"] };
    for (const input of [good, bad]) {
      const ours = v.validate(s, input);
      const pi = piResult(s, input);
      expect(ours.ok).toBe(pi.ok);
      if (ours.ok && pi.ok) expect(ours.value).toEqual(pi.value);
    }
  });
});
