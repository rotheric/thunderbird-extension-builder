import { INDEX_JOB_KIND } from "./indexing-service";
import type { Clock, Logger, PermissionRemoval } from "../domain";
import type { ModulePermissionRemoval } from "./module-background";
import type { JobFailure } from "../domain";
import type { OnboardingStore } from "./onboarding-store";
import { READ_PERMISSIONS } from "./permission-requests";
import { patternCovers } from "./consent-epoch";

interface PermissionWatchOptions {
  store: OnboardingStore;
  jobs: { failRunning(failure: JobFailure, kind?: string): Promise<number> };
  /** The host-permission pattern of the embedding endpoint now configured (`undefined`: none). Read when a permission is removed. */
  embeddingOrigin: () => Promise<string | undefined>;
  /** The host-permission pattern of the generative endpoint now configured (`undefined`: none). */
  generativeOrigin?: () => Promise<string | undefined>;
  /** The configured MCP servers with their origin patterns. Read when a host permission is removed. */
  mcpServers?: () => Promise<Array<{ id: string; origin: string }>>;
  /** Ends the sessions of an MCP server (no request is sent: the origin is no longer allowed, so the session cannot be ended politely). */
  closeMcp?: (id: string) => Promise<void>;
  /** Tells every module what was removed, after the grants (`moduleLifecycle.permissionsRemoved`; never rejects). */
  modules?: { permissionsRemoved(removed: ModulePermissionRemoval): Promise<void> };
  /**
   * The host's workflow grants (`WorkflowGrants.permissionsRemoved`): called first, synchronously, so the removal is in the consent epoch before
   * anything awaits; every grant that depended on it is refused from that moment and switched off for good. Never rejects.
   */
  grants?: { permissionsRemoved(removed: PermissionRemoval): Promise<void> };
  clock: Clock;
  logger?: Logger;
}

interface PermissionWatchOutcome {
  mailRemoved: boolean;
  embeddingOriginRemoved: boolean;
  /** The generative endpoint's origin was removed: the model and the agent refuse (`permission_denied`) until it is allowed again. */
  generativeOriginRemoved: boolean;
  /** MCP servers whose origin was removed: their sessions were closed; calls and tool discovery refuse until it is allowed again. */
  mcpClosed: string[];
  /** Running jobs that were stopped and failed with `permission_denied`. */
  stoppedJobs: number;
  /** Future indexing was on and is now off, with the reason recorded for the settings page. */
  futureDisabled: boolean;
}

/**
 * `permissions.onRemoved` (AC-PERM-2). When the mail permissions or the host permission of a configured endpoint are taken away,
 * the work that depends on them stops at once: running index jobs are failed with `permission_denied` (within one batch: the
 * in-flight batch is aborted and writes nothing), future indexing is switched off with the reason recorded, and the sessions of an
 * MCP server whose origin went are closed. The generative and embedding endpoints and the MCP servers are labelled disabled on the
 * settings page from the live permission state (`loadSettingsModel` asks the browser each time), so nothing has to be stored for
 * the label. This is the prompt half; the other half is the permission check in front of every request (invariant E1, in the
 * transports) and in front of every mail effect (job-lifecycle invariant (b)), which stops anything the event missed (an event
 * page that was suspended when the permission went away, a job that was paused when it happened and is resumed later).
 *
 * Tag permissions need no handling here for the projection: `ProjectionService.isEnabled` asks the browser every time, and every tag call checks. A module
 * is told through `modules.permissionsRemoved`; every host grant that needs a removed permission is refused at once and switched off (`grants`).
 */
export class PermissionWatcher {
  readonly #o: PermissionWatchOptions;

  constructor(options: PermissionWatchOptions) {
    this.#o = options;
  }

  async handleRemoved(removed: PermissionRemoval): Promise<PermissionWatchOutcome> {
    // Before any await: from here on no grant activated earlier that needs what went is accepted, even if it is granted again at once.
    const grantsSwitchedOff = this.#o.grants?.permissionsRemoved(removed);
    const mailRemoved = removed.permissions.some((p) => READ_PERMISSIONS.includes(p));
    // The consent this removal is judged against: read BEFORE the configuration is, and handed to `disableFuture`, which compares it with the stored epoch
    // inside its serialized write. A user who re-confirms the wizard while this handler is reading (another endpoint, the permission granted again) is
    // a newer consent, and this older judgement does not switch it off.
    const observed = mailRemoved || removed.origins.length > 0 ? (await this.#o.store.future().catch(() => undefined))?.epoch : undefined;
    const covered = (origin: string | undefined): boolean => origin !== undefined && removed.origins.some((o) => patternCovers(o, origin));
    let embeddingOriginRemoved = false;
    let generativeOriginRemoved = false;
    let mcpGone: string[] = [];
    if (removed.origins.length > 0) {
      embeddingOriginRemoved = covered(await this.#o.embeddingOrigin().catch(() => undefined));
      generativeOriginRemoved = covered(await this.#o.generativeOrigin?.().catch(() => undefined));
      mcpGone = ((await this.#o.mcpServers?.().catch(() => [])) ?? []).filter((s) => covered(s.origin)).map((s) => s.id);
    }
    const outcome: PermissionWatchOutcome = { mailRemoved, embeddingOriginRemoved, generativeOriginRemoved, mcpClosed: [], stoppedJobs: 0, futureDisabled: false };
    // A module's unattended approval needs its own permissions (the tag permissions, the generative endpoint): it is switched off here, at once (AC-PERM-2).
    await grantsSwitchedOff;
    await this.#o.modules?.permissionsRemoved({ permissions: removed.permissions, origins: removed.origins, generativeOriginRemoved });
    for (const id of mcpGone) {
      try {
        await this.#o.closeMcp?.(id);
        outcome.mcpClosed.push(id);
      } catch (error) {
        this.#o.logger?.warn("an MCP session could not be closed after its origin was removed", { errorName: error instanceof Error ? error.name : "error" });
      }
    }
    if (!mailRemoved && !embeddingOriginRemoved) {
      if (outcome.mcpClosed.length > 0 || generativeOriginRemoved) this.#o.logger?.info("a host permission was removed; its sessions were closed", { generativeOriginRemoved, mcpClosed: outcome.mcpClosed.length });
      return outcome;
    }
    // Off first, so a new-mail event that arrives while the jobs are being stopped finds the opt-in already withdrawn.
    // No consent could be read (the store failed): there is no record to judge, so nothing is switched off from here (a delivery re-checks the permissions itself).
    outcome.futureDisabled = observed === undefined ? false : await this.#o.store.disableFuture(mailRemoved ? "mail_permission_removed" : "endpoint_permission_removed", this.#o.clock.now(), observed).catch(() => false);
    outcome.stoppedJobs = await this.#o.jobs.failRunning({ kind: "permission_denied" }, mailRemoved ? undefined : INDEX_JOB_KIND).catch((error: unknown) => {
      this.#o.logger?.warn("running jobs could not be stopped after a permission was removed", { errorName: error instanceof Error ? error.name : "error" });
      return 0;
    });
    this.#o.logger?.info("a permission was removed; dependent work stopped", { mailRemoved, embeddingOriginRemoved, stoppedJobs: outcome.stoppedJobs, futureDisabled: outcome.futureDisabled });
    return outcome;
  }
}
