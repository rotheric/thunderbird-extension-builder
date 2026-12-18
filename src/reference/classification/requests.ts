// The classifier's page requests (`tbas.module.classification.*`), answered in the background under `BackgroundModuleHost` (S23): fresh interactive
// authority per request, a deadline and settlement. A page never writes the approval itself (E3': its records are read-only); it asks here, after
// the tag permissions were granted in the click (AC-PERM-4). Every change carries the revision the page displayed (a versioned command): another
// revision is `stale` and changes nothing.
import { sameModelSignature, type BackgroundAccess, type GrantStatus, type JobView, type ModuleMail, type ModuleRequestContext, type ProjectionService, type RequestContribution } from "../../application";
import type { JsonValue, Logger, MailFolderInfo, MailFolderRef } from "../../domain";
import { CLASSIFIER_TAG_KEY } from "./prompts";
import { CLASSIFIER_MAX_FOLDERS, CLASSIFIER_WORKFLOW_ID, parseDestination, parseAccounts, readGrant, activeGrant, type ClassifierAccount } from "./settings";

/** Why the classifier is off when it was not the user who switched it off. */
type DisabledReason = "permission_removed" | "model_changed";

/** What the settings section shows: the grant, the folders it can choose from, and where mail goes when it is on. */
export interface ClassifierStatus {
  ok: true;
  scans?: ScanProgress[];
  settings: { approvalId?: string; accounts: ClassifierAccount[]; enabled: boolean; revision: number; folders: MailFolderRef[]; tagKey: string; disabledReason?: DisabledReason };
  folders: MailFolderInfo[];
  /** The generative model mail would be sent to: its signature (sent back with Enable) and one display line. `null`: none is configured. */
  destination: { signature: { provider: string; model: string; endpoint: string | null }; text: string } | null;
  tagPermission: boolean;
}

export type ClassifierAnswer =
  | ClassifierStatus
  | { ok: true; job: ScanProgress }
  | { ok: true; changed: boolean; settings: ClassifierStatus["settings"] }
  | { ok: false; error: "invalid_request" | "too_many_folders" | "stale" | "changed" | "not_configured" | "permission_denied" | "endpoint_permission_denied" | "unknown_folder" | "mcp_unavailable" | "revoked" | "forbidden" | "busy" | "clearing" | "cancelled" | "timeout" | "failed" };

interface Deps {
  /** Read under each request's interactive actions: the section lists every folder, not only the granted ones (AC-HARD-2). */
  mail: ModuleMail;
  projection: Pick<ProjectionService, "isEnabled">;
  background: BackgroundAccess;
  logger: Logger;
}

/**
 * The grant as the section shows it: on only while the host holds it active (its model and every permission it needs hold now, nothing took one
 * away since it was granted); otherwise off, with the host's reason when it was not the user who switched it off.
 */
const shown = (status: GrantStatus): ClassifierStatus["settings"] => {
  const reason: DisabledReason | undefined = status.active || status.reason === undefined ? undefined : status.reason === "model_changed" ? "model_changed" : "permission_removed";
  return { ...(status.active && status.grant ? { approvalId: status.grant.approvalId } : {}), accounts: parseAccounts(status.grant?.configuration) ?? [], enabled: status.active, revision: status.revision, folders: (status.grant?.folders ?? []).map((f) => ({ ...f })), tagKey: CLASSIFIER_TAG_KEY, ...(reason ? { disabledReason: reason } : {}) };
};
const asJson = (answer: ClassifierAnswer): JsonValue => JSON.parse(JSON.stringify(answer)) as JsonValue;

/** How long an answer waits for the new-mail listener to follow a committed change (the answer is the change's outcome either way). */
export const FOLLOW_NEW_MAIL_WAIT_MS = 1_000;
/** The part of the request's time the wait leaves for the answer to be returned before the deadline. */
const ANSWER_MARGIN_MS = 250;

/**
 * The listener's folder option follows the grant; a failure to update it is logged and never undoes or fails the change. It is waited for at most
 * `FOLLOW_NEW_MAIL_WAIT_MS`, and never past the request's deadline less `ANSWER_MARGIN_MS` (AC-HARD-7): a refresh that stalls goes on by itself
 * and never turns a committed change into a failed (timed-out) answer.
 */
async function followNewMail(deps: Pick<Deps, "background" | "logger">, deadline: number): Promise<void> {
  const update = deps.background.newMailChanged().catch((error: unknown) => {
    deps.logger.warn("the new-mail folder option could not be updated after the classifier settings changed", { errorName: error instanceof Error ? error.name : "error" });
  });
  const waitMs = Math.min(FOLLOW_NEW_MAIL_WAIT_MS, deadline - ANSWER_MARGIN_MS - Date.now());
  if (!(waitMs > 0)) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([update, new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)))]);
  clearTimeout(timer);
}

export interface ScanProgress {
  id: string;
  accountId: string;
  ruleTag?: string;
  state: string;
  processed: number;
  total: number;
  skipped: number;
}

const scanPrefix = CLASSIFIER_WORKFLOW_ID + ":scan:";
function progress(job: JobView): ScanProgress {
  const { processed, total, skipped } = job.counts;
  // Rule scans put the validated tag between the approval and random job ID.
  const scope = job.id.slice(scanPrefix.length, job.id.indexOf(":", scanPrefix.length)).split("/");
  const ruleTag = scope.length === 3 ? scope[1] : undefined;
  return { id: job.id, ...(ruleTag ? { ruleTag } : {}), accountId: job.id.slice(job.id.indexOf(":", scanPrefix.length) + 1), state: job.status === "done" ? "completed" : job.status, processed, total, skipped };
}

export function classificationRequests(deps: Deps): RequestContribution {
  const { mail, projection, background } = deps;
  const scans = async () => (await background.listJobs?.(CLASSIFIER_WORKFLOW_ID) ?? []).filter(job => job.id.startsWith(scanPrefix));
  const pending = new Set<string>();
  const scan = async (request: Record<string, unknown>, context: ModuleRequestContext): Promise<ClassifierAnswer> => {
    const { accountId, revision } = request;
    if (typeof accountId !== "string" || !Number.isSafeInteger(revision)) return { ok: false, error: "invalid_request" };
    const ruleTag = request.type === "run-rule" ? request.ruleTag : undefined;
    if (request.type === "run-rule" && (typeof ruleTag !== "string" || typeof request.approvalId !== "string")) {
      return { ok: false, error: "invalid_request" };
    }
    if (pending.has(accountId)) return { ok: false, error: "busy" };
    pending.add(accountId);
    try {
      const grant = activeGrant(await readGrant(background));
      if (!grant || grant.revision !== revision || !grant.folders.some(f => f.accountId === accountId) ||
          (mail.isAccountActive && !(await mail.isAccountActive(accountId)))) return { ok: false, error: "stale" };
      if (typeof ruleTag === "string") {
        const account = parseAccounts(grant.configuration)?.find(a => a.enabled && a.accountId === accountId);
        if (request.approvalId !== grant.approvalId || !account?.rules.some(rule => rule.enabled && rule.tagKey === ruleTag)) {
          return { ok: false, error: "stale" };
        }
      }
      const prefix = scanPrefix + grant.approvalId + "/";
      const existing = (await scans()).find(job => job.id.startsWith(prefix) && progress(job).accountId === accountId && ["queued", "running", "paused"].includes(job.status));
      if (existing) {
        const job = progress(existing);
        return job.ruleTag === ruleTag ? { ok: true, job } : { ok: false, error: "busy" };
      }
      context.signal.throwIfAborted();
      const job = await background.submitJob(CLASSIFIER_WORKFLOW_ID, {
        id: prefix + (ruleTag ? ruleTag + "/" : "") + crypto.randomUUID() + ":" + accountId,
        params: { approvalId: grant.approvalId, scanAccount: accountId, ...(typeof ruleTag === "string" ? { ruleTag } : {}), refs: [] },
      });
      return { ok: true, job: progress(job) };
    } finally { pending.delete(accountId); }
  };
  const status = async (context: ModuleRequestContext): Promise<ClassifierStatus> => {
    const [grant, folders, destination, tagPermission] = await Promise.all([
      readGrant(background),
      mail.listFolders({ actions: context.actions }).catch(() => [] as MailFolderInfo[]),
      background.modelDestination(),
      projection.isEnabled().catch(() => false),
    ]);
    return { ok: true, scans: (await scans()).filter(j => grant.active && j.id.startsWith(scanPrefix + grant.grant?.approvalId + "/") && ["queued", "running", "paused"].includes(j.status)).map(progress), settings: shown(grant), folders, destination: destination ?? null, tagPermission };
  };
  /**
   * Enable: validated here, then GRANTED by the host. The host writes the grant pending and makes it active only if its own final step passes (the
   * model is still the one shown, the tag and endpoint permissions are granted, every folder exists, nothing was removed meanwhile); otherwise it
   * never was active. The checks here only answer early with the precise reason.
   */
  const enable = async (request: Record<string, unknown>, context: ModuleRequestContext): Promise<ClassifierAnswer> => {
    if (Array.isArray(request.accounts) && request.accounts.some(a => Array.isArray(a?.folders) && a.folders.length > CLASSIFIER_MAX_FOLDERS)) return { ok: false, error: "too_many_folders" };
    const submitted = parseAccounts(request.accounts);
    const destination = parseDestination(request.destination);
    if (!submitted?.length || destination === undefined || !Number.isSafeInteger(request.revision)) return { ok: false, error: "invalid_request" };
    if (submitted.some(a => a.enabled) && !(await projection.isEnabled().catch(() => false))) return { ok: false, error: "permission_denied" };
    const now = await background.modelDestination();
    if (now === undefined) return { ok: false, error: "not_configured" };
    // E2: the grant binds the model the page showed; another one now means the user approves again.
    if (!sameModelSignature(now.signature, destination)) return { ok: false, error: "changed" };
    const known = await mail.listFolders({ actions: context.actions });
    const visible = new Set(known.map(f => f.accountId));
    if (submitted.some(a => !visible.has(a.accountId) || a.folders.some(f => !known.some(k => k.accountId === f.accountId && k.path === f.path)))) return { ok: false, error: "unknown_folder" };
    const previous: GrantStatus = request.revision === 0 ? { revision: 0, active: false, grant: undefined } : await readGrant(background);
    if (previous.revision !== request.revision) return { ok: false, error: "stale" };
    // Never silently re-authorize a hidden account on a changed destination or after revocation.
    const hidden = (parseAccounts(previous.grant?.configuration) ?? []).filter(a => !submitted.some(other => other.accountId === a.accountId))
      .map(a => previous.active && previous.grant && sameModelSignature(previous.grant.destination, destination) ? a : { ...a, enabled: false });
    const accounts = [...submitted, ...hidden];
    const enabled = accounts.filter(a => a.enabled);
    const folders = enabled.flatMap(a => a.folders);
    if (folders.length && !now.permitted) return { ok: false, error: "endpoint_permission_denied" };
    if (folders.length > CLASSIFIER_MAX_FOLDERS) return { ok: false, error: "too_many_folders" };
    if (accounts.length > 100) return { ok: false, error: "invalid_request" };
    const tagBindings = enabled.flatMap(a => a.rules.filter(r => r.enabled).map(r => ({ accountId: a.accountId, tagKey: r.tagKey })));
    context.signal.throwIfAborted();
    if (!context.actions.isLive()) return { ok: false, error: "revoked" };
    const granted = await context.grants.grant(CLASSIFIER_WORKFLOW_ID, { folders, destination, tagKey: CLASSIFIER_TAG_KEY, tagBindings, configuration: JSON.parse(JSON.stringify(accounts)) as JsonValue }, { expectedRevision: request.revision as number });
    await followNewMail(deps, context.deadline);
    if (!granted.ok) return { ok: false, error: granted.error };
    // The answer is the grant's outcome, as the host's final atomic step activated it: nothing after the commit can turn it into a failure.
    return { ok: true, changed: true, settings: shown({ grant: granted.grant, revision: granted.grant.revision, active: granted.grant.state === "active" }) };
  };
  const disable = async (request: Record<string, unknown>, context: ModuleRequestContext): Promise<ClassifierAnswer> => {
    if (!Number.isSafeInteger(request.revision)) return { ok: false, error: "invalid_request" };
    const revoked = await background.grants.revoke(CLASSIFIER_WORKFLOW_ID, { expectedRevision: request.revision as number });
    if (!revoked.ok) return { ok: false, error: revoked.error };
    await followNewMail(deps, context.deadline);
    // As for Enable: the answer is the revoke's outcome, the record as the atomic write left it (no record: nothing was ever granted).
    return { ok: true, changed: revoked.changed, settings: shown({ grant: revoked.grant, revision: revoked.grant?.revision ?? (request.revision as number), active: false }) };
  };
  return {
    async handle(request, context) {
      switch (request.type) {
        case "run-rule":
        case "rescan":
          return asJson(await scan(request, context));
        case "scan-status":
        case "cancel-scan": {
          const job = (await scans()).find(j => j.id === request.jobId);
          if (!job) return asJson({ ok: false, error: "invalid_request" });
          const result = request.type === "cancel-scan" ? await background.cancelJob?.(CLASSIFIER_WORKFLOW_ID, job.id) : job;
          return asJson(result ? { ok: true, job: progress(result) } : { ok: false, error: "failed" });
        }
        case "status":
          return asJson(await status(context));
        case "enable":
          return asJson(await enable(request, context));
        case "disable":
          return asJson(await disable(request, context));
        default:
          return asJson({ ok: false, error: "invalid_request" });
      }
    },
  };
}
