import type { Logger, MailFolderRef, NewMailEvent, NewMailSource } from "../domain";

interface Subscriber<A> {
  monitorAllFolders: boolean;
  arrive: () => A;
  eligible: (folder: MailFolderRef, arrival: A) => Promise<boolean>;
  handle: (event: NewMailEvent, arrival: A) => Promise<unknown>;
}

/** Each closure owns one subscriber's original, typed token for just this host event. */
interface Delivery {
  eligible(folder: MailFolderRef): Promise<boolean>;
  handle(event: NewMailEvent): Promise<void>;
}

export class NewMailDispatcher {
  readonly #captures: (() => Delivery)[] = [];
  readonly #pending = new Set<Promise<void>>();
  #monitorAllFolders = false;
  #subscribed = false;

  constructor(private readonly logger?: Logger, private readonly gateTimeoutMs = 10_000) {}

  add<A>(subscriber: Subscriber<A>): void {
    if (this.#subscribed) throw new Error("new mail listener already registered");
    this.#monitorAllFolders ||= subscriber.monitorAllFolders;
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
    this.#subscribed = source.subscribe<Delivery[]>((event, deliveries) => {
      const pending = Promise.all(deliveries.map((delivery) => delivery.handle(event))).then(() => undefined);
      this.#pending.add(pending);
      void pending.then(() => this.#pending.delete(pending));
    }, {
      monitorAllFolders: this.#monitorAllFolders,
      arrival: () => this.#captures.map((capture) => capture()),
      beforePage: async (folder, deliveries) => {
        // One current approval suffices. A slow sibling cannot hold it past revocation.
        return Promise.any(deliveries.map(async (delivery) => {
          if (!(await delivery.eligible(folder))) throw new Error("ineligible");
          return true;
        })).catch(() => false);
      },
    });
    return this.#subscribed;
  }

  /** Wait for deliveries already handed over by the source, including their final consent checks. */
  async drain(): Promise<void> {
    await Promise.all(this.#pending);
  }
}
