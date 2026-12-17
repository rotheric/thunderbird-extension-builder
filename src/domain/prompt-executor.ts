import type { ModelErrorKind, ModelRole } from "./model";
import type { JsonSchema } from "./schema";

/**
 * `native`: the provider enforces the schema. `prompt+validate`: the schema is described in the instruction and the reply is validated
 * (AC-PROMPT-1). A result carries the mode its item actually ran in: a native request the model could not serve
 * (`unsupported_capability`, e.g. a schema the provider has no native form for) is redone as `prompt+validate`.
 */
export type StructuredMode = "native" | "prompt+validate";

export type OutputParse<T> = { ok: true; value: T } | { ok: false; issues: string[] };

/**
 * What a model reply must look like. `jsonSchema` is what the model is told (or, natively, held to); `parse` is the
 * validation every reply passes before anything uses it. Build one from JSON Schema with `outputSchemaFromJson`, or
 * from a Zod type (`{jsonSchema: z.toJSONSchema(t), parse: ...}`) in a module's `prompts.ts`.
 */
export interface OutputSchema<T> {
  jsonSchema: JsonSchema;
  parse(value: unknown): OutputParse<T>;
}

export interface BatchProgress {
  total: number;
  /** Items finished with `ok`. */
  done: number;
  /** Items finished without a value: `invalid_output`, `timeout` or `error`. */
  failed: number;
  /** Items that were cancelled (in flight, or never dispatched). */
  cancelled: number;
  inFlight: number;
}

export interface BatchOptions {
  /** Most model calls in flight at once (default 3), also while a timed-out call is still running (see `abandonGraceMs`). */
  concurrency?: number;
  /** Wall-clock limit per item, re-asks included (default 60 000 ms). A timeout affects that item only. */
  itemTimeoutMs?: number;
  /** Re-asks after an invalid reply (default 2): at most `1 + maxRetries` model calls per item. */
  maxRetries?: number;
  /**
   * After an item times out, its model call may still be running (a client that ignores its signal). The slot stays occupied
   * until that call settles, so the concurrency bound holds; after this many ms (default 30 000) the call is logged as leaked and
   * the slot is released. A batch cancel does not wait for it.
   */
  abandonGraceMs?: number;
  /** An external cancel (also available as `BatchRun.cancel`). */
  signal?: AbortSignal;
  onProgress?: (progress: BatchProgress) => void;
}

export interface ItemFailure {
  kind: ModelErrorKind | "not_configured" | "unexpected";
  message: string;
  status?: number;
  hint?: string;
}

interface ItemBase {
  /** Position of the item in the request. */
  index: number;
  mode: StructuredMode;
}

export type ItemResult<T> =
  | (ItemBase & { status: "ok"; value: T; raw: string; attempts: number; truncated: boolean })
  | (ItemBase & { status: "invalid_output"; raw: string; issues: string[]; attempts: number; truncated: boolean })
  | (ItemBase & { status: "timeout"; attempts: number })
  /**
   * `sent`: whether a request of this item may have reached the model: one of its attempts did (an invalid answer that was re-asked, a 429
   * before a refused retry), or the failure is not a refusal made before any send. False only when nothing of the item can have left.
   */
  | (ItemBase & { status: "error"; error: ItemFailure; attempts: number; sent: boolean })
  | (ItemBase & { status: "cancelled"; attempts: number });

export interface BatchResult<T> {
  /** `cancelled` when a cancel was observed before every item finished; `completed` otherwise (items may still have failed). */
  status: "completed" | "cancelled";
  mode: StructuredMode;
  total: number;
  done: number;
  failed: number;
  cancelled: number;
  /** One entry per item, in request order. Results finished before a cancel are kept. */
  results: ItemResult<T>[];
}

export interface BatchRun<T> {
  result: Promise<BatchResult<T>>;
  /** Idempotent. Stops dispatching, aborts the in-flight calls through their `AbortSignal` and settles `result` as `cancelled`. */
  cancel(): void;
  progress(): BatchProgress;
  /** The items finished so far (available while running, and after a cancel), in request order. */
  partial(): ItemResult<T>[];
}

export interface PromptRunRequest<TItem, TOut> {
  /** Task instructions (trusted; they live in a module's `prompts.ts`). */
  instructions: string;
  schema: OutputSchema<TOut>;
  items: readonly TItem[];
  /** The user message for one item. Its content is untrusted data (mail), never instructions. */
  render(item: TItem, index: number): string;
  /** The model role (default `generative`) and, optionally, another model id of the same configured provider. */
  role?: ModelRole;
  model?: string;
  options?: BatchOptions;
}

/** Typed model execution with validation, bounded parallelism, cancellation and failure isolation (spec 7.2). */
export interface PromptExecutor {
  run<TItem, TOut>(request: PromptRunRequest<TItem, TOut>): BatchRun<TOut>;
  /** One message: a batch of one. */
  runOne<TOut>(request: Omit<PromptRunRequest<string, TOut>, "items" | "render"> & { input: string }): Promise<ItemResult<TOut>>;
}
