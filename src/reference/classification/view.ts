import { folderTree } from "../../presentation/folder-tree";
import type { BackgroundAccess, ProjectionService } from "../../application";
import type { ClassifierAnswer, ClassifierStatus, ScanProgress } from "./requests";
import { CLASSIFIER_MAX_FOLDERS, type ClassifierAccount } from "./settings";

interface ClassifierViewDeps {
  accountDraft?: Map<string, ClassifierAccount>;
  openTagged?: (tagKey: string) => Promise<boolean>;
  background: Pick<BackgroundAccess, "request">;
  projection: Pick<ProjectionService, "enable">;
  hasReadAccess?: () => Promise<boolean>;
  requestReadAccess: () => Promise<{ granted: boolean; message: string }>;
}

const TAG_PREFIX = "tbas_class_";
export const PERMISSION_DENIED_TEXT = "Grant the tag permissions to save classification settings.";

const ERROR_TEXT: Record<string, string> = {
  invalid_request: "Check the selected folders, tag keys and rule instructions.",
  too_many_folders: `Choose at most ${CLASSIFIER_MAX_FOLDERS} folders.`,
  stale: "The settings changed in another tab. Review them before trying again.",
  changed: "The model changed. Review the current destination before trying again.",
  not_configured: "Configure a model before enabling classification.",
  permission_denied: PERMISSION_DENIED_TEXT,
  endpoint_permission_denied: "The extension may not reach the model's endpoint. Save the model again to grant access.",
  unknown_folder: "A chosen folder no longer exists. Review the selected folders.",
  clearing: "Local data is being cleared. Try again when it is done.",
  busy: "The classifier is busy. Try again shortly.",
  cancelled: "The operation was cancelled.",
  timeout: "The operation timed out. Try again.",
};

const REASON_TEXT: Record<string, string> = {
  permission_removed: "Review and save your settings again after restoring permissions.",
  model_changed: "Review the new model destination and save your settings again.",
};

export function renderClassifierSettings(target: Element, deps: ClassifierViewDeps): () => void {
  const doc = target.ownerDocument;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = (text: string, click: () => void) => {
    const node = el("button", text);
    node.type = "button";
    node.addEventListener("click", click);
    return node;
  };
  const checkbox = (text: string, checked: boolean, update: (value: boolean) => void) => {
    const label = el("label");
    const box = el("input");
    box.type = "checkbox";
    box.checked = checked;
    box.addEventListener("change", () => update(box.checked));
    label.append(box, doc.createTextNode(` ${text}`));
    return label;
  };

  const root = el("div");
  root.className = "classifier-settings";
  const state = el("p");
  state.setAttribute("role", "status");
  const destination = el("p");
  const modelLink = el("a", "Configure a model");
  modelLink.href = "#models";
  const sync = el("p", "On an IMAP account Thunderbird syncs tags to the server as keywords, where they can be visible to other mail programs until removed.");
  sync.className = "hint warn";
  const accounts = el("div");
  const hiddenAccounts = el("p", "Accounts hidden by the Active accounts setting retain their saved folders and rules.");
  hiddenAccounts.className = "hint";
  hiddenAccounts.hidden = true;
  const scanStatus = el("p");
  scanStatus.setAttribute("aria-live", "polite");
  const review = el("div");
  review.className = "scan-review";
  review.hidden = true;
  const reviewText = el("p");
  const notice = el("p");
  notice.setAttribute("role", "alert");
  notice.tabIndex = -1;
  const draftNotice = el("p", "Unsaved classification settings.");
  const drafts = deps.accountDraft ?? new Map<string, ClassifierAccount>();
  const visible = new Map<string, ClassifierAccount>();
  let shown: ClassifierStatus | undefined;
  let preserve = false;
  let busy = false;
  let hasReadAccess = false;
  let unmounted = false;
  let scan: ScanProgress | undefined;
  type RuleRun = { accountId: string; ruleTag: string };
  let pendingScan: { accountId: string; ruleTag?: string; trigger: HTMLButtonElement } | undefined;
  let scanRequest = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const retain = () => { preserve = true; };
  target.addEventListener("settingsrefresh", retain);
  const lifecycle = new AbortController();
  const request = (...args: Parameters<BackgroundAccess["request"]>) =>
    deps.background.request(args[0], args[1], { signal: lifecycle.signal });

  const allow = button("Allow reading mail folders", () => {
    const asked = deps.requestReadAccess();
    void act(async () => {
      const result = await asked;
      hasReadAccess = result.granted;
      return result.granted ? "" : result.message;
    });
  });
  const activate = el("a", "Manage active accounts in General");
  activate.href = "#general";
  const save = button("Save classification settings", () => saveSettings());
  function saveSettings(run?: RuleRun) {
    const status = shown;
    if (busy || !status) return;
    const edits = [...visible.values()];
    const error = validateAccounts(edits);
    if (error) {
      notice.textContent = error;
      return;
    }
    if (!status.destination) {
      notice.textContent = ERROR_TEXT.not_configured!;
      return;
    }
    const accounts = edits.map(account => ({
      ...account, folders: account.folders.map(folder => ({ ...folder })), rules: account.rules.map(rule => ({ ...rule })),
    }));
    // Thunderbird requires requesting the optional tag permissions in the click.
    const permission = edits.some(a => a.enabled) ? deps.projection.enable() : undefined;
    const signature = status.destination.signature;
    void act(async () => {
      if (permission && !(await permission).enabled) return PERMISSION_DENIED_TEXT;
      const answer = (await request("enable", { accounts, revision: status.settings.revision, destination: signature })) as unknown as ClassifierAnswer;
      if (!answer.ok) {
        if (answer.error === "stale") for (const account of edits) drafts.delete(account.accountId);
        return failure(answer.error);
      }
      for (const account of edits) drafts.delete(account.accountId);
      const saved = "Classification settings saved.";
      if (!run || unmounted) return saved;
      if (!("settings" in answer)) return saved + " Scan not started.";
      const outcome = await runRule(run, answer.settings);
      return outcome ? saved + " " + outcome : saved;
    });
  }

  async function runRule(run: RuleRun, settings: ClassifierStatus["settings"]): Promise<string> {
    if (!settings.enabled || !settings.approvalId) return "Scan not started. Check the classification settings.";
    try {
      const answer = await request("run-rule", { ...run, revision: settings.revision, approvalId: settings.approvalId }) as unknown as ClassifierAnswer;
      if (!answer.ok) return "Scan not started. " + failure(answer.error);
      if ("job" in answer && !unmounted) showScan(answer.job);
      return "";
    } catch {
      return "Could not verify whether the scan started. Check scan progress before trying again.";
    }
  }
  save.className = "primary";
  const off = button("Turn off automatic classification", () => {
    if (busy || !shown) return;
    const revision = shown.settings.revision;
    void act(async () => {
      const answer = (await request("disable", { revision })) as unknown as ClassifierAnswer;
      return answer.ok ? "Automatic classification turned off." : failure(answer.error);
    });
  });
  const cancel = button("Cancel scan", () => {
    if (scan && scanActive(scan)) void askScan("cancel-scan", { jobId: scan.id });
  });
  const confirm = button("Confirm rescan", () => {
    if (!pendingScan || !shown || busy || (scan && scanActive(scan))) return;
    const { accountId, ruleTag } = pendingScan;
    const settings = shown.settings;
    closeReview();
    if (ruleTag) {
      const run = { accountId, ruleTag };
      if (hasVisibleDrafts() || !settings.enabled) saveSettings(run);
      else void act(() => runRule(run, settings));
    } else if (!hasVisibleDrafts()) {
      void askScan("rescan", { accountId, revision: settings.revision });
    }
  });
  const reviewActions = el("div");
  reviewActions.className = "row";
  reviewActions.append(confirm, button("Back", () => { pendingScan?.trigger.focus(); closeReview(); }));
  review.append(reviewText, reviewActions);
  root.append(state, destination, modelLink, sync, allow, activate, accounts, hiddenAccounts, draftNotice, save, off, scanStatus, cancel, review, notice);
  target.append(root);

  function failure(code: string): string {
    return ERROR_TEXT[code] ?? "The classifier could not complete the request. Try again.";
  }

  function closeReview(): void {
    pendingScan = undefined;
    review.hidden = true;
  }

  function hasVisibleDrafts(): boolean {
    return [...visible.keys()].some(id => drafts.has(id));
  }

  function controls(): void {
    const scanning = scan !== undefined && scanActive(scan);
    save.disabled = busy || !shown || !visible.size;
    off.disabled = busy || !shown?.settings.enabled;
    off.hidden = !shown?.settings.enabled;
    modelLink.hidden = shown?.destination !== null;
    const noFolders = shown?.folders.length === 0;
    allow.hidden = !noFolders || hasReadAccess;
    activate.hidden = !noFolders || !hasReadAccess;
    allow.disabled = busy;
    draftNotice.hidden = !hasVisibleDrafts();
    cancel.hidden = !scanning;
    cancel.disabled = busy;
    for (const field of accounts.querySelectorAll("fieldset")) field.disabled = busy;
    for (const run of accounts.querySelectorAll<HTMLButtonElement>(".run-rule")) run.disabled = busy || scanning;
    for (const rescan of accounts.querySelectorAll<HTMLButtonElement>("[data-rescan]")) {
      rescan.disabled = busy || scanning || hasVisibleDrafts();
    }
  }

  function edit(account: ClassifierAccount): void {
    drafts.set(account.accountId, account);
    closeReview();
    controls();
  }

  function fields(account: ClassifierAccount, folders: ClassifierStatus["folders"], accountName: string): HTMLFieldSetElement {
    const section = el("fieldset");
    section.dataset.account = account.accountId;
    section.append(el("legend", accountName));
    section.append(checkbox("Classify new mail", account.enabled, enabled => {
      account.enabled = enabled;
      edit(account);
    }));
    const folderFields = el("fieldset");
    folderFields.className = "classifier-folders";
    folderFields.append(el("legend", `Folders (at most ${CLASSIFIER_MAX_FOLDERS} across accounts)`));
    const unavailable = account.folders.filter(folder => !folders.some(candidate => candidate.path === folder.path));
    folderFields.append(folderTree(doc, folders, account.folders, selected => {
      account.folders = [...selected, ...account.folders.filter(f => unavailable.includes(f))];
      edit(account);
    }));
    for (const folder of unavailable) {
      folderFields.append(checkbox(`Unavailable folder (${folder.path})`, true, checked => {
        if (checked) account.folders.push(folder);
        else account.folders = account.folders.filter(f => f !== folder);
        edit(account);
      }));
    }
    section.append(folderFields);
    const rules = el("fieldset");
    rules.append(el("legend", "Classification rules"));
    for (const [index, rule] of account.rules.entries()) {
      const keyLabel = el("label", "Tag key");
      const key = el("input");
      key.type = "text";
      key.maxLength = TAG_PREFIX.length + 32;
      key.value = rule.tagKey;
      const tagPreview = el("p", `Tag applied: ${rule.tagKey}`);
      keyLabel.append(key);
      const promptLabel = el("label", "Matching instructions");
      const prompt = el("textarea");
      prompt.maxLength = 4000;
      prompt.rows = 3;
      prompt.value = rule.prompt;
      promptLabel.append(prompt);
      key.addEventListener("input", () => {
        const value = key.value.trim();
        rule.tagKey = value.startsWith(TAG_PREFIX) || value === "tbas_attention" ? value : TAG_PREFIX + value;
        tagPreview.textContent = `Tag applied: ${rule.tagKey}`;
        edit(account);
      });
      prompt.addEventListener("input", () => {
        rule.prompt = prompt.value;
        edit(account);
      });
      const row = el("fieldset");
      row.append(el("legend", `Rule ${index + 1}`), checkbox("Rule active", rule.enabled, enabled => {
        rule.enabled = enabled;
        edit(account);
      }), keyLabel, tagPreview, promptLabel, button("Remove rule", () => {
        account.rules.splice(index, 1);
        edit(account);
        renderAccounts();
      }));
      const run = button("Run now", () => {
        if (!shown || busy || (scan && scanActive(scan))) return;
        closeReview();
        const error = !account.enabled ? "Check Classify new mail for this account first."
          : !rule.enabled ? "Activate this rule first."
          : !shown.destination ? ERROR_TEXT.not_configured : validateAccounts([...visible.values()]);
        if (error || !shown.destination) {
          notice.textContent = error ?? ERROR_TEXT.not_configured!;
          notice.focus();
          return;
        }
        notice.textContent = "";
        const saving = hasVisibleDrafts() || !shown.settings.enabled;
        pendingScan = { accountId: account.accountId, ruleTag: rule.tagKey, trigger: run };
        const paths = account.folders.map(folder => folder.path).join(", ");
        reviewText.textContent = (saving ? "This saves all classification settings and enables active rules for new mail. " : "") +
          `Send existing messages in ${accountName} from ${paths} to ${shown.destination.text} for this rule only? Matching messages get the tag ${rule.tagKey}.`;
        confirm.textContent = saving ? "Save and run" : "Confirm run";
        review.hidden = false;
        confirm.focus();
      });
      run.className = "run-rule";
      row.append(run);
      if (deps.openTagged) row.append(button("View tagged messages", () => {
        void deps.openTagged!(rule.tagKey).then(opened => {
          if (!unmounted) notice.textContent = opened ? "" : "The tag folder could not be opened.";
        }, () => {
          if (!unmounted) notice.textContent = "The tag folder could not be opened.";
        });
      }));
      rules.append(row);
    }
    const add = button("Add rule", () => {
      account.rules.push({ tagKey: TAG_PREFIX, prompt: "", enabled: true });
      edit(account);
      renderAccounts();
      const accountIndex = [...visible.keys()].indexOf(account.accountId);
      accounts.querySelectorAll("[data-account]")[accountIndex]
        ?.querySelectorAll<HTMLInputElement>("input[type=text]")[account.rules.length - 1]?.focus();
    });
    add.disabled = account.rules.length >= 20;
    rules.append(add);
    section.append(rules);
    const saved = shown?.settings.accounts.find(config => config.accountId === account.accountId);
    if (shown?.settings.enabled && shown.destination && saved?.enabled && saved.folders.length) {
      const rescan = button("Rescan existing messages", () => {
        pendingScan = { accountId: account.accountId, trigger: rescan };
        confirm.textContent = "Confirm rescan";
        reviewText.textContent = `Send existing messages in ${accountName} from ${saved.folders.map(folder => folder.path).join(", ")} to ${shown?.destination?.text} and apply every matching tag?`;
        review.hidden = false;
        confirm.focus();
      });
      rescan.dataset.rescan = "";
      section.append(rescan);
    }
    return section;
  }

  function renderAccounts(): void {
    if (!shown) return;
    const groups = new Map<string, ClassifierStatus["folders"]>();
    for (const folder of shown.folders) {
      const group = groups.get(folder.accountId) ?? [];
      group.push(folder);
      groups.set(folder.accountId, group);
    }
    visible.clear();
    const sections = [];
    for (const [accountId, folders] of groups) {
      const saved = shown.settings.accounts.find(account => account.accountId === accountId);
      const account = structuredClone(drafts.get(accountId) ?? saved ?? { accountId, enabled: false, folders: [], rules: [] });
      visible.set(accountId, account);
      sections.push(fields(account, folders, folders[0]?.accountName ?? accountId));
    }
    accounts.replaceChildren(...sections);
    hiddenAccounts.hidden = shown.settings.accounts.every(account => groups.has(account.accountId));
    controls();
  }

  async function load(): Promise<void> {
    try {
      const [raw, readAccess] = await Promise.all([request("status"), deps.hasReadAccess?.().catch(() => undefined)]);
      const answer = raw as unknown as ClassifierAnswer;
      if (unmounted) return;
      if (!answer.ok || !("folders" in answer) || !("destination" in answer)) throw new Error("Status unavailable");
      shown = answer;
      if (readAccess !== undefined) hasReadAccess = readAccess;
      const settings = answer.settings;
      state.textContent = settings.enabled ? "Automatic classification is on." : `Automatic classification is off.${settings.disabledReason ? ` ${REASON_TEXT[settings.disabledReason] ?? ""}` : ""}`;
      destination.textContent = answer.destination ? `Classification sends mail from the selected folders to ${answer.destination.text}. Each matching rule adds its tag.` : "Configure a model to classify mail.";
      renderAccounts();
      if (!scan || !scanActive(scan)) {
        const active = answer.scans?.find(scanActive);
        if (active) showScan(active);
      }
    } catch {
      if (!unmounted) notice.textContent = "The classifier settings could not be read.";
    }
  }

  async function act(run: () => Promise<string>): Promise<void> {
    closeReview();
    busy = true;
    controls();
    try {
      const message = await run();
      if (!unmounted) notice.textContent = message;
    } catch {
      if (!unmounted) notice.textContent = failure("failed");
    } finally {
      if (!unmounted) await load();
      busy = false;
      controls();
    }
  }

  function showScan(job: ScanProgress): void {
    scan = job;
    const name = shown?.folders.find(folder => folder.accountId === job.accountId)?.accountName ?? job.accountId;
    const scope = job.ruleTag ? name + " (" + job.ruleTag + ")" : name;
    scanStatus.textContent = `Rescan ${job.state} for ${scope}. ${job.processed} of ${job.total} messages processed, ${job.skipped} skipped.`;
    clearTimeout(timer);
    if (scanActive(job)) timer = setTimeout(() => void askScan("scan-status", { jobId: job.id }), 1000);
    controls();
  }

  async function askScan(type: string, args: { accountId: string; revision: number } | { jobId: string }): Promise<void> {
    const mine = ++scanRequest;
    const tracking = type === "scan-status";
    if (!tracking) {
      clearTimeout(timer);
      busy = true;
      controls();
    }
    try {
      const answer = (await request(type, args)) as { ok: true; job: ScanProgress } | { ok: false; error: string };
      if (unmounted || mine !== scanRequest) return;
      if (answer.ok) showScan(answer.job);
      else {
        notice.textContent = failure(answer.error);
        if (scan && scanActive(scan)) timer = setTimeout(() => void askScan("scan-status", { jobId: scan!.id }), 1000);
      }
    } catch {
      if (!unmounted && mine === scanRequest) {
        notice.textContent = failure("failed");
        if (scan && scanActive(scan)) timer = setTimeout(() => void askScan("scan-status", { jobId: scan!.id }), 1000);
      }
    } finally {
      if (!tracking) busy = false;
      controls();
    }
  }

  controls();
  void load();
  return () => {
    unmounted = true;
    lifecycle.abort();
    clearTimeout(timer);
    target.removeEventListener("settingsrefresh", retain);
    if (!preserve) drafts.clear();
  };
}

const scanActive = (job: ScanProgress) => job.state === "queued" || job.state === "running" || job.state === "paused";

function validateAccounts(accounts: ClassifierAccount[]): string | undefined {
  const count = accounts.reduce((sum, account) => sum + (account.enabled ? account.folders.length : 0), 0);
  if (count > CLASSIFIER_MAX_FOLDERS) return `Choose at most ${CLASSIFIER_MAX_FOLDERS} folders (${count} are chosen).`;
  for (const account of accounts) {
    if (account.enabled && (!account.folders.length || !account.rules.some(rule => rule.enabled))) {
      return "Choose at least one folder and activate at least one rule for each enabled account.";
    }
    const keys = new Set<string>();
    for (const rule of account.rules) {
      if (rule.tagKey !== "tbas_attention" && !/^tbas_class_[a-z0-9_]{1,32}$/.test(rule.tagKey)) return "Tag keys must start with tbas_class_ and end with 1 to 32 lowercase letters, digits or underscores.";
      if (keys.has(rule.tagKey)) return "Use each tag key only once per account.";
      keys.add(rule.tagKey);
      if (!rule.prompt.trim()) return "Enter matching instructions for every rule.";
    }
  }
  return undefined;
}
