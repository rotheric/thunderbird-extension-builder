// The one place that edits a provider request body on its way out (Pi's `onPayload`). Both the single-shot client and the
// agent runtime go through `adjustPayload`, so a rule that protects the user's choice of model holds for every request.
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRequest } from "../../domain";

interface StructuredStrategy {
  kind: "response_format" | "responses_text" | "output_config";
  /** The schema as it goes on the wire (its size is reserved from the context budget). */
  sent: unknown;
  /** Edits the provider payload in place and returns it. */
  apply(payload: unknown): unknown;
}

const asBody = (payload: unknown): Record<string, unknown> => (typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {});

/**
 * The provider payload as sent: the structured-output shape when a strategy is given, and for Anthropic always without the
 * catalog's server-side model `fallbacks` (the user chose one model; a request must not be silently served by another).
 */
export function adjustPayload(model: Model<Api>, payload: unknown, structured?: StructuredStrategy): unknown {
  if (model.api === "anthropic-messages") delete asBody(payload).fallbacks;
  return structured ? structured.apply(payload) : payload;
}

class UnsupportedSchema extends Error {}

/**
 * Keywords Anthropic's structured outputs do not accept and that can be left out: they carry a value (a number, a flag, a
 * list of names), not a schema, so leaving one out only widens what the provider may return (the reply is validated against
 * the original schema afterwards) and the constraint is written into the field's `description`.
 */
const REMOVED = new Set([
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", // numeric constraints
  "minLength", "maxLength", // string constraints
  "maxItems", "uniqueItems", "minContains", "maxContains", // array constraints beyond minItems 0/1
  "minProperties", "maxProperties", "dependentRequired",
]);
/**
 * Keywords that hold a schema and that the provider does not accept (`not`, `if`/`then`/`else`, `contains`, ...). Leaving one
 * out would send the provider a schema that says something else than the caller's, so such a schema has no native form
 * (`prompt+validate` takes it, with the whole schema in the instructions).
 */
const SCHEMA_VALUED_UNSUPPORTED = new Set(["not", "contains", "patternProperties", "propertyNames", "dependentSchemas", "unevaluatedProperties", "unevaluatedItems", "if", "then", "else"]);
/** Keywords passed through as they are: annotations and `type`. Everything else (an unknown or unlisted keyword) means no native form. */
const PASSED = new Set(["type", "title", "description", "default", "examples", "$comment", "$schema", "$id"]);
const SUPPORTED_FORMATS = new Set(["date-time", "time", "date", "duration", "email", "hostname", "uri", "ipv4", "ipv6", "uuid"]);
/** Regex features the provider rejects: group backreferences, lookaround, word boundaries. */
const UNSUPPORTED_PATTERN = /\\[1-9]|\(\?<?[=!]|\\[bB]/;
const ANNOTATIONS = new Set(["title", "description", "default", "examples", "$comment", "$schema", "$id", "$defs", "definitions"]);
const SCHEMA_MAP_KEYWORDS = new Set(["properties", "$defs", "definitions", "patternProperties", "dependentSchemas"]);
const SCHEMA_KEYWORDS = new Set(["items", "additionalProperties", "additionalItems", "not", "if", "then", "else", "contains", "propertyNames", "unevaluatedProperties", "unevaluatedItems", "contentSchema"]);
const SCHEMA_LIST_KEYWORDS = new Set(["anyOf", "allOf", "oneOf", "prefixItems"]);
const LOCAL_REF = /^#\/(\$defs|definitions)\/([^/]+)$/;
const isPrimitive = (v: unknown): boolean => v === null || ["string", "number", "boolean"].includes(typeof v);

/** The JSON types a branch admits, from its `type` or else its primitive `const`; `integer` is part of `number`. undefined when the branch names neither. */
function typesOf(branch: unknown): Set<string> | undefined {
  if (typeof branch !== "object" || branch === null || Array.isArray(branch)) return undefined;
  const b = branch as Record<string, unknown>;
  let names: string[] | undefined;
  if (typeof b.type === "string") names = [b.type];
  else if (Array.isArray(b.type) && b.type.every((t) => typeof t === "string")) names = b.type as string[];
  else if ("const" in b && isPrimitive(b.const)) names = [b.const === null ? "null" : Number.isInteger(b.const) ? "integer" : typeof b.const];
  if (!names) return undefined;
  const set = new Set(names);
  if (set.has("number")) set.add("integer");
  return set;
}

/**
 * True when no value can satisfy two of the branches, which is what makes `oneOf` the same as `anyOf`: the branches differ
 * by `type` (the sets of JSON types do not overlap) or by `const` (different primitive values). Anything else, such as two
 * objects told apart only by their properties, is not proven and the schema has no native form.
 */
function provablyDisjoint(branches: unknown[]): boolean {
  const constOf = (b: unknown): { value: unknown } | undefined => {
    const r = b as Record<string, unknown>;
    return "const" in r && isPrimitive(r.const) ? { value: r.const } : undefined;
  };
  for (let i = 0; i < branches.length; i++) {
    for (let j = i + 1; j < branches.length; j++) {
      const a = typesOf(branches[i]);
      const b = typesOf(branches[j]);
      if (!a || !b) return false;
      const apart = ![...a].some((t) => b.has(t));
      const ca = constOf(branches[i]);
      const cb = constOf(branches[j]);
      const differByConst = ca !== undefined && cb !== undefined && ca.value !== cb.value;
      if (!apart && !differByConst) return false;
    }
  }
  return true;
}

/**
 * Every `$ref` string in a schema, found by walking it as a schema: a keyword position is told from a property or definition
 * NAME (`properties: { default: { $ref } }` holds a schema under the name `default`), and the values of enum/const/default/
 * examples are data, not schema.
 */
function refsIn(node: unknown, out: string[] = []): string[] {
  if (typeof node !== "object" || node === null || Array.isArray(node)) return out;
  for (const [key, value] of Object.entries(node)) {
    if (key === "$ref") {
      if (typeof value === "string") out.push(value);
    } else if (SCHEMA_MAP_KEYWORDS.has(key)) {
      if (typeof value === "object" && value !== null && !Array.isArray(value)) for (const sub of Object.values(value)) refsIn(sub, out);
    } else if (SCHEMA_LIST_KEYWORDS.has(key) || key === "items") {
      if (Array.isArray(value)) for (const sub of value) refsIn(sub, out);
      else refsIn(value, out);
    } else if (SCHEMA_KEYWORDS.has(key)) refsIn(value, out);
  }
  return out;
}

/** Throws when a `$ref` is not a local `#/$defs/x` / `#/definitions/x` that exists, or the definitions refer back to themselves. */
function assertLocalAcyclic(root: Record<string, unknown>): void {
  const target = (ref: string): unknown => {
    const m = LOCAL_REF.exec(ref);
    const group = m ? (root[m[1]!] as Record<string, unknown> | undefined) : undefined;
    return m && group && Object.hasOwn(group, m[2]!) ? group[m[2]!] : undefined;
  };
  const state = new Map<string, "visiting" | "done">();
  const visit = (ref: string): void => {
    const body = target(ref);
    if (body === undefined) throw new UnsupportedSchema(`$ref ${ref} is not a local definition`);
    const seen = state.get(ref);
    if (seen === "visiting") throw new UnsupportedSchema(`$ref ${ref} is recursive`);
    if (seen === "done") return;
    state.set(ref, "visiting");
    for (const next of refsIn(body)) visit(next);
    state.set(ref, "done");
  };
  for (const ref of refsIn(root)) visit(ref);
}

/**
 * Closing an object (`additionalProperties: false`) removes every key that is not declared. Throws when a constraint of the
 * object can then no longer be met, or can only be met by leaving a declared property out: `minProperties` above the number
 * of declared properties, and a `dependentRequired` entry whose trigger is declared but that requires an undeclared key.
 * (`required` naming an undeclared key is checked where `required` is read.)
 */
function assertClosable(src: Record<string, unknown>, out: Record<string, unknown>): void {
  const declared = typeof out.properties === "object" && out.properties !== null ? (out.properties as Record<string, unknown>) : {};
  const count = Object.keys(declared).length;
  if (typeof src.minProperties === "number" && src.minProperties > count) throw new UnsupportedSchema("minProperties exceeds the declared properties of an object that would be closed");
  const dependent = src.dependentRequired;
  if (typeof dependent === "object" && dependent !== null && !Array.isArray(dependent)) {
    for (const [trigger, names] of Object.entries(dependent)) {
      if (Object.hasOwn(declared, trigger) && Array.isArray(names) && names.some((n) => typeof n !== "string" || !Object.hasOwn(declared, n))) throw new UnsupportedSchema("dependentRequired names an undeclared key");
    }
  }
}

/**
 * The schema as Anthropic accepts it (`output_config.format`), the way the SDKs transform a schema: unsupported constraints
 * are removed and written into the field's `description` (`{minimum: 100}`), `oneOf` becomes `anyOf`, string formats and
 * regexes outside the supported subset are removed, and every object is closed (`additionalProperties: false`). Removing a
 * constraint only widens what the provider may return, so the reply is always validated against the ORIGINAL schema by the
 * caller (`PromptExecutor` does, and re-asks). A schema with no faithful native form returns `undefined` (the call then fails
 * `unsupported_capability` before anything is sent, and `PromptExecutor` falls back to prompt+validate): a non-object root,
 * a recursive or external `$ref`, a map (an object with no declared `properties` that is not closed: closing it would let the
 * provider return only `{}`), `anyOf` beside other keywords, an `allOf` the provider cannot merge, an `allOf` whose closed
 * objects (its object branches, and its owner when that declares properties) do not all declare the same properties, a
 * keyword outside the documented allowlist, a keyword that holds a schema the provider does not take (`not`, `if`, ...), a
 * `required` naming an undeclared key, a non-scalar `enum`/`const`, a `oneOf` whose branches are not provably disjoint. See
 * docs/capabilities.md.
 */
export function anthropicSchema(schema: Record<string, unknown>): Record<string, unknown> | undefined {
  if (schema.type !== "object") return undefined;
  const sanitize = (node: unknown): Record<string, unknown> => {
    if (node === true) return {};
    if (typeof node !== "object" || node === null || Array.isArray(node)) throw new UnsupportedSchema("not a schema object");
    const src = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const removed: string[] = [];
    const note = (key: string, value: unknown) => {
      if (isPrimitive(value)) removed.push(`${key}: ${JSON.stringify(value)}`);
    };
    const each = (value: unknown): unknown[] => {
      if (!Array.isArray(value)) throw new UnsupportedSchema("expected a list of schemas");
      return value.map(sanitize);
    };
    for (const [key, value] of Object.entries(src)) {
      if (REMOVED.has(key)) note(key, value);
      else if (SCHEMA_VALUED_UNSUPPORTED.has(key)) throw new UnsupportedSchema(`${key} holds a schema the provider does not accept`);
      else if (key === "additionalProperties") continue; // decided below
      else if (key === "oneOf") {
        if (src.anyOf !== undefined) throw new UnsupportedSchema("oneOf beside anyOf");
        if (!Array.isArray(value) || !provablyDisjoint(value)) throw new UnsupportedSchema("oneOf branches are not provably disjoint");
        out.anyOf = each(value);
      } else if (key === "anyOf" || key === "allOf") out[key] = each(value);
      else if (key === "items") out[key] = sanitize(value);
      else if (key === "properties" || key === "$defs" || key === "definitions") {
        if (typeof value !== "object" || value === null || Array.isArray(value)) throw new UnsupportedSchema(`${key} is not a map`);
        out[key] = Object.fromEntries(Object.entries(value).map(([k, candidate]) => [k, sanitize(candidate)]));
      } else if (key === "enum") {
        if (!Array.isArray(value) || !value.every(isPrimitive)) throw new UnsupportedSchema("enum with non-primitive members"); // dropping it would widen the field to anything
        out[key] = value;
      } else if (key === "const") {
        if (!isPrimitive(value)) throw new UnsupportedSchema("const with a non-primitive value");
        out[key] = value;
      } else if (key === "required") {
        const declared = typeof src.properties === "object" && src.properties !== null && !Array.isArray(src.properties) ? src.properties : {};
        // A required name that is not a declared property can never be satisfied once the object is closed.
        if (!Array.isArray(value) || !value.every((name) => typeof name === "string" && Object.hasOwn(declared, name))) throw new UnsupportedSchema("required names a property that is not declared");
        out[key] = value;
      } else if (key === "format") {
        if (typeof value === "string" && SUPPORTED_FORMATS.has(value)) out[key] = value;
        else note(key, value);
      } else if (key === "pattern") {
        if (typeof value === "string" && !UNSUPPORTED_PATTERN.test(value)) out[key] = value;
        else note(key, value);
      } else if (key === "minItems") {
        if (value === 0 || value === 1) out[key] = value;
        else note(key, value);
      } else if (key === "$ref") {
        if (typeof value !== "string" || !LOCAL_REF.test(value)) throw new UnsupportedSchema("external or non-local $ref");
        out[key] = value;
      } else if (PASSED.has(key)) out[key] = value;
      else throw new UnsupportedSchema(`${key} is not a keyword the provider documents`);
    }
    const type = src.type;
    const isObject = type === "object" || (Array.isArray(type) && type.includes("object")) || src.properties !== undefined;
    if (isObject) {
      const declared = typeof out.properties === "object" && out.properties !== null && Object.keys(out.properties).length > 0;
      if (src.additionalProperties !== false && !declared) throw new UnsupportedSchema("an object with arbitrary keys");
      if (src.additionalProperties !== false) assertClosable(src, out);
      out.additionalProperties = false;
    }
    if (out.anyOf !== undefined && Object.keys(out).some((k) => k !== "anyOf" && !ANNOTATIONS.has(k))) throw new UnsupportedSchema("anyOf beside other keywords");
    if (Array.isArray(out.allOf) && out.allOf.length >= 2) {
      const parts = out.allOf as Record<string, unknown>[];
      if (parts.some((p) => "$ref" in p || "anyOf" in p || "allOf" in p)) throw new UnsupportedSchema("allOf over $ref/anyOf/allOf");
      if (new Set(parts.map((p) => p.type).filter((t) => t !== undefined)).size > 1) throw new UnsupportedSchema("allOf with conflicting types");
      // Every closed object node that must hold for the same value (each object branch, and this node when it is closed over
      // declared properties) admits only its own keys: unless they all declare the same keys, the closed forms jointly reject
      // values the original accepts (or every value).
      const keysOf = (n: Record<string, unknown>) => Object.keys((n.properties as Record<string, unknown> | undefined) ?? {}).sort().join("\u0000");
      const closed = parts.filter((p) => p.additionalProperties === false);
      if (isObject && keysOf(out) !== "") closed.push(out);
      if (new Set(closed.map(keysOf)).size > 1) throw new UnsupportedSchema("allOf over objects that declare different properties");
    }
    if (removed.length > 0) out.description = [typeof out.description === "string" ? out.description : "", `{${removed.join(", ")}}`].filter((p) => p !== "").join(" ");
    return out;
  };
  try {
    assertLocalAcyclic(schema);
    return sanitize(schema);
  } catch (error) {
    if (error instanceof UnsupportedSchema) return undefined;
    throw error;
  }
}

/**
 * How each API takes a native schema, applied to the request body through Pi's `onPayload`: Chat Completions (Ollama,
 * OpenAI-compatible) `response_format`, the Responses API (OpenAI) `text.format`, Anthropic `output_config.format`
 * (`json_schema`). Anthropic is not asked to force a tool: current Anthropic models (Opus 5.5, Sonnet 5.5, Fable 5.x,
 * Mythos 5.x) reject a forced `tool_choice` with HTTP 400, whereas `output_config.format` is accepted by every catalog
 * model. A schema with no native form on the API (OpenAI's structured outputs need an object root, Anthropic's need
 * `anthropicSchema` to succeed) gives `undefined`: the caller reports `unsupported_capability` before dispatch, and the
 * prompt executor falls back to prompt+validate. `strict` stays off on the OpenAI APIs, so OpenAI's strict subset
 * (all properties required, closed objects) does not apply and the schema is sent as given; the reply is validated by the
 * caller either way.
 */
export function structuredStrategy(model: Model<Api>, given: NonNullable<ModelRequest["responseSchema"]>): StructuredStrategy | undefined {
  const name = (given.name ?? "result").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "result";
  switch (model.api) {
    case "openai-completions":
      if (given.schema.type !== "object") return undefined;
      return { kind: "response_format", sent: given.schema, apply: (p) => Object.assign(asBody(p), { response_format: { type: "json_schema", json_schema: { name, schema: given.schema, strict: false } } }) };
    case "openai-responses":
      if (given.schema.type !== "object") return undefined;
      return { kind: "responses_text", sent: given.schema, apply: (p) => Object.assign(asBody(p), { text: { ...((asBody(p).text as object | undefined) ?? {}), format: { type: "json_schema", name, schema: given.schema, strict: false } } }) };
    case "anthropic-messages": {
      const sent = anthropicSchema(given.schema);
      if (!sent) return undefined;
      return {
        kind: "output_config",
        sent,
        apply: (p) => {
          const body = asBody(p);
          body.output_config = { ...((body.output_config as object | undefined) ?? {}), format: { type: "json_schema", schema: sent } };
          return body;
        },
      };
    }
    default:
      return undefined;
  }
}
