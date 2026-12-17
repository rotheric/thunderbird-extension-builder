// The filter's background, in-process: its request handler over the given services, behind a `request` that behaves like a page's
// `BackgroundAccess.request` (the payload is copied, an aborted signal rejects at once and aborts the handler's signal, progress reaches
// `onProgress` until the request settled). The interactive actions are the harness's (its confirmation stands for the page's dialog).
import { MODULE_REQUEST_DEFAULT_MS, NO_REQUEST_GRANTS, type BackgroundAccess, type GuardedActions, type MenuClick, type ProjectionService } from "../../../src/application";
import type { Clock, JsonValue, MailAccess, MailSelection, PromptExecutor, RecordStore } from "../../../src/domain";
import { filterBackground } from "../../../src/reference/filter/requests";
import { capturingLogger } from "../../doubles/projection";

/** Where mail goes in these tests: a configured, permitted local model. */
export const LOCAL_DESTINATION = { signature: { provider: "ollama" as const, model: "local-1", endpoint: null }, text: "Ollama (local-1)", permitted: true };

export interface LocalBackgroundDeps {
  mail: MailAccess;
  selection: MailSelection;
  projection: ProjectionService;
  executor: PromptExecutor;
  records: RecordStore;
  clock: Clock;
  actions: GuardedActions;
  destination?: () => typeof LOCAL_DESTINATION | undefined;
}

export function localBackground(deps: LocalBackgroundDeps): Pick<BackgroundAccess, "request"> & { menuClick(click: MenuClick): Promise<void>; requests: string[] } {
  const filter = filterBackground({
    mail: deps.mail,
    selection: deps.selection,
    projection: deps.projection,
    prompts: { run: (r) => deps.executor.run(r), runOne: (r) => deps.executor.runOne(r) },
    records: deps.records,
    clock: deps.clock,
    logger: capturingLogger().logger,
    background: { modelDestination: async () => (deps.destination ? deps.destination() : LOCAL_DESTINATION) },
  });
  const requests: string[] = [];
  return {
    requests,
    menuClick: (click) => filter.menuClick(click),
    request(type: string, payload: Record<string, JsonValue> = {}, options: { signal?: AbortSignal; onProgress?: (data: JsonValue) => void } = {}): Promise<JsonValue> {
      requests.push(type);
      const own = new AbortController();
      let settled = false;
      const answered = filter.requests.handle({ ...structuredClone(payload), type }, { actions: deps.actions, signal: own.signal, deadline: Date.now() + MODULE_REQUEST_DEFAULT_MS, grants: NO_REQUEST_GRANTS, progress: (data) => void (settled || options.onProgress?.(data)) });
      const signal = options.signal;
      if (signal === undefined) return answered.finally(() => (settled = true));
      return new Promise<JsonValue>((resolve, reject) => {
        const abort = () => {
          settled = true;
          own.abort(signal.reason);
          reject(signal.reason);
        };
        if (signal.aborted) return abort();
        signal.addEventListener("abort", abort, { once: true });
        answered.then(resolve, reject).finally(() => {
          settled = true;
          signal.removeEventListener("abort", abort);
        });
      });
    },
  };
}
