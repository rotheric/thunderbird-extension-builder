// Gate remediation, round 4: tuple schemas (`prefixItems`) and objects whose constraints closing would make unsatisfiable
// have no native form for Anthropic; the executor then uses prompt+validate.
import { describe, expect, it } from "vitest";
import { anthropicSchema } from "../../../src/adapters/pi/payload";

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
