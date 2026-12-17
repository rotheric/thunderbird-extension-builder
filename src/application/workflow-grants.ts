import { tagOwnedBy } from "./tag-ownership";
// Host-owned workflow grants (S25): the consent records of unattended background work. A module asks the host to grant one of its own workflows
// for folders, a destination and one of its declared tags; the host mints the identity, writes the grant PENDING, checks every precondition (the
// model configured now is the destination, the tag and endpoint permissions are granted, every folder exists) and only then makes it ACTIVE, in one
// atomic write that also checks nothing in the consent epoch took a dependency away meanwhile. A check that fails, rejects, overruns or is aborted
// leaves it INACTIVE: it never was active. A module cannot write these records (`hostOwnedRecords` hides the collection from it), invent or reuse an
// identity, or switch a grant back on: only a new grant is consent again. "Clear all local data" deletes the collection with every other record.
import { isExtensionTagKey, untilAborted, type JsonValue, type Logger, type MailFolderInfo, type MailFolderRef, type ModelConfig, type OriginPermissions, type PermissionGate, type PermissionRemoval, type RecordStore } from "../domain";
import { observeClear, type ClearLatch } from "./clear-latch";
import { ConsentEpoch, type ConsentChange } from "./consent-epoch";
import { modelOrigin, modelSignature, sameModelSignature, type ModelSignature } from "./endpoint-setup";
import { TAG_PERMISSIONS } from "./projection-service";

/** The host's collection of grants, one record per workflow id. */
export const GRANTS_COLLECTION = "workflow-grants";
/** How long the final step of a grant may take; at the deadline the grant stays inactive. */
const ACTIVATION_TIMEOUT_MS = 20_000;
/** The most MCP servers one grant may name (AC-HARD-2), and the longest server id. */
export const GRANT_MAX_MCP_SERVERS = 4;
const MAX_SERVER_ID = 200;

type GrantState = "pending" | "active" | "inactive";
/** Why the host switched a grant off: a consent change, or `mcp_server_changed` (a server it names was removed, disconnected, re-authorized or given other credentials). */
type GrantOffReason = ConsentChange | "mcp_server_changed";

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
  /** Immutable module settings and the exact per-account tag allow-list reviewed with this grant. */
  configuration?: JsonValue;
  tagBindings?: Array<{ accountId: string; tagKey: string }>;
  /** The endpoint's host-permission pattern, recorded at activation. */
  origin?: string;
  /** The consent epoch it was activated under. */
  activation?: { session: string; generation: number };
  /** Why the host switched it off (absent when the user did, or the grant never became active). */
  reason?: GrantOffReason;
  /** The session whose final step is still to come, while `pending`. */
  pendingIn?: string;
  /**
   * The MCP servers its workflow may call unattended (AC-HARD-2), each bound at activation to the fingerprint it had then (its configuration, its
   * per-creation instance and the credentials the user gave it): a server edited, created again, signed in again or given other credentials since has
   * another fingerprint and is not approved (`mcpApproval`); `revokeServer` switches such a grant off.
   */
  mcp?: Array<{ server: string; fingerprint: string }>;
}

export interface GrantSpec {
  folders: MailFolderRef[];
  destination: ModelSignature;
  tagKey: string;
  /** Immutable module settings and the exact per-account tag allow-list reviewed with this grant. */
  configuration?: JsonValue;
  tagBindings?: Array<{ accountId: string; tagKey: string }>;
  /**
   * The MCP servers the workflow may call unattended (unique ids, at most `GRANT_MAX_MCP_SERVERS`; none when absent), each with the fingerprint of its
   * configuration the user reviewed (`McpServerBinding.fingerprint`). Activation refuses a server whose fingerprint is another one now (`changed`).
   */
  mcpServers?: Array<{ server: string; fingerprint: string }>;
}

/** `mcp_unavailable`: a named MCP server does not exist, cannot be used or has no binding fingerprint now; `changed` also: not the one reviewed. */
type GrantError = "stale" | "invalid_request" | "not_configured" | "changed" | "permission_denied" | "endpoint_permission_denied" | "unknown_folder" | "mcp_unavailable" | "clearing" | "timeout" | "cancelled" | "failed";
export type RevokeOutcome = { ok: true; changed: boolean; grant?: WorkflowGrant | undefined } | { ok: false; error: "stale" | "clearing" | "failed" };
export type GrantOutcome = { ok: true; grant: WorkflowGrant } | { ok: false; error: GrantError };

/** What a module's background mail read may cover now (`mailScope`): the folders of its active grants, and whether they still hold (synchronous). */
interface GrantedMailScope {
  folders: MailFolderRef[];
  /** The identities the folders came from. */
  approvals: string[];
  /** False once one of those grants was revoked, replaced or superseded, or a Clear all began. Read it after the caller's last await. */
  live(): boolean;
}

/** A host approval of one workflow MCP call (`mcpApproval`): the grant it came from and its synchronous liveness. */
interface McpApproval {
  approvalId: string;
  live(): boolean;
}

/** A workflow's grant as it holds now: `active` only when it is active, not superseded, and its model and permissions hold live. */
export interface GrantStatus {
  grant: WorkflowGrant | undefined;
  /** The revision a page displays and sends back (0 before any grant). */
  revision: number;
  active: boolean;
  reason?: GrantOffReason;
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
  /** The binding fingerprint of an MCP server's configuration now (`McpClient.bind`); `undefined` or a rejection: missing or unusable. */
  mcpFingerprint?: (server: string) => Promise<string | undefined>;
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
  if (!validServers(value.mcp)) return undefined;
  return value as unknown as WorkflowGrant;
}

/** MCP server bindings, as requested (`GrantSpec.mcpServers`) and as stored (`WorkflowGrant.mcp`): unique ids, each with a fingerprint. */
const validServers = (servers: unknown): boolean =>
  servers === undefined ||
  (Array.isArray(servers) && servers.length <= GRANT_MAX_MCP_SERVERS && servers.every((b, i) => isRecord(b) && typeof b.server === "string" && b.server !== "" && b.server.length <= MAX_SERVER_ID &&
    typeof b.fingerprint === "string" && b.fingerprint !== "" && b.fingerprint.length <= MAX_SERVER_ID && servers.findIndex((o) => isRecord(o) && o.server === b.server) === i));

const validSpec = (spec: GrantSpec, tagKeys: readonly string[]): boolean =>
  Array.isArray(spec.folders) && (spec.folders.length > 0 || (spec.tagBindings?.length === 0 && spec.configuration !== undefined)) && spec.folders.every((f, i) => typeof f.accountId === "string" && f.accountId !== "" && typeof f.path === "string" && f.path.startsWith("/") && spec.folders.findIndex((o) => sameFolder(o, f)) === i) &&
  isRecord(spec.destination) && typeof spec.destination.model === "string" && typeof spec.tagKey === "string" && isExtensionTagKey(spec.tagKey) && tagOwnedBy(tagKeys, spec.tagKey) &&
  (spec.tagBindings === undefined || (Array.isArray(spec.tagBindings) && spec.tagBindings.every(b =>
    typeof b?.tagKey === "string" && tagOwnedBy(tagKeys, b.tagKey) && spec.folders.some(f => f.accountId === b.accountId)))) && validServers(spec.mcpServers);

export class WorkflowGrants {
  /** Identities of active grants that a committed write made inactive or replaced (a user revoke changes the record, never the epoch). */
  readonly #dead = new Set<string>();
  /** Raised synchronously by every `revokeServer`, by server: an activation that spans one for a server it names is refused (`changed`). */
  readonly #serverEnds = new Map<string, number>();
  /**
   * For each identity activated in this session: the `#serverEnds` count of every server it names when its grant began, i.e. which identity of the
   * server it bound. A revoke switches off only the grants bound before it began; one absent here (an earlier session) is older than any revoke now.
   */
  readonly #boundAfter = new Map<string, ReadonlyMap<string, number>>();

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
   * The folders a module's background mail read may cover (AC-HARD-2): those of the active grants of `workflowIds`. A consent reader: it goes through
   * `status()` after its last await, and `live()` reads the dead identities, the epoch and the Clear all signal (taken before the first await) again.
   */
  async mailScope(workflowIds: readonly string[]): Promise<GrantedMailScope> {
    const all = this.deps.latch.allSignal();
    const statuses = await Promise.all(workflowIds.map((id) => this.status(id)));
    const grants = statuses.flatMap((s) => (s.active && s.grant !== undefined ? [s.grant] : []));
    const live = () => !all.aborted && grants.every((g) => !this.isRevoked(g) && this.superseded(g) === undefined);
    return { folders: grants.flatMap((g) => g.folders.map((f) => ({ accountId: f.accountId, path: f.path }))), approvals: grants.map((g) => g.approvalId), live };
  }

  /**
   * The host's approval of one MCP call of `workflowId` (AC-HARD-2): only an active grant that names `server` with exactly `fingerprint` (the binding
   * the call was prepared against) approves. Goes through `status()` after its last await; the returned `live()` reads the grant's dead identity, its
   * supersession and the Clear all signal taken before the first await, synchronously (the guard asks it right before the raw call). `undefined`: none.
   */
  async mcpApproval(workflowId: string, server: string, fingerprint: string | undefined): Promise<McpApproval | undefined> {
    const all = this.deps.latch.allSignal();
    if (typeof fingerprint !== "string" || fingerprint === "") return undefined;
    const { active, grant } = await this.status(workflowId);
    if (!active || grant === undefined || all.aborted || grant.mcp?.some((b) => b.server === server && b.fingerprint === fingerprint) !== true) return undefined;
    return { approvalId: grant.approvalId, live: () => !all.aborted && !this.isRevoked(grant) && this.superseded(grant) === undefined };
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
    // Everything the epoch logs from here on is judged at the commit, and so is every revoke of a server the grant names.
    const since = d.epoch.generation();
    const ends = (spec.mcpServers ?? []).map((b) => [b.server, this.#serverEnds.get(b.server) ?? 0] as const);
    const serverEnded = (): GrantError | undefined => (ends.some(([server, n]) => (this.#serverEnds.get(server) ?? 0) !== n) ? "changed" : undefined);
    const pending: Omit<WorkflowGrant, "revision"> = { workflowId, approvalId: crypto.randomUUID(), state: "pending", pendingIn: d.epoch.session, folders: spec.folders.map((f) => ({ accountId: f.accountId, path: f.path })), destination: { ...spec.destination }, tagKey: spec.tagKey,
      ...(spec.configuration !== undefined ? { configuration: structuredClone(spec.configuration) } : {}),
      ...(spec.tagBindings ? { tagBindings: structuredClone(spec.tagBindings) } : {}) };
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
    let mcp: WorkflowGrant["mcp"];
    let error: GrantError | undefined;
    try {
      error = await untilAborted(this.#preconditions({ ...pending, servers: (spec.mcpServers ?? []).map((b) => ({ server: b.server, fingerprint: b.fingerprint })) }, (o) => (origin = o), (bound) => (mcp = bound)), stop);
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
        error ??= stopped() ?? (options.live !== undefined && !options.live() ? "cancelled" : undefined) ?? (change === undefined ? undefined : CHANGE_ERROR[change]) ?? serverEnded();
        if (error !== undefined) return { ...current, state: "inactive" };
        const { pendingIn: _done, ...granted } = current;
        activated = { ...granted, state: granted.folders.length ? "active" : "inactive", ...(origin === undefined ? {} : { origin }), ...(mcp === undefined ? {} : { mcp }), activation: { session: d.epoch.session, generation: d.epoch.generation() } };
        this.#boundAfter.set(activated.approvalId, new Map(ends));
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
   * The identity of MCP server `server` ended (it was removed, disconnected, signed in again or given other credentials): every grant naming it is switched
   * off for good, with the reason `mcp_server_changed`. Raised synchronously, before any await, so an activation under way that names the server is refused
   * at its final step. A grant begun afterwards binds the new identity and is kept, even when it is activated while this revoke still enumerates. Never
   * rejects.
   */
  async revokeServer(server: string): Promise<void> {
    const ended = (this.#serverEnds.get(server) ?? 0) + 1;
    this.#serverEnds.set(server, ended);
    // Bound to the identity that ended: a grant whose activation began after this revoke (it saw `ended` already) names the replacement.
    const boundBefore = (grant: WorkflowGrant) => (this.#boundAfter.get(grant.approvalId)?.get(server) ?? 0) < ended;
    try {
      let off = false;
      for (const key of await this.deps.records.listKeys(GRANTS_COLLECTION)) {
        off = (await this.#offIf(key, undefined, (grant) => (grant.mcp?.some((b) => b.server === server) === true && boundBefore(grant) ? "mcp_server_changed" : undefined), true).catch((error: unknown) => {
          this.deps.logger?.warn("a workflow grant naming a changed MCP server could not be switched off", { errorName: error instanceof Error ? error.name : "error" });
          return false;
        })) || off;
      }
      if (off) this.deps.switchedOff?.();
    } catch (error) {
      this.deps.logger?.warn("workflow grants could not be switched off after an MCP server changed", { errorName: error instanceof Error ? error.name : "error" });
    }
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
  async #offIf(key: string, approvalId: string | undefined, reason: (grant: WorkflowGrant) => GrantOffReason | undefined, onlyWithReason = false): Promise<boolean> {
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
    let ended = false;
    const write = revocation ? this.deps.revoke : this.deps.latch.write.bind(this.deps.latch);
    try {
      await write(() => this.deps.records.update(GRANTS_COLLECTION, key, (raw) => {
        const current = parseGrant(raw);
        const next = change(current);
        // Inside the atomic step, before the write resolves: an active identity made inactive or replaced is dead from here on, even if the write
        // then fails (failing closed).
        ended = current?.state === "active" && next !== undefined && (next.approvalId !== current.approvalId || next.state !== "active");
        if (ended) this.#dead.add(current!.approvalId);
        if (next !== undefined) return JSON.parse(JSON.stringify(next));
        if (raw === undefined || raw === null) {
          placeholder = true;
          return null;
        }
        return raw;
      }));
    } catch (error) {
      // The record still says active: refused in this session (dead), and `status` answers inactive without a reason. Said here, where it is known.
      if (ended) this.deps.logger?.warn("a workflow grant's switch-off was not written: refused in this session, its record still says active", { workflowId: key, errorName: error instanceof Error ? error.name : "error" });
      throw error;
    }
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

  /**
   * What does not hold now of an active grant: the configured model, the tag permissions, the endpoint's host permission, and each MCP server it
   * names still having the fingerprint it bound. The last is what `revokeServer` acts on, read from the stored servers: a change committed when
   * the event page stopped before its revoke ran never reached it, and the grant is still not live (`started()` then switches it off for good).
   */
  async #live(grant: WorkflowGrant): Promise<GrantOffReason | undefined> {
    const config = await this.deps.config().catch(() => undefined);
    if (config === undefined || !sameModelSignature(modelSignature(config), grant.destination)) return "model_changed";
    const origin = modelOrigin(config);
    const [tags, host, servers] = await Promise.all([
      this.deps.permissions.has([...TAG_PERMISSIONS]).catch(() => false),
      origin === undefined ? false : this.deps.origins.has(origin).catch(() => false),
      Promise.all((grant.mcp ?? []).map(async (b) => (await this.deps.mcpFingerprint?.(b.server).catch(() => undefined)) === b.fingerprint)),
    ]);
    return !tags ? "permission_removed" : !host ? "endpoint_permission_removed" : servers.every(Boolean) ? undefined : "mcp_server_changed";
  }

  /** The final step's checks; resolves the first that fails, or `undefined`. Reports the endpoint's origin pattern it checked and each MCP server's fingerprint. */
  async #preconditions(spec: Pick<WorkflowGrant, "destination" | "folders"> & { servers: NonNullable<GrantSpec["mcpServers"]> }, checkedOrigin: (origin: string) => void, boundServers: (mcp: NonNullable<WorkflowGrant["mcp"]>) => void): Promise<GrantError | undefined> {
    const d = this.deps;
    const config = await d.config();
    if (config === undefined) return "not_configured";
    if (!sameModelSignature(modelSignature(config), spec.destination)) return "changed";
    // A settings-only save produces an inactive record and can grant no access.
    if (!spec.folders.length && !spec.servers.length) return undefined;
    const origin = modelOrigin(config);
    if (origin === undefined) return "endpoint_permission_denied";
    checkedOrigin(origin);
    if (!(await d.permissions.has([...TAG_PERMISSIONS]))) return "permission_denied";
    if (!(await d.origins.has(origin))) return "endpoint_permission_denied";
    const known = await d.listFolders();
    if (!spec.folders.every((f) => known.some((k) => sameFolder(k, f)))) return "unknown_folder";
    if (spec.servers.length === 0) return undefined;
    const bound: NonNullable<WorkflowGrant["mcp"]> = [];
    for (const { server, fingerprint: reviewed } of spec.servers) {
      const fingerprint = await d.mcpFingerprint?.(server).catch(() => undefined);
      if (typeof fingerprint !== "string" || fingerprint === "") return "mcp_unavailable";
      // Replaced, edited or re-authorized since the user reviewed it (another tab, say): the server now is not the one consented to.
      if (fingerprint !== reviewed) return "changed";
      bound.push({ server, fingerprint });
    }
    boundServers(bound);
    return undefined;
  }
}
