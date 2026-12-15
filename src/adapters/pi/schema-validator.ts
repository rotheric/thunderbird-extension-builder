import { compile } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import type { JsonSchema, JsonSchemaValidator, SchemaValidation, SchemaValidationError } from "../../domain";
import { JSON_SCHEMA_META } from "./json-schema-meta";

type Compiled = ReturnType<typeof compileFor>;
const compileMeta = () => compile(JSON_SCHEMA_META as never, { formats, coerce: false, unresolvedRefs: "reject" });
const compileFor = (schema: JsonSchema) => compile(schema as never, { formats, coerce: true, unresolvedRefs: "reject" });

/**
 * `@earendil-works/pi-schema` behind the `JsonSchemaValidator` port. pi-schema compiles a schema
 * into closures (no `new Function`), so it runs under the default MV3 CSP, and Pi's agent loop
 * already uses it for tool arguments, so choosing it adds no second validator to the bundle. The compile
 * options are exactly Pi's own (`formats` registry, `coerce`, `unresolvedRefs: "reject"`), so a `format:
 * "uuid"` schema rejects "not-a-uuid" here as it does in the agent loop (parity test in
 * tests/adapters/pi/schema-validator.test.ts). Change them only together with Pi's.
 * Compiled validators are cached per schema.
 */
export function createJsonSchemaValidator(): JsonSchemaValidator {
  const cache = new Map<string, Compiled>();
  // The meta-schema is compiled once, without coercion: "5" is not a valid `minimum`.
  let meta: ReturnType<typeof compileMeta> | undefined;
  return {
    checkSchema(schema: JsonSchema): SchemaValidationError[] {
      meta ??= compileMeta();
      const result = meta.validate(schema);
      return result.ok ? [] : result.errors.map((e) => ({ path: e.path, keyword: e.keyword, message: e.message }));
    },
    validate(schema: JsonSchema, value: unknown): SchemaValidation {
      const key = JSON.stringify(schema);
      let compiled = cache.get(key);
      if (!compiled) {
        compiled = compileFor(schema);
        cache.set(key, compiled);
      }
      const result = compiled.parse(value);
      return result.ok ? { ok: true, value: result.value } : { ok: false, errors: result.errors.map((e) => ({ path: e.path, keyword: e.keyword, message: e.message })) };
    },
  };
}
