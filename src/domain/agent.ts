import type { ModelErrorKind, ProviderKind } from "./model";
import type { JsonSchema } from "./schema";

export interface ToolResult {
  text: string;
  isError?: boolean;
}

/** A tool as the agent loop sees it: the name is the provider-facing wire name. */
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** Receives arguments already validated against `inputSchema`. */
  execute(args: Record<string, unknown>, context: { signal: AbortSignal }): Promise<ToolResult>;
}

/**
 * Decides, before every tool call, whether it may run. `GuardedActions.toolGate` plugs in here. The
 * signal aborts when the run is cancelled; a gate waiting on a human should stop waiting then. A
 * run that is cancelled does not wait for a gate that ignores the signal.
 */
export type ToolGate = (
  call: { name: string; args: Record<string, unknown> },
  context?: { signal: AbortSignal },
) => Promise<{ allow: true } | { allow: false; reason: string }>;

/** An earlier turn of the same conversation, replayed to the model before `prompt`. Text only: tool calls and results of earlier turns are not carried. */
export interface AgentHistoryMessage {
  role: "user" | "assistant";
  text: string;
}

export interface AgentRunRequest {
  systemPrompt?: string;
  /** Earlier turns, oldest first. When the transcript outgrows the context budget the oldest turns give way first, each whole with its answer; `prompt` (the newest user message) is kept, and only a run without history keeps its first (only) message as the task (see `fitTurn`). */
  history?: AgentHistoryMessage[];
  prompt: string;
  tools: ToolDefinition[];
  gate?: ToolGate;
}

export type AgentEvent =
  | { type: "delta"; text: string }
  /**
   * `args` are the call as the model sent it; `ToolGate` and `ToolDefinition.execute` receive them validated. `toolCallId` is
   * the model's own id of the call: it pairs a start with its end, which arrive in completion order when calls run in
   * parallel, so a consumer must correlate by it and never by tool name or arrival order.
   */
  | { type: "tool_start"; toolCallId: string; name: string; args: Record<string, unknown> }
  | { type: "tool_end"; toolCallId: string; name: string; text: string; isError: boolean }
  /** `incomplete: "length"`: the model stopped at its output limit, so `text` is a cut-off answer (see `AgentRunResult.incomplete`). */
  | { type: "final"; text: string; incomplete?: "length" }
  | { type: "cancelled" }
  | { type: "error"; message: string; failure?: AgentFailure };

/**
 * Why a run failed, as plain data: the `ModelError` fields a view needs to say which provider, what went wrong and what
 * to do (`detail` is the provider's or runtime's own text, without the prefix `message` adds). Absent when the failure
 * was not a model failure the runtime could classify.
 */
export interface AgentFailure {
  kind: ModelErrorKind;
  provider: ProviderKind;
  status?: number;
  hint?: string;
  detail: string;
}

type AgentRunStatus = "completed" | "cancelled" | "error";

export interface AgentRunResult {
  status: AgentRunStatus;
  text: string;
  errorMessage?: string;
  /** The structured form of `errorMessage` (status `error`). */
  failure?: AgentFailure;
  /** Status `completed` only: the answer was cut off because the model hit its output limit (`stopReason` "length"); `text` is the partial answer, not a complete one. */
  incomplete?: "length";
  /** Older turns were dropped from what the model saw, to stay inside the context budget (the tool-call/result pairs that remain are whole). */
  truncated?: boolean;
}

export interface AgentRun {
  /** Ordered events. Ends after the terminal event (`final`, `cancelled` or `error`). */
  events: AsyncIterable<AgentEvent>;
  /** Idempotent. After it, no further `delta` is delivered. */
  cancel(): void;
  result: Promise<AgentRunResult>;
}

export interface AgentRuntime {
  /**
   * Throws `ModelError` before anything is sent when the run cannot be served: `unsupported_capability` (tools declared on a
   * model without tool calling) or `context_exceeded` (the instructions and tool definitions alone exceed the context budget).
   */
  run(request: AgentRunRequest): AgentRun;
}
