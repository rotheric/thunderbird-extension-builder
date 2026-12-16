// Host-owned workflow grants (S25): the consent records of unattended background work. A module asks the host to grant one of its own workflows
// for folders, a destination and one of its declared tags; the host mints the identity, writes the grant PENDING, checks every precondition (the
// model configured now is the destination, the tag and endpoint permissions are granted, every folder exists) and only then makes it ACTIVE, in one
// atomic write that also checks nothing in the consent epoch took a dependency away meanwhile. A check that fails, rejects, overruns or is aborted
// leaves it INACTIVE: it never was active. A module cannot write these records (`hostOwnedRecords` hides the collection from it), invent or reuse an
// identity, or switch a grant back on: only a new grant is consent again. "Clear all local data" deletes the collection with every other record.
import { isExtensionTagKey, untilAborted, type Logger, type MailFolderInfo, type MailFolderRef, type ModelConfig, type OriginPermissions, type PermissionGate, type PermissionRemoval, type RecordStore } from "../domain";
import { observeClear, type ClearLatch } from "./clear-latch";
import { ConsentEpoch, type ConsentChange } from "./consent-epoch";
import { modelOrigin, modelSignature, sameModelSignature, type ModelSignature } from "./endpoint-setup";
import { TAG_PERMISSIONS } from "./projection-service";

/** The host's collection of grants, one record per workflow id. */
export const GRANTS_COLLECTION = "workflow-grants";
/** How long the final step of a grant may take; at the deadline the grant stays inactive. */
const ACTIVATION_TIMEOUT_MS = 20_000;

type GrantState = "pending" | "active" | "inactive";

export interface WorkflowGrant {
  workflowId: string;
  /** Minted by the host for this grant; never reused (random), also across Clear all. */
  approvalId: string;
  /** Advances on every grant and revoke of the workflow (a versioned command: a page sends the revision it displayed). */
  revision: number;
  state: GrantState;
  folders: MailFolderRef[];
  destination: ModelSignature;
  tagKey: string;
  /** The endpoint's host-permission pattern, recorded at activation. */
  origin?: string;
  /** The consent epoch it was activated under. */
  activation?: { session: string; generation: number };
  /** Why the host switched it off (absent when the user did, or the grant never became active). */
  reason?: ConsentChange;
  /** The session whose final step is still to come, while `pending`. */
  pendingIn?: string;
}

export interface GrantSpec {
  folders: MailFolderRef[];
  destination: ModelSignature;
  tagKey: string;
}

type GrantError = "stale" | "invalid_request" | "not_configured" | "changed" | "permission_denied" | "endpoint_permission_denied" | "unknown_folder" | "clearing" | "timeout" | "cancelled" | "failed";
export type RevokeOutcome = { ok: true; changed: boolean; grant?: WorkflowGrant | undefined } | { ok: false; error: "stale" | "clearing" | "failed" };
export type GrantOutcome = { ok: true; grant: WorkflowGrant } | { ok: false; error: GrantError };

/** A workflow's grant as it holds now: `active` only when it is active, not superseded, and its model and permissions hold live. */
export interface GrantStatus {
  grant: WorkflowGrant | undefined;
  /** The revision a page displays and sends back (0 before any grant). */
  revision: number;
  active: boolean;
  reason?: ConsentChange;
}

interface Deps {
  records: RecordStore;
  latch: ClearLatch;
  /** The latch's revoker (`ClearLatch.revoker()`): the switch-offs' write path, not refused while a clear holds the latch. */
  revoke: <T>(commit: () => Promise<T>) => Promise<T>;
  epoch: ConsentEpoch;
  config: () => Promise<ModelConfig | undefined>;
  permissions: PermissionGate;
  origins: Pick<OriginPermissions, "has">;
  listFolders: () => Promise<MailFolderInfo[]>;
  logger?: Logger;
  timeoutMs?: number;
  /** The host switched a grant off (a subscriber's new-mail requirement may follow it). Never throws. */
  switchedOff?: () => void;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const sameFolder = (a: MailFolderRef, b: MailFolderRef) => a.accountId === b.accountId && a.path === b.path;
const CHANGE_ERROR: Record<ConsentChange, GrantError> = { permission_removed: "permission_denied", endpoint_permission_removed: "endpoint_permission_denied", model_changed: "changed" };

function parseGrant(value: unknown): WorkflowGrant | undefined {
  if (!isRecord(value) || typeof value.workflowId !== "string" || typeof value.approvalId !== "string" || value.approvalId === "" || !Number.isSafeInteger(value.revision)) return undefined;
  if (value.state !== "pending" && value.state !== "active" && value.state !== "inactive") return undefined;
  if (!Array.isArray(value.folders) || !value.folders.every((f) => isRecord(f) && typeof f.accountId === "string" && typeof f.path === "string")) return undefined;
  if (!isRecord(value.destination) || typeof value.tagKey !== "string" || !isExtensionTagKey(value.tagKey)) return undefined;
  return value as unknown as WorkflowGrant;
}

const validSpec = (spec: GrantSpec, tagKeys: readonly string[]): boolean =>
  Array.isArray(spec.folders) && spec.folders.length > 0 && spec.folders.every((f, i) => typeof f.accountId === "string" && f.accountId !== "" && typeof f.path === "string" && f.path.startsWith("/") && spec.folders.findIndex((o) => sameFolder(o, f)) === i) &&
  isRecord(spec.destination) && typeof spec.destination.model === "string" && typeof spec.tagKey === "string" && isExtensionTagKey(spec.tagKey) && tagKeys.includes(spec.tagKey);

export class WorkflowGrants {
  /** Identities of active grants that a committed write made inactive or replaced (a user revoke changes the record, never the epoch). */
  readonly #dead = new Set<string>();

  constructor(private readonly deps: Deps) {}

  async read(workflowId: string): Promise<WorkflowGrant | undefined> {
    return parseGrant(await this.deps.records.get(GRANTS_COLLECTION, workflowId));
  }

  /** The grant as it holds now. Reads the model configuration and the permissions live. */
  async status(workflowId: string): Promise<GrantStatus> {
    // Taken before the first await: a Clear all that begins while this reads deletes the record read here, and it never applies again.
    const all = this.deps.latch.allSignal();
    const grant = await this.read(workflowId);
    const revision = grant?.revision ?? 0;
    if (grant === undefined || grant.state !== "active") return { grant, revision, active: false, ...(grant?.reason ? { reason: grant.reason } : {}) };
    const live = await this.#live(grant);
    // Read after the last await: a revoke or a replacing grant committed while the live checks waited makes this identity dead; so does Clear all.
    if (this.isRevoked(grant) || all.aborted) return { grant, revision, active: false };
    // The epoch is read after the last await: a removal delivered while the live checks waited supersedes the grant, even if it was granted again.
    const reason = this.superseded(grant) ?? live;
    return reason === undefined ? { grant, revision, active: true } : { grant, revision, active: false, reason };
  }

  /**
   * Grants `workflowId` (the caller checked it is the module's own and that `tagKeys` are the module's declared keys). `expectedRevision` is the
   * revision the user saw: another one is `stale` and nothing changes. Resolves the active grant, or why nothing was granted.
   */
  async grant(workflowId: string, spec: GrantSpec, options: { expectedRevision: number; tagKeys: readonly string[]; signal?: AbortSignal; live?: () => boolean }): Promise<GrantOutcome> {
    const d = this.deps;
    if (!validSpec(spec, options.tagKeys) || !Number.isSafeInteger(options.expectedRevision)) return { ok: false, error: "invalid_request" };
    const cleared = observeClear(d.latch);
    if (cleared()) return { ok: false, error: "clearing" };
    // Everything the epoch logs from here on is judged at the commit.
    const since = d.epoch.generation();
    const pending: Omit<WorkflowGrant, "revision"> = { workflowId, approvalId: crypto.randomUUID(), state: "pending", pendingIn: d.epoch.session, folders: spec.folders.map((f) => ({ accountId: f.accountId, path: f.path })), destination: { ...spec.destination }, tagKey: spec.tagKey };
    let stale = false;
    try {
      await this.#write(workflowId, (current) => {
        if ((current?.revision ?? 0) !== options.expectedRevision) return void (stale = true);
        return { ...pending, revision: options.expectedRevision + 1 };
      });
    } catch {
      return { ok: false, error: cleared() ? "clearing" : "failed" };
    }
    if (stale) return { ok: false, error: "stale" };
    const deadline = AbortSignal.timeout(d.timeoutMs ?? ACTIVATION_TIMEOUT_MS);
    const stop = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    const stopped = (): GrantError | undefined => (deadline.aborted ? "timeout" : stop.aborted ? "cancelled" : cleared() ? "clearing" : undefined);
    let origin: string | undefined;
    let error: GrantError | undefined;
    try {
      error = await untilAborted(this.#preconditions(pending, (o) => (origin = o)), stop);
    } catch {
      error = stopped() ?? "failed";
    }
    let activated: WorkflowGrant | undefined;
    try {
      await this.#write(workflowId, (current) => {
        if (current?.approvalId !== pending.approvalId || current.state !== "pending") return undefined;
        // The final, atomic step: nothing may have stopped it, and nothing the epoch logged since it began may take a dependency away.
        const change = d.epoch.changedSince(d.epoch.session, since, { ...(origin === undefined ? {} : { origin }), destination: pending.destination });
        // `live()`: the authority the grant was asked under still holds (its request has not settled); checked inside the atomic step itself.
        error ??= stopped() ?? (options.live !== undefined && !options.live() ? "cancelled" : undefined) ?? (change === undefined ? undefined : CHANGE_ERROR[change]);
        if (error !== undefined) return { ...current, state: "inactive" };
        const { pendingIn: _done, ...granted } = current;
        activated = { ...granted, state: "active", ...(origin === undefined ? {} : { origin }), activation: { session: d.epoch.session, generation: d.epoch.generation() } };
        return activated;
      });
    } catch {
      // Not written: the record stays pending, which is never active.
      return { ok: false, error: error ?? stopped() ?? "failed" };
    }
    return activated !== undefined ? { ok: true, grant: activated } : { ok: false, error: error ?? "failed" };
  }

  /** The user's switch-off (versioned like `grant`): inactive, with no reason. Resolves the record as written (`undefined`: there was none). */
  async revoke(workflowId: string, options: { expectedRevision: number }): Promise<RevokeOutcome> {
    let stale = false;
    let changed = false;
    let written: WorkflowGrant | undefined;
    try {
      await this.#write(workflowId, (current) => {
        if ((current?.revision ?? 0) !== options.expectedRevision) return void (stale = true);
        if (current === undefined) return undefined;
        changed = current.state !== "inactive";
        const { reason: _dropped, ...rest } = current;
        written = { ...rest, state: "inactive", revision: current.revision + 1 };
        return written;
      });
    } catch {
      return { ok: false, error: observeClear(this.deps.latch)() ? "clearing" : "failed" };
    }
    return stale ? { ok: false, error: "stale" } : { ok: true, changed, grant: written };
  }

  /**
   * `permissions.onRemoved`: logged in the epoch synchronously (call it before any await), then every grant it supersedes is switched off for good,
   * with the reason. The returned promise never rejects.
   */
  permissionsRemoved(removed: Pick<PermissionRemoval, "permissions" | "origins">): Promise<void> {
    this.deps.epoch.permissionsRemoved(removed.permissions, removed.origins);
    return this.#switchOffSuperseded();
  }

  /**
   * A generative configuration was saved or removed: `committed` is its signature as stored (`undefined`: none). Logged in the epoch synchronously,
   * before any await (call it right after the commit), then superseded grants are switched off. Never rejects.
   */
  modelChanged(committed: ModelSignature | undefined): Promise<void> {
    this.deps.epoch.modelChanged(committed);
    return this.#switchOffSuperseded();
  }

  /**
   * The background started: a change while it was not running reached no event. A grant whose model or permissions do not hold now is switched off
   * with the reason, and one left pending by an earlier session (it never completed its final step) is inactive.
   */
  async started(): Promise<void> {
    for (const key of await this.deps.records.listKeys(GRANTS_COLLECTION).catch(() => [] as string[])) {
      const grant = await this.read(key).catch(() => undefined);
      // Pending in this session: its final step is still running, and decides.
      if (grant === undefined || grant.state === "inactive" || (grant.state === "pending" && grant.pendingIn === this.deps.epoch.session)) continue;
      const reason = grant.state === "active" ? await this.#live(grant) : undefined;
      if (grant.state === "active" && reason === undefined) continue;
      await this.#offIf(key, grant.approvalId, () => reason).then((off) => off && this.deps.switchedOff?.()).catch((error: unknown) => this.deps.logger?.warn("a workflow grant could not be switched off at start", { errorName: error instanceof Error ? error.name : "error" }));
    }
  }

  async #switchOffSuperseded(): Promise<void> {
    try {
      let off = false;
      for (const key of await this.deps.records.listKeys(GRANTS_COLLECTION)) off = (await this.#offIf(key, undefined, (grant) => (grant.state === "active" ? this.superseded(grant) : undefined), true)) || off;
      if (off) this.deps.switchedOff?.();
    } catch (error) {
      this.deps.logger?.warn("workflow grants could not be switched off after a consent change", { errorName: error instanceof Error ? error.name : "error" });
    }
  }

  /** One compare-and-set: the grant (that `approvalId`, when given) still pending or active goes inactive with `reason(grant)`; `onlyWithReason` keeps it when there is none. */
  async #offIf(key: string, approvalId: string | undefined, reason: (grant: WorkflowGrant) => ConsentChange | undefined, onlyWithReason = false): Promise<boolean> {
    let off = false;
    // A revocation: durable even while a clear holds the latch (an unforced clear that ends cleanup_incomplete deletes nothing, so the grant stays).
    await this.#write(key, (current) => {
      if (current === undefined || current.state === "inactive" || (approvalId !== undefined && current.approvalId !== approvalId)) return undefined;
      const why = reason(current);
      if (why === undefined && onlyWithReason) return undefined;
      off = true;
      return { ...current, state: "inactive", ...(why === undefined ? {} : { reason: why }) };
    }, true);
    return off;
  }

  /**
   * One atomic read-modify-write of `key` under the clear latch. `change` returns the next grant, or `undefined` to leave the record as it is; a
   * missing record stays missing (Clear all may have deleted it): `RecordStore.update` always writes, so the placeholder it wrote is deleted again,
   * by compare-and-delete, while it is still that placeholder.
   */
  async #write(key: string, change: (current: WorkflowGrant | undefined) => WorkflowGrant | undefined, revocation = false): Promise<void> {
    let placeholder = false;
    const write = revocation ? this.deps.revoke : this.deps.latch.write.bind(this.deps.latch);
    await write(() => this.deps.records.update(GRANTS_COLLECTION, key, (raw) => {
      const current = parseGrant(raw);
      const next = change(current);
      // Inside the atomic step, before the write resolves: an active identity made inactive or replaced is dead from here on, even if the write
      // then fails (failing closed).
      if (current?.state === "active" && next !== undefined && (next.approvalId !== current.approvalId || next.state !== "active")) this.#dead.add(current.approvalId);
      if (next !== undefined) return JSON.parse(JSON.stringify(next));
      if (raw === undefined || raw === null) {
        placeholder = true;
        return null;
      }
      return raw;
    }));
    if (placeholder) await this.deps.records.deleteIf(GRANTS_COLLECTION, key, (value) => value !== null);
  }

  /** Synchronous: a committed revoke or replacing grant made this active grant's identity dead. Read it after a caller's last await. */
  isRevoked(grant: WorkflowGrant): boolean {
    return this.#dead.has(grant.approvalId);
  }

  /** Synchronous: what the consent epoch logged since `grant` was activated that takes a dependency away. Read it after a caller's last await. */
  superseded(grant: WorkflowGrant): ConsentChange | undefined {
    if (grant.activation === undefined) return "permission_removed";
    return this.deps.epoch.changedSince(grant.activation.session, grant.activation.generation, { ...(grant.origin === undefined ? {} : { origin: grant.origin }), destination: grant.destination });
  }

  /** What does not hold now of an active grant: the configured model, the tag permissions, the endpoint's host permission. */
  async #live(grant: WorkflowGrant): Promise<ConsentChange | undefined> {
    const config = await this.deps.config().catch(() => undefined);
    if (config === undefined || !sameModelSignature(modelSignature(config), grant.destination)) return "model_changed";
    const origin = modelOrigin(config);
    const [tags, host] = await Promise.all([this.deps.permissions.has([...TAG_PERMISSIONS]).catch(() => false), origin === undefined ? false : this.deps.origins.has(origin).catch(() => false)]);
    return !tags ? "permission_removed" : !host ? "endpoint_permission_removed" : undefined;
  }

  /** The final step's checks; resolves the first that fails, or `undefined`. Reports the endpoint's origin pattern it checked. */
  async #preconditions(spec: Pick<WorkflowGrant, "destination" | "folders">, checkedOrigin: (origin: string) => void): Promise<GrantError | undefined> {
    const d = this.deps;
    const config = await d.config();
    if (config === undefined) return "not_configured";
    if (!sameModelSignature(modelSignature(config), spec.destination)) return "changed";
    const origin = modelOrigin(config);
    if (origin === undefined) return "endpoint_permission_denied";
    checkedOrigin(origin);
    if (!(await d.permissions.has([...TAG_PERMISSIONS]))) return "permission_denied";
    if (!(await d.origins.has(origin))) return "endpoint_permission_denied";
    const known = await d.listFolders();
    return spec.folders.every((f) => known.some((k) => sameFolder(k, f))) ? undefined : "unknown_folder";
  }
}

/** A records view for modules: the host's consent records are not theirs to read or write (a module would otherwise forge or revive a grant). */
export function hostOwnedRecords(base: RecordStore): RecordStore {
  const own = (collection: string | undefined): void => {
    if (collection === undefined || collection === GRANTS_COLLECTION) throw new Error(`records: ${collection ?? "every collection"} belongs to the host`);
  };
  return {
    get: async (c, k) => (own(c), base.get(c, k)),
    put: async (c, k, v) => (own(c), base.put(c, k, v)),
    putIfAbsent: async (c, k, v) => (own(c), base.putIfAbsent(c, k, v)),
    update: async (c, k, fn) => (own(c), base.update(c, k, fn)),
    delete: async (c, k) => (own(c), base.delete(c, k)),
    list: async (c, o) => (own(c), base.list(c, o)),
    listKeys: async (c, o) => (own(c), base.listKeys(c, o)),
    deleteIf: async (c, k, keep) => (own(c), base.deleteIf(c, k, keep)),
    clear: async (c) => (own(c), base.clear(c)),
  };
}
