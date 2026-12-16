import type { PromptExecutor, RecordStore, SettingsStorage, WebAuthFlow } from "../domain";
import type { AgentAccess } from "./agent-access";
import type { ProjectionService } from "./projection-service";
import type { ModuleServices } from "./module-registration";
import type { BackgroundServices } from "./module-background";
import type { SearchAccess } from "./search-access";

// Invariant E3': the onboarding and settings pages perform no endpoint network I/O and no credential or configuration storage write.
// The page composition (`compose({ role: "page" })`) enforces that structurally instead of trusting every caller: the storage it holds
// rejects every write, and the `fetch` and the web-auth flow its transports hold refuse. What a page does for an endpoint is the
// synchronous `permissions.request` in the click and one trusted `tbas.setup.*` message; the background does the rest.

/** Thrown by the storage, the transports and the sign-in of a page composition when something in it tries to write or to reach an endpoint. */
export class PageForbiddenError extends Error {
  override readonly name = "PageForbiddenError";
  constructor(what: string) {
    super(`${what} is not done by a page: ask the background (invariant E3')`);
  }
}

/** The settings storage as a page sees it: reads work, `set` and `remove` reject. */
export function readOnlySettingsStorage(base: SettingsStorage): SettingsStorage {
  return {
    get: (key) => base.get(key),
    keys: () => base.keys(),
    set: () => Promise.reject(new PageForbiddenError("writing storage")),
    setMany: () => Promise.reject(new PageForbiddenError("writing storage")),
    remove: () => Promise.reject(new PageForbiddenError("writing storage")),
  };
}

/** The `fetch` of a page's transports: every request is refused. */
export const pageFetch = (): Promise<Response> => Promise.reject(new PageForbiddenError("a network request to an endpoint"));

/** The sign-in of a page's MCP connector: refused (`identity.launchWebAuthFlow` runs in the background). The redirect URL is only a string and stays available. */
export function pageWebAuth(redirectUrl: WebAuthFlow["redirectUrl"]): WebAuthFlow {
  return { redirectUrl, launch: () => Promise.reject(new PageForbiddenError("an MCP sign-in")) };
}

// Modules instantiated in a page (E3', seam module-registration). A page must not hand a module a writable IndexedDB record store, the projection
// service's writes, or a model: those belong to the background, and a view mounted in a page reaches them only through a background module host over
// trusted messages (S12's and S14's to build). Until that host exists a page's modules get the services below: reads work, every write and every
// model or agent call rejects `PageForbiddenError`.

/** The record store as a page's modules see it: `get`, `list` and `listKeys` read; every write rejects. */
function readOnlyRecordStore(base: RecordStore): RecordStore {
  const refuse = (): Promise<never> => Promise.reject(new PageForbiddenError("writing records"));
  return { get: (c, k) => base.get(c, k), list: (c, o) => base.list(c, o), listKeys: (c, o) => base.listKeys(c, o), put: refuse, putIfAbsent: refuse, update: refuse, delete: refuse, deleteIf: refuse, clear: refuse };
}

/** The projection service as a page's modules see it: reading its state and the tag permission request (a click's `permissions.request`) work; everything that writes the ledger or the mailbox rejects. */
function readOnlyProjection(base: ProjectionService): ProjectionService {
  const refuse = (): Promise<never> => Promise.reject(new PageForbiddenError("a projection or cleanup"));
  return { isEnabled: () => base.isEnabled(), enable: () => base.enable(), tagSyncAcknowledged: () => base.tagSyncAcknowledged(), ledger: () => base.ledger(), acknowledgeTagSync: refuse, cleanup: refuse, project: refuse };
}

/** A prompt executor that refuses every run: a page sends no mail text to a model. */
const refusingPromptExecutor: PromptExecutor = {
  run: () => {
    throw new PageForbiddenError("a model call");
  },
  runOne: () => Promise.reject(new PageForbiddenError("a model call")),
};

/** An agent that refuses every run. */
const refusingAgent: AgentAccess = { start: () => Promise.reject(new PageForbiddenError("an agent run")) };

const refuseBackground = (what: string) => () => Promise.reject(new PageForbiddenError(what));

/** A page's background services (E3'): only `send` reaches the background (a trusted runtime message); every effect rejects. */
function pageBackgroundServices(send: BackgroundServices["send"]): BackgroundServices {
  return { send, submitJob: refuseBackground("a job submission"), runModels: refuseBackground("a model call"), modelDestination: refuseBackground("reading the model destination"), newMailChanged: refuseBackground("a new-mail subscription change"), grants: { status: refuseBackground("reading a workflow grant"), grant: refuseBackground("a workflow grant"), revoke: refuseBackground("revoking a workflow grant") } };
}

/**
 * What a page instantiates modules over: `services` with records and projection read-only and the model paths refused. `remote` is REQUIRED:
 * search in a page is the background's (`createRemoteSearch`, invariant S1), so whatever `search` the services carry is replaced, and a page
 * module never reaches a vector store or an embedding provider. A module's background requests are `remote.send` (trusted runtime messages); its
 * job, model and subscription services reject (`pageBackgroundServices`).
 */
export function pageModuleServices(services: ModuleServices, remote: { search: SearchAccess; send?: BackgroundServices["send"] }): ModuleServices {
  const send = remote.send ?? (() => Promise.reject(new PageForbiddenError("a background request")));
  return { ...services, records: readOnlyRecordStore(services.records), projection: readOnlyProjection(services.projection), promptExecutor: refusingPromptExecutor, agent: refusingAgent, search: remote.search, background: pageBackgroundServices(send) };
}
