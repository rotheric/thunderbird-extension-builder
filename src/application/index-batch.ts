import { MailUnresolvedError, ModelError, sameSpace, vectorVersion, type EmbeddingProvider, type EmbeddingSpace, type JsonValue, type MailRef, type VectorRecord } from "../domain";
import { sha256Hex } from "./content-hash";
import { JobFailureError } from "./job-runner";
import { refInFuture } from "./onboarding-store";
import { type FutureConsent, embeddingInput, messageKey, vectorId, type BatchOutcome, type IndexingServiceOptions, type Gate, scopeContainsLocation } from "./index-contracts";
import { IndexRuntime } from "./index-runtime";

/** After a 429 on an embedding request, the batch is sent again at most this many times when the endpoint's configuration says nothing (see `EmbeddingProvider.rateLimitRetries`). */
const DEFAULT_RATE_LIMIT_RETRIES = 2;
const BASE_RATE_LIMIT_DELAY_MS = 500;
/** The longest wait honoured between a rate-limited send and its retry (the server's `Retry-After`, or the backoff, capped). */
const MAX_RATE_LIMIT_DELAY_MS = 30_000;
const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** Whether two refs (as stored, or as read) are the same value field by field: the evidence a ref carries is part of what the scan judges by. */
const sameRef = (stored: JsonValue | undefined, ref: MailRef): boolean => {
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return false;
  const s = stored as Record<string, JsonValue | undefined>;
  return s.accountId === ref.accountId && s.folderPath === ref.folderPath && (s.messageId ?? null) === (ref.messageId ?? null) && s.fingerprint === ref.fingerprint && s.lastNumericId === ref.lastNumericId && (s.copies ?? null) === (ref.copies ?? null);
};

export class IndexBatch {
  readonly #runtime: IndexRuntime;
  readonly #o: IndexingServiceOptions;
  constructor(options: IndexingServiceOptions, runtime: IndexRuntime) {
    this.#o = options;
    this.#runtime = runtime;
  }

  async execute(refs: MailRef[], context: { gate: Gate; provider: EmbeddingProvider; skipped?: string[] }): Promise<BatchOutcome> {
    const { gate, provider } = context;
    const { actions, signal } = gate;
    const { vectors, mail, clock, logger } = this.#o;
    const outcome: BatchOutcome = { embedded: 0, reused: 0, skipped: 0, truncated: 0 };
    interface Pending {
      original: MailRef;
      id: string;
      ref: MailRef;
      date: string;
      hash: string;
      input: string;
      truncated: boolean;
      /** Keys that held this message's vector before the write and are not `id` (it was found under the ref it was GIVEN, or moved again before the send): dropped by the same atomic step that writes `id`. */
      staleIds: string[];
    }
    const pending: Pending[] = [];
    // (xxi) Every write of this batch is conditional (`VectorStore.replaceIf`): it expects each id it touches to hold what the batch OBSERVED there (`null`:
    // nothing), so a record a newer writer (another job, the scan, new mail) put there after the observation is never clobbered. An id is observed once,
    // when the batch first learns it: the given ref's id before the message is read, the id of the place the message was found at right after the read
    // or the resolution that found it there.
    const observed = new Map<string, string | null>();
    const observe = (id: string, record: VectorRecord | null) => {
      if (!observed.has(id)) observed.set(id, record === null ? null : vectorVersion(record));
    };
    const observeAt = async (id: string) => {
      if (!observed.has(id)) observe(id, await vectors.get(id));
    };
    const expected = (id: string) => ({ id, version: observed.get(id) ?? null });
    // Unchanged content: the vector is reused as it is (no provider call), but the identity evidence stored with it follows the message as it is now.
    const refreshed: Array<{ from: VectorRecord; to: VectorRecord }> = [];
    // Unchanged content of a message that MOVED (the vector is stored under the id of the place the message was indexed at, the message was resolved to another):
    // the vector is re-keyed to the message's current ref, and the message counts as reused only once that is written.
    const moved: Array<{ from: VectorRecord; ref: MailRef }> = [];
    let consent: FutureConsent | undefined;
    const consentNow = async (): Promise<FutureConsent> => (consent ??= await this.#runtime.readConsent());
    for (const given of refs) {
      signal?.throwIfAborted();
      if (!actions.isLive()) throw new JobFailureError("revoked");
      // Work sourced from the opt-in: the ref it was GIVEN must be inside the consent as it stands now (the same checks, in the same order, as the egress gate).
      if (gate.future) this.#runtime.checkConsent(gate.future, await consentNow(), [given]);
      const existing = await vectors.get(vectorId(provider.space, given));
      observe(vectorId(provider.space, given), existing);
      // The ref this record is written from carries `copies`, counted by a per-message header lookup by Message-ID (`messages.query`
      // with `headerMessageId`: the copies of a message the user already chose, no folder listed). That is not enumeration
      // under AC-ONB-7 (spec Amendments, 2026-12-15), and it is what lets the scan follow the message when it moves (AC-EMB-5).
      // A message WITHOUT a Message-ID gets no count and nothing outside its own folder is listed for it: its ref carries no `copies`,
      // a later move resolves `ambiguous` and the scan leaves the vector alone. The lookup, like the read, is the caller's own host call.
      const read = async () => {
        try {
          return await mail.read(given, { ...(signal ? { signal } : {}), throwUnresolved: true });
        } catch (error) {
          if (signal?.aborted) throw error;
          logger?.info("message skipped by the indexer", { reason: error instanceof MailUnresolvedError ? error.reason : "unreadable" });
          return null;
        }
      };
      const prepare = async (text: { subject: string; text: string }) => {
        const { input, truncated } = embeddingInput(text.subject, text.text, provider.maxInputChars);
        return { input, truncated, hash: await sha256Hex(input) };
      };
      const isSame = (hash: string) => existing !== null && existing.contentHash === hash && sameSpace(existing.space, provider.space);
      const message = await read();
      if (message === null) {
        context.skipped?.push(messageKey(given));
        outcome.skipped++;
        continue;
      }
      // E2' folder semantics: what is indexed is what is in the chosen folders AT EMBED TIME. The ref was reconciled to the message's current
      // place (`mail.read` follows a moved message); a message that has left the chosen folders is not embedded, and neither is its text read further.
      if (!scopeContainsLocation(gate.scope, message.ref) || (gate.future && !refInFuture(await consentNow(), message.ref))) {
        context.skipped?.push(messageKey(given));
        outcome.skipped++;
        continue;
      }
      const { input, truncated, hash } = await prepare(message);
      if (truncated) outcome.truncated++;
      const id = vectorId(provider.space, message.ref);
      if (isSame(hash)) {
        // The ref stored with the vector carries the evidence the scan judges a move by (`copies`, `lastNumericId`): what it was when the message was
        // indexed. The message has been read again now, so the stored ref is brought up to date (values and content hash untouched).
        if (existing !== null && existing.id !== id) {
          moved.push({ from: existing, ref: message.ref });
          continue;
        }
        outcome.reused++;
        if (existing !== null && !sameRef(existing.metadata.ref, message.ref)) refreshed.push({ from: existing, to: { ...existing, metadata: { ...existing.metadata, ref: message.ref as unknown as JsonValue } } });
        continue;
      }
      await observeAt(id);
      pending.push({ original: given, id, ref: message.ref, date: message.date, hash, input, truncated, staleIds: existing !== null && existing.id !== id ? [existing.id] : [] });
    }
    const refresh = async () => {
      // Conditional on the record being what was read: a record rewritten meanwhile (re-embedded, re-keyed) is newer than this refresh and is kept.
      if (refreshed.length > 0) {
        const changes = refreshed.splice(0).map((r) => ({ expect: [{ id: r.from.id, version: vectorVersion(r.from) }], put: [r.to] }));
        await this.#runtime.egress(gate, () => vectors.replaceIf(changes), [...refs, ...changes.map((c) => c.put[0]!.metadata.ref as unknown as MailRef)]);
      }
      // Re-key what moved: the same values and content hash under the new key with the metadata of the place it is at now, then the old key is dropped. A vector the
      // moved copy already has at the new key is left as it is (as the scan does). Counted as reused after both writes.
      for (const m of moved.splice(0)) {
        await this.#runtime.rekey(gate, m.from, m.ref, [...refs, m.ref]);
        outcome.reused++;
      }
    };
    if (pending.length === 0) {
      await refresh();
      return outcome;
    }

    // One vector per distinct content hash: reuse one that exists in this space, embed the rest once.
    const valuesByHash = new Map<string, Float32Array>();
    const probed = new Set<string>();
    for (const p of pending) {
      if (probed.has(p.hash)) continue;
      probed.add(p.hash);
      const found = await vectors.findByContentHash(provider.space, p.hash);
      if (found) valuesByHash.set(p.hash, found.values);
    }
    // E2' folder semantics, second look: the batch spent time reading other messages and looking vectors up, and a message read early may have been
    // moved out of the chosen folders meanwhile. Where each message is NOW is asked as the last asynchronous step before the egress gate. What is
    // left is the single round trip between this resolution and the request itself (accepted and bounded, docs/architecture.md, E2').
    let current = await this.#stillInScope(pending, gate, outcome, provider.space, observeAt, context.skipped);
    if (current.length === 0) {
      await refresh();
      return outcome;
    }
    let toEmbed: Pending[] = [];
    // Every send, the first and each retry after a rate limit, is a NEW gated send of the messages that are still allowed to be sent NOW: the transport does
    // not retry (`maxRetries: 0`), because it would re-send the original body after a wait during which the consent, the scope or a permission can have changed.
    // After the wait the surviving messages are resolved again (`#stillInScope`) and the send goes through `#egress` again (permission, consent epoch,
    // destination, folders, signal, generation), so a message that left the scope or a consent that was withdrawn during the wait is never sent.
    const retries = Math.max(0, Math.floor(provider.rateLimitRetries ?? DEFAULT_RATE_LIMIT_RETRIES));
    for (let attempt = 0; ; attempt++) {
      toEmbed = [];
      for (const p of current) if (!valuesByHash.has(p.hash) && !toEmbed.some((q) => q.hash === p.hash)) toEmbed.push(p);
      if (toEmbed.length === 0) break;
      try {
        // Mail text leaves the extension here and only here: the gate re-checks the authority right before the call (the policy's
        // entry is fixed for the workflow's lifetime and was checked by `#ready`; revocation, a withdrawn mail permission, a
        // `clear()` and an abort are what can change while mail is read).
        const embedded = await this.#runtime.egress(gate, () => provider.embed(toEmbed.map((p) => p.input), { signal: this.#runtime.sendSignal(gate), maxRetries: 0 }), [...refs, ...current.map((p) => p.ref)]);
        if (embedded.length !== toEmbed.length) throw new JobFailureError("provider_error");
        toEmbed.forEach((p, i) => valuesByHash.set(p.hash, embedded[i]!));
        break;
      } catch (error) {
        if (!(error instanceof ModelError) || error.kind !== "rate_limited" || attempt >= retries) throw error;
        const delayMs = Math.min(MAX_RATE_LIMIT_DELAY_MS, Math.max(0, Math.round(error.retryAfterMs ?? BASE_RATE_LIMIT_DELAY_MS * 2 ** attempt)));
        logger?.warn("embedding request rate limited; retrying after re-checking the batch", { status: 429, attempt: attempt + 1, maxRetries: retries, delayMs });
        await (this.#o.sleep ?? defaultSleep)(delayMs, signal);
        signal?.throwIfAborted();
        current = await this.#stillInScope(current, gate, outcome, provider.space, observeAt, context.skipped);
        if (current.length === 0) {
          await refresh();
          return outcome;
        }
      }
    }
    await refresh();
    const records: VectorRecord[] = current.map((p) => ({
      id: p.id,
      space: provider.space,
      values: valuesByHash.get(p.hash)!,
      contentHash: p.hash,
      // Identity and bookkeeping only: never the subject, the body or the input.
      metadata: { ref: p.ref as unknown as JsonValue, date: p.date, truncated: p.truncated, indexedAt: clock.now() },
    }));
    // Nothing is written for a run that was stopped, revoked or cleared while it embedded or reused: the gate leaves the store as it was.
    // A message that was found at another place than the one its old vector is keyed by is re-embedded under its CURRENT key, and the old key goes in the
    // same `replace` (one transaction): the vector is never left under both keys (a duplicate hit in search) and never under neither.
    // One conditional change per message (xxi): its id and its stale ids must still hold what the batch observed. A change that finds a newer record
    // writes nothing (the newer record stands) and the message counts as skipped by this batch; the others are written in the same transaction.
    // The changes apply in order in one transaction, so an id an earlier change of this batch writes or removes (identical copies in one folder share
    // an id) is expected to hold what that change leaves, not what was observed before it.
    const leaves = new Map<string, string | null>();
    const expectNow = (id: string) => (leaves.has(id) ? { id, version: leaves.get(id)! } : expected(id));
    const changes = current.map((p, i) => {
      const stale = [...new Set(p.staleIds.filter((old) => old !== p.id))];
      const change = { expect: [expectNow(p.id), ...stale.map(expectNow)], remove: stale, put: [records[i]!] };
      for (const id of stale) leaves.set(id, null);
      leaves.set(p.id, vectorVersion(records[i]!));
      return change;
    });
    const written = await this.#runtime.egress(gate, () => vectors.replaceIf(changes), [...refs, ...current.map((p) => p.ref)]);
    const sent = new Set(toEmbed.map((p) => p.hash));
    current.forEach((p, i) => {
      if (written[i] !== "applied") {
        context.skipped?.push(messageKey(p.original));
        outcome.skipped++;
        return;
      }
      // The first message written of each hash embedded now counts as embedded, every other one as reused (identical copies, a vector found by hash).
      if (sent.delete(p.hash)) outcome.embedded++;
      else outcome.reused++;
    });
    return outcome;
  }

  /**
   * The pending messages that are still inside the approved folders, each at the place it is NOW (E2'). One concurrent resolution per message
   * (`MailIdentityResolver.resolve`: the message's own folder, then, for a message with a Message-ID, one account header lookup; never a folder
   * listing, spec Amendments 2026-12-15), so the window a message can move in is one resolution, not the batch. A message that no longer resolves
   * to exactly one message, or sits outside the scope or the consent's folders, is skipped and counted; one that moved inside them is embedded
   * under its current ref. A resolution that throws fails the message closed (skipped); an abort propagates.
   */
  async #stillInScope<P extends { original: MailRef; ref: MailRef; id: string; staleIds: string[] }>(pending: P[], gate: Gate, outcome: BatchOutcome, space: EmbeddingSpace, observeAt: (id: string) => Promise<void>, skipped?: string[]): Promise<P[]> {
    const { signal } = gate;
    const { resolver, logger } = this.#o;
    signal?.throwIfAborted();
    const fresh = gate.future ? this.#runtime.readConsent() : undefined;
    const resolved = await Promise.all(
      pending.map(async (p) => {
        try {
          const resolution = await resolver.resolve(p.ref, signal ? { signal } : {});
          // The id of the place the message was found at is observed with its resolution (one local read, concurrent like the resolutions), for the
          // conditional write (xxi).
          if (resolution.status === "resolved" && resolution.moved === true) await observeAt(vectorId(space, resolution.ref));
          return resolution;
        } catch (error) {
          if (signal?.aborted) throw error;
          logger?.info("message skipped by the indexer", { reason: "unresolvable" });
          return undefined;
        }
      }),
    );
    const consent = fresh === undefined ? undefined : await fresh;
    signal?.throwIfAborted();
    const kept: P[] = [];
    pending.forEach((p, i) => {
      const resolution = resolved[i];
      if (resolution === undefined || resolution.status !== "resolved" || !scopeContainsLocation(gate.scope, resolution.ref) || (consent !== undefined && !refInFuture(consent, resolution.ref))) {
        skipped?.push(messageKey(p.original));
        outcome.skipped++;
        return;
      }
      kept.push(resolution.moved === true ? { ...p, ref: resolution.ref, id: vectorId(space, resolution.ref), staleIds: [...p.staleIds, p.id] } : p);
    });
    return kept;
  }
}
