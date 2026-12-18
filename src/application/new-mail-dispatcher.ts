import type { Logger, MailFolderRef, NewMailEvent, NewMailSource } from "../domain";

interface Subscriber<A> {
  /** A fixed requirement, or one read again by `refresh` (a rejection counts as `true`). */
  monitorAllFolders: boolean | (() => Promise<boolean>);
  arrive: () => A;
  eligible: (folder: MailFolderRef, arrival: A) => Promise<boolean>;
  handle: (event: NewMailEvent, arrival: A) => Promise<unknown>;
}

/** Each closure owns one subscriber's original, typed token for just this host event. */
interface Delivery {
  eligible(folder: MailFolderRef): Promise<boolean>;
  handle(event: NewMailEvent): Promise<void>;
}

/** How many times a lost registration is retried at once (each on a microtask) before only the next refresh retries it. */
const LOST_RETRIES = 3;

export class NewMailDispatcher {
  readonly #captures: (() => Delivery)[] = [];
  readonly #requirements: (boolean | (() => Promise<boolean>))[] = [];
  readonly #pending = new Set<Promise<void>>();
  #monitorAllFolders = false;
  #subscribed = false;
  #source: NewMailSource | undefined;
  #refreshing: Promise<boolean> = Promise.resolve(false);
  /** Immediate retries left after a lost registration; reset once subscribed again. A later refresh (wake, permission grant, approval change) retries too. */
  #retries = LOST_RETRIES;

  constructor(private readonly logger?: Logger, private readonly gateTimeoutMs = 10_000, private readonly activeIds?: () => Promise<string[]>, private readonly accountSignal?: (ids: string[]) => AbortSignal) {}

  add<A>(subscriber: Subscriber<A>): void {
    if (this.#subscribed) throw new Error("new mail listener already registered");
    // Until `refresh` has read it, a requirement that is read later counts as all folders: the registration made at start-up is as wide as before.
    this.#monitorAllFolders ||= subscriber.monitorAllFolders !== false;
    this.#requirements.push(subscriber.monitorAllFolders);
    this.#captures.push(() => {
      // Start the snapshot synchronously and observe any rejection even for an empty list.
      const capture = async () => {
        try {
          const arrival = subscriber.arrive();
          await arrival;
          return { arrival };
        } catch {
          this.logger?.warn("new mail arrival failed");
          return undefined;
        }
      };
      const token = capture();
      // Serialize checks for this subscriber only. A refusal is final for this delivery.
      let previous = Promise.resolve(true);
      const eligible = (folder: MailFolderRef) => {
        previous = previous.then(async (active) => {
          if (!active) return false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const timeout = new Promise<false>((resolve) => {
              timer = setTimeout(() => resolve(false), this.gateTimeoutMs);
            });
            const captured = await Promise.race([token, timeout]);
            if (!captured) return false;
            return await Promise.race([subscriber.eligible({ ...folder }, captured.arrival), timeout]);
          } catch {
            this.logger?.warn("new mail eligibility check failed");
            return false;
          } finally {
            clearTimeout(timer);
          }
        });
        return previous;
      };
      return {
        eligible,
        handle: async (event) => {
          if (!(await eligible(event.folder))) return;
          const captured = await token;
          if (!captured) return;
          try {
            const folder = { ...event.folder };
            const refs = event.refs.map((ref) => ({ ...ref }));
            await subscriber.handle({ folder, refs }, captured.arrival);
          } catch {
            this.logger?.warn("new mail handler failed");
          }
        },
      };
    });
  }

  /** Register once at startup, retrying when the host grants the missing permission. */
  subscribe(source: NewMailSource): boolean {
    if (this.#subscribed) return true;
    this.#source = source;
    try {
      this.#subscribed = this.#register(source);
    } catch {
      this.logger?.warn("the new-mail listener could not be registered");
      this.#subscribed = false;
    }
    if (this.#subscribed) this.#retries = LOST_RETRIES;
    return this.#subscribed;
  }

  /** Whether the host holds this dispatcher's listener now (the one owner of that state). */
  get subscribed(): boolean {
    return this.#subscribed;
  }

  #register(source: NewMailSource): boolean {
    // Each account active at the arrival, with its own signal: switching one account off drops its in-flight arrivals, never another account's.
    type Arrival = { deliveries: Delivery[]; accounts?: Promise<Map<string, AbortSignal | undefined>> };
    const eligible = async (folder: MailFolderRef, arrival: Arrival): Promise<boolean> => {
      if (!this.activeIds || !arrival.accounts) return true;
      const captured = await arrival.accounts;
      return captured.has(folder.accountId) && (await this.activeIds()).includes(folder.accountId) && !captured.get(folder.accountId)?.aborted;
    };
    const capture = (ids: string[]) => new Map(ids.map(id => [id, this.accountSignal?.([id])]));
    return source.subscribe<Arrival>((event, arrival) => {
      const pending = (async () => {
        if (!(await eligible(event.folder, arrival))) return;
        const refs = event.refs.filter(ref => ref.accountId === event.folder.accountId);
        await Promise.all(arrival.deliveries.map(delivery => delivery.handle({ ...event, refs })));
      })().catch(() => undefined);
      this.#pending.add(pending);
      void pending.then(() => this.#pending.delete(pending));
    }, {
      monitorAllFolders: this.#monitorAllFolders,
      arrival: () => ({ deliveries: this.#captures.map(capture => capture()), ...(this.activeIds ? { accounts: this.activeIds().catch(() => []).then(capture) } : {}) }),
      beforePage: async (folder, arrival) => {
        if (!(await eligible(folder, arrival))) return false;
        // One current approval suffices. A slow sibling cannot hold it past revocation.
        return Promise.any(arrival.deliveries.map(async (delivery) => {
          if (!(await delivery.eligible(folder))) throw new Error("ineligible");
          return true;
        })).catch(() => false);
      },
    });
  }

  /** A lost registration: refresh again on a microtask, a bounded number of times. */
  #retryLater(): void {
    if (this.#retries <= 0) return;
    this.#retries--;
    queueMicrotask(() => void this.refresh().catch(() => undefined));
  }

  /**
   * The union of the subscribers' folder requirements now (AC-CLS-5: one shared listener; all folders only when some subscriber's scope has a folder
   * that is not an inbox). Re-registers the subscription when the union changed and resolves whether it did. Refreshes run one at a time.
   *
   * Failure-safe (AC-CONS-16): an `update` that throws means the host has no registration any more, so the dispatcher counts itself unsubscribed
   * and resolves false; a refresh that finds it unsubscribed with a known source (that loss, or an earlier `subscribe` the host refused) subscribes
   * again with the union of now and resolves whether that worked.
   */
  refresh(): Promise<boolean> {
    const run = this.#refreshing.then(async () => {
      const wanted = (await Promise.all(this.#requirements.map(async (r) => (typeof r === "boolean" ? r : r().catch(() => true))))).some((r) => r);
      if (!this.#subscribed && this.#source !== undefined) {
        this.#monitorAllFolders = wanted;
        const subscribed = this.subscribe(this.#source);
        if (!subscribed) this.#retryLater();
        return subscribed;
      }
      if (wanted === this.#monitorAllFolders) return false;
      if (this.#subscribed) {
        let updated: boolean | undefined;
        try {
          updated = this.#source?.update?.({ monitorAllFolders: wanted });
        } catch {
          this.logger?.warn("new mail listener lost while re-registering; subscribing again on the next refresh");
          this.#subscribed = false;
          this.#retryLater();
          return false;
        }
        // Refused, the earlier registration restored (AC-CONS-16): it still differs from what is wanted, so it is retried like a lost one.
        if (!updated) {
          this.#retryLater();
          return false;
        }
      }
      this.#monitorAllFolders = wanted;
      this.#retries = LOST_RETRIES;
      return true;
    });
    this.#refreshing = run.catch(() => false);
    return run;
  }

  /** Whether the subscription (or the one `subscribe` will make) asks for all folders. */
  get monitorsAllFolders(): boolean {
    return this.#monitorAllFolders;
  }

  /** Wait for deliveries already handed over by the source, including their final consent checks. */
  async drain(): Promise<void> {
    await Promise.all(this.#pending);
  }
}
