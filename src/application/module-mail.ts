// AC-HARD-2: the host enforces the scope the user approved for mail that module background code reads. A module's `ModuleContext.mail` is a
// `ModuleMail`. A call that carries live interactive authority the host minted (`actions`: a page request's, a mounted view's, or a tool call's
// delegated child of either) is the user's own request and reads as before. Every other call (a workflow run, a job batch, a new-mail handler, a
// lifecycle hook, an insight, a call with a workflow scope's actions) reads only inside `scope()`: the folders of the module's own workflows' ACTIVE
// grants (`WorkflowGrants.mailScope`). The scope is judged before the read and again after the read's last await (the consent-reader contract,
// docs/architecture.md): a grant switched off or replaced (other approvals, even for the same folders), a message moved out, a Clear all begun
// meanwhile, and nothing that was read is handed over.
import { MailUnresolvedError, type MailAccess, type MailAttachmentContent, type MailAttachmentInfo, type MailFolderInfo, type MailFolderRef, type MailIdentityResolver, type MailMessage, type MailRef, type MailScope, type MailSummary } from "../domain";
import type { GuardedActions } from "./guarded-actions";

/** The authority a read is made under: interactive actions of the caller's own dispatch, or none (a background read). */
interface MailReadAuthority {
  actions?: GuardedActions;
}

type SearchOptions = NonNullable<Parameters<MailAccess["search"]>[3]>;
type ReadOptions = NonNullable<Parameters<MailAccess["read"]>[1]>;
type AttachmentOptions = NonNullable<Parameters<MailAccess["listAttachments"]>[1]>;

/** `MailAccess` as a module holds it (still assignable to `MailAccess`): each call may name the authority it is made under. */
export interface ModuleMail {
  isAccountActive?(accountId: string): Promise<boolean>;
  listFolders(options?: MailReadAuthority): Promise<MailFolderInfo[]>;
  search(scope: MailScope, query?: string, limit?: number, options?: SearchOptions & MailReadAuthority): Promise<MailSummary[]>;
  read(ref: MailRef, options?: ReadOptions & MailReadAuthority): Promise<MailMessage | null>;
  listAttachments(ref: MailRef, options?: AttachmentOptions & MailReadAuthority): Promise<MailAttachmentInfo[]>;
  getAttachment(ref: MailRef, partName: string, options?: AttachmentOptions & MailReadAuthority): Promise<MailAttachmentContent | null>;
}

/** A background read outside the folders the user granted. It names no message, folder or account. */
export class MailScopeError extends Error {
  override name = "MailScopeError";
  constructor() {
    super("background code may read mail only in the folders the user granted its workflows");
  }
}

/** What `scope()` answers: the granted folders, the identities of the grants they came from, and whether those still hold (synchronous, read after the last await). */
interface Scope {
  folders: readonly MailFolderRef[];
  approvals: readonly string[];
  live(): boolean;
}

interface Deps {
  mail: MailAccess;
  resolver: MailIdentityResolver;
  /** Whether `actions` is live interactive authority this host minted. */
  interactive: (actions: GuardedActions) => boolean;
  scope: () => Promise<Scope>;
}

const covers = (scope: Scope, accountId: string, path: string): boolean => scope.folders.some((f) => f.accountId === accountId && f.path === path);
const coversRef = (scope: Scope, ref: MailRef): boolean => covers(scope, ref.accountId, ref.folderPath);
/** The same approvals (in any order): the read was judged under the grants that are still the ones in force. */
const sameApprovals = (a: Scope, b: Scope): boolean => a.approvals.length === b.approvals.length && a.approvals.every((id) => b.approvals.includes(id));

/** The options without the authority: the adapter never sees it. */
function plain<T extends MailReadAuthority>(options: T | undefined): Omit<T, "actions"> | undefined {
  if (options === undefined) return undefined;
  const { actions: _authority, ...rest } = options;
  return rest;
}

/** A scope a background search may ask: the given refs, or exact folders, each inside the granted folders; never all folders or a filter by name. */
function allowedSearch(scope: MailScope, granted: Scope): boolean {
  if (scope.accountIds !== undefined || scope.folderPaths !== undefined) return false;
  if (scope.refs === undefined && scope.folders === undefined) return false;
  return (scope.refs ?? []).every((r) => coversRef(granted, r)) && (scope.folders ?? []).every((f) => covers(granted, f.accountId, f.path));
}

export function scopedModuleMail(deps: Deps): ModuleMail {
  const refuse = (): never => {
    throw new MailScopeError();
  };
  /** The scope now, refused whole once it no longer holds. */
  const judged = async (): Promise<Scope> => {
    const scope = await deps.scope();
    return scope.live() ? scope : refuse();
  };
  /**
   * One read. Under live interactive authority it is passed through (`call` unchanged); otherwise `before` checks the request against the scope,
   * and `after` the result against the scope judged once more after the read. That scope must come from the approvals the read was judged under:
   * a grant replaced meanwhile (revoked and granted again, possibly for other folders) is another approval, and nothing is handed over under it.
   * `live()` of both is read last, synchronously, right before the hand-over. Interactive authority revoked while the read was in flight hands
   * over only what the scope covers (no scope was judged before that read, so there is none to compare).
   */
  const run = async <T>(actions: GuardedActions | undefined, before: (scope: Scope) => void | Promise<void>, call: () => Promise<T>, after: (result: T, scope: Scope) => T): Promise<T> => {
    const user = actions !== undefined && deps.interactive(actions);
    const prior = user ? undefined : await judged();
    if (prior !== undefined) await before(prior);
    const result = await call();
    if (user && deps.interactive(actions)) return result;
    const scope = await judged();
    if (prior !== undefined && !sameApprovals(prior, scope)) refuse();
    const handed = after(result, scope);
    return scope.live() && (prior === undefined || prior.live()) ? handed : refuse();
  };
  /** The lookup a read makes, cancelled with the read's own `signal` (a cancelled batch does not wait for a lookup in flight). */
  const lookup = (ref: MailRef, signal: AbortSignal | undefined) => deps.resolver.resolve(structuredClone(ref), signal ? { signal } : undefined);
  /** The ref resolved to where its message is now (refused unless that is one message): after a read that found it, where it is must still be in scope. */
  const located = async (ref: MailRef, signal?: AbortSignal): Promise<MailRef> => {
    const outcome = await lookup(ref, signal);
    return outcome.status === "resolved" ? outcome.ref : refuse();
  };
  /** Where the message is now, if it is one message: after a pinned read found nothing, it tells a message moved out of the scope from one that is gone. */
  const now = async (ref: MailRef, signal?: AbortSignal): Promise<MailRef | undefined> => {
    const outcome = await lookup(ref, signal);
    return outcome.status === "resolved" ? outcome.ref : undefined;
  };
  const NO_FOLLOW = { followMoves: false } as const;
  /**
   * A message read. In the background the requested ref is judged against the scope, then resolved, and where the message is now must be inside
   * the scope too, before any content is fetched; the adapter then reads only there (`followMoves: false`), so a message moved meanwhile is not
   * followed out of the scope. A caller that pins the read itself (`followMoves: false`) is read at its own ref only: no lookup moves it elsewhere.
   * A read that finds nothing there is answered as the adapter answers (null, or `MailUnresolvedError`) unless the message is now outside the
   * scope: that is refused. A read that found the message locates it once more, and where it is now must be inside the scope for the body to be
   * handed over (a message moved out while its body was fetched is refused). A ref that resolves to no single message is left to the adapter's own
   * answer. Every lookup carries the read's `signal`.
   */
  const message = async (ref: MailRef, options: (ReadOptions & MailReadAuthority) | undefined): Promise<MailMessage | null> => {
    const signal = options?.signal;
    let at: MailRef | undefined;
    const outcome = await run(options?.actions, async (scope) => {
      if (!coversRef(scope, ref)) refuse();
      at = options?.followMoves === false ? ref : ((await now(ref, signal)) ?? ref);
      if (!coversRef(scope, at)) refuse();
    }, async (): Promise<{ message: MailMessage | null; error?: unknown; now?: MailRef | undefined }> => {
      if (at === undefined) return { message: await deps.mail.read(ref, plain(options)) };
      const pinned = at;
      const read = await deps.mail.read(pinned, { ...plain(options), ...NO_FOLLOW }).then((m) => ({ message: m }), (error: unknown) => {
        if (error instanceof MailUnresolvedError) return { message: null, error };
        throw error;
      });
      return { ...read, now: read.message === null ? await now(pinned, signal) : await located(read.message.ref, signal) };
    }, (result, scope) => ((result.now === undefined || coversRef(scope, result.now)) && (result.message === null || coversRef(scope, result.message.ref)) ? result : refuse()));
    if (outcome.error !== undefined) throw outcome.error;
    return outcome.message;
  };
  /**
   * An attachment read. Like `read`, the requested ref is judged against the scope first, so a background call with no grant or a ref outside it
   * is refused before the resolver enumerates any headers; then the message is located and that location must be inside the scope too, and the
   * adapter reads only there (`followMoves: false`); a caller that pins the read itself is read at its own ref, unlocated. The message is located
   * again after the read, and that location, not the one judged before, must be inside the scope for anything to be handed over.
   */
  const attached = async <T>(ref: MailRef, options: (AttachmentOptions & MailReadAuthority) | undefined, read: (at: MailRef, options?: AttachmentOptions) => Promise<T>): Promise<T> => {
    let at: MailRef | undefined;
    const outcome = await run(options?.actions, async (scope) => {
      if (!coversRef(scope, ref)) refuse();
      at = options?.followMoves === false ? ref : await located(ref);
      if (!coversRef(scope, at)) refuse();
    }, async (): Promise<{ value?: T; error?: unknown; now?: MailRef | undefined }> => {
      if (at === undefined) return { value: await read(ref, plain(options)) };
      const pinned = at;
      const result = await read(pinned, NO_FOLLOW).then((value) => ({ value }), (error: unknown) => {
        if (error instanceof MailUnresolvedError) return { error };
        throw error;
      });
      // Found nothing there: moved out of the scope is refused, gone is the adapter's own `MailUnresolvedError`.
      return { ...result, now: "error" in result ? await now(pinned) : await located(pinned) };
    }, (result, scope) => (result.now === undefined || coversRef(scope, result.now) ? result : refuse()));
    if (outcome.error !== undefined) throw outcome.error;
    return outcome.value as T;
  };
  return Object.freeze({
    ...(deps.mail.isAccountActive ? { isAccountActive: deps.mail.isAccountActive } : {}),
    listFolders: (options?: MailReadAuthority) => run(options?.actions, () => undefined, () => deps.mail.listFolders(), (folders, scope) => folders.filter((f) => covers(scope, f.accountId, f.path))),
    search: (scope: MailScope, query?: string, limit?: number, options?: SearchOptions & MailReadAuthority) =>
      run(options?.actions, (granted) => void (allowedSearch(scope, granted) || refuse()), () => deps.mail.search(scope, query, limit, plain(options)), (found, granted) => found.filter((s) => coversRef(granted, s.ref))),
    read: (ref: MailRef, options?: ReadOptions & MailReadAuthority) => message(ref, options),
    listAttachments: (ref: MailRef, options?: AttachmentOptions & MailReadAuthority) => attached(ref, options, (at, pass) => deps.mail.listAttachments(at, pass)),
    getAttachment: (ref: MailRef, partName: string, options?: AttachmentOptions & MailReadAuthority) => attached(ref, options, (at, pass) => deps.mail.getAttachment(at, partName, pass)),
  });
}

/** The module's mail unscoped (a page composition: user-facing, no background code runs there): the authority is dropped, every read passes. */
export function unscopedModuleMail(mail: MailAccess): ModuleMail {
  return Object.freeze({
    ...(mail.isAccountActive ? { isAccountActive: mail.isAccountActive } : {}),
    listFolders: () => mail.listFolders(),
    search: (scope: MailScope, query?: string, limit?: number, options?: SearchOptions & MailReadAuthority) => mail.search(scope, query, limit, plain(options)),
    read: (ref: MailRef, options?: ReadOptions & MailReadAuthority) => mail.read(ref, plain(options)),
    listAttachments: (ref: MailRef, options?: AttachmentOptions & MailReadAuthority) => mail.listAttachments(ref, plain(options)),
    getAttachment: (ref: MailRef, partName: string, options?: AttachmentOptions & MailReadAuthority) => mail.getAttachment(ref, partName, plain(options)),
  });
}

/** `mail` bound to `actions` for every call: for code that takes a `MailAccess` (a request handler hands its own interactive actions). */
export function mailActingFor(mail: ModuleMail, actions: GuardedActions): MailAccess {
  return Object.freeze({
    ...(mail.isAccountActive ? { isAccountActive: mail.isAccountActive } : {}),
    listFolders: () => mail.listFolders({ actions }),
    search: (scope: MailScope, query?: string, limit?: number, options?: SearchOptions) => mail.search(scope, query, limit, { ...options, actions }),
    read: (ref: MailRef, options?: ReadOptions) => mail.read(ref, { ...options, actions }),
    listAttachments: (ref: MailRef, options?: AttachmentOptions) => mail.listAttachments(ref, { ...options, actions }),
    getAttachment: (ref: MailRef, partName: string, options?: AttachmentOptions) => mail.getAttachment(ref, partName, { ...options, actions }),
  });
}
