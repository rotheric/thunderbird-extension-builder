import type { MailAccess, MailIdentityResolver, MailSelection, SettingsStorage } from "../domain";
import { MailUnresolvedError } from "../domain";
import type { ClearLatch } from "./clear-latch";

export const ACTIVE_ACCOUNTS_KEY = "tbas.accounts.active";

interface Account {
  id: string;
  name: string;
}

/** Missing settings and newly discovered accounts are inactive. Only the background writes the allow-list. */
export class AccountActivation {
  #tail: Promise<unknown> = Promise.resolve();
  #generation = 0;
  #pending = new Set<string>();
  #all = new AbortController();
  #signals = new Map<string, AbortController>();

  signal(ids?: readonly string[]): AbortSignal {
    if (ids === undefined) return this.#all.signal;
    if (ids.some(id => this.#pending.has(id))) return AbortSignal.abort(new DOMException("Account disabled", "AbortError"));
    return AbortSignal.any(ids.map(id => {
      let controller = this.#signals.get(id);
      if (!controller) {
        controller = new AbortController();
        this.#signals.set(id, controller);
      }
      return controller.signal;
    }));
  }

  constructor(private readonly storage: SettingsStorage, private readonly inventory: () => Promise<Account[]>, private readonly latch: ClearLatch) {}

  /**
   * A read that overlaps a `set` (the generation moved while it was in flight) may carry the list from before the write, so it is read
   * again rather than trusted. It is never answered with an empty list: that would make every other account look inactive for the
   * duration of an unrelated toggle and fail its jobs. An account being switched off is excluded through `#pending` meanwhile.
   */
  async activeIds(): Promise<string[]> {
    for (;;) {
      const generation = this.#generation;
      const value = await this.storage.get(ACTIVE_ACCOUNTS_KEY);
      if (generation !== this.#generation) continue;
      return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && !this.#pending.has(id)) : [];
    }
  }

  async isActive(id: string): Promise<boolean> {
    return (await this.activeIds()).includes(id);
  }

  async list() {
    const accounts = await this.inventory();
    const active = await this.activeIds();
    return accounts.map(account => ({ ...account, active: active.includes(account.id) }));
  }

  set(id: string, active: boolean): Promise<void> {
    const signal = this.latch.allSignal();
    const next = this.#tail.then(async () => {
      signal.throwIfAborted();
      if (!(await this.inventory()).some(account => account.id === id)) throw new Error("Account unavailable");
      signal.throwIfAborted();
      if (!active) {
        this.#pending.add(id);
        const reason = new DOMException("Account disabled", "AbortError");
        this.#all.abort(reason);
        this.#all = new AbortController();
        this.#signals.get(id)?.abort(reason);
        this.#signals.delete(id);
      }
      this.#generation++;
      try {
        const ids = await this.activeIds();
        const changed = active ? [...new Set([...ids, id])] : ids.filter(value => value !== id);
        signal.throwIfAborted();
        await this.latch.write(() => this.storage.set(ACTIVE_ACCOUNTS_KEY, changed));
      } finally {
        this.#pending.delete(id);
        this.#generation++;
      }
    });
    this.#tail = next.catch(() => undefined);
    return next;
  }
}

export function activeMail(mail: MailAccess, accounts: AccountActivation): MailAccess {
  const active = (id: string) => accounts.isActive(id);
  return {
    isAccountActive: active,
    async listFolders() {
      const folders = await mail.listFolders();
      const ids = await accounts.activeIds();
      return folders.filter(folder => ids.includes(folder.accountId));
    },
    async search(scope, query, limit, options) {
      const ids = (await accounts.activeIds()).filter(id => scope.accountIds?.includes(id) ?? true);
      if (ids.length === 0) return [];
      const refs = scope.refs?.filter(ref => ids.includes(ref.accountId));
      if (refs?.length === 0) return [];
      const stopped = accounts.signal(ids);
      const signal = options?.signal ? AbortSignal.any([options.signal, stopped]) : stopped;
      const found = await mail.search({ ...scope, accountIds: ids, ...(refs ? { refs } : {}) }, query, limit, { ...options, signal }).catch((error: unknown) => {
        if (stopped.aborted && !options?.signal?.aborted) return [];
        throw error;
      });
      const current = await accounts.activeIds();
      return found.filter(item => current.includes(item.ref.accountId));
    },
    async read(ref, options) {
      const stopped = accounts.signal([ref.accountId]);
      if (!(await active(ref.accountId))) return null;
      const signal = options?.signal ? AbortSignal.any([options.signal, stopped]) : stopped;
      const result = await mail.read(ref, { ...options, signal }).catch((error: unknown) => {
        if (stopped.aborted && !options?.signal?.aborted) return null;
        throw error;
      });
      return result && !stopped.aborted && await active(result.ref.accountId) ? result : null;
    },
    async listAttachments(ref, options) {
      if (!(await active(ref.accountId))) throw new MailUnresolvedError("missing");
      const result = await mail.listAttachments(ref, options);
      if (!(await active(ref.accountId))) throw new MailUnresolvedError("missing");
      return result;
    },
    async getAttachment(ref, partName, options) {
      if (!(await active(ref.accountId))) throw new MailUnresolvedError("missing");
      const result = await mail.getAttachment(ref, partName, options);
      return await active(ref.accountId) ? result : null;
    },
  };
}

export function activeResolver(resolver: MailIdentityResolver, accounts: AccountActivation): MailIdentityResolver {
  return {
    async resolve(ref, options) {
      // Ambiguous is non-destructive for reconciliation and the index scanner.
      if (!(await accounts.isActive(ref.accountId))) return { status: "ambiguous", candidates: [] };
      const result = await resolver.resolve(ref, options);
      return await accounts.isActive(ref.accountId) ? result : { status: "ambiguous", candidates: [] };
    },
  };
}

export function activeSelection(selection: MailSelection, accounts: AccountActivation): MailSelection {
  const onlyActive = async <T extends { accountId: string }>(values: Promise<T[]>): Promise<T[]> => {
    const items = await values;
    const ids = await accounts.activeIds();
    return items.filter(item => ids.includes(item.accountId));
  };
  return {
    selectedRefs: options => onlyActive(selection.selectedRefs(options)),
    displayedFolders: () => onlyActive(selection.displayedFolders()),
    displayedMessages: options => onlyActive(selection.displayedMessages(options)),
    source: options => selection.source(options),
  };
}
