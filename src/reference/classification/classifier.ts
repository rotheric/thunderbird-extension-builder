// Classification of new mail as a durable job (AC-WF-2, Order-Sensitive Composition 4): a delivery is persisted as a job of kind
// `classification` before any model work; the runner works it off in batches under the workflow's own authority, resumes it after a suspension
// and shares its slots and the model capacity with every other kind. Each message is classified at most once per (content hash, prompt
// version, model signature) (AC-CLS-3): a repeated event, a resumed batch or a second job over the same message makes no model call.
// Every send and the tag go through `BackgroundAccess.runModels` (S21): the approval, its revision, the folders, the message's current location,
// the mail and host permissions and the model are checked again before each send, and the actions it lends may add only the approved tag to
// the approved message (AC-CLS-4: the workflow's allow-list is `mail_tag` alone). Every message it tags is first written to the classifier's own
// tag ledger, which "Clear all local data" works off to remove the tag again (`clearClassifierTags`, AC-SEC-5).
import { sha256Hex, type BackgroundAccess, type GuardedActions, type JobBatchContext, type JobBatchResult, type JobContribution, type ProjectionService } from "../../application";
import { TagAuthorizationError, emptyCounts, untilAborted, type Clock, type JsonValue, type Logger, type MailAccess, type MailRef, type RecordStore } from "../../domain";
import { CLASSIFIER_PROMPT_VERSION, CLASSIFIER_ROLE, classifierInstructions, classifierSchema, renderClassifierInput } from "./prompts";
import { CLASSIFIER_WORKFLOW_ID, activeGrant, inScope, readGrant } from "./settings";

/** The result cache (seam `result-cache`): verdicts by key, never mail text. */
export const CACHE_COLLECTION = "classification-cache";
/** Messages per batch (one checkpoint each). Their model calls run together, bounded by the shared model capacity. */
const CLASSIFY_BATCH = 8;

/** A job is bound to the grant it was made under (AC-CONS-13): the host-minted identity, which never repeats, also across Clear all. */
interface JobParams {
  approvalId: string;
  refs: MailRef[];
}

/** `classified`: the model answered (and the tag was applied when the answer says so); `cached`: an earlier answer was reused, no model call. */
type Classified = "classified" | "cached" | "skipped";

/** Attempts of one tag write, and the pause before the next one (times the attempt number). */
const TAG_ATTEMPTS = 3;
const TAG_RETRY_MS = 100;
/** Refusals that another attempt would only repeat: the message is gone or ambiguous, the policy refuses, or the authorization was revoked. */
const PERMANENT_REFUSALS: ReadonlySet<string> = new Set(["missing", "ambiguous", "policy", "revoked"]);

const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => (signal.removeEventListener("abort", stop), resolve()), ms);
    const stop = () => (clearTimeout(timer), reject(signal.reason));
    signal.addEventListener("abort", stop, { once: true });
  });

/** The cache key (AC-CLS-3): the content hash, the prompt version and the model the answer came from, hashed together. */
export async function cacheKey(contentHash: string, signature: { provider: string; endpoint: string | null; model: string }): Promise<string> {
  return sha256Hex(JSON.stringify([contentHash, CLASSIFIER_PROMPT_VERSION, signature.provider, signature.endpoint, signature.model]));
}

/** How long a cached verdict is kept and trusted (by the time it was stored). */
export const CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The verdict a cache entry holds, or undefined for a malformed one or one stored more than `CACHE_MAX_AGE_MS` before `now`: an expired verdict is
 * neither reused nor shown, whether or not the daily pruning has dropped it yet. The one reader of the cache, for the job and the popup alike.
 */
export function readVerdict(value: JsonValue | undefined, now: number): boolean | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value) || typeof value.requiresAttention !== "boolean") return undefined;
  return typeof value.at === "number" && now - value.at <= CACHE_MAX_AGE_MS ? value.requiresAttention : undefined;
}

/** The tag ledger (owned data): one entry per message the classifier may have tagged, written before the tag. Refs and the tag key only, never mail text. */
export const TAGGED_COLLECTION = "classification-tagged";
/** Messages per `removeTag` call when the ledger is cleared. */
const CLEAR_CHUNK = 50;

const refKey = (r: MailRef): string => JSON.stringify([r.accountId, r.folderPath, r.messageId ?? null, r.fingerprint]);

/** `refs` without repeats (by account, folder, message id and fingerprint), first occurrence kept: a delivery that names a message twice is one message. */
export function distinctRefs(refs: readonly MailRef[]): MailRef[] {
  const seen = new Set<string>();
  return refs.filter((r) => {
    const key = refKey(r);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The job of one delivery: the same refs under the same approval are the same job (a redelivered event is no second job). */
export async function jobIdOf(approvalId: string, refs: readonly MailRef[]): Promise<string> {
  return `${CLASSIFIER_WORKFLOW_ID}:${await sha256Hex(JSON.stringify([approvalId, [...new Set(refs.map(refKey))].sort()]))}`;
}

function parseParams(params: JsonValue): JobParams | undefined {
  if (typeof params !== "object" || params === null || Array.isArray(params)) return undefined;
  const { approvalId, refs } = params as Record<string, unknown>;
  if (typeof approvalId !== "string" || approvalId === "" || !Array.isArray(refs)) return undefined;
  return { approvalId, refs: refs as unknown as MailRef[] };
}

/**
 * What one classifier instance has in flight (owned by the instance, never persisted): the verdicts being asked for, by cache key, so concurrent misses
 * for the same content share one model call (AC-CLS-3). Its tag writes in flight are the host's to track (AC-CONS-15): the restricted actions
 * `runModels` lends register them, and Clear all waits for them before it calls `clearClassifierTags`.
 */
interface ClassifierInflight {
  verdicts: Map<string, Promise<boolean | undefined>>;
}

export const classifierInflight = (): ClassifierInflight => ({ verdicts: new Map() });

/** Logged (debug, no mail data) when a message starts to wait for another message's model call for the same content. */
export const SHARED_WAIT_LOG = "a message waits for the verdict of a model call for the same content";

interface Deps {
  inflight: ClassifierInflight;
  mail: MailAccess;
  clock: Clock;
  records: RecordStore;
  projection: Pick<ProjectionService, "isEnabled">;
  background: BackgroundAccess;
  logger: Logger;
}

/**
 * Classifies one message of an approved delivery. Never throws for a per-message reason (it cannot be read, a store fails, the workflow
 * authorization refuses it): that message is `skipped`, logged, and the others of the batch go on. Only a cancellation propagates.
 */
async function classifyOne(deps: Deps, approvalId: string, ref: MailRef, signal: AbortSignal): Promise<Classified> {
  try {
    return await classifyOrThrow(deps, approvalId, ref, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    // Refused by the workflow authorization (approval, location, permission or model changed) or failed: nothing more is sent for this message.
    deps.logger.info("a message was not classified", { errorName: error instanceof Error ? error.name : "error" });
    return "skipped";
  }
}

async function classifyOrThrow(deps: Deps, approvalId: string, ref: MailRef, signal: AbortSignal): Promise<Classified> {
  const { mail, records, background, clock } = deps;
  const approved = activeGrant(await readGrant(background));
  // Bound to the grant the delivery was accepted under: switched off, re-scoped or granted again since then (also after Clear all) means nothing is sent.
  if (approved === undefined || approved.approvalId !== approvalId || !inScope(approved, ref)) return "skipped";
  signal.throwIfAborted();
  const message = await mail.read(ref, { countCopies: false, signal });
  if (message === null) return "skipped";
  const input = renderClassifierInput(message);
  const key = await cacheKey(await sha256Hex(input), approved.destination);
  const cached = readVerdict(await records.get(CACHE_COLLECTION, key), clock.now());
  // Known and not worth attention: nothing to send and nothing to tag.
  if (cached === false) return "cached";
  return background.runModels({ workflowId: CLASSIFIER_WORKFLOW_ID, approvalId, refs: [ref], signal }, async ({ actions, promptExecutor }) => {
    let attention: boolean | undefined = cached;
    let asked = false;
    // One model call per cache key at a time: a concurrent miss for the same content (in this batch or another job) waits for that answer. The
    // authorization and the tag stay this message's own (this run's actions). The shared call resolves `undefined` for an answer that did not
    // validate (AC-CLS-1: no verdict, nothing cached) and rejects when no answer came (failed, refused or cancelled for the message that asked).
    const ask = (): Promise<boolean | undefined> => {
      const shared = (async () => {
        // An answer stored since this message's cache read (the first miss finished during the await gap) is the verdict: no second call.
        const known = readVerdict(await records.get(CACHE_COLLECTION, key), clock.now());
        if (known !== undefined) return known;
        asked = true;
        const result = await promptExecutor.runOne({ instructions: classifierInstructions(), schema: classifierSchema, input, role: CLASSIFIER_ROLE, options: { signal, maxRetries: 1 } });
        if (result.status === "invalid_output") return undefined;
        if (result.status !== "ok") throw new Error(`no verdict: ${result.status}`);
        signal.throwIfAborted();
        await records.put(CACHE_COLLECTION, key, { requiresAttention: result.value.requiresAttention, at: clock.now() });
        return result.value.requiresAttention;
      })().finally(() => deps.inflight.verdicts.delete(key));
      deps.inflight.verdicts.set(key, shared);
      shared.catch(() => undefined); // whoever waits sees the failure; an abandoned wait must not leave it unhandled
      return shared;
    };
    while (attention === undefined) {
      const waiting = deps.inflight.verdicts.get(key);
      if (waiting !== undefined) deps.logger.debug(SHARED_WAIT_LOG);
      try {
        attention = await untilAborted(waiting ?? ask(), signal);
        if (attention === undefined) return "skipped";
      } catch (error) {
        // Another message's call that brought no verdict (it moved, was refused or cancelled) must not skip this one: it asks again, under its own
        // authorization. Its own call that failed, or its own cancel, ends it.
        if (waiting === undefined || signal.aborted) throw error;
      }
    }
    if (attention) {
      const entry = await ledgerKey(ref);
      // The ledger keeps a ref with its copies counted, so Clear all can still find the message after the user moved it (an uncounted ref
      // resolves a moved message `ambiguous`; without a count, as before, it is still found where it was tagged). The tag itself is written to the
      // delivery's `ref`, under the approval's folder restriction.
      const [counted] = await mail.search({ refs: [ref] }, undefined, undefined, { signal }).catch(() => []);
      signal.throwIfAborted();
      // Write-ahead: the ledger names the message before it can carry the tag, so "Clear all local data" finds every tag it may have to remove.
      await records.put(TAGGED_COLLECTION, entry, JSON.parse(JSON.stringify({ ref: counted?.ref ?? ref, tagKey: approved.tagKey })) as JsonValue);
      // A transient failure is tried again here, with the verdict already cached (no model call). Known limitation: a tag that fails on every
      // attempt is lost (the message is skipped and the job goes on to `done`); nothing retries it later.
      for (let attempt = 1; ; attempt++) {
        const tagged = await actions.mail.addTag([ref], approved.tagKey, { signal }).catch((error: unknown) => {
          if (signal.aborted) throw error;
          // The authorization no longer applies (the message changed or the approval went): as final as a `policy` refusal.
          if (error instanceof TagAuthorizationError) return { status: "denied" as const, reason: "policy" as const };
          return { status: "failed" as const, reason: error instanceof Error ? error.name : "error" };
        });
        if (tagged.status === "ok") break;
        const permanent = tagged.status === "denied" && PERMANENT_REFUSALS.has(tagged.reason);
        if (permanent || attempt >= TAG_ATTEMPTS) {
          deps.logger.info("a classification tag was not applied", { reason: tagged.reason, attempts: attempt });
          return "skipped";
        }
        await pause(TAG_RETRY_MS * attempt, signal);
      }
    }
    return asked ? "classified" : "cached";
  });
}

const ledgerKey = (ref: MailRef): Promise<string> => sha256Hex(refKey(ref));

const parseLedgerEntry = (value: JsonValue | undefined): { ref: MailRef; tagKey: string } | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { ref, tagKey } = value as Record<string, unknown>;
  if (typeof tagKey !== "string" || typeof ref !== "object" || ref === null || Array.isArray(ref)) return undefined;
  return { ref: ref as unknown as MailRef, tagKey };
};

/**
 * "Clear all local data" (AC-SEC-5), under the click's actions: removes the classifier's tag from every message in its tag ledger and drops the
 * entries it is done with (removed, or the message is gone). An entry whose removal failed stays, and is counted in `remaining`. A cancel stops
 * between calls. A tag write still on its way is the host's concern: Clear all waits for it before calling this, and stops (or, forced, counts it as
 * left) when it did not settle.
 */
export async function clearClassifierTags(deps: Pick<Deps, "records" | "projection" | "logger">, actions: GuardedActions, options: { signal?: AbortSignal } = {}): Promise<{ removed: number; remaining: number }> {
  const { records } = deps;
  const entries: Array<{ key: string; ref: MailRef; tagKey: string }> = [];
  for (const key of await records.listKeys(TAGGED_COLLECTION)) {
    const entry = parseLedgerEntry(await records.get(TAGGED_COLLECTION, key));
    if (entry === undefined) await records.delete(TAGGED_COLLECTION, key);
    else entries.push({ key, ...entry });
  }
  if (entries.length === 0) return { removed: 0, remaining: 0 };
  // Like the projection cleanup: without the tag permissions nothing can be removed, so nothing is tried and every entry is kept.
  if (!(await deps.projection.isEnabled().catch(() => false))) {
    deps.logger.warn("the classifier's tags were not removed: the tag permissions are not granted", { ledgerSize: entries.length });
    return { removed: 0, remaining: entries.length };
  }
  const call = options.signal ? { signal: options.signal } : undefined;
  let removed = 0;
  let remaining = 0;
  const done = async (entry: { key: string }) => records.delete(TAGGED_COLLECTION, entry.key);
  const one = async (entry: (typeof entries)[number]) => {
    const r = await actions.mail.removeTag([entry.ref], entry.tagKey, call).catch(() => undefined);
    if (r?.status === "ok") removed++;
    if (r?.status === "ok" || (r?.status === "denied" && r.reason === "missing")) await done(entry);
    else remaining++;
  };
  for (const [tagKey, list] of groupByTag(entries)) {
    for (let i = 0; i < list.length; i += CLEAR_CHUNK) {
      const chunk = list.slice(i, i + CLEAR_CHUNK);
      if (options.signal?.aborted) {
        remaining += chunk.length;
        continue;
      }
      const r = await actions.mail.removeTag(chunk.map((e) => e.ref), tagKey, call).catch(() => undefined);
      if (r?.status === "ok") {
        removed += chunk.length;
        for (const e of chunk) await done(e);
      } else {
        // All-or-nothing on identity (a message is gone or ambiguous) or failed part-way: one message at a time.
        for (const e of chunk) await one(e);
      }
    }
  }
  return { removed, remaining };
}

/** The ledger entries by tag key, each list in ledger order. Linear: every entry is appended to its tag's one list. */
export function groupByTag<E extends { tagKey: string }>(entries: readonly E[]): Map<string, E[]> {
  const byTag = new Map<string, E[]>();
  for (const e of entries) {
    const list = byTag.get(e.tagKey);
    if (list === undefined) byTag.set(e.tagKey, [e]);
    else list.push(e);
  }
  return byTag;
}

/** The job kind (S18a): one batch classifies up to `CLASSIFY_BATCH` messages and checkpoints the next index. */
export function classificationJob(deps: Deps): JobContribution {
  return {
    workflowId: CLASSIFIER_WORKFLOW_ID,
    handler: {
      // The same canonical form as `jobIdOf` (distinct stable ref keys, sorted): a redelivery in another order, or with refreshed numeric ids, is the
      // same job and resumes it.
      identity: (params) => {
        const parsed = parseParams(params);
        return parsed === undefined ? params : { approvalId: parsed.approvalId, refs: [...new Set(parsed.refs.map(refKey))].sort() };
      },
      describe: (params) => ({ source: "new_mail", messageCount: parseParams(params)?.refs.length ?? 0 }),
      async runBatch(context: JobBatchContext): Promise<JobBatchResult> {
        const params = parseParams(context.job.params);
        const start = typeof context.job.checkpoint === "number" ? context.job.checkpoint : 0;
        const counts = { ...emptyCounts(), ...context.job.counts };
        if (params === undefined) return { checkpoint: start, counts, done: true };
        counts.total = params.refs.length;
        // Not under the grant it was made for any more (switched off, granted again, or a permission or the model it needs went: the host says
        // which, AC-PERM-2): nothing is sent, and the rest of the job is skipped.
        if (activeGrant(await readGrant(deps.background))?.approvalId !== params.approvalId) {
          return { checkpoint: params.refs.length, counts: { ...counts, processed: params.refs.length, skipped: counts.skipped + params.refs.length - start }, done: true };
        }
        const batch = params.refs.slice(start, start + CLASSIFY_BATCH);
        // Every member settles before the batch ends, also when one is cancelled: a sibling's tag write that is already at the mail API lands before a
        // cancel, a pause or Clear all goes on.
        const settled = await Promise.allSettled(batch.map((ref) => classifyOne(deps, params.approvalId, ref, context.signal)));
        context.signal.throwIfAborted();
        const failed = settled.find((o): o is PromiseRejectedResult => o.status === "rejected");
        if (failed !== undefined) throw failed.reason;
        const outcomes = settled.map((o) => (o as PromiseFulfilledResult<Classified>).value);
        for (const o of outcomes) {
          counts.processed++;
          // `embedded` counts the messages a model was asked about (the runner's counts are shared by every kind).
          if (o === "cached") counts.reused++;
          else if (o === "skipped") counts.skipped++;
          else counts.embedded++;
        }
        const next = start + batch.length;
        return { checkpoint: next, counts, done: next >= params.refs.length };
      },
    },
  };
}
