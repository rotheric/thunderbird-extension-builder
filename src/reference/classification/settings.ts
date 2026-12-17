// The classifier's approval is the host's workflow grant (S25, `BackgroundAccess.grants`): the request handler asks for it after the tag
// permissions were granted in the click, the host mints its identity and makes it active only after its own final checks. Read here by the arrival
// snapshot, the job and the status; every model send re-reads it in the host (`runModels`). The module keeps no consent record of its own.
import { isInboxFolder, type MailFolderRef, type MailRef, type ProviderKind } from "../../domain";
import type { BackgroundAccess, GrantStatus, WorkflowGrant } from "../../application";
import { CLASSIFIER_TAG_KEY } from "./prompts";

/** The classifier's background workflow: its job kind, its grant and its allow-list (AC-CLS-4: `mail_tag` and nothing else). */
export const CLASSIFIER_WORKFLOW_ID = "classification";
export const CLASSIFIER_ALLOWED_ACTIONS: readonly string[] = Object.freeze(["mail_tag"]);

/** Folders one approval may cover. The settings view says so and refuses more before it asks for anything. */
export const CLASSIFIER_MAX_FOLDERS = 50;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const PROVIDERS: readonly string[] = ["ollama", "openai-compatible", "openai", "anthropic"];

/** Parses folder pairs; `undefined` for anything that is not a list of distinct `{accountId, path}` strings within the bound. */
function parseFolders(value: unknown): MailFolderRef[] | undefined {
  if (!Array.isArray(value) || value.length > CLASSIFIER_MAX_FOLDERS) return undefined;
  const out: MailFolderRef[] = [];
  for (const f of value) {
    if (!isRecord(f) || typeof f.accountId !== "string" || f.accountId === "" || typeof f.path !== "string" || !f.path.startsWith("/") || f.accountId.length > 200 || f.path.length > 1000) return undefined;
    if (out.some((o) => o.accountId === f.accountId && o.path === f.path)) return undefined;
    out.push({ accountId: f.accountId, path: f.path });
  }
  return out;
}

export function parseDestination(value: unknown): { provider: ProviderKind; model: string; endpoint: string | null } | undefined {
  if (!isRecord(value) || typeof value.provider !== "string" || !PROVIDERS.includes(value.provider) || typeof value.model !== "string" || !(value.endpoint === null || typeof value.endpoint === "string")) return undefined;
  return { provider: value.provider as ProviderKind, model: value.model, endpoint: value.endpoint };
}

/**
 * The classifier's grant as it holds now. A grant for any tag other than the classifier's own (`CLASSIFIER_TAG_KEY`) is never treated as active,
 * whatever the store says (the host only grants a declared tag; this keeps the module's reading exact too).
 */
export async function readGrant(background: Pick<BackgroundAccess, "grants">): Promise<GrantStatus> {
  const status = await background.grants.status(CLASSIFIER_WORKFLOW_ID);
  return status.grant !== undefined && (status.grant.tagKey !== CLASSIFIER_TAG_KEY || !parseAccounts(status.grant.configuration) || !status.grant.tagBindings) ? { ...status, active: false } : status;
}

/** The active grant, or `undefined`. */
export const activeGrant = (status: GrantStatus): WorkflowGrant | undefined => (status.active ? status.grant : undefined);

/** Whether a message's folder is one the grant covers (exact account and path). */
export const inScope = (grant: Pick<WorkflowGrant, "folders">, ref: Pick<MailRef, "accountId" | "folderPath">): boolean =>
  grant.folders.some((f) => f.accountId === ref.accountId && f.path === ref.folderPath);

/** AC-CLS-5: the listener must watch all folders only while the classifier is on for a folder that is not an inbox. */
export const needsAllFolders = (status: GrantStatus): boolean => status.active && status.grant!.folders.some((f) => !isInboxFolder(f));

export interface ClassifierAccount {
  accountId: string;
  enabled: boolean;
  folders: MailFolderRef[];
  rules: { tagKey: string; prompt: string; enabled: boolean }[];
}

/** Parse both the page submission and stored configuration. No implicit criteria. */
export function parseAccounts(value: unknown): ClassifierAccount[] | undefined {
  if (!Array.isArray(value) || value.length > 100) return undefined;
  const accounts: ClassifierAccount[] = [];
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw.accountId !== "string" || !raw.accountId || raw.accountId.length > 200 ||
        accounts.some(a => a.accountId === raw.accountId) || typeof raw.enabled !== "boolean" ||
        !Array.isArray(raw.rules) || raw.rules.length > 20) return undefined;
    const folders = parseFolders(raw.folders);
    if (!folders || folders.some(f => f.accountId !== raw.accountId)) return undefined;
    const rules: ClassifierAccount["rules"] = [];
    for (const rule of raw.rules) {
      if (!isRecord(rule) || typeof rule.tagKey !== "string" ||
          !(rule.tagKey === CLASSIFIER_TAG_KEY || /^tbas_class_[a-z0-9_]{1,32}$/.test(rule.tagKey)) ||
          rules.some(r => r.tagKey === rule.tagKey) || typeof rule.enabled !== "boolean" ||
          typeof rule.prompt !== "string" || !rule.prompt.trim() || rule.prompt.length > 4000) return undefined;
      rules.push({ tagKey: rule.tagKey, prompt: rule.prompt.trim(), enabled: rule.enabled });
    }
    if (raw.enabled && (!folders.length || !rules.some(r => r.enabled))) return undefined;
    accounts.push({ accountId: raw.accountId, enabled: raw.enabled, folders, rules });
  }
  return accounts;
}
