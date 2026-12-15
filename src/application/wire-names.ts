import type { WireNameConstraint } from "../domain";

/** 53-bit string hash (cyrb53). Not cryptographic: it only disambiguates names that had to be rewritten. */
function hash53(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index++) {
    const c = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36).padStart(11, "0");
}

const escapeComponent = (component: string): string => component.replace(/_/g, "_u");

/**
 * The registry name of `tool` as exposed by `source` (an MCP server, a module). Injective: every `_` inside a component
 * is escaped to `_u`, so within an escaped component each `_` is followed by `u`, and the first `__` of the result can
 * only be the separator. Distinct (source, tool) pairs therefore never share a name, which plain `source__tool` did
 * (`a_` + `b` and `a` + `_b` both gave `a___b`). The name is still subject to `toWireName` for provider constraints.
 */
export const namespacedToolName = (source: string, tool: string): string => `${escapeComponent(source)}__${escapeComponent(tool)}`;

const accepts = (c: WireNameConstraint, wire: string): boolean => wire.length >= 1 && wire.length <= c.maxLength && new RegExp(c.pattern).test(wire);

/**
 * The provider-facing name for a registry name. A name that already satisfies the constraint is used
 * as is. Any other is rewritten (characters outside the allowed set become `_`), shortened when too
 * long, and ends in `_<hash of the full original name>`, so two different names that rewrite to the
 * same text still get different wire names. Throws when the constraint cannot be met at all.
 */
export function toWireName(name: string, constraint: WireNameConstraint): string {
  if (accepts(constraint, name)) return name;
  const suffix = `_${hash53(name)}`;
  for (const base of [name.replace(/[^a-zA-Z0-9_-]/g, "_"), name.replace(/[^a-z0-9_]/g, "_")]) {
    const wire = `${base.slice(0, Math.max(0, constraint.maxLength - suffix.length))}${suffix}`;
    if (accepts(constraint, wire)) return wire;
  }
  throw new Error(`cannot derive a ${constraint.provider} wire name for tool "${name}" under ${constraint.pattern} (max ${constraint.maxLength})`);
}

/**
 * The per-provider constraints, mirroring the `Tool name constraints` table of docs/compatibility.md.
 * tests/application/tool-registry.test.ts reads that table and fails when this copy drifts from it.
 */
export const PROVIDER_WIRE_CONSTRAINTS: readonly WireNameConstraint[] = Object.freeze([
  { provider: "openai", pattern: "^[a-zA-Z0-9_-]{1,64}$", maxLength: 64 },
  { provider: "openai-compatible", pattern: "^[a-zA-Z0-9_-]{1,64}$", maxLength: 64 },
  { provider: "ollama", pattern: "^[a-zA-Z0-9_-]{1,64}$", maxLength: 64 },
  { provider: "anthropic", pattern: "^[a-zA-Z0-9_-]{1,128}$", maxLength: 128 },
]);
