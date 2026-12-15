/** JSON Schema (draft 2020-12 / 7) for a tool's input. Plain data, never a validator instance. */
export type JsonSchema = Record<string, unknown>;

export interface SchemaValidationError {
  /** JSON Pointer-ish location of the offending value, e.g. `/limit`. */
  path: string;
  keyword: string;
  message: string;
}

export type SchemaValidation = { ok: true; value: unknown } | { ok: false; errors: SchemaValidationError[] };

/**
 * The CSP-safe JSON Schema validator (ADR-001): closure-based, no `new Function`. Tool input schemas,
 * internal and MCP-discovered, are validated through this port. Arguments are coerced first the way
 * models send them ("42" for a number, null for an omitted optional).
 *
 * Contract: one configuration, identical to the one Pi's agent loop uses for tool arguments, including
 * the `format` assertions (`uuid`, `email`, `date-time`, ...). A value this port accepts is a value the
 * agent loop accepts, and the other way round (tests/adapters/pi/schema-validator.test.ts pins it).
 */
export interface JsonSchemaValidator {
  validate(schema: JsonSchema, value: unknown): SchemaValidation;
  /**
   * Checks the *structure* of a schema against a JSON Schema meta-schema (keyword types: `required` is an array of strings,
   * `properties` an object of schemas, `type` a known type name, ...), without coercion. An empty result means well-formed.
   * Compiling alone does not catch `{type: "object", required: "query"}`; registration runs this first.
   */
  checkSchema(schema: JsonSchema): SchemaValidationError[];
}
