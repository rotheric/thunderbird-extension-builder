import type { JsonSchema, JsonSchemaValidator, ToolDefinition, ToolInvocation, ToolOutcome, ToolRegistry, ToolSpec, WireNameConstraint } from "../domain";
import { deepFreeze } from "../domain";
import { toWireName } from "./wire-names";

interface Entry {
  spec: ToolSpec;
  wire: Map<string, string>;
}

/**
 * Typed tool descriptors for the agent loop and MCP sources.
 * - `register` throws on a duplicate name (AC-ARCH-5) and on a wire-name collision under any provider.
 * - `invoke` validates the input against the tool's JSON Schema with the injected validator before the
 *   handler runs; invalid input returns `invalid_input` and the handler is not called.
 * - Wire names (AC-ARCH-6) are derived per provider from `constraints` and map back one-to-one.
 */
export class ToolRegistryImpl implements ToolRegistry {
  readonly #validator: JsonSchemaValidator;
  readonly #constraints = new Map<string, WireNameConstraint>();
  readonly #tools = new Map<string, Entry>();
  readonly #byWire = new Map<string, Map<string, string>>();

  constructor(options: { validator: JsonSchemaValidator; constraints: readonly WireNameConstraint[] }) {
    this.#validator = options.validator;
    if (options.constraints.length === 0) throw new Error("at least one provider wire-name constraint is required");
    for (const c of options.constraints) {
      new RegExp(c.pattern); // throws on a malformed pattern
      this.#constraints.set(c.provider, c);
      this.#byWire.set(c.provider, new Map());
    }
  }

  register(tool: ToolSpec): void {
    this.registerAll([tool]);
  }

  /**
   * Registers every tool or none. All of them are validated first, against the registry and against each other
   * (duplicate names, wire-name collisions under any provider); only when every one passes is anything committed.
   */
  registerAll(tools: readonly ToolSpec[]): void {
    this.replace([], tools);
  }

  unregister(name: string): boolean {
    const entry = this.#tools.get(name);
    if (!entry) return false;
    this.#tools.delete(name);
    for (const [provider, w] of entry.wire) this.#byWire.get(provider)!.delete(w);
    return true;
  }

  /** `remove` then `add`, atomically: `add` is checked against the registry as it will be once `remove` is gone. */
  replace(remove: readonly string[], tools: readonly ToolSpec[]): void {
    const removed = new Set(remove.filter((n) => this.#tools.has(n)));
    const names = new Set<string>();
    const staged = new Map<string, Map<string, string>>(); // provider -> wire name -> registry name, for this batch
    const entries: Entry[] = [];
    for (const given of tools) {
      // Every field is read once: what is validated below is what is stored, whatever the caller's object does later.
      const { name, description, inputSchema: givenSchema, policyAction, handler } = given;
      if (typeof name !== "string" || name === "") throw new Error("tool name must be a non-empty string");
      if ((this.#tools.has(name) && !removed.has(name)) || names.has(name)) throw new Error(`duplicate tool name: ${name}`);
      if (typeof handler !== "function") throw new Error(`tool ${name}: handler must be a function`);
      if (typeof givenSchema !== "object" || givenSchema === null || givenSchema.type !== "object") throw new Error(`tool ${name}: inputSchema must be a JSON Schema with type "object"`);
      // The stored definition is a deep-frozen private copy: `get`, `list` and `toAgentTools` hand out frozen data, and
      // validation reads this copy, so nothing a caller holds can weaken the schema or change the policy action.
      const inputSchema = deepFreeze(structuredClone(givenSchema)) as JsonSchema;
      // Structure first: compiling accepts `required: "query"` (it is coerced, or ignored), so a malformed schema is
      // rejected here against the meta-schema, before anything is committed, not by a surprise at the first call.
      const malformed = this.#validator.checkSchema(inputSchema);
      if (malformed.length > 0) throw new Error(`tool ${name}: inputSchema is not a well-formed JSON Schema: ${malformed.map((index) => `${index.path || "/"} ${index.message}`).join("; ")}`);
      // Compile with the real validator now: a schema it cannot compile is rejected here, before anything is committed,
      // not on the first call. (An empty object is a probe; the verdict on it is irrelevant, only that compiling works.)
      try {
        this.#validator.validate(inputSchema, {});
      } catch (error) {
        throw new Error(`tool ${name}: inputSchema cannot be compiled: ${describe(error)}`, { cause: error });
      }
      const wire = new Map<string, string>();
      for (const [provider, constraint] of this.#constraints) {
        const w = toWireName(name, constraint);
        const batch = staged.get(provider) ?? new Map<string, string>();
        const existing = this.#byWire.get(provider)!.get(w);
        const clash = (existing !== undefined && !removed.has(existing) ? existing : undefined) ?? batch.get(w);
        if (clash !== undefined) throw new Error(`tool ${name}: wire name ${w} for ${provider} collides with ${clash}`);
        batch.set(w, name);
        staged.set(provider, batch);
        wire.set(provider, w);
      }
      names.add(name);
      const spec: ToolSpec = { name, description, inputSchema, handler, ...(policyAction === undefined ? {} : { policyAction }) };
      entries.push({ spec: Object.freeze(spec), wire });
    }
    for (const name of removed) this.unregister(name);
    for (const entry of entries) {
      this.#tools.set(entry.spec.name, entry);
      for (const [provider, w] of entry.wire) this.#byWire.get(provider)!.set(w, entry.spec.name);
    }
  }

  get(name: string): ToolSpec | undefined {
    return this.#tools.get(name)?.spec;
  }

  list(): ToolSpec[] {
    return [...this.#tools.values()].map((e) => e.spec); // fresh array of frozen specs
  }

  async invoke(name: string, args: unknown, context: ToolInvocation): Promise<ToolOutcome> {
    // Fail closed, before anything else: no authority means nothing runs (no validation, no handler, no raw port).
    const actions = (context as Partial<ToolInvocation> | undefined)?.actions;
    if (actions === undefined || actions === null) return { ok: false, error: { code: "no_authority", message: `${name}: no_authority: the call carries no actions; callers must pass the actions of their own dispatch` } };
    const entry = this.#tools.get(name);
    if (!entry) return { ok: false, error: { code: "unknown_tool", message: `unknown tool: ${name}` } };
    let checked;
    try {
      checked = this.#validator.validate(entry.spec.inputSchema, args);
    } catch (error) {
      return { ok: false, error: { code: "invalid_input", message: `${name}: input could not be validated: ${describe(error)}` } };
    }
    if (!checked.ok) {
      const issues = checked.errors;
      return { ok: false, error: { code: "invalid_input", message: `${name}: invalid input: ${issues.map((index) => `${index.path || "/"} ${index.message}`).join("; ")}`, issues } };
    }
    if (typeof checked.value !== "object" || checked.value === null || Array.isArray(checked.value)) return { ok: false, error: { code: "invalid_input", message: `${name}: input must be an object` } };
    try {
      const result = await entry.spec.handler(checked.value as Record<string, unknown>, { signal: context.signal ?? new AbortController().signal, actions });
      return { ok: true, result };
    } catch (error) {
      return { ok: false, error: { code: "handler_error", message: `${name}: ${describe(error)}` } };
    }
  }

  wireName(name: string, provider: string): string {
    this.#requireProvider(provider);
    const entry = this.#tools.get(name);
    if (!entry) throw new Error(`unknown tool: ${name}`);
    return entry.wire.get(provider)!;
  }

  resolveWireName(wire: string, provider: string): string | undefined {
    this.#requireProvider(provider);
    return this.#byWire.get(provider)!.get(wire);
  }

  toAgentTools(provider: string, actions: object): ToolDefinition[] {
    this.#requireProvider(provider);
    return [...this.#tools.values()].map(({ spec, wire }): ToolDefinition => {
      const definition: ToolDefinition = {
        name: wire.get(provider)!,
        description: spec.description,
        inputSchema: spec.inputSchema, // the stored, deep-frozen schema
        execute: async (args, { signal }) => {
          const outcome = await this.invoke(spec.name, args, { signal, actions });
          return outcome.ok ? outcome.result : { text: outcome.error.message, isError: true };
        },
      };
      return Object.freeze(definition);
    });
  }

  #requireProvider(provider: string): void {
    if (!this.#constraints.has(provider)) throw new Error(`no wire-name constraint recorded for provider: ${provider}`);
  }
}

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));
