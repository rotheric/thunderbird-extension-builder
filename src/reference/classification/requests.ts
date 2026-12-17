// The classifier's page requests (`tbas.module.classification.*`), answered in the background under `BackgroundModuleHost` (S23): fresh interactive
// authority per request, a deadline and settlement. A page never writes the approval itself (E3': its records are read-only); it asks here, after
// the tag permissions were granted in the click (AC-PERM-4). Every change carries the revision the page displayed (a versioned command): another
// revision is `stale` and changes nothing.
import { sameModelSignature, type BackgroundAccess, type GrantStatus, type ModuleMail, type ModuleRequestContext, type ProjectionService, type RequestContribution } from "../../application";
import type { JsonValue, Logger, MailFolderInfo, MailFolderRef } from "../../domain";
import { CLASSIFIER_TAG_KEY } from "./prompts";
import { CLASSIFIER_MAX_FOLDERS, CLASSIFIER_WORKFLOW_ID, parseDestination, parseFolders, readGrant } from "./settings";

/** Why the classifier is off when it was not the user who switched it off. */
type DisabledReason = "permission_removed" | "model_changed";

/** What the settings section shows: the grant, the folders it can choose from, and where mail goes when it is on. */
export interface ClassifierStatus {
  ok: true;
  settings: { enabled: boolean; revision: number; folders: MailFolderRef[]; tagKey: string; disabledReason?: DisabledReason };
  folders: MailFolderInfo[];
  /** The generative model mail would be sent to: its signature (sent back with Enable) and one display line. `null`: none is configured. */
  destination: { signature: { provider: string; model: string; endpoint: string | null }; text: string } | null;
  tagPermission: boolean;
}

export type ClassifierAnswer =
  | ClassifierStatus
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
  return { enabled: status.active, revision: status.revision, folders: (status.grant?.folders ?? []).map((f) => ({ ...f })), tagKey: CLASSIFIER_TAG_KEY, ...(reason ? { disabledReason: reason } : {}) };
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

export function classificationRequests(deps: Deps): RequestContribution {
  const { mail, projection, background } = deps;
  const status = async (context: ModuleRequestContext): Promise<ClassifierStatus> => {
    const [grant, folders, destination, tagPermission] = await Promise.all([
      readGrant(background),
      mail.listFolders({ actions: context.actions }).catch(() => [] as MailFolderInfo[]),
      background.modelDestination(),
      projection.isEnabled().catch(() => false),
    ]);
    return { ok: true, settings: shown(grant), folders, destination: destination ?? null, tagPermission };
  };
  /**
   * Enable: validated here, then GRANTED by the host. The host writes the grant pending and makes it active only if its own final step passes (the
   * model is still the one shown, the tag and endpoint permissions are granted, every folder exists, nothing was removed meanwhile); otherwise it
   * never was active. The checks here only answer early with the precise reason.
   */
  const enable = async (request: Record<string, unknown>, context: ModuleRequestContext): Promise<ClassifierAnswer> => {
    if (Array.isArray(request.folders) && request.folders.length > CLASSIFIER_MAX_FOLDERS) return { ok: false, error: "too_many_folders" };
    const folders = parseFolders(request.folders);
    const destination = parseDestination(request.destination);
    if (folders === undefined || folders.length === 0 || destination === undefined || !Number.isSafeInteger(request.revision)) return { ok: false, error: "invalid_request" };
    if (!(await projection.isEnabled().catch(() => false))) return { ok: false, error: "permission_denied" };
    const now = await background.modelDestination();
    if (now === undefined) return { ok: false, error: "not_configured" };
    // E2: the grant binds the model the page showed; another one now means the user approves again.
    if (!sameModelSignature(now.signature, destination)) return { ok: false, error: "changed" };
    if (!now.permitted) return { ok: false, error: "endpoint_permission_denied" };
    const known = await mail.listFolders({ actions: context.actions });
    if (!folders.every((f) => known.some((k) => k.accountId === f.accountId && k.path === f.path))) return { ok: false, error: "unknown_folder" };
    context.signal.throwIfAborted();
    if (!context.actions.isLive()) return { ok: false, error: "revoked" };
    const granted = await context.grants.grant(CLASSIFIER_WORKFLOW_ID, { folders, destination, tagKey: CLASSIFIER_TAG_KEY }, { expectedRevision: request.revision as number });
    await followNewMail(deps, context.deadline);
    if (!granted.ok) return { ok: false, error: granted.error };
    // The answer is the grant's outcome, as the host's final atomic step activated it: nothing after the commit can turn it into a failure.
    return { ok: true, changed: true, settings: shown({ grant: granted.grant, revision: granted.grant.revision, active: true }) };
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
