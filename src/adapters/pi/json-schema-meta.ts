import type { JsonSchema } from "../../domain";

const ref = (name: string) => ({ $ref: `#/$defs/${name}` });
const nonNegativeInteger = { type: "integer", minimum: 0 };
const schemaArray = { type: "array", minItems: 1, items: ref("schema") };
const schemaMap = { type: "object", additionalProperties: ref("schema") };
const stringArray = { type: "array", items: { type: "string" } };

/**
 * A meta-schema for tool input schemas: the keywords of JSON Schema draft-07 / 2020-12 that Pi's agent loop and the MCP
 * client's tool descriptors actually carry, each with the type the specification gives it. It is data checked by the same
 * closure-based validator as everything else (no `new Function`, no Ajv), without coercion.
 *
 * It is deliberately a *structural* check, not a copy of the official meta-schema (which needs `$dynamicRef`): a keyword
 * with the wrong shape (`required: "query"`, `properties: []`, `type: "objekt"`, `minimum: "5"`) is rejected; keywords it
 * does not know (vendor extensions, `x-...`) pass through, as they do for any validator. TypeBox schemas are plain JSON
 * here (its `Kind` marker is a symbol, not a key) and pass.
 */
export const JSON_SCHEMA_META: JsonSchema = {
  $ref: "#/$defs/schema",
  $defs: {
    schema: {
      anyOf: [
        { type: "boolean" },
        {
          type: "object",
          properties: {
            $id: { type: "string" },
            $schema: { type: "string" },
            $ref: { type: "string" },
            $anchor: { type: "string" },
            $comment: { type: "string" },
            $defs: schemaMap,
            definitions: schemaMap,
            title: { type: "string" },
            description: { type: "string" },
            type: { anyOf: [ref("simpleType"), { type: "array", minItems: 1, uniqueItems: true, items: ref("simpleType") }] },
            enum: { type: "array" },
            properties: schemaMap,
            patternProperties: schemaMap,
            additionalProperties: ref("schema"),
            unevaluatedProperties: ref("schema"),
            propertyNames: ref("schema"),
            required: { type: "array", uniqueItems: true, items: { type: "string" } },
            minProperties: nonNegativeInteger,
            maxProperties: nonNegativeInteger,
            dependentRequired: { type: "object", additionalProperties: stringArray },
            dependentSchemas: schemaMap,
            dependencies: { type: "object", additionalProperties: { anyOf: [ref("schema"), stringArray] } },
            items: { anyOf: [ref("schema"), schemaArray] },
            prefixItems: schemaArray,
            additionalItems: ref("schema"),
            unevaluatedItems: ref("schema"),
            contains: ref("schema"),
            minContains: nonNegativeInteger,
            maxContains: nonNegativeInteger,
            minItems: nonNegativeInteger,
            maxItems: nonNegativeInteger,
            uniqueItems: { type: "boolean" },
            minLength: nonNegativeInteger,
            maxLength: nonNegativeInteger,
            pattern: { type: "string" },
            format: { type: "string" },
            minimum: { type: "number" },
            maximum: { type: "number" },
            exclusiveMinimum: { type: "number" },
            exclusiveMaximum: { type: "number" },
            multipleOf: { type: "number", exclusiveMinimum: 0 },
            allOf: schemaArray,
            anyOf: schemaArray,
            oneOf: schemaArray,
            not: ref("schema"),
            if: ref("schema"),
            then: ref("schema"),
            else: ref("schema"),
            readOnly: { type: "boolean" },
            writeOnly: { type: "boolean" },
            deprecated: { type: "boolean" },
          },
        },
      ],
    },
    simpleType: { enum: ["array", "boolean", "integer", "null", "number", "object", "string"] },
  },
};
