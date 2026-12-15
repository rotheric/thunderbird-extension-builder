import { MAX_INDEX_LIMIT, type StartOutcome } from "./indexing-service";
import { isLoopbackUrl, type Clock, type Logger, type MailAccess, type MailFolderInfo, type MailFolderRef, type ModelConfig, type PageOpener } from "../domain";
import { clearingSentence, ClearInProgressError } from "./clear-latch";
import { describeDestination } from "./destination-text";
import { modelEndpointUrl } from "./endpoint-setup";
import type { EmbeddingDestination } from "./consent";
import type { GuardedActions } from "./guarded-actions";
import type { OnboardingStore } from "./onboarding-store";
import { BackgroundLinkError, CompletionRolledBackError, ROLLBACK_INCOMPLETE, type OnboardingCompletion, type OnboardingCompletionOutcome, type PostCommitNotice } from "./setup-messages";

/** The page the install event opens (relative to the extension root). */
export const ONBOARDING_PAGE = "ui/pages/onboarding.html";

export const WIZARD_STEPS = ["welcome", "generative", "embedding", "mail", "indexing", "review"] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];

/** The initial-indexing choice (AC-ONB-3). `n` of `recent` is what the user typed: it is validated, not trusted. */
export type InitialChoice = { kind: "none" } | { kind: "recent"; n: string | number } | { kind: "all" };

export type CountParse = { ok: true; n: number } | { ok: false; message: string };

/** N is an integer from 1 to 100000 (AC-ONB-3): `"12"` and `12` pass; `""`, `"1.5"`, `"1e3"`, `"0"`, `100001`, `NaN` do not. */
export function parseRecentCount(value: string | number): CountParse {
  const bad: CountParse = { ok: false, message: `Enter a whole number from 1 to ${MAX_INDEX_LIMIT}.` };
  const text = typeof value === "number" ? (Number.isFinite(value) ? String(value) : "") : value.trim();
  if (!/^\d{1,7}$/.test(text)) return bad;
  const n = Number(text);
  return n >= 1 && n <= MAX_INDEX_LIMIT ? { ok: true, n } : bad;
}

/** What `loadMail` found. A host without the mail permissions has no `accounts` API: that is `permission_needed`, never an empty list. */
export type MailLoad = { status: "ok"; accounts: AccountChoice[] } | { status: "permission_needed"; message: string } | { status: "failed"; message: string };

export interface AccountChoice {
  accountId: string;
  name: string;
  folders: MailFolderInfo[];
}

export function groupAccounts(folders: readonly MailFolderInfo[]): AccountChoice[] {
  const byAccount = new Map<string, AccountChoice>();
  for (const f of folders) {
    const entry = byAccount.get(f.accountId) ?? byAccount.set(f.accountId, { accountId: f.accountId, name: f.accountName ?? f.accountId, folders: [] }).get(f.accountId)!;
    entry.folders.push(f);
  }
  for (const a of byAccount.values()) a.folders.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  return [...byAccount.values()].sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : x.accountId < y.accountId ? -1 : 1));
}

/** The review step (AC-ONB-5): everything that will happen, in words, before anything does. */
export interface ReviewModel {
  /** The chosen folders, by account name. */
  scope: Array<{ accountId: string; accountName: string; path: string }>;
  initial: { kind: InitialChoice["kind"]; n?: number; text: string };
  future: { enabled: boolean; text: string };
  embedding: {
    configured: boolean;
    provider?: string;
    host?: string;
    /** The full origin (scheme, host and port) of the endpoint. */
    origin?: string;
    /**
     * Exactly what the consent key binds, credential-safe (xvii): provider (name and id), model, full origin with port, path, and the query with credential-like values redacted plus its fingerprint.
     * Two configurations with different consent keys have different lines.
     */
    destinationLines: string[];
    local: boolean;
    /**
     * The identity of the destination this review describes (`consentKey`: provider, endpoint and model). The confirmation carries it
     * back (`ReviewSnapshot`), so what is started and stored is bound to what was SHOWN, not to whatever is configured by then (E2).
     */
    destination?: string;
  };
  /** True when email content (subject and text of the indexed messages) will be sent to an embedding host that is not this computer. */
  emailLeavesComputer: boolean;
  /** The sentence that says where email content goes. */
  egress: string;
  /** Reasons the choices cannot be confirmed yet. Empty: the user may confirm. */
  problems: string[];
  /** The immutable snapshot of everything above that the confirmation executes (see `ReviewSnapshot`). */
  snapshot: ReviewSnapshot;
}

/**
 * What the user reviewed, as an IMMUTABLE snapshot taken when the review was built (E2'): the embedding destination shown (`undefined`: no
 * endpoint was shown), the chosen folders, the initial-indexing choice and the future-indexing flag. The confirmation carries it back and
 * executes exactly it: the live wizard state is compared with it, never read for what to start, so an edit made after the review was
 * shown can start nothing the user did not confirm.
 */
export interface ReviewSnapshot {
  readonly destination: string | undefined;
  readonly folders: readonly Readonly<MailFolderRef>[];
  readonly initial: Readonly<{ kind: InitialChoice["kind"]; limit?: number }>;
  readonly future: boolean;
}

const snapshotKey = (s: ReviewSnapshot): string => JSON.stringify([s.destination ?? null, s.folders.map((f) => [f.accountId, f.path]).sort(), s.initial.kind, s.initial.limit ?? null, s.future]);

/** A denial before anything was started: the host permission of the embedding endpoint, or the mail read permissions. */
export type PermissionDenial = Extract<StartOutcome, { status: "permission_denied" }>;

export type ConfirmOutcome =
  | { status: "completed"; start?: StartOutcome; message: string }
  /** The choices are not complete (nothing was started or stored). */
  | { status: "blocked"; problems: string[]; message: string }
  /** The embedding endpoint, or any of the choices, is not what the review showed: nothing was started or stored, and the user must look at the review again (E2, E2'). */
  | { status: "review_changed"; message: string }
  /** The initial indexing did not start, so the wizard is not complete: nothing is stored, the user can fix it and confirm again. */
  | { status: "start_failed"; start: StartOutcome | PermissionDenial; message: string }
  /** The background could not store the completion (or refused: local data is being cleared): the completion is not saved, and the jobs it touched were restored or left as they were (`COMPLETION_ROLLBACK_INCOMPLETE_MESSAGE` says when they were not). */
  | { status: "failed"; message: string };

/** E2' folder semantics, in the review's words: the folder is where a message is when it is embedded, not where it was when it was listed. */
export const LOCATION_NOTE = " A message is indexed only if it is still in one of these folders when it is embedded; one you move out of them in the meantime is skipped.";

/** What confirming does to indexing that already exists (the choice is authoritative): said in the review, done in the commit (composition `completeOnboardingBody`, `IndexingService.cancelFutureJobs`). */
export const STOP_EXISTING_NOTE = " If indexing of existing mail is already running or waiting (from an earlier setup), confirming stops it; what it indexed so far is kept.";
/**
 * An initial choice with mail is authoritative for EVERY indexing job of existing mail (xviii): one that covers other folders, another limit or another embedding
 * destination is stopped by the confirmation, and given back exactly if the commit fails. One that is the same job is kept.
 */
export const STOP_OTHER_NOTE = " If indexing of existing mail with other folders, another number of messages or another embedding endpoint is already running or waiting (from an earlier setup), confirming stops it; what it indexed so far is kept. The same choice as before is kept and continued.";
export const STOP_NEW_NOTE = " If indexing of new mail is already running or waiting, confirming stops it.";

/** What stays when a completion fails, said once: the wizard saves the model and embedding configuration as its earlier steps go, so those are stored whatever happens here. */
const EARLIER_STEPS_KEPT = "Settings you saved in earlier steps (the model and embedding configuration) are still stored.";

/** The completion failed and was rolled back (the background's contract: every other failure means every job it touched was restored or never changed). */
export const COMPLETION_FAILED_MESSAGE = `Setup could not be completed, so the completion was not saved. ${EARLIER_STEPS_KEPT} Indexing jobs that existed before were restored or left as they were. Try again.`;

/** The completion failed and putting the jobs back did not finish: what is left is stopped (cancelled or held, never running) and can be started from the settings. */
export const COMPLETION_ROLLBACK_INCOMPLETE_MESSAGE = `Setup could not be completed, so the completion was not saved. ${EARLIER_STEPS_KEPT} Some indexing jobs that existed before could not be put back as they were; those are stopped, none of them is running. Open the indexing section of the settings to start them again.`;

const clearingMessage = (detail: string | undefined): string => `${clearingSentence(detail === "index" ? "index" : "all")}, so the setup was not completed and its completion was not saved. Try again when it is done.`;

/** The background did not answer: whether the setup was saved is unknown, so the wizard does not say it was not (a refusal the background answered is the message above). */
export const COMPLETION_UNCONFIRMED_MESSAGE = "The extension did not confirm the setup, so it may have been saved. Open the settings to see what is saved, or confirm again.";

export const REVIEW_CHANGED_MESSAGE = "The embedding endpoint, the model or your choices changed after this review was shown, so nothing was started or saved. Review the choices again.";

/** What the wizard says about a step that did not finish after the setup was saved: the setup IS saved, and what is left says how to finish it. */
export function describePostCommitNotices(notices: readonly PostCommitNotice[]): string {
  const parts = notices.map((notice) => {
    switch (notice) {
      case "initial_not_released":
        return "Indexing could not be started right now; it starts by itself the next time the extension wakes, or you can start it from the settings.";
      case "destination_not_rechecked":
        return "The embedding endpoint could not be re-checked; new mail is still sent only to the endpoint you reviewed. Open the settings to check it.";
      case "new_mail_switched_off":
        return "The embedding endpoint changed while you confirmed, so indexing of new mail was switched off. Switch it on again in the settings.";
    }
  });
  return `Setup was saved. ${parts.join(" ")}`;
}

/** The words for what `IndexingService.start` answered (AC-ONB: show started, invalid, not_configured and the denials). */
export function describeStartOutcome(outcome: StartOutcome | PermissionDenial): string {
  switch (outcome.status) {
    case "started":
      return `Indexing started (${outcome.job.status}): ${outcome.job.counts.processed} of ${outcome.job.counts.total} messages so far.`;
    case "invalid":
      return outcome.message;
    case "not_configured":
      return "No embedding endpoint is configured, so nothing can be indexed. Set one up first.";
    case "permission_denied":
      return outcome.what === "mail"
        ? "Reading mail is not allowed, so nothing was started or saved. Allow reading mail in the mail step and confirm again."
        : "Access to the embedding endpoint is not allowed, so nothing was started or saved. Save the embedding endpoint again to allow it.";
    case "denied":
      return outcome.reason === "needs_user_action"
        ? "Indexing starts only from your click. Click the button to start it."
        : outcome.reason === "revoked"
          ? "This page's authority ended before indexing started. Reload the page and try again."
          : outcome.reason === "review_changed"
            ? REVIEW_CHANGED_MESSAGE
            : "Local data was cleared while indexing was starting, so nothing was indexed.";
  }
}

export interface OnboardingDeps {
  mail: MailAccess;
  /**
   * Completes the wizard as ONE operation (E2'): the reviewed destination, the initial indexing to start and the future-indexing choice go
   * together. The wizard has no storage handle and starts no job of its own: a page composition sends this to the background (E3'),
   * which re-checks the destination first and only then starts the job and stores the completion and the opt-in. `actions` are the
   * interactive actions of the confirming click, for a composition that runs it in-process.
   */
  complete: (completion: OnboardingCompletion, actions: GuardedActions) => Promise<OnboardingCompletionOutcome>;
  /** The embedding endpoint now saved (read at the review step). */
  embedding: () => Promise<ModelConfig | undefined>;
  /**
   * The destination of the embedding configuration it is GIVEN (`consentKey`, endpoint origin, local or not); `undefined` when its
   * endpoint is refused. The review reads the configuration once and derives everything it shows, the host and this key, from that
   * one snapshot: a settings change between two reads can never show one endpoint with another endpoint's consent key.
   */
  destination: (config: ModelConfig) => Promise<EmbeddingDestination | undefined>;
  /** Requests the mail read permissions. Called first in a click handler, before any `await`. */
  requestReadAccess: () => Promise<{ granted: boolean; message: string }>;
  /** Whether the mail read permissions are granted now. Listing folders is not attempted without them (the Thunderbird API is absent then). */
  mailAllowed: () => Promise<boolean>;
  /** Whether the host permission of the embedding endpoint is granted (a start is refused with `permission_denied` otherwise). */
  embeddingAllowed: () => Promise<boolean>;
  clock: Clock;
  logger?: Logger;
}

const isPermissionMissing = (error: unknown): boolean => error instanceof Error && error.name === "MailApiUnavailableError";
const sameFolder = (a: MailFolderRef, b: MailFolderRef): boolean => a.accountId === b.accountId && a.path === b.path;

/**
 * The state and the actions of the onboarding wizard, with no DOM (the view renders it and calls it). Nothing in here starts a
 * job, reads mail text or sends anything except `confirm`, which is the review step's confirmation: until it succeeds the
 * wizard is not complete and a new-mail event does nothing (AC-ONB-6).
 *
 * - Mail (AC-ONB-7): `loadMail` lists the real folders by account through `MailAccess` (no message is read) and `allowMail`
 *   asks for the permissions first thing in the click; only the folders the user ticks are ever enumerated, by exact
 *   account-and-path pairs.
 * - Choices (AC-ONB-3, AC-ONB-4): the initial indexing is `none`, `recent N` (1 to 100000) or `all`; future indexing is its own
 *   switch and, with `none`, triggers no scan.
 * - Review (AC-ONB-5): `review()` says which folders, what was chosen and whether email content goes to a non-local host.
 */
export class OnboardingFlow {
  readonly #d: OnboardingDeps;
  #step: WizardStep = "welcome";
  #folders: MailFolderRef[] = [];
  #initial: InitialChoice = { kind: "none" };
  #future = false;
  #accounts: AccountChoice[] = [];
  /** A confirmation is in flight: the choices, the step and the folders are frozen until it answers (E2'), so nothing can change under it. */
  #confirming = false;

  constructor(deps: OnboardingDeps) {
    this.#d = deps;
  }

  get step(): WizardStep {
    return this.#step;
  }
  get initial(): InitialChoice {
    return this.#initial;
  }
  get future(): boolean {
    return this.#future;
  }
  get folders(): readonly MailFolderRef[] {
    return this.#folders;
  }
  /** True while a confirmation is in flight: Back, the step moves and every edit are refused until it answers. */
  get confirming(): boolean {
    return this.#confirming;
  }

  goto(step: WizardStep): void {
    if (this.#confirming) return;
    this.#step = step;
  }

  next(): WizardStep {
    if (this.#confirming) return this.#step;
    const problem = this.stepProblem(this.#step);
    if (problem === undefined) this.#step = WIZARD_STEPS[Math.min(WIZARD_STEPS.length - 1, WIZARD_STEPS.indexOf(this.#step) + 1)]!;
    return this.#step;
  }

  back(): WizardStep {
    if (this.#confirming) return this.#step;
    this.#step = WIZARD_STEPS[Math.max(0, WIZARD_STEPS.indexOf(this.#step) - 1)]!;
    return this.#step;
  }

  /** Why the user cannot leave `step` yet, or `undefined`. Only the indexing step blocks: an invalid N must be fixed (AC-ONB-3). The endpoint steps may always be skipped. */
  stepProblem(step: WizardStep): string | undefined {
    if (step === "indexing" && this.#initial.kind === "recent") {
      const parsed = parseRecentCount(this.#initial.n);
      if (!parsed.ok) return parsed.message;
    }
    return undefined;
  }

  // ---- mail (AC-ONB-7) --------------------------------------------------------------------------------------------

  /** Lists accounts and folders. Reads folder names only, never a message. */
  async loadMail(): Promise<MailLoad> {
    try {
      if (!(await this.#d.mailAllowed().catch(() => false))) return { status: "permission_needed", message: "Reading your mail folders needs permission. Click \"Allow reading mail\"." };
      this.#accounts = groupAccounts(await this.#d.mail.listFolders());
      return { status: "ok", accounts: this.#accounts };
    } catch (error) {
      if (isPermissionMissing(error)) return { status: "permission_needed", message: "Reading your mail folders needs permission. Click \"Allow reading mail\"." };
      this.#d.logger?.warn("the folder list could not be read", { errorName: error instanceof Error ? error.name : "error" });
      return { status: "failed", message: "The folders could not be listed." };
    }
  }

  /** The click on "Allow reading mail": the request is the first call, before any `await`; then the folders are listed. */
  allowMail(): Promise<MailLoad> {
    const asked = this.#d.requestReadAccess();
    return asked.then(async (result) => (result.granted ? this.loadMail() : ({ status: "permission_needed", message: result.message } as const)));
  }

  /** Replaces the chosen folders. Pairs that name no listed folder are dropped, so a stale or forged choice never reaches the scope. */
  selectFolders(chosen: readonly MailFolderRef[]): void {
    if (this.#confirming) return;
    const known = this.#accounts.flatMap((a) => a.folders.map((f) => ({ accountId: f.accountId, path: f.path })));
    const out: MailFolderRef[] = [];
    for (const c of chosen) if (known.some((k) => sameFolder(k, c)) && !out.some((o) => sameFolder(o, c))) out.push({ accountId: c.accountId, path: c.path });
    this.#folders = out;
  }

  // ---- choices (AC-ONB-3, AC-ONB-4) -------------------------------------------------------------------------------

  setInitial(choice: InitialChoice): void {
    if (this.#confirming) return;
    this.#initial = choice.kind === "recent" ? { kind: "recent", n: choice.n } : { kind: choice.kind };
  }

  /** Future indexing is a separate choice: it never implies a scan of what is already there. */
  setFuture(enabled: boolean): void {
    if (this.#confirming) return;
    this.#future = enabled;
  }

  // ---- review (AC-ONB-5) ------------------------------------------------------------------------------------------

  async review(): Promise<ReviewModel> {
    // ONE snapshot of the embedding configuration: the displayed host, the egress sentence and the consent key all come from it.
    const config = await this.#d.embedding();
    const destination = config === undefined ? undefined : await this.#d.destination(config).catch(() => undefined);
    const url = config === undefined ? undefined : modelEndpointUrl(config);
    const host = url === undefined ? undefined : new URL(url).hostname;
    const origin = url === undefined ? undefined : new URL(url).origin;
    const local = url !== undefined && isLoopbackUrl(url);
    const parsed = this.#initial.kind === "recent" ? parseRecentCount(this.#initial.n) : undefined;
    const indexing = this.#initial.kind !== "none" || this.#future;
    const problems: string[] = [];
    if (parsed && !parsed.ok) problems.push(parsed.message);
    if (indexing && this.#folders.length === 0) problems.push("Choose at least one folder to index, or choose \"Do not index\" and switch future indexing off.");
    if (indexing && config === undefined) problems.push("Indexing needs an embedding endpoint. Go back and set one up, or choose \"Do not index\" and switch future indexing off.");
    const names = new Map(this.#accounts.map((a) => [a.accountId, a.name]));
    const scope = this.#folders.map((f) => ({ accountId: f.accountId, accountName: names.get(f.accountId) ?? f.accountId, path: f.path }));
    const n = parsed?.ok ? parsed.n : undefined;
    // The snapshot is taken here, from the same reads the review shows, and frozen: it is what a confirmation of THIS review executes.
    const snapshot: ReviewSnapshot = Object.freeze({
      destination: destination?.key,
      folders: Object.freeze(this.#folders.map((f) => Object.freeze({ accountId: f.accountId, path: f.path }))),
      initial: Object.freeze({ kind: this.#initial.kind, ...(n === undefined || this.#initial.kind !== "recent" ? {} : { limit: n }) }),
      future: this.#future,
    });
    const emailLeavesComputer = indexing && config !== undefined && !local;
    const destinationLines = config === undefined ? [] : destination === undefined ? ["The embedding endpoint is not allowed, so nothing can be sent to it."] : describeDestination(destination.key, url);
    const egress = !indexing
      ? "No email content is sent anywhere: nothing will be indexed."
      : config === undefined
        ? "There is no embedding endpoint yet, so nothing can be sent."
        : local
          ? `Email subject and text are embedded by ${origin}, which is on this computer.`
          : `Email subject and text will be sent to ${origin}, which is not on this computer, to be embedded.`;
    return {
      scope,
      initial: {
        kind: this.#initial.kind,
        ...(n === undefined ? {} : { n }),
        text: this.#initial.kind === "none" ? `Do not index existing mail.${STOP_EXISTING_NOTE}` : this.#initial.kind === "all" ? `Index all messages in the chosen folders.${LOCATION_NOTE}${STOP_OTHER_NOTE}` : `Index the ${n ?? "?"} newest messages in the chosen folders.${LOCATION_NOTE}${STOP_OTHER_NOTE}`,
      },
      future: { enabled: this.#future, text: this.#future ? `Embed each new message that arrives in the chosen folders.${LOCATION_NOTE}` : `Do not index new mail.${STOP_NEW_NOTE}` },
      embedding: { configured: config !== undefined, ...(config === undefined ? {} : { provider: config.provider }), ...(host === undefined ? {} : { host }), ...(origin === undefined ? {} : { origin }), destinationLines, local, ...(destination === undefined ? {} : { destination: destination.key }) },
      emailLeavesComputer,
      egress,
      problems,
      snapshot,
    };
  }

  /** The choices as they stand now, in the shape of a snapshot (the destination is the reviewed one's: it is compared separately, against the configuration). */
  #live(destination: string | undefined): ReviewSnapshot {
    const parsed = this.#initial.kind === "recent" ? parseRecentCount(this.#initial.n) : undefined;
    return { destination, folders: this.#folders, initial: { kind: this.#initial.kind, ...(parsed?.ok ? { limit: parsed.n } : {}) }, future: this.#future };
  }

  /**
   * The confirmation of the review step: the only place a job can start. It is bound to what the user was shown (E2, E2'): `snapshot` is
   * the immutable snapshot of the review they saw (the destination, the folders, the initial choice, the future flag), and it is the ONLY
   * source of what is started and stored. Nothing is read from the live choices except to COMPARE them with it: when the choices were
   * edited after the review was shown (a stale review on screen), or the embedding configuration is anything else by now (the endpoint,
   * the provider or the model was saved again in between), NOTHING starts or is stored: `review_changed`, and the wizard shows the new
   * review. From the moment the comparison passes until the background answers, the wizard is frozen (`confirming`): Back, the step
   * moves and every edit are refused, so a click elsewhere can change nothing under a pending confirmation. A second confirmation while
   * one is pending is `blocked`.
   *
   * When anything will be indexed (an initial choice, or future indexing, which alone triggers no scan), the permissions the
   * indexing needs are checked FIRST and a missing one stores nothing: the host permission of the embedding endpoint and the mail
   * read permissions. Then the whole snapshot goes to the background as ONE operation (`complete`): it re-checks the reviewed
   * destination under its setup lock, starts the initial indexing (with the interactive authority of this click), and only when that
   * started, or there is none, records the wizard as complete and the opt-in with the reviewed destination, in one storage write. Any
   * refusal (`review_changed`, a denied start, a lost permission, local data being cleared) starts and stores nothing; a failed store
   * undoes exactly what this confirmation started. The outcome and its message are the background's, never inferred here.
   */
  async confirm(actions: GuardedActions, snapshot: ReviewSnapshot): Promise<ConfirmOutcome> {
    if (this.#confirming) return { status: "blocked", problems: ["A confirmation is already running."], message: "A confirmation is already running." };
    // Frozen from here: nothing below may be influenced by an edit made while a check or the background is pending.
    this.#confirming = true;
    try {
      // The destination is compared with the configuration now; the choices with the live state (a stale review is refused, not executed).
      const review = await this.review();
      const indexing = snapshot.initial.kind !== "none" || snapshot.future;
      const choicesSame = snapshotKey({ ...snapshot, destination: undefined }) === snapshotKey(this.#live(undefined));
      if (!choicesSame || (indexing && review.embedding.destination !== snapshot.destination)) return { status: "review_changed", message: REVIEW_CHANGED_MESSAGE };
      if (snapshot.initial.kind === "recent" && snapshot.initial.limit === undefined) return { status: "blocked", problems: ["Enter how many messages to index."], message: "Enter how many messages to index." };
      if (indexing && snapshot.folders.length === 0) return { status: "blocked", problems: review.problems, message: review.problems.join(" ") };
      if (indexing) {
        const denial = async (): Promise<PermissionDenial | undefined> => {
          if (!(await this.#d.embeddingAllowed().catch(() => false))) return { status: "permission_denied", what: "embedding" };
          if (!(await this.#d.mailAllowed().catch(() => false))) return { status: "permission_denied", what: "mail" };
          return undefined;
        };
        const denied = await denial();
        if (denied) return { status: "start_failed", start: denied, message: describeStartOutcome(denied) };
      }
      // ONE operation (E2'): the background takes its setup lock, re-checks the destination against the review, then starts the initial
      // indexing and stores the completion and the opt-in together. Whatever it answers is what happened; the messages below say so.
      const folders = snapshot.folders.map((f) => ({ accountId: f.accountId, path: f.path }));
      let outcome: OnboardingCompletionOutcome;
      try {
        outcome = await this.#d.complete(
          {
            ...(snapshot.destination === undefined ? {} : { destination: snapshot.destination }),
            ...(snapshot.initial.kind === "none" ? {} : { initial: { folders, ...(snapshot.initial.limit === undefined ? {} : { limit: snapshot.initial.limit }) } }),
            ...(snapshot.future ? { future: { folders } } : {}),
          },
          actions,
        );
      } catch (error) {
        const reason = error instanceof BackgroundLinkError ? error.reason : undefined;
        this.#d.logger?.warn("the setup could not be completed", { errorName: error instanceof Error ? error.name : "error", ...(reason === undefined ? {} : { reason }) });
        const unconfirmed = error instanceof BackgroundLinkError && reason === undefined;
        // The rollback that did not finish is the one thing that makes "restored or left as they were" false: it is said before anything else, in process (the
        // composition's own error) and over the link (the background's `failed` reply that names it).
        if (error instanceof CompletionRolledBackError || (error instanceof BackgroundLinkError && reason === "failed" && error.detail === ROLLBACK_INCOMPLETE)) return { status: "failed", message: COMPLETION_ROLLBACK_INCOMPLETE_MESSAGE };
        if (error instanceof ClearInProgressError) return { status: "failed", message: clearingMessage(error.reason) };
        return { status: "failed", message: reason === "clearing" ? clearingMessage((error as BackgroundLinkError).detail) : unconfirmed ? COMPLETION_UNCONFIRMED_MESSAGE : COMPLETION_FAILED_MESSAGE };
      }
      if (outcome.status === "review_changed") return { status: "review_changed", message: REVIEW_CHANGED_MESSAGE };
      if (outcome.status === "start_failed") return { status: "start_failed", start: outcome.start, message: describeStartOutcome(outcome.start) };
      const notices = outcome.notices ?? [];
      const base = { status: "completed" as const, ...(outcome.start ? { start: outcome.start } : {}) };
      // The setup is saved: what did not finish after the commit is said as such, never as "nothing was saved".
      if (notices.length > 0) return { ...base, message: `${describePostCommitNotices(notices)}${outcome.stopped ? ` Stopped ${outcome.stopped} running or waiting indexing job${outcome.stopped === 1 ? "" : "s"}.` : ""}` };
      return { ...base, message: outcome.start ? `${describeStartOutcome(outcome.start)}${outcome.stopped ? ` Stopped ${outcome.stopped} other indexing job${outcome.stopped === 1 ? "" : "s"} (other folders, number of messages or endpoint); the progress already made is kept.` : ""}` : `Setup is complete. Nothing was indexed.${outcome.stopped ? ` Stopped ${outcome.stopped} running or waiting indexing job${outcome.stopped === 1 ? "" : "s"}; the progress already made is kept.` : ""}` };
    } finally {
      this.#confirming = false;
    }
  }
}

export interface OnboardingLauncherDeps {
  store: OnboardingStore;
  opener: PageOpener;
  logger?: Logger;
}

/**
 * `runtime.onInstalled` (AC-ONB-1): a first install opens the onboarding tab exactly once. An update, a browser update and any
 * other reason open nothing, and so does a second install event after the first (the claim is persisted before the tab
 * opens, and given back only if opening failed). The handler reads nothing but this extension's own storage.
 */
export class OnboardingLauncher {
  readonly #d: OnboardingLauncherDeps;

  constructor(deps: OnboardingLauncherDeps) {
    this.#d = deps;
  }

  async handleInstalled(details: { reason?: string }): Promise<"opened" | "ignored" | "failed"> {
    if (details?.reason !== "install") return "ignored";
    if (!(await this.#d.store.claimOpen())) return "ignored";
    try {
      await this.#d.opener.openTab(ONBOARDING_PAGE);
      return "opened";
    } catch (error) {
      this.#d.logger?.warn("the onboarding tab could not be opened", { errorName: error instanceof Error ? error.name : "error" });
      await this.#d.store.releaseOpen().catch(() => undefined);
      return "failed";
    }
  }
}
