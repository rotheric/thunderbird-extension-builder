import { untilAborted } from "../domain";
import { ClearInProgressError, observeClear, type ClearGate } from "./clear-latch";
import type { ActionsScope, GuardedActions } from "./guarded-actions";
import { OperationScope } from "./operation-scope";

interface HostOptions {
  authority: () => ActionsScope;
  latch?: ClearGate | undefined;
  timeoutMs: number;
  index: boolean;
}

interface RequestContext {
  actions: GuardedActions;
  operation: OperationScope;
  cleared: () => boolean;
}

type Interruption = "clearing" | "cancelled" | "timeout";

/** One dispatch owns one authority and cancellation signal. Track cooperating work only.
 * Race external waits against the signal and check it before any side effect. */
export class BackgroundModuleHost {
  constructor(private readonly options: HostOptions) {}

  /** `options` override, for this one dispatch, the deadline and the authority (a request whose scope asks its own page to confirm, S14). */
  async run<T>(signal: AbortSignal | undefined, interrupted: (reason: Interruption) => T, work: (context: RequestContext) => Promise<T>, options: { timeoutMs?: number; authority?: () => ActionsScope } = {}): Promise<T> {
    const { latch, index } = this.options;
    const authority = options.authority ?? this.options.authority;
    const timeoutMs = options.timeoutMs ?? this.options.timeoutMs;
    const all = latch?.allSignal?.();
    const cleared = index ? observeClear(latch) : () => !!all?.aborted || !!latch?.held() && latch.reason?.() !== "index";
    if (cleared()) return interrupted("clearing");
    if (signal?.aborted) return interrupted("cancelled");
    const scope = authority();
    const operation = new OperationScope({ signal, latch, index, timeoutMs });
    operation.signal.addEventListener("abort", scope.revoke, { once: true });
    const ended = () => interrupted(cleared() || operation.signal.reason instanceof ClearInProgressError ? "clearing" : signal?.aborted ? "cancelled" : "timeout");
    let result: T;
    try {
      operation.signal.throwIfAborted();
      result = await untilAborted(work({ actions: scope.actions, operation, cleared }), operation.signal);
      if (operation.signal.aborted || cleared()) return ended();
    } catch (error) {
      if (operation.signal.aborted || cleared()) return ended();
      throw error;
    } finally {
      operation.signal.removeEventListener("abort", scope.revoke);
      scope.revoke();
      await operation.close();
    }
    return cleared() || signal?.aborted ? ended() : result;
  }
}

type Request = { type: string } & Record<string, unknown>;

/** Each module has its own request namespace and bounded set of live ids. Only a
 * trusted page may start work or cancel it. A route validates its own payload. */
export abstract class BackgroundRequests<Response> {
  readonly #pending = new Map<string, AbortController>();

  constructor(private readonly prefix: string, private readonly forbidden: () => Response, private readonly limit = 32) {}

  get inFlight(): number {
    return this.#pending.size;
  }

  abortAll(): void {
    for (const controller of this.#pending.values()) controller.abort();
  }

  async handle(message: unknown, trusted: boolean): Promise<Response | undefined> {
    if (!matchesModule(message, this.prefix)) return undefined;
    if (!trusted) return this.forbidden();
    return this.route(message);
  }

  protected abstract route(request: Request): Promise<Response | undefined>;

  protected cancel(id: string): void {
    this.#pending.get(id)?.abort();
  }

  protected async dispatch(id: string, busy: () => Response, work: (signal: AbortSignal) => Promise<Response>): Promise<Response> {
    if (this.#pending.has(id) || this.inFlight >= this.limit) return busy();
    const controller = new AbortController();
    this.#pending.set(id, controller);
    try {
      return await work(controller.signal);
    } finally {
      this.#pending.delete(id);
    }
  }
}

export function matchesModule(message: unknown, prefix: string): message is Request {
  return typeof message === "object" && message !== null && "type" in message && typeof message.type === "string" && message.type.startsWith(prefix);
}
