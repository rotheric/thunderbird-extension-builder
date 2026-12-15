import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createJsonSchemaValidator } from "../../../src/adapters/pi";
import { anthropicSchema } from "../../../src/adapters/pi/payload";

describe("Schema conversion", () => {
  // Gate remediation, round 3: a schema the Anthropic transform cannot carry faithfully has no native form (undefined, so the
  // executor falls back to prompt+validate); `$ref`s are found by walking the schema as a schema.


  type Schema = Record<string, unknown>;
  const root = (properties: Schema, extra: Schema = {}): Schema => ({ type: "object", properties, ...extra });
  const str = { type: "string" };

  describe("shapes the transform cannot carry faithfully have no native form", () => {
    it.each<[string, Schema]>([
      ["required names a key that is not in properties", root({ a: str }, { required: ["a", "b"] })],
      ["required with no properties at all", { type: "object", required: ["a"], additionalProperties: false }],
      ["required that is not a list", root({ a: str }, { required: "a" })],
      ["a non-primitive enum", root({ p: { enum: [{ k: 1 }, { k: 2 }] } })],
      ["an enum that is not a list", root({ p: { enum: "x" } })],
      ["a non-primitive const", root({ p: { const: { k: 1 } } })],
      ["not", root({ s: { type: "string", not: { const: "x" } } })],
      ["contains", root({ l: { type: "array", items: str, contains: { const: "x" } } })],
      ["patternProperties", root({ m: { type: "object", properties: { a: str }, patternProperties: { "^x": str } } })],
      ["propertyNames", root({ m: { type: "object", properties: { a: str }, propertyNames: { pattern: "^a" } } })],
      ["dependentSchemas", root({ a: str, b: str }, { dependentSchemas: { a: { required: ["b"] } } })],
      ["unevaluatedProperties", root({ a: str }, { unevaluatedProperties: false })],
      ["unevaluatedItems", root({ l: { type: "array", items: str, unevaluatedItems: false } })],
      ["if/then/else at the root", root({ t: str, v: { type: "number" } }, { if: { properties: { t: { const: "x" } } }, then: { required: ["v"] }, else: { required: [] } })],
      ["then without if, nested", root({ o: { type: "object", properties: { v: { type: "number" } }, then: { required: ["v"] } } })],
      ["an unknown keyword", root({ s: { type: "string", "x-vendor": 1 } })],
      ["a documented-elsewhere keyword the provider does not list (contentEncoding)", root({ s: { type: "string", contentEncoding: "base64" } })],
      ["readOnly", root({ s: { type: "string", readOnly: true } })],
    ])("%s: undefined", (_name, schema) => {
      expect(anthropicSchema(schema)).toBeUndefined();
    });

    it("a property or definition NAMED like an unsupported keyword is just a name", () => {
      const sent = anthropicSchema(root({ not: str, if: str, enum: str, required: str, contains: str }, { required: ["not", "if"] }));
      expect(sent).toMatchObject({ properties: { not: str, if: str, enum: str, required: str, contains: str }, required: ["not", "if"], additionalProperties: false });
    });

    it("oneOf: rewritten to anyOf when the branches differ by type", () => {
      expect(anthropicSchema(root({ v: { oneOf: [{ type: "string" }, { type: "integer" }, { type: "null" }, { type: ["boolean", "array"], items: str }] } }))).toMatchObject({
        properties: { v: { anyOf: [{ type: "string" }, { type: "integer" }, { type: "null" }, { type: ["boolean", "array"], items: str }] } },
      });
    });

    it("oneOf: rewritten to anyOf when the branches differ by const (or a const against a type that excludes it)", () => {
      expect(anthropicSchema(root({ v: { oneOf: [{ const: "a" }, { const: "b" }, { type: "integer" }] } }))).toMatchObject({ properties: { v: { anyOf: [{ const: "a" }, { const: "b" }, { type: "integer" }] } } });
    });

    it.each<[string, unknown[]]>([
      ["the same type with different constraints", [{ type: "string" }, { type: "string", format: "email" }]],
      ["integer against number (every integer is a number)", [{ type: "integer" }, { type: "number" }]],
      ["two objects", [{ type: "object", properties: { a: str }, required: ["a"] }, { type: "object", properties: { b: str }, required: ["b"] }]],
      ["a $ref branch", [{ $ref: "#/$defs/x" }, { type: "string" }]],
      ["a branch that names neither type nor const", [{ type: "string" }, { minLength: 1 }]],
      ["the same const twice", [{ const: "a" }, { const: "a" }]],
      ["a type and a const of that type", [{ type: "string" }, { const: "a" }]],
      ["oneOf that is not a list", "nope" as unknown as unknown[]],
    ])("oneOf over %s: undefined", (_name, oneOf) => {
      expect(anthropicSchema(root({ v: { oneOf } }, { $defs: { x: str } }))).toBeUndefined();
    });
  });

  describe("$ref checks look at schema positions, not at names", () => {
    it.each(["default", "enum", "const", "examples", "$defs", "definitions", "properties", "items"])("a property named %s holding a missing $ref is refused", (name) => {
      expect(anthropicSchema(root({ [name]: { $ref: "#/$defs/missing" } }))).toBeUndefined();
    });

    it("a property named default that holds a recursive $ref is refused", () => {
      expect(anthropicSchema(root({ default: { $ref: "#/$defs/n" } }, { $defs: { n: { type: "object", properties: { default: { $ref: "#/$defs/n" } } } } }))).toBeUndefined();
    });

    it("a property named default that holds a valid local $ref is kept", () => {
      expect(anthropicSchema(root({ default: { $ref: "#/$defs/s" } }, { $defs: { s: str } }))).toMatchObject({ properties: { default: { $ref: "#/$defs/s" } }, $defs: { s: str } });
    });

    it("a $ref-looking value inside default/examples/enum/const is data, not a reference", () => {
      const sent = anthropicSchema(root({ p: { type: "object", properties: { x: str }, default: { $ref: "#/$defs/missing" }, examples: [{ $ref: "#/$defs/missing" }] }, q: { enum: ["#/$defs/missing"] } }));
      expect(sent).toBeDefined();
    });

    it("a definition NAMED default is followed", () => {
      expect(anthropicSchema(root({ p: { $ref: "#/$defs/default" } }, { $defs: { default: { type: "object", properties: { n: { $ref: "#/$defs/gone" } } } } }))).toBeUndefined();
    });
  });

  describe("property: a value valid under the original schema is valid under the transformed one", () => {
    const validator = createJsonSchemaValidator();
    interface Witnessed {
      schema: Schema;
      value: unknown;
    }
    const alnum = fc.stringMatching(/^[a-z]{0,8}$/);
    const leaf: fc.Arbitrary<Witnessed> = fc.oneof(
      fc.tuple(fc.integer({ min: -50, max: 50 }), fc.nat(5), fc.nat(5)).map(([n, a, b]) => ({ schema: { type: "integer", minimum: n - a, maximum: n + b, multipleOf: 1 }, value: n })),
      alnum.chain((s) => fc.tuple(fc.constant(s), fc.nat(s.length), fc.nat(4), fc.boolean()).map(([v, lo, hi, patterned]) => ({ schema: { type: "string", minLength: lo, maxLength: v.length + hi, ...(patterned ? { pattern: "^[a-z]*$" } : {}) }, value: v }))),
      alnum.map((s) => ({ schema: { enum: [s, "other", 3] }, value: s })),
      alnum.map((s) => ({ schema: { const: s }, value: s })),
      fc.boolean().map((b) => ({ schema: { type: "boolean" }, value: b })),
      fc.constant({ schema: { type: ["string", "null"] }, value: null }),
      fc.constant({ schema: { type: "number", exclusiveMinimum: 0 }, value: 1.5 }),
    );
    const tree: fc.Arbitrary<Witnessed> = fc.letrec<{ node: Witnessed }>((tie) => ({
      node: fc.oneof(
        { maxDepth: 3, depthIdentifier: "d" },
        leaf,
        // an array of the node; one element or none
        fc.tuple(tie("node"), fc.boolean(), fc.constantFrom(0, 1)).map(([n, one, minItems]) => ({ schema: { type: "array", items: n.schema, minItems: one ? minItems : 0, maxItems: 3, uniqueItems: true }, value: one ? [n.value] : [] })),
        // an object of up to three named fields; the required ones are a subset of the declared
        fc.dictionary(fc.constantFrom("a", "b", "c", "default", "not"), tie("node"), { minKeys: 1, maxKeys: 3 }).chain((fields) =>
          fc.subarray(Object.keys(fields)).map((required) => ({
            schema: { type: "object", properties: Object.fromEntries(Object.entries(fields).map(([k, w]) => [k, w.schema])), required, additionalProperties: required.length % 2 === 0 },
            value: Object.fromEntries(Object.entries(fields).map(([k, w]) => [k, w.value])),
          })),
        ),
        // composition, some of which the transform must refuse: the property only speaks about the schemas it accepts
        fc.tuple(tie("node"), leaf).map(([n, other]) => ({ schema: { oneOf: [n.schema, other.schema] }, value: n.value })),
        fc.tuple(tie("node"), leaf).map(([n, other]) => ({ schema: { anyOf: [n.schema, other.schema] }, value: n.value })),
        fc.tuple(tie("node")).map(([n]) => ({ schema: { oneOf: [{ type: "string", const: "tag" }, { type: "integer" }, n.schema] }, value: n.value })),
        fc.tuple(tie("node")).map(([n]) => ({ schema: { allOf: [n.schema], description: "wrapped" }, value: n.value })),
        fc.tuple(tie("node")).map(([n]) => ({ schema: { ...n.schema, not: { const: "never-this" } }, value: n.value })),
      ),
    })).node;
    const rootSchema = fc.dictionary(fc.constantFrom("a", "b", "c"), tree, { minKeys: 1, maxKeys: 3 }).chain((fields) =>
      fc.subarray(Object.keys(fields)).map((required) => ({
        schema: { type: "object", properties: Object.fromEntries(Object.entries(fields).map(([k, w]) => [k, w.schema])), required } as Schema,
        value: Object.fromEntries(Object.entries(fields).map(([k, w]) => [k, w.value])),
      })),
    );

    it("whatever the transform accepts keeps at least the witness valid (and the shapes above are refused, not mangled)", () => {
      let accepted = 0;
      let refused = 0;
      fc.assert(
        fc.property(rootSchema, ({ schema, value }) => {
          fc.pre(validator.validate(schema, value).ok); // the witness is a value valid under the original schema
          const sent = anthropicSchema(schema);
          if (sent === undefined) {
            refused++;
            return;
          }
          accepted++;
          const checked = validator.validate(sent, value);
          expect(checked.ok, `${JSON.stringify(schema)} -> ${JSON.stringify(sent)} rejects ${JSON.stringify(value)}`).toBe(true);
        }),
        { numRuns: 600 },
      );
      expect(accepted).toBeGreaterThan(50);
      expect(refused).toBeGreaterThan(20);
    });
  });
});

describe("Provider schema limits", () => {
  // Gate remediation, round 4: tuple schemas (`prefixItems`) and objects whose constraints closing would make unsatisfiable
  // have no native form for Anthropic; the executor then uses prompt+validate.

  type Schema = Record<string, unknown>;
  const str = { type: "string" };
  const root = (properties: Schema, extra: Schema = {}): Schema => ({ type: "object", properties, ...extra });

  describe("prefixItems is not in the provider's documented list: no native form", () => {
    it("a tuple schema falls back", () => {
      expect(anthropicSchema(root({ pair: { type: "array", prefixItems: [str, { type: "number" }], minItems: 2 } }))).toBeUndefined();
    });
    it("a property NAMED prefixItems is just a name", () => {
      expect(anthropicSchema(root({ prefixItems: str }))).toMatchObject({ properties: { prefixItems: str }, additionalProperties: false });
    });
  });

  describe("a constraint that closing the object makes unsatisfiable has no native form", () => {
    it.each<[string, Schema]>([
      ["minProperties above the declared count (open object)", root({ a: str }, { minProperties: 2 })],
      ["minProperties above the declared count, nested", root({ o: root({ a: str, b: str }, { minProperties: 3 }) })],
      ["dependentRequired that requires an undeclared key", root({ a: str }, { dependentRequired: { a: ["extra"] } })],
    ])("%s: undefined", (_name, schema) => {
      expect(anthropicSchema(schema)).toBeUndefined();
    });

    it.each<[string, Schema]>([
      ["minProperties within the declared count", root({ a: str, b: str }, { minProperties: 2 })],
      ["dependentRequired between declared keys", root({ a: str, b: str }, { dependentRequired: { a: ["b"] } })],
      ["an object that is already closed (closing changes nothing)", root({ a: str }, { minProperties: 2, additionalProperties: false })],
    ])("%s: still native", (_name, schema) => {
      expect(anthropicSchema(schema)).toBeDefined();
    });
  });
});
