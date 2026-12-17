import { ModelError, originPattern, untilAborted, withTimeout, type Logger, type McpCredentials, type McpServerConfig, type ModelClient, type ModelConfig, type ModelRole, type OriginPermissions } from "../domain";
import { ClearInProgressError, clearingSentence, refuseWhileClearing, type ClearGate } from "./clear-latch";
import { resetKeptOverrides } from "./endpoint-overrides";
import {
  checkMcpConfig,
  checkModelConfig,
  denied,
  describeMcpSaveFailure,
  describeModelFailure,
  keepStoredKey,
  keepStoredOverrides,
  permissionNeeded,
  modelOrigin,
  modelSignature,
  sameModelSignature,
  scrubForDisplay,
  type EndpointBackend,
  type McpAuthorizeOptions,
  type ModelSignature,
  type RemoveOutcome,
  type McpSaveOutcome,
  type McpTestOutcome,
  type McpToolsOutcome,
  type SaveOutcome,
  type TestOutcome,
} from "./endpoint-setup";
import { afterSave, endpointOriginsInUse, isAuthorizationOrigin, mcpOperationFailure } from "./endpoint-origins";
import { McpConfigError } from "./mcp-servers";
import { McpStaleSelectionError, McpStaleServerError, mcpShownState, type McpService, type McpSnapshot, type McpToolDelta } from "./mcp-service";
import { ModelSettingsError, type ModelSettingsStore } from "./model-settings";

interface EndpointOpsDeps {
  models: ModelSettingsStore;
  mcp: McpService;
  /**
   * `remove` gives an origin up once nothing uses it. `has` (when given) lets a save refuse to commit an endpoint whose permission is gone by the time it
   * is written (a test that released the origin it had been granted): nothing is stored then (`permission_denied`).
   */
  origins: Pick<OriginPermissions, "remove"> & Partial<Pick<OriginPermissions, "has" | "grantedOrigins">>;
  /** The client for one configuration (the composition root passes the Pi adapter, over the permission-guarded fetch). Used for the connection test only. */
  createClient: (config: ModelConfig) => ModelClient;
  /** Invariant E4: an operation that has not written yet stops, and says `clearing`, once "Clear all local data" holds it. */
  latch?: ClearGate;
  logger?: Logger;
  /**
   * Called after the configuration of `role` was saved or removed and committed, under the exclusive lock (E2). For `embedding` the composition root
   * switches the opt-in to future indexing off when its reviewed destination is no longer the configured one; for `generative` every module switches
   * off an approval it holds for another model. It MUST NOT reject: it handles and logs its own failures, and resolves whether the re-check of the
   * new-mail opt-in ran (`false` adds `RECHECK_FAILED_NOTE` to the save's message). The save stands either way; each send re-checks its destination.
   * `committed` is the configuration now stored (`undefined` after a removal), handed over so the hook can log the change before it awaits anything:
   * called right after the commit, with no await between (S25: no grant's final write can land between the commit and the consent epoch's entry).
   */
  onConfigChanged?: (role: ModelRole, committed: ModelConfig | undefined) => Promise<boolean>;
  /** Bounds of the network operations, for tests; the defaults are `ENDPOINT_OPERATION_TIMEOUT_MS` and `SIGN_IN_TIMEOUT_MS`. */
  timeouts?: { operationMs?: number; signInMs?: number };
  /**
   * Runs `work` while keeping the background (an event page) alive until it settles (the composition passes `keepAliveWhile`). Every bounded network
   * operation (a connection test, a discovery, a sign-in) waits under it: a page that is stopped while one waits would never reach its own bound, and the
   * user would be told nothing. Without it (tests) the wait is not extended.
   */
  keepAlive?: <T>(work: () => Promise<T>) => Promise<T>;
  /**
   * How long the origin an UNSAVED test (or a refused save) was granted is kept before it is given back (default `0`: at once; the composition root passes
   * `TEST_ORIGIN_RELEASE_GRACE_MS`). A page's Save click obtains the grant first and sends its message afterwards; a release of the test's grant landing between
   * the two would take the grant away from a save that is on its way. A save claims the origin (`#claims`), which a release that fires meanwhile respects, and a later test of the same origin replaces the pending release with its own.
   */
  releaseGraceMs?: number;
}

/** The grace the composition gives an unsaved test's origin before it is released (see `EndpointOpsDeps.releaseGraceMs`). */
export const TEST_ORIGIN_RELEASE_GRACE_MS = 10_000;

export { endpointOriginsInUse } from "./endpoint-origins";

/** How long a connection test or a discovery may take before it is given up (the model client's own request timeout is shorter; this is the operation's bound). */
const ENDPOINT_OPERATION_TIMEOUT_MS = 30_000;
/** The interactive sign-in waits for a person at a consent screen: minutes are normal, forever is not. */
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;

/** Why a bounded network operation stopped waiting: `cancelled` (the clear-all aborted it) or `timeout`. */
type StopWhy = "cancelled" | "timeout";
const CANCEL_REASON = "cancelled";
const TIMEOUT_REASON = "timeout";

/** Appended to a saved embedding endpoint's message when the new-mail setting could not be re-checked against it. */
export const RECHECK_FAILED_NOTE = " The setting for indexing new mail could not be re-checked against this endpoint; new mail is still sent only to the endpoint it was set up for. Check it in the settings.";
/** A Remove or Disconnect from a page that displayed another state than the stored one. */
const STALE_REMOVE_MESSAGE = "This was changed after the page showed it (in another tab, perhaps), so nothing was removed. The page was refreshed; check it and try again.";
const CANCELLED_MESSAGE = "The request was cancelled because local data is being cleared. Nothing was stored.";
const TIMEOUT_MESSAGE = "The endpoint did not answer in time. Check that it is running and reachable, then try again.";

/** A sign-in that timed out waited for a PERSON, not for the endpoint: saying the endpoint did not answer would be untrue. */
const SIGN_IN_TIMEOUT_TEXT = "The sign-in was not completed in time. Try again and finish the sign-in window.";

function stopped(origin: string, why: StopWhy, signIn = false): Extract<TestOutcome, { status: "failed" }> {
  return { status: "failed", origin, kind: why === "cancelled" ? "aborted" : "timeout", message: why === "cancelled" ? CANCELLED_MESSAGE : signIn ? SIGN_IN_TIMEOUT_TEXT : TIMEOUT_MESSAGE };
}

/** What a refusal during a clear says: the clear that is running (everything, or only the index), not always "local data". */
const clearingMessage = (error: ClearInProgressError): string => `${clearingSentence(error.reason)}, so nothing was changed. Try again when it is done.`;

/**
 * Everything the setup pages ask for that touches an endpoint or a credential, run by the BACKGROUND (invariant E3': a page
 * performs no endpoint network I/O and no credential or configuration write; it makes the synchronous `permissions.request` and sends
 * one trusted `tbas.setup.endpoint` message). One instance owns the model settings, the MCP service with its credential lock and its
 * per-server generation, and the origin release, so a connection test in flight, a discovery, a sign-in and a disconnect all meet in
 * one place. `idle()` waits for the operations in flight (the clear-all waits for them before it reports).
 *
 * Each operation takes what the form SUBMITTED and acts on that: a server is saved first (under the submitted address), then tested,
 * discovered or signed in, so the address the user granted access to is the address that is contacted. The unused-origin release
 * runs after every successful save path.
 */
export class EndpointOps implements EndpointBackend {
  readonly #d: EndpointOpsDeps;
  readonly #inflight = new Set<Promise<unknown>>();
  /** The abort controllers of the network operations in flight (connection tests, discovery, sign-in): `abortAll` fires them. */
  readonly #aborts = new Set<AbortController>();
  #writes: Promise<unknown> = Promise.resolve();
  /**
   * Origins a save has been asked for and has not finished with, with how many: the release that follows an UNSAVED test must not take back an origin a
   * concurrent save of the same endpoint has claimed (that save already holds the page's grant). Raised synchronously when the save is called, lowered when it ends.
   */
  readonly #claims = new Map<string, number>();
  /** The releases of unsaved tests' origins that wait out their grace, by origin. */
  readonly #graces = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(deps: EndpointOpsDeps) {
    this.#d = deps;
  }

  /** Resolves when every operation that was handed to this instance so far has finished. */
  async idle(): Promise<void> {
    while (this.#inflight.size > 0) await Promise.allSettled([...this.#inflight]);
  }

  /**
   * Aborts every network operation in flight (a model or embedding test, an MCP test, a discovery, a sign-in): each stops waiting at once and
   * reports `aborted`, and nothing a late answer carries is stored. The clear-all calls this right after it takes the latch, BEFORE it awaits `idle()`,
   * so an endpoint that never answers cannot hold it (E4).
   */
  abortAll(): void {
    for (const controller of [...this.#aborts]) controller.abort(CANCEL_REASON);
    // A release that waits out its grace is dropped: the clear-all gives up every granted endpoint origin itself.
    for (const origin of [...this.#graces.keys()]) this.#cancelGrace(origin);
  }

  #cancelGrace(origin: string): void {
    const timer = this.#graces.get(origin);
    if (timer !== undefined) clearTimeout(timer);
    this.#graces.delete(origin);
  }

  /**
   * Runs one network operation under its own `AbortSignal`: it fires on `abortAll` and after `timeoutMs`. The wait ends with the signal even
   * when the work takes none (the work is left behind and its late result is dropped). Resolves `{ stopped }` for either stop, the value otherwise.
   */
  async #bounded<T>(timeoutMs: number, work: (signal: AbortSignal) => Promise<T>): Promise<{ done: true; value: T } | { done: false; why: StopWhy }> {
    const controller = new AbortController();
    this.#aborts.add(controller);
    if (this.#d.latch?.held()) controller.abort(CANCEL_REASON);
    const timer = setTimeout(() => controller.abort(TIMEOUT_REASON), timeoutMs);
    try {
      const wait = () => untilAborted(() => work(controller.signal), controller.signal);
      // The WHOLE wait, up to the operation's own bound, is under the keep-alive: the timer that reports `timeout` only fires in a page that is still running.
      return { done: true, value: await (this.#d.keepAlive ? this.#d.keepAlive(wait) : wait()) };
    } catch (error) {
      if (controller.signal.aborted) return { done: false, why: controller.signal.reason === TIMEOUT_REASON ? "timeout" : "cancelled" };
      throw error;
    } finally {
      clearTimeout(timer);
      this.#aborts.delete(controller);
    }
  }

  get #operationMs(): number {
    return this.#d.timeouts?.operationMs ?? ENDPOINT_OPERATION_TIMEOUT_MS;
  }

  /**
   * Configuration writes run one at a time: a save or removal reads what is stored, writes, and then decides from the stored configurations whether an
   * origin is still used. Two of them interleaving would act on a read the other has already made stale (a key kept from a configuration that is gone, an
   * origin given up that the other save has just started to use). Only the storage and permission steps are inside; the network steps that follow a save are not.
   */
  #exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#writes.then(fn, fn);
    this.#writes = run.then(() => undefined, () => undefined);
    return run;
  }

  #track<T>(body: () => Promise<T>): Promise<T> {
    const run = body();
    const entry = run.then(
      () => undefined,
      () => undefined,
    );
    this.#inflight.add(entry);
    void entry.then(() => this.#inflight.delete(entry));
    return run;
  }

  // ---- models -----------------------------------------------------------------------------------------------------

  saveModel(role: ModelRole, config: ModelConfig): Promise<SaveOutcome> {
    return this.#track(async () => {
      const checked = checkModelConfig(role, config);
      if (checked.status !== "ok") return checked.outcome;
      const outcome = await this.#claiming(checked.origin, async (): Promise<SaveOutcome> => {
        try {
          return await this.#exclusive(async () => {
            refuseWhileClearing(this.#d.latch, "saving a model endpoint");
            // The page's grant may have been given back since (a connection test of this endpoint that was not saved releases what it was granted): a save does not
            // commit an endpoint it cannot use. Nothing is stored; the user is asked again.
            if (!(await this.#stillGranted(checked.origin))) return permissionNeeded(checked.origin);
            const before = await this.#d.models.get(role);
            refuseWhileClearing(this.#d.latch, "saving a model endpoint");
            // The form is the authority for what it shows: the key it left empty and the per-model settings it does not show stay as stored.
            const stored = keepStoredOverrides(before, keepStoredKey(before, config));
            await this.#d.models.set(role, stored);
            const rechecked = (await this.#d.onConfigChanged?.(role, stored)) ?? true;
            // The configuration moved to another origin: the old one is given up when nothing else uses it.
            const beforeOrigin = before === undefined ? undefined : modelOrigin(before);
            if (beforeOrigin !== undefined && beforeOrigin !== checked.origin) await this.#release(beforeOrigin);
            // The save stands whatever the re-check did: it is said when the re-check could not run, so the user is not left to assume the new-mail setting was looked at.
            return { status: "saved", origin: checked.origin, message: `Saved. Access to ${checked.origin} is allowed.${rechecked ? "" : RECHECK_FAILED_NOTE}` } as const;
          });
        } catch (error) {
          if (error instanceof ClearInProgressError) return { status: "failed", kind: "clearing", message: clearingMessage(error) } as const;
          if (error instanceof ModelSettingsError) return { status: "invalid", message: error.message } as const;
          this.#d.logger?.warn("saving a model endpoint failed", { role, errorName: error instanceof Error ? error.name : "error" });
          return { status: "failed", message: "The endpoint could not be saved." } as const;
        }
      });
      // A save that stored nothing leaves the origin the click was granted unused: it goes back unless something else uses it.
      if (outcome.status !== "saved") await this.#releaseIfUnused(checked.origin);
      return outcome;
    });
  }

  /**
   * Sends one request to the submitted endpoint: a one-sentence completion for the generative role, one short embedding for the embedding role. Stores nothing,
   * so the host permission the click was granted for it is given back afterwards unless a stored configuration uses it or a save of it is in flight.
   */
  testModel(role: ModelRole, config: ModelConfig): Promise<TestOutcome> {
    return this.#track(async () => {
      const checked = checkModelConfig(role, config);
      if (checked.status !== "ok") return checked.outcome;
      this.#cancelGrace(checked.origin); // a release of this origin that is waiting belongs to an earlier test: this one uses it
      try {
        // Exactly one request: the test never retries (a 429 would otherwise be sent again). The stored key is used only for the same origin (port included).
        const probe: ModelConfig = { ...keepStoredKey(await this.#d.models.get(role).catch(() => undefined), config), maxRetries: 0 };
        try {
          const client = this.#d.createClient(probe);
          const result = await this.#bounded<unknown>(this.#operationMs, (signal) => (role === "generative" ? client.complete({ messages: [{ role: "user", text: "Reply with the single word OK." }], signal }) : client.embed({ input: ["connection test"], signal })));
          if (!result.done) return stopped(checked.origin, result.why);
          return { status: "ok", origin: checked.origin, message: `The ${role} endpoint at ${checked.origin} answered.` } as const;
        } catch (error) {
          // The origin's permission went between the request and the probe (E1 refused it): the same outcome as a denial.
          if (error instanceof ModelError && error.kind === "permission_denied") return denied(checked.origin);
          return describeModelFailure(error, config, checked.origin);
        }
      } finally {
        await this.#releaseIfUnused(checked.origin);
      }
    });
  }

  /**
   * Clears the configuration of a role and gives its origin up when no other configuration uses it. Bound to what the page displayed (`expected`: provider, model,
   * endpoint): under the exclusive lock, a stored configuration with another signature (another tab saved a newer one), or none, is `stale` and nothing is removed.
   */
  removeModel(role: ModelRole, expected: ModelSignature): Promise<RemoveOutcome> {
    return this.#track(() =>
      this.#exclusive(async (): Promise<RemoveOutcome> => {
        refuseWhileClearing(this.#d.latch, "removing a model endpoint");
        const before = await this.#d.models.get(role);
        if (before === undefined || !sameModelSignature(modelSignature(before), expected)) return { status: "stale", message: STALE_REMOVE_MESSAGE };
        refuseWhileClearing(this.#d.latch, "removing a model endpoint");
        await this.#d.models.clear(role);
        await this.#d.onConfigChanged?.(role, undefined);
        const origin = modelOrigin(before);
        if (origin !== undefined) await this.#release(origin);
        return { status: "removed", message: "Removed." };
      }),
    );
  }

  /** "Reset kept settings" (`resetKeptOverrides`), under the exclusive lock (E2). */
  resetModelOverrides(role: ModelRole, expected: ModelSignature, kept: readonly string[]): Promise<RemoveOutcome> {
    return this.#track(() => this.#exclusive(() => resetKeptOverrides(this.#d, role, expected, kept)));
  }

  // ---- MCP servers ------------------------------------------------------------------------------------------------

  saveMcp(config: McpServerConfig, secrets?: McpCredentials): Promise<McpSaveOutcome> {
    return this.#track(async () => {
      const saved = await this.#saveSubmitted(config, secrets);
      if (saved.status !== "ok") return saved.status === "invalid" ? saved.outcome : saved.outcome.status === "failed" ? { status: "failed" as const, message: saved.outcome.message, ...(saved.outcome.kind === "clearing" ? { kind: "clearing" } : {}) } : saved.outcome;
      return { status: "saved", origin: saved.origin, message: `Saved. Access to ${saved.origin} is allowed.` } as const;
    });
  }

  /** Saves, then tests, as one operation. */
  saveAndTestMcp(config: McpServerConfig, secrets?: McpCredentials): Promise<McpTestOutcome> {
    return this.#track(async () => {
      const saved = await this.#saveSubmitted(config, secrets);
      if (saved.status === "invalid") return saved.outcome as McpTestOutcome;
      if (saved.status === "refused") return saved.outcome;
      return afterSave(await this.#testSaved(saved.config, saved.origin, secrets));
    });
  }

  /**
   * Lists the tools of the SUBMITTED server (saved first, so the address that was granted is the address that is contacted), caches
   * them and registers the enabled ones. A discovery the server's own change overtook rejects `McpConfigError`: reported as "the tool
   * list was not updated", with nothing stored.
   */
  discoverMcp(config: McpServerConfig, options: { secrets?: McpCredentials } = {}): Promise<McpTestOutcome> {
    return this.#track(async () => {
      const saved = await this.#saveSubmitted(config, options.secrets);
      if (saved.status === "invalid") return saved.outcome as McpTestOutcome;
      if (saved.status === "refused") return saved.outcome;
      try {
        const run = await this.#bounded(this.#operationMs, (signal) => this.#d.mcp.discover(saved.config.id, { signal }));
        if (!run.done) return this.#afterStop(saved.origin, run.why);
        const found = run.value;
        return afterSave({ status: "ok", origin: saved.origin, message: `${found.tools.length} tool(s) found, ${found.registered.length} enabled.`, tools: found.tools.length } as McpTestOutcome);
      } catch (error) {
        return afterSave(mcpOperationFailure(error, saved.origin, options.secrets));
      }
    });
  }

  /**
   * The interactive OAuth sign-in of the SUBMITTED server (saved first), run here: `identity.launchWebAuthFlow` is called from the background. `authorizationServer`:
   * the authorization server's origin the click was granted (AC-HARD-3); like an unsaved test's grant it goes back afterwards unless the server's stored sign-in
   * state now uses it (`originsInUse`).
   */
  authorizeMcp(config: McpServerConfig, secrets?: McpCredentials, options: McpAuthorizeOptions = {}): Promise<McpTestOutcome> {
    const extra = isAuthorizationOrigin(options.authorizationServer, originPattern(config?.url ?? "") ?? "") ? options.authorizationServer : undefined;
    const signIn = async (): Promise<McpTestOutcome> => {
      const saved = await this.#saveSubmitted(config, secrets);
      if (saved.status === "invalid") return saved.outcome as McpTestOutcome;
      if (saved.status === "refused") return saved.outcome;
      try {
        const run = await this.#bounded(this.#d.timeouts?.signInMs ?? SIGN_IN_TIMEOUT_MS, (signal) => this.#d.mcp.authorize(saved.config.id, { signal }));
        if (!run.done) return this.#afterStop(saved.origin, run.why, true);
        return afterSave({ status: "ok", origin: saved.origin, message: "Signed in." } as McpTestOutcome);
      } catch (error) {
        return afterSave(mcpOperationFailure(error, saved.origin, secrets));
      }
    };
    return this.#track(async () => {
      try {
        return await signIn();
      } finally {
        if (extra !== undefined) await this.#releaseIfUnused(extra);
      }
    });
  }

  /** The server as ONE state: configuration, cached tools and revision, read under the server's lock (a read: no latch, no write). */
  mcpSnapshot(id: string): Promise<McpSnapshot | undefined> {
    return this.#d.mcp.snapshot(id);
  }

  /**
   * Changes which discovered tools are offered (storage only: no network). The one place the enabled set changes: a per-tool delta applied to the stored set; a
   * selection with no revision is refused. The answer carries the persisted set and the new revision.
   */
  setMcpTools(id: string, change: McpToolDelta, revision: string): Promise<McpToolsOutcome> {
    return this.#track(async (): Promise<McpToolsOutcome> => {
      try {
        refuseWhileClearing(this.#d.latch, "changing the enabled tools");
        const stored = await this.#d.mcp.setEnabledTools(id, change, revision);
        return { status: "saved", message: "Saved.", enabled: stored.enabled, revision: stored.revision, shown: mcpShownState(stored.config, stored.credentials) };
      } catch (error) {
        if (error instanceof McpStaleSelectionError) return { status: "stale", message: "This server changed after its tools were shown (its address, sign-in or tool list is different now), so the selection was not saved. The list was refreshed; choose again." } as const;
        if (error instanceof ClearInProgressError) return { status: "failed", message: clearingMessage(error) } as const;
        return { status: "failed", message: error instanceof McpConfigError ? scrubForDisplay(error.message) : "The tool selection could not be saved." } as const;
      }
    });
  }

  /**
   * Removes a server and its credentials (under the one credential lock) and gives its origin up when nothing else uses it. `revision`: the server as the page
   * displayed it; the service compares it under the server's lock, and another stored state is `stale` with nothing removed.
   */
  removeMcp(id: string, revision: string): Promise<RemoveOutcome> {
    return this.#track(() =>
      this.#exclusive(async (): Promise<RemoveOutcome> => {
        refuseWhileClearing(this.#d.latch, "removing an MCP server");
        const before = (await this.#d.mcp.list()).find((s) => s.id === id);
        // Read before the credentials go: the authorization servers its sign-in used are given up with it when nothing else uses them (AC-HARD-3).
        const authorization = before === undefined ? [] : await this.#d.mcp.authorizationOrigins(before);
        try {
          await this.#d.mcp.remove(id, revision);
        } catch (error) {
          if (error instanceof McpStaleServerError) return { status: "stale", message: STALE_REMOVE_MESSAGE };
          throw error;
        }
        const origin = before === undefined ? undefined : originPattern(before.url);
        for (const gone of new Set([...(origin === undefined ? [] : [origin]), ...authorization])) await this.#release(gone);
        return { status: "removed", message: "Removed." };
      }),
    );
  }

  /**
   * Disconnects a server (credentials and discovery go, the configuration stays: its origin stays too). Bound to `revision` as `removeMcp` is. The authorization
   * servers its sign-in state named are no longer used by it: each is given up when nothing else uses it (AC-HARD-3).
   */
  disconnectMcp(id: string, revision: string): Promise<RemoveOutcome> {
    return this.#track(async (): Promise<RemoveOutcome> => {
      refuseWhileClearing(this.#d.latch, "disconnecting an MCP server");
      const before = (await this.#d.mcp.list()).find((s) => s.id === id);
      const authorization = before === undefined ? [] : await this.#d.mcp.authorizationOrigins(before);
      try {
        await this.#d.mcp.disconnect(id, revision);
      } catch (error) {
        if (error instanceof McpStaleServerError) return { status: "stale", message: STALE_REMOVE_MESSAGE };
        throw error;
      }
      for (const origin of authorization) await this.#releaseNow(origin);
      return { status: "removed", message: "Disconnected. Credentials and the tool list were removed." };
    });
  }

  // ---- shared -----------------------------------------------------------------------------------------------------

  /** Runs `body` while `origin` is claimed by a save (see `#claims`). */
  async #claiming<T>(origin: string | undefined, body: () => Promise<T>): Promise<T> {
    if (origin !== undefined) this.#claims.set(origin, (this.#claims.get(origin) ?? 0) + 1);
    try {
      return await body();
    } finally {
      if (origin !== undefined) {
        const left = (this.#claims.get(origin) ?? 1) - 1;
        if (left <= 0) this.#claims.delete(origin);
        else this.#claims.set(origin, left);
      }
    }
  }

  /**
   * An operation that was granted `origin` by the page's click and stored nothing that uses it (a connection test, a refused or failed save) gives it back:
   * after the operation, under the same exclusive lock as every configuration write, the origin is released unless a stored configuration uses it or a
   * save of it is in flight. A failure of the permissions API is housekeeping (logged).
   */
  #releaseIfUnused(origin: string): Promise<void> {
    const grace = this.#d.releaseGraceMs ?? 0;
    if (grace > 0) {
      // Not at once: a save of this endpoint may have been granted by the page's click and not have arrived yet (see `releaseGraceMs`). Any operation for the
      // origin that starts meanwhile cancels this (`#cancelGrace`); the one that ends later schedules its own.
      this.#cancelGrace(origin);
      this.#graces.set(
        origin,
        setTimeout(() => {
          this.#graces.delete(origin);
          void this.#releaseNow(origin);
        }, grace),
      );
      return Promise.resolve();
    }
    return this.#releaseNow(origin);
  }

  #releaseNow(origin: string): Promise<void> {
    return this.#exclusive(async () => {
      if ((this.#claims.get(origin) ?? 0) > 0) return;
      await this.#release(origin);
    }).catch((error: unknown) => this.#d.logger?.warn("an unused host permission could not be released", { errorName: error instanceof Error ? error.name : "error" }));
  }

  /** Under the exclusive lock, before a write: the endpoint's permission is still granted (when this host can be asked). */
  async #stillGranted(origin: string): Promise<boolean> {
    const origins = this.#d.origins;
    return origins.has === undefined ? true : await origins.has(origin).then((candidate) => candidate === true, () => false);
  }

  /** A network step that stopped AFTER the server was saved: a timeout says the save stands; a cancel (the clear-all) reports nothing saved, since the clear removes it. */
  #afterStop(origin: string, why: StopWhy, signIn = false): McpTestOutcome {
    const outcome = stopped(origin, why, signIn);
    return why === "timeout" ? afterSave(outcome) : outcome;
  }

  /**
   * The start-up orphan sweep (run once, at the runtime's start-up, inside `Composition.startupSweep`): gives up every endpoint origin the extension holds
   * (`grantedOrigins`) that no stored model, embedding or MCP configuration uses and no save in flight claims. It is what a release that never ran leaves behind:
   * an unsaved test's grant whose 10 s grace (`releaseGraceMs`) had not ended when the background went away, so the timer died with it. Live releases keep the
   * grace; this sweep runs where no click of this runtime can have a save on its way. Under the exclusive lock, like every configuration write; skipped while a
   * clear holds the latch (the clear gives everything up itself). When the origins in use cannot be read nothing is released: a failed read must never look
   * like "nothing is used". Resolves the origins it released.
   */
  sweepOrphanOrigins(): Promise<string[]> {
    return this.#track(() =>
      this.#exclusive(async () => {
        const origins = this.#d.origins;
        if (origins.grantedOrigins === undefined || this.#d.latch?.held()) return [];
        let granted: string[];
        let used: Set<string>;
        try {
          granted = [...(await withTimeout(() => origins.grantedOrigins!()))];
          used = await this.originsInUse();
        } catch (error) {
          this.#d.logger?.warn("the start-up origin sweep could not read the origins", { errorName: error instanceof Error ? error.name : "error" });
          return [];
        }
        const released: string[] = [];
        for (const origin of new Set(granted)) {
          if (used.has(origin) || (this.#claims.get(origin) ?? 0) > 0 || this.#graces.has(origin)) continue;
          if (this.#d.latch?.held()) break;
          try {
            await withTimeout(() => this.#d.origins.remove(origin));
            released.push(origin);
          } catch (error) {
            this.#d.logger?.warn("an orphaned host permission could not be released", { errorName: error instanceof Error ? error.name : "error" });
          }
        }
        return released;
      }),
    );
  }

  /** The origins every stored configuration uses, to decide whether one is still needed. */
  originsInUse(): Promise<Set<string>> {
    return endpointOriginsInUse(this.#d);
  }

  /** Gives `origin` up when nothing configured uses it any more. A failure of the permissions API is logged: the removal is housekeeping. */
  async #release(origin: string): Promise<void> {
    try {
      if (!(await this.originsInUse()).has(origin)) await withTimeout(() => this.#d.origins.remove(origin));
    } catch (error) {
      this.#d.logger?.warn("host permission could not be removed", { errorName: error instanceof Error ? error.name : "error" });
    }
  }

  /**
   * Validates the submitted server and saves it (credentials only when the form carried secrets), then gives up the address it moved
   * away from when nothing else uses it. A save that keeps the origin only rewrites the configuration; one that MOVES the server to
   * another origin drops what was stored for the old one first (credentials never follow a server to another address), under the one
   * credential lock, which is why it runs here.
   */
  async #saveSubmitted(
    config: McpServerConfig,
    secrets?: McpCredentials,
  ): Promise<{ status: "ok"; origin: string; config: McpServerConfig } | { status: "invalid"; outcome: { status: "invalid"; message: string } } | { status: "refused"; outcome: Extract<McpTestOutcome, { status: "failed" | "permission_needed" }> }> {
    const checked = checkMcpConfig(config);
    if (checked.status !== "ok") return checked;
    const result = await this.#claiming(checked.origin, async () => {
      try {
        return await this.#exclusive(async () => {
          refuseWhileClearing(this.#d.latch, "saving an MCP server");
          // The same re-check as a model save: a grant the page's click obtained may have been given back (the release of an unsaved test) before this write.
          // Nothing is stored for an endpoint that cannot be used, and it is not called a denial: the user did not refuse.
          if (!(await this.#stillGranted(checked.origin))) return { status: "refused", outcome: permissionNeeded(checked.origin) } as const;
          const before = (await this.#d.mcp.list()).find((s) => s.id === checked.config.id);
          const beforeOrigin = before === undefined ? undefined : originPattern(before.url);
          const moved = beforeOrigin !== undefined && beforeOrigin !== checked.origin ? [beforeOrigin] : [];
          // Read before the save, which may drop the old sign-in state (another address or port, another authentication): each authorization server it named is
          // given up afterwards unless something stored still uses it, as on Remove (AC-HARD-3).
          const authorization = before === undefined ? [] : await this.#d.mcp.authorizationOrigins(before);
          await this.#d.mcp.save(checked.config, secrets);
          for (const gone of new Set([...moved, ...authorization])) await this.#release(gone);
          return { status: "ok", origin: checked.origin, config: checked.config } as const;
        });
      } catch (error) {
        if (error instanceof ClearInProgressError) return { status: "refused", outcome: { status: "failed", origin: checked.origin, kind: "clearing", message: clearingMessage(error) } } as const;
        const failure = describeMcpSaveFailure(error);
        if (failure.status === "invalid") return { status: "invalid", outcome: { status: "invalid", message: failure.message } } as const;
        return { status: "refused", outcome: { status: "failed", origin: checked.origin, kind: "save", message: failure.message } } as const;
      }
    });
    // A save that stored nothing leaves the origin the click was granted unused: it goes back unless something else uses it. A saved server uses it, and the
    // test, discovery or sign-in that follows runs against that stored configuration.
    if (result.status !== "ok") await this.#releaseIfUnused(checked.origin);
    return result;
  }

  async #testSaved(config: McpServerConfig, origin: string, secrets?: McpCredentials): Promise<McpTestOutcome> {
    try {
      const run = await this.#bounded(this.#operationMs, (signal) => this.#d.mcp.test(config.id, { signal }));
      if (!run.done) return this.#afterStop(origin, run.why);
      const result = run.value;
      return { status: "ok", origin, message: `Connected to ${result.name} ${result.version}: ${result.toolCount} tool(s) offered.`, tools: result.toolCount, server: { name: result.name, version: result.version, protocolVersion: result.protocolVersion } };
    } catch (error) {
      return mcpOperationFailure(error, origin, secrets);
    }
  }
}
