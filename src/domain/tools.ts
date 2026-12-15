import type { ToolDefinition, ToolResult } from "./agent";
import type { JsonSchema, SchemaValidationError } from "./schema";

export interface ToolCallContext {
  signal: AbortSignal;
  /**
   * The authority the call runs under, opaque to the domain: the host (never a module or the model) supplies the
   * `GuardedActions` of the dispatch the call belongs to (interactive for a chat turn, bound to a workflow id for a
   * workflow-driven agent). There is no default: `ToolRegistry.invoke` refuses a call that carries none
   * (`no_authority`) and never substitutes interactive actions, so a handler that sees this field absent was not
   * dispatched through the registry and must fail closed.
   */
  actions?: unknown;
}

/** What a dispatch must hand `ToolRegistry.invoke`: the authority (required, never defaulted) and, optionally, the cancellation signal. */
export interface ToolInvocation {
  /** The `GuardedActions` of the caller's own dispatch (opaque to the domain). Callers must pass the actions of their own dispatch; absent => `no_authority`. */
  actions: object;
  signal?: AbortSignal;
}

/** A tool as modules and MCP sources describe it. `name` is the unique registry name. */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** Name the execution policy knows the tool by. Defaults to `name`; MCP-sourced tools use `mcpAction(server, tool)`. */
  policyAction?: string;
  /** Receives arguments already validated and coerced against `inputSchema`. */
  handler(args: Record<string, unknown>, context: ToolCallContext): Promise<ToolResult>;
}

/** `no_authority`: the call carried no `actions`; nothing ran (no handler call, no raw port call). */
export type ToolErrorCode = "unknown_tool" | "invalid_input" | "handler_error" | "no_authority";

export interface ToolError {
  code: ToolErrorCode;
  message: string;
  issues?: SchemaValidationError[];
}

export type ToolOutcome = { ok: true; result: ToolResult } | { ok: false; error: ToolError };

/** Per-provider function-name constraint, read from the `Tool name constraints` table of docs/compatibility.md. */
export interface WireNameConstraint {
  provider: string;
  /** Source of a regular expression the whole wire name must match. */
  pattern: string;
  maxLength: number;
}

export interface ToolRegistry {
  /** Throws on a duplicate name or a malformed spec. */
  register(tool: ToolSpec): void;
  /** Removes a tool. Returns whether it was registered. Its wire names are freed. */
  unregister(name: string): boolean;
  /**
   * Atomically removes `remove` (names that are not registered are ignored) and registers `add`: the additions are validated
   * against what remains, so a source can replace its own entries (refreshed MCP discovery) without a duplicate-name clash.
   * Nothing changes when anything is invalid.
   */
  replace(remove: readonly string[], add: readonly ToolSpec[]): void;
  /** Registers every tool or none: all are validated (names, schemas, wire-name collisions, also among themselves) before any is committed. */
  registerAll(tools: readonly ToolSpec[]): void;
  get(name: string): ToolSpec | undefined;
  list(): ToolSpec[];
  /**
   * Fails closed: a call without `context.actions` returns `no_authority` with zero handler calls (it is never run as the
   * user by default). Otherwise validates `args` against the tool's schema first; invalid input returns `invalid_input`
   * with zero handler calls. Callers must pass the actions of their own dispatch.
   */
  invoke(name: string, args: unknown, context: ToolInvocation): Promise<ToolOutcome>;
  /** Provider-facing name; one-to-one with registry names per provider. Throws for an unknown provider or tool. */
  wireName(name: string, provider: string): string;
  resolveWireName(wire: string, provider: string): string | undefined;
  /**
   * The registered tools as the agent loop sees them (wire names, executing through `invoke`). `actions` is the
   * authority every call runs under (see `ToolCallContext.actions`): callers must pass the actions of their own
   * dispatch (a workflow-driven agent passes the `GuardedActions` bound to its workflow, so registry tools run as that
   * workflow and not as the user); absent => every call returns a `no_authority` error and runs nothing.
   */
  toAgentTools(provider: string, actions: object): ToolDefinition[];
}
