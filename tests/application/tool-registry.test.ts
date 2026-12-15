import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { createJsonSchemaValidator } from "../../src/adapters/pi";
import { DefaultExecutionPolicy, ModuleHost, PROVIDER_WIRE_CONSTRAINTS, ToolRegistryImpl, createGuardedActions, namespacedToolName, toWireName, toolGate } from "../../src/application";
import { mcpAction, type ToolSpec, type WireNameConstraint } from "../../src/domain";
import { parseCompatibility } from "../../scripts/lib/compat.mjs";
import { RecordingMailActions, RecordingMcpClient, ScriptedConfirmation, hostDeps, rawExtras } from "../doubles/ports";

const compat = parseCompatibility(readFileSync(join(import.meta.dirname, "../../docs/compatibility.md"), "utf8"));
const TABLE: WireNameConstraint[] = compat.toolNameConstraints;

const tool = (name: string, extra: Partial<ToolSpec> = {}): ToolSpec & { calls: unknown[] } => {
  const calls: unknown[] = [];
  return {
    name,
    description: `tool ${name}`,
    inputSchema: { type: "object", properties: { id: { type: "string", format: "uuid" }, limit: { type: "integer", minimum: 1 } }, required: ["id"], additionalProperties: false },
    handler: async (args) => {
      calls.push(args);
      return { text: "done" };
    },
    calls,
    ...extra,
  };
};
const registry = () => new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: TABLE });
/** Any object is an authority as far as the registry is concerned (it is opaque to it); the host-bound path is covered in authority.test.ts. */
const AUTH = { actions: {} };
const UUID = "123e4567-e89b-12d3-a456-426614174000";

describe("Tool name constraints table (AC-ARCH-6)", () => {
  it("docs/compatibility.md records every provider the ModelConfig supports, with a regex and a max length", () => {
    expect(TABLE.map((r) => r.provider).sort()).toEqual(["anthropic", "ollama", "openai", "openai-compatible"]);
    for (const row of TABLE) {
      expect(() => new RegExp(row.pattern)).not.toThrow();
      expect(Number.isInteger(row.maxLength) && row.maxLength > 0).toBe(true);
      expect(new RegExp(row.pattern).test("a".repeat(row.maxLength))).toBe(true);
      expect(new RegExp(row.pattern).test("a".repeat(row.maxLength + 1))).toBe(false);
      expect(new RegExp(row.pattern).test("has space")).toBe(false);
    }
  });

  it("the code copy PROVIDER_WIRE_CONSTRAINTS equals the documented table", () => {
    expect([...PROVIDER_WIRE_CONSTRAINTS].sort((a, b) => a.provider.localeCompare(b.provider))).toEqual([...TABLE].sort((a, b) => a.provider.localeCompare(b.provider)));
  });
});

describe("ToolRegistry.register (AC-ARCH-5)", () => {
  it("throws on a duplicate name and keeps the first tool", () => {
    const r = registry();
    const first = tool("mail_search");
    r.register(first);
    expect(() => r.register(tool("mail_search"))).toThrow(/duplicate tool name: mail_search/);
    expect(r.list()).toHaveLength(1);
  });

  it("rejects malformed specs", () => {
    const r = registry();
    expect(() => r.register(tool(""))).toThrow();
    expect(() => r.register(tool("x", { inputSchema: { type: "string" } }))).toThrow(/type "object"/);
    expect(() => r.register({ ...tool("y"), handler: undefined as never })).toThrow(/handler/);
  });

  it("does not alias the caller's schema object", () => {
    const r = registry();
    const t = tool("a");
    r.register(t);
    (t.inputSchema as { required: string[] }).required.push("zzz");
    expect(r.get("a")!.inputSchema.required).toEqual(["id"]);
  });
});

/** Runs a mutation a caller might try; a frozen target throws in strict mode, which is as good as being ignored. */
const attempt = (mutate: () => void): void => {
  try {
    mutate();
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
  }
};

describe("ToolRegistry hands out frozen copies, never the stored definition", () => {
  const view = (r: ReturnType<typeof registry>) => [r.get("a")!, r.list()[0]!, r.toAgentTools("openai", AUTH.actions)[0]!] as const;
  type Loose = { inputSchema: { required?: string[]; properties: Record<string, Record<string, unknown>>; additionalProperties?: boolean; type: string }; policyAction?: string; name: string; description: string; handler?: unknown };

  it("mutating a schema, policyAction, name or handler obtained from get(), list() or toAgentTools() weakens neither validation nor authorization", async () => {
    const r = registry();
    const t = tool("a", { policyAction: "mail_delete" });
    r.register(t);
    for (const handed of view(r)) {
      const h = handed as unknown as Loose;
      attempt(() => h.inputSchema.required!.length = 0);
      attempt(() => h.inputSchema.required!.push("zzz"));
      attempt(() => delete h.inputSchema.required);
      attempt(() => (h.inputSchema.properties.id!.format = "none"));
      attempt(() => delete h.inputSchema.properties.id);
      attempt(() => (h.inputSchema.additionalProperties = true));
      attempt(() => (h.inputSchema.type = "string"));
      attempt(() => (h.inputSchema.properties.limit!.minimum = -100));
      attempt(() => (h.policyAction = "mail_search"));
      attempt(() => (h.name = "other"));
      attempt(() => (h.description = "changed"));
      attempt(() => (h.handler = async () => ({ text: "hijacked" })));
    }
    for (const bad of [{}, { id: "not-a-uuid" }, { id: UUID, limit: 0 }, { id: UUID, extra: 1 }]) {
      const out = await r.invoke("a", bad, AUTH);
      expect(out.ok, JSON.stringify(bad)).toBe(false);
    }
    expect(t.calls).toEqual([]);
    expect(await r.invoke("a", { id: UUID, limit: 2 }, AUTH)).toEqual({ ok: true, result: { text: "done" } });
    expect(r.get("a")).toMatchObject({ name: "a", description: "tool a", policyAction: "mail_delete" });
    expect(r.get("a")!.inputSchema).toEqual(tool("a").inputSchema);
    // Authorization: the gate still reads the registered policy action, which the default policy denies.
    const policy = new DefaultExecutionPolicy();
    const host = createGuardedActions({ ...rawExtras(), policy, confirmation: new ScriptedConfirmation(true), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() });
    expect(await toolGate(host.interactive(), r, "openai")({ name: r.wireName("a", "openai"), args: {} })).toMatchObject({ allow: false });
  });

  it("what is handed out is deep-frozen, and what the caller registered is not the stored object", () => {
    const r = registry();
    const t = tool("a");
    r.register(t);
    for (const handed of view(r)) {
      expect(Object.isFrozen(handed)).toBe(true);
      expect(Object.isFrozen(handed.inputSchema)).toBe(true);
      expect(Object.isFrozen((handed.inputSchema as { required: string[] }).required)).toBe(true);
      expect(Object.isFrozen((handed.inputSchema as { properties: { id: object } }).properties.id)).toBe(true);
    }
    expect(r.get("a")).not.toBe(t);
    expect(r.get("a")!.inputSchema).not.toBe(t.inputSchema);
    expect(Object.isFrozen(t.inputSchema)).toBe(false); // the caller's own object is left alone
    expect(r.get("a")).toBe(r.get("a")); // stable identity: nothing is rebuilt per call
  });

  it("changing the caller's own spec after registration changes nothing the registry holds (policyAction, handler, name, schema)", async () => {
    const r = registry();
    const t = tool("a", { policyAction: "mail_delete" });
    r.register(t);
    t.policyAction = "mail_search";
    t.description = "changed";
    t.handler = async () => ({ text: "hijacked" });
    (t.inputSchema as { required: string[] }).required = [];
    (t.inputSchema as { properties: { id: { format: string } } }).properties.id.format = "none";
    expect(r.get("a")).toMatchObject({ policyAction: "mail_delete", description: "tool a" });
    expect((await r.invoke("a", { id: "not-a-uuid" }, AUTH)).ok).toBe(false);
    expect((await r.invoke("a", {}, AUTH)).ok).toBe(false);
    expect(await r.invoke("a", { id: UUID }, AUTH)).toEqual({ ok: true, result: { text: "done" } });
  });

  it("a getter-backed spec cannot answer differently for validation and for storage: each field is read once", () => {
    const r = registry();
    let reads = 0;
    const spec = tool("a");
    Object.defineProperty(spec, "inputSchema", { enumerable: true, get: () => (++reads === 1 ? { type: "object" } : { type: "string" }) });
    r.register(spec);
    expect(r.get("a")!.inputSchema).toEqual({ type: "object" });
    expect(reads).toBe(1);
  });
});

describe("ToolRegistry compiles every schema with the real validator before committing anything", () => {
  const badPattern = (name: string) => tool(name, { inputSchema: { type: "object", properties: { id: { type: "string", pattern: "[" } } } });

  it("register: a schema the validator cannot compile (pattern \"[\") is rejected up front, registers nothing, and a corrected retry succeeds", async () => {
    const r = registry();
    expect(() => r.register(badPattern("a"))).toThrow(/tool a: inputSchema cannot be compiled/);
    expect(r.get("a")).toBeUndefined();
    expect(r.list()).toEqual([]);
    expect(r.resolveWireName("a", "openai")).toBeUndefined();
    const fixed = tool("a", { inputSchema: { type: "object", properties: { id: { type: "string", pattern: "^[a-z]+$" } } } });
    r.register(fixed);
    expect(r.get("a")).toBeDefined();
    expect((await r.invoke("a", { id: "abc" }, AUTH)).ok).toBe(true);
    expect((await r.invoke("a", { id: "ABC" }, AUTH)).ok).toBe(false);
  });

  it("registerAll: one uncompilable schema among valid tools leaves none of them registered; the corrected batch succeeds", () => {
    const r = registry();
    expect(() => r.registerAll([tool("good1"), badPattern("bad"), tool("good2")])).toThrow(/tool bad: inputSchema cannot be compiled/);
    expect(r.list()).toEqual([]);
    for (const n of ["good1", "bad", "good2"]) expect(r.resolveWireName(toWireName(n, TABLE[0]!), TABLE[0]!.provider)).toBeUndefined();
    r.registerAll([tool("good1"), tool("bad"), tool("good2")]);
    expect(r.list().map((t) => t.name)).toEqual(["good1", "bad", "good2"]);
  });

  it("ModuleHost.register: the same schema rejects the whole module (tools and workflow allow-list) and a corrected retry succeeds", () => {
    const policy = new DefaultExecutionPolicy();
    const r = registry();
    const deps = hostDeps(policy);
    const host = new ModuleHost({ registry: r, workflows: policy, guarded: deps.guarded, scheduler: deps.scheduler });
    const module = (t: ToolSpec) => ({ id: "m", tools: [tool("fine"), t], workflows: [{ id: "wf", allowedActions: ["mail_tag"], run: async () => {} }] });
    expect(() => host.register(module(badPattern("bad")))).toThrow(/module m: tool bad: inputSchema cannot be compiled/);
    expect(r.list()).toEqual([]);
    expect(policy.hasWorkflow("wf")).toBe(false);
    expect(host.modules()).toEqual([]);
    host.register(module(tool("bad")));
    expect(r.list().map((t) => t.name)).toEqual(["fine", "bad"]);
    expect(policy.hasWorkflow("wf")).toBe(true);
  });
});

describe("ToolRegistry.invoke validates before the handler (AC-ARCH-5)", () => {
  it("invalid input returns ToolError(invalid_input) with zero handler calls", async () => {
    const r = registry();
    const t = tool("mail_read");
    r.register(t);
    for (const bad of [{}, { id: "not-a-uuid" }, { id: UUID, limit: 0 }, { id: UUID, extra: 1 }, null, "x", [], { id: 5 }]) {
      const out = await r.invoke("mail_read", bad, AUTH);
      expect(out.ok, JSON.stringify(bad)).toBe(false);
      if (!out.ok) expect(out.error.code).toBe("invalid_input");
    }
    expect(t.calls).toEqual([]);
  });

  it("reports issues with a path and keyword", async () => {
    const r = registry();
    r.register(tool("t"));
    const out = await r.invoke("t", { id: "nope", limit: 0 }, AUTH);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error.issues!.map((i) => `${i.path}:${i.keyword}`)).toEqual(expect.arrayContaining(["/id:format", "/limit:minimum"]));
  });

  it("valid input reaches the handler once, coerced the way the agent loop coerces it", async () => {
    const r = registry();
    const t = tool("t");
    r.register(t);
    const out = await r.invoke("t", { id: UUID, limit: "3" }, AUTH);
    expect(out).toEqual({ ok: true, result: { text: "done" } });
    expect(t.calls).toEqual([{ id: UUID, limit: 3 }]);
  });

  it("unknown tools and throwing handlers yield errors, never throws", async () => {
    const r = registry();
    r.register(tool("boom", { handler: async () => { throw new Error("kaput"); } }));
    expect(await r.invoke("nope", {}, AUTH)).toMatchObject({ ok: false, error: { code: "unknown_tool" } });
    expect(await r.invoke("boom", { id: UUID }, AUTH)).toMatchObject({ ok: false, error: { code: "handler_error", message: expect.stringContaining("kaput") } });
  });

  it("uses a validator that rejects what Pi's loop rejects: a format:uuid schema refuses 'not-a-uuid' (S2 carry-over)", async () => {
    const r = registry();
    const t = tool("u");
    r.register(t);
    expect((await r.invoke("u", { id: "not-a-uuid" }, AUTH)).ok).toBe(false);
    expect(t.calls).toEqual([]);
  });

  it("property: the handler runs iff the validator accepts, and then with the validated value", async () => {
    const validator = createJsonSchemaValidator();
    const r = registry();
    const spy = vi.fn(async (_args: Record<string, unknown>) => ({ text: "" }));
    const t = tool("p", { handler: spy });
    r.register(t);
    await fc.assert(
      fc.asyncProperty(fc.oneof(fc.record({ id: fc.oneof(fc.uuid(), fc.string()), limit: fc.oneof(fc.integer({ min: -2, max: 5 }), fc.string()) }, { requiredKeys: ["id"] }), fc.jsonValue()), async (input) => {
        spy.mockClear();
        const expected = validator.validate(t.inputSchema, input);
        const out = await r.invoke("p", input, AUTH);
        expect(out.ok).toBe(expected.ok);
        expect(spy).toHaveBeenCalledTimes(expected.ok ? 1 : 0);
        if (expected.ok) expect(spy.mock.calls[0]![0]).toEqual(expected.value);
      }),
      { numRuns: 150 },
    );
  });
});

describe("wire names (AC-ARCH-6)", () => {
  it("two namespaced sources that both expose a 48-character tool name stay distinct and valid for every provider", () => {
    const r = registry();
    const name48 = "x".repeat(48);
    // A source double standing in for two MCP servers; server ids are long enough to push the full name past 64.
    const sources = ["files-server-alpha-eu-west", "files-server-bravo-eu-west"];
    for (const s of sources) r.register(tool(namespacedToolName(s, name48)));
    expect(namespacedToolName(sources[0]!, name48).length).toBeGreaterThan(64);
    for (const { provider, pattern, maxLength } of TABLE) {
      const wires = r.list().map((t) => r.wireName(t.name, provider));
      expect(new Set(wires).size).toBe(2);
      for (const w of wires) {
        expect(w).toMatch(new RegExp(pattern));
        expect(w.length).toBeLessThanOrEqual(maxLength);
      }
      for (const t of r.list()) expect(r.resolveWireName(r.wireName(t.name, provider), provider)).toBe(t.name);
    }
  });

  it("property: distinct (source, tool) pairs get distinct registry names, also with underscores at the seams, and distinct wire names", () => {
    const part = fc.stringMatching(/^[a-u_-]{0,5}$/);
    fc.assert(
      fc.property(fc.uniqueArray(fc.tuple(part, part), { minLength: 2, maxLength: 30, selector: ([s, t]) => JSON.stringify([s, t]) }), (pairs) => {
        const names = pairs.map(([s, t]) => namespacedToolName(s, t));
        expect(new Set(names).size).toBe(pairs.length);
        for (const { provider, pattern, maxLength } of TABLE) {
          const c = TABLE.find((x) => x.provider === provider)!;
          const wires = names.map((n) => toWireName(n, c));
          expect(new Set(wires).size).toBe(pairs.length);
          for (const w of wires) {
            expect(w).toMatch(new RegExp(pattern));
            expect(w.length).toBeLessThanOrEqual(maxLength);
          }
        }
      }),
      { numRuns: 500 },
    );
  });

  it("underscores at the seam of source and tool do not collide: ('a_','b') vs ('a','_b')", () => {
    expect(namespacedToolName("a_", "b")).not.toBe(namespacedToolName("a", "_b"));
    expect(namespacedToolName("a", "b_c")).not.toBe(namespacedToolName("a_b", "c"));
    const r = registry();
    r.register(tool(namespacedToolName("a_", "b")));
    expect(() => r.register(tool(namespacedToolName("a", "_b")))).not.toThrow();
  });

  it("names that already satisfy the constraint are used as is", () => {
    const r = registry();
    r.register(tool("mail_search"));
    for (const { provider } of TABLE) expect(r.wireName("mail_search", provider)).toBe("mail_search");
  });

  it("property: for arbitrary distinct names every wire name matches every provider's regex and maps back one-to-one", () => {
    fc.assert(
      fc.property(fc.uniqueArray(fc.oneof(fc.string({ minLength: 1, maxLength: 200 }), fc.stringMatching(/^[a-zA-Z0-9_.:\/-]{1,90}$/)), { minLength: 1, maxLength: 12 }), (names) => {
        const r = registry();
        for (const n of names) r.register(tool(n));
        for (const { provider, pattern, maxLength } of TABLE) {
          const wires = names.map((n) => r.wireName(n, provider));
          expect(new Set(wires).size).toBe(names.length);
          for (const [i, w] of wires.entries()) {
            expect(w).toMatch(new RegExp(pattern));
            expect(w.length).toBeLessThanOrEqual(maxLength);
            expect(r.resolveWireName(w, provider)).toBe(names[i]);
          }
        }
      }),
      { numRuns: 200 },
    );
  });

  it("toWireName is deterministic and distinguishes names that sanitize to the same text", () => {
    const c = TABLE.find((t) => t.provider === "openai")!;
    expect(toWireName("a.b", c)).toBe(toWireName("a.b", c));
    expect(toWireName("a.b", c)).not.toBe(toWireName("a:b", c));
    expect(toWireName("a.b", c)).not.toBe("a_b");
  });

  it("a wire-name clash is refused at registration, and unknown providers throw", () => {
    const r = new ToolRegistryImpl({ validator: createJsonSchemaValidator(), constraints: [{ provider: "tiny", pattern: "^[a-z]{1,3}$", maxLength: 3 }] });
    expect(() => r.register(tool("A"))).toThrow(/cannot derive/);
    expect(() => registry().wireName("x", "gemini")).toThrow(/no wire-name constraint/);
  });

  it("toAgentTools exposes wire names whose execute runs through invoke (validation included)", async () => {
    const r = registry();
    const t = tool("my.tool");
    r.register(t);
    const [def] = r.toAgentTools("openai", AUTH.actions);
    expect(def!.name).toBe(r.wireName("my.tool", "openai"));
    expect(def!.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    const signal = new AbortController().signal;
    expect(await def!.execute({ id: "bad" }, { signal })).toMatchObject({ isError: true });
    expect(t.calls).toEqual([]);
    expect(await def!.execute({ id: UUID }, { signal })).toEqual({ text: "done" });
  });
});

describe("toolGate: policy before the agent loop runs a tool", () => {
  it("denies by policy action, lets confirm-class tools through to their guarded handler, denies unknown wire names", async () => {
    const r = registry();
    r.register(tool("mail_search"));
    r.register(tool("mail_tag"));
    r.register(tool("files__send", { policyAction: mcpAction("files", "send") }));
    r.register(tool("sneaky_tool"));
    r.register(tool("mail_move"));
    const policy = new DefaultExecutionPolicy();
    const host = createGuardedActions({ ...rawExtras(), policy, confirmation: new ScriptedConfirmation(), mail: new RecordingMailActions(), mcp: new RecordingMcpClient() });
    const gate = toolGate(host.interactive(), r, "openai");
    expect(await gate({ name: "mail_search", args: {} })).toEqual({ allow: true });
    expect(await gate({ name: "mail_tag", args: {} })).toEqual({ allow: true });
    expect(await gate({ name: "files__send", args: {} })).toEqual({ allow: true });
    expect(await gate({ name: "sneaky_tool", args: {} })).toMatchObject({ allow: false });
    expect(await gate({ name: "mail_move", args: {} })).toMatchObject({ allow: false });
    expect(await gate({ name: "not_registered", args: {} })).toMatchObject({ allow: false });
  });
});

describe("registration validates the schema's structure (S3 carry-over: meta-schema check, CSP-safe, no Ajv)", () => {
  const spec = (inputSchema: Record<string, unknown>): ToolSpec => ({ name: "t", description: "d", inputSchema, handler: async () => ({ text: "" }) });
  const MALFORMED: [string, Record<string, unknown>][] = [
    ["required is a string", { type: "object", required: "query" }],
    ["required holds a non-string", { type: "object", properties: { a: { type: "string" } }, required: [1] }],
    ["required repeats a name", { type: "object", properties: { a: { type: "string" } }, required: ["a", "a"] }],
    ["properties is an array", { type: "object", properties: [] }],
    ["a property schema is a string", { type: "object", properties: { a: "string" } }],
    ["a nested type is not a type name", { type: "object", properties: { a: { type: "objekt" } } }],
    ["type is a number", { type: "object", properties: { a: { type: 3 } } }],
    ["minimum is a string", { type: "object", properties: { a: { type: "number", minimum: "5" } } }],
    ["minLength is negative", { type: "object", properties: { a: { type: "string", minLength: -1 } } }],
    ["minLength is fractional", { type: "object", properties: { a: { type: "string", minLength: 1.5 } } }],
    ["enum is not an array", { type: "object", properties: { a: { enum: "x" } } }],
    ["items is a number", { type: "object", properties: { a: { type: "array", items: 3 } } }],
    ["anyOf is empty", { type: "object", properties: { a: { anyOf: [] } } }],
    ["oneOf is an object", { type: "object", properties: { a: { oneOf: { type: "string" } } } }],
    ["additionalProperties is a string", { type: "object", additionalProperties: "no" }],
    ["pattern is a number", { type: "object", properties: { a: { type: "string", pattern: 5 } } }],
    ["$defs entry is malformed", { type: "object", properties: { a: { $ref: "#/$defs/x" } }, $defs: { x: { type: "nope" } } }],
    ["uniqueItems is a string", { type: "object", properties: { a: { type: "array", uniqueItems: "yes" } } }],
    ["multipleOf is zero", { type: "object", properties: { a: { type: "number", multipleOf: 0 } } }],
  ];
  it.each(MALFORMED)("rejects a schema where %s, committing nothing", (_why, inputSchema) => {
    const r = registry();
    expect(() => r.register(spec(inputSchema))).toThrow(/not a well-formed JSON Schema/);
    expect(r.list()).toEqual([]);
    expect(() => r.registerAll([spec({ type: "object" }), { ...spec(inputSchema), name: "second" }])).toThrow(/not a well-formed JSON Schema/);
    expect(r.list()).toEqual([]);
  });

  const WELL_FORMED: [string, Record<string, unknown>][] = [
    ["a bare object", { type: "object" }],
    ["required: []", { type: "object", properties: {}, required: [] }],
    ["TypeBox-shaped output", { type: "object", properties: { query: { type: "string", minLength: 1 }, limit: { type: "integer", minimum: 1, maximum: 50, default: 10 } }, required: ["query"], additionalProperties: false }],
    ["an MCP-shaped schema with $schema, nullable types, unions and formats", { $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties: { id: { type: ["string", "null"], format: "uuid" }, kind: { enum: ["a", "b"] }, tags: { type: "array", items: { type: "string" }, uniqueItems: true }, when: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] } }, required: ["kind"], additionalProperties: false }],
    ["local $defs and $ref", { type: "object", properties: { a: { $ref: "#/$defs/s" } }, $defs: { s: { type: "string" } } }],
    ["tuple items, boolean schemas and vendor keywords", { type: "object", properties: { pair: { type: "array", items: [{ type: "string" }, { type: "number" }] }, anything: true }, "x-vendor": { any: "thing" }, title: "t", description: "d" }],
  ];
  it.each(WELL_FORMED)("accepts %s", (_what, inputSchema) => {
    const r = registry();
    expect(() => r.register(spec(inputSchema))).not.toThrow();
    expect(r.list()).toHaveLength(1);
  });

  it("property: a keyword is accepted exactly when its value has the type the specification gives it", () => {
    const isSchemaLike = (v: unknown) => typeof v === "boolean" || (typeof v === "object" && v !== null && !Array.isArray(v));
    const legal: Record<string, (v: unknown) => boolean> = {
      required: (v) => Array.isArray(v) && v.every((x) => typeof x === "string") && new Set(v).size === v.length,
      properties: (v) => typeof v === "object" && v !== null && !Array.isArray(v),
      minimum: (v) => typeof v === "number",
      maxLength: (v) => Number.isInteger(v) && (v as number) >= 0,
      enum: (v) => Array.isArray(v),
      items: (v) => isSchemaLike(v),
      anyOf: (v) => Array.isArray(v) && v.length > 0 && v.every(isSchemaLike),
      additionalProperties: (v) => isSchemaLike(v),
      pattern: (v) => typeof v === "string",
      uniqueItems: (v) => typeof v === "boolean",
    };
    const wrongValue = fc.oneof(fc.string(), fc.integer(), fc.double({ noNaN: true, noDefaultInfinity: true }), fc.boolean(), fc.constant(null), fc.array(fc.oneof(fc.string(), fc.integer()), { maxLength: 3 }), fc.constant({}));
    const validator = createJsonSchemaValidator();
    fc.assert(
      fc.property(fc.constantFrom(...Object.keys(legal)), wrongValue, (keyword, value) => {
        const issues = validator.checkSchema({ type: "object", properties: { a: { type: "string" } }, [keyword]: value });
        return (issues.length === 0) === legal[keyword]!(value);
      }),
      { numRuns: 500 },
    );
  });
});
