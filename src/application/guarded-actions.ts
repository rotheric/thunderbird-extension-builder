import { tagOwnedBy } from "./tag-ownership";
import type { ActionContext, ExecutionPolicy, Logger, MailActions, MailFolderRef, MailIdentityResolver, MailOpener, MailRef, McpClient, McpToolResult, PolicyDecision, UserConfirmation } from "../domain";
import { TagAuthorizationError, deepFreeze, isExtensionTagKey, untilAborted } from "../domain";
import type { McpDedup, McpPriorOutcome } from "./mcp-dedup";
import { SERVER_CHANGED_TEXT, guardedMcp, type WorkflowMcpApproval } from "./guarded-mcp";
import type { ClearLatch } from "./clear-latch";
import type { InflightMutations } from "./inflight-mutations";
import { MAIL_OPEN, MAIL_SHOW_TAG_FOLDER, MAIL_TAG, MAIL_UNTAG } from "./policy";

/** Policy action names of the guarded mail mutations. Move and folder creation are adapter-only (Decision 13): the default policy has no entry, so they are denied. */
const MAIL_MOVE = "mail_move";
const MAIL_CREATE_FOLDER = "mail_create_folder";

/**
 * `missing` / `ambiguous`: the ref no longer designates exactly one message (AC-MAIL-3). Nothing was called; `message` is
 * the user-visible explanation (it names the reason and carries no mail content).
 * `server_changed`: the MCP server's configuration (endpoint or authentication; or the server itself, removed and created
 * again) is not the one the user approved the call for. Nothing was sent; always `post_confirm`: the user HAD approved.
 */
export type DeniedReason = "policy" | "declined" | "cancelled" | "revoked" | "missing" | "ambiguous" | "dedup_required" | "server_changed" | "unapproved";

/**
 * Where a `missing` / `ambiguous` denial happened. `pre_confirm`: before the user was asked, so nothing was shown and a
 * caller may reconcile and call again without asking twice. `post_confirm`: the user HAD approved and the re-check right
 * before the effect failed; calling again would prompt a second time for one user action (AC-POL-2), so a caller must stop
 * and report instead.
 */
export type DenialStage = "pre_confirm" | "post_confirm";

export type Guarded<T> = { status: "ok"; value: T } | { status: "denied"; reason: DeniedReason; action: string; message?: string; stage?: DenialStage };

const UNRESOLVED_MESSAGES = {
  missing: "That message could not be found any more (it may have been deleted or moved away). Nothing was changed.",
  ambiguous: "That message exists in more than one place, so it is unclear which one is meant. Nothing was changed.",
  server_changed: SERVER_CHANGED_TEXT,
} as const;

/** What the guard's `prepare` step may refuse with. */
type UnresolvedReason = keyof typeof UNRESOLVED_MESSAGES;

/** Cancellation of one guarded call, as for `GuardedMcp.callTool`: an aborted call never asks the user and never reaches the raw port, also when the approval arrives late. A tool handler passes its `context.signal`. */
export interface GuardedCallOptions {
  signal?: AbortSignal;
}

/** Mutations through the policy. The method set mirrors `MailActions`: no delete, send or forward exists. */
export interface GuardedMail {
  addTag(refs: MailRef[], tagKey: string, options?: GuardedCallOptions): Promise<Guarded<void>>;
  removeTag(refs: MailRef[], tagKey: string, options?: GuardedCallOptions): Promise<Guarded<void>>;
  move(ref: MailRef, folder: MailFolderRef, options?: GuardedCallOptions): Promise<Guarded<void>>;
  createFolder(parent: MailFolderRef, name: string, options?: GuardedCallOptions): Promise<Guarded<MailFolderRef>>;
  /** Shows the message to the user. Reconciles first, like every mutation. */
  open(ref: MailRef, options?: GuardedCallOptions): Promise<Guarded<void>>;
  /** Shows the native folder of an extension-owned tag (`tbas_...`); any other key is denied by policy. Names no message, so nothing is reconciled. */
  showTagFolder(tagKey: string, options?: GuardedCallOptions): Promise<Guarded<void>>;
}

/** What `callToolOnce` reports: the call's result, a denial, or the prior outcome of the same key (zero calls were made). */
export type GuardedOnce = Guarded<McpToolResult> | { status: "duplicate"; action: string; prior: McpPriorOutcome };

export interface GuardedMcp {
  /**
   * One MCP call under the policy (confirm-class interactively; a background workflow needs the action on its allow-list).
   * A BACKGROUND context cannot use it: its calls must go through `callToolOnce` (denied `dedup_required`), so every
   * workflow-invoked call persists a deduplication key first (AC-MCP-8). Rejects with `McpError` when the call fails.
   */
  callTool(server: string, tool: string, args: Record<string, unknown>, options?: GuardedCallOptions): Promise<Guarded<McpToolResult>>;
  /**
   * `callTool` for a call that must happen at most once per `dedupKey` (a workflow's, AC-MCP-8). Order: policy; a key that
   * already blocks (prior success, tool error, unknown or an interrupted run) returns `duplicate` with the prior outcome and
   * makes zero calls and asks nobody; the confirmation; the key is persisted (before the call); the call. An ambiguous
   * failure (`McpError.delivery === "maybe"` that is not a server answer) is recorded `unknown` and rethrown; it is never
   * re-sent. A failure that provably sent nothing records `not_sent` and frees the key. A user who declines leaves no record.
   */
  callToolOnce(server: string, tool: string, args: Record<string, unknown>, options: GuardedCallOptions & { dedupKey: string }): Promise<GuardedOnce>;
}

/**
 * What a reference module receives instead of `MailActions` / `McpClient` (AC-POL-5): every mutation
 * and every MCP call passes the execution policy first. `denied` means the underlying port was not
 * called. A `confirm` decision asks the user exactly once per call, whatever the message count.
 *
 * Actions handed to a module are per dispatch and revocable (`GuardedActionsHost.interactiveScope` /
 * `workflowScope`): once revoked, every method returns `denied` ("revoked") without consulting the policy, asking the
 * user or touching a raw port, and `decide` answers `deny`. A reference saved past its dispatch is therefore inert.
 */
export interface GuardedActions {
  readonly context: ActionContext;
  readonly mail: GuardedMail;
  readonly mcp: GuardedMcp;
  /** The policy's decision for an action in this context, without acting (for read-only tool gating). */
  decide(action: string): PolicyDecision;
  /**
   * Whether this authority is still live: false once it, or the scope it was derived from, was revoked. Read-only: it
   * reports the state and grants nothing. A caller that is about to spend something the guard does not meter (model egress)
   * checks it first.
   */
  isLive(): boolean;
  /**
   * Calls `listener` once, when this authority is revoked (at once when it already is). Returns a function that withdraws
   * the listener. Read-only like `isLive`: it can observe the end of the authority, never cause it.
   */
  onRevoked(listener: () => void): () => void;
}

/** Actions together with the switch that ends them. The host keeps `revoke`; a module is handed `actions` only. */
export interface ActionsScope {
  readonly actions: GuardedActions;
  /** Idempotent. After it every action is denied ("revoked"); a call already past its checks is not interrupted but its effect is skipped if it has not started. */
  revoke(): void;
  /**
   * A revocable child: the same context and authority as this scope (it can never do more), its own `revoke`, which
   * leaves this scope untouched. Revoking this scope revokes every child, at any depth.
   */
  child(): ActionsScope;
}

/** The approval an unattended tag write is bound to: the tag, the messages, its async re-check and its synchronous liveness. */
interface TagRestriction { tagKey: string; tagKeys?: readonly string[]; refs: readonly MailRef[]; current: () => Promise<boolean>; live?: () => boolean }

export interface GuardedActionsHost {
  /** A user-initiated action (chat, a button). Never revoked: for the shell and the composition root, not for modules. */
  interactive(): GuardedActions;
  /** A background workflow; its allow-list applies, and tagging requires a restricted scope. Never revoked: for the shell and composition root. */
  forWorkflow(workflowId: string): GuardedActions;
  /** Interactive actions for one dispatch of a module entry point; `ModuleHost` revokes them when the dispatch ends. `confirmation`: who is asked for this scope and its children (a page request's own page, S14); default the host's. */
  interactiveScope(confirmation?: UserConfirmation): ActionsScope;
  /** The user's click, narrowed for one consumer (context `cleanup`): every action is denied except `mail_untag`, and that only for `tagKeys` (Clear all's module cleanup). */
  untagScope(tagKeys: readonly string[]): ActionsScope;
  clearProjectionActions(): GuardedActions;
  /**
   * Actions bound to `workflowId` for one run; unattended tagging requires the approved restriction. `live`, synchronous, is the grant's own
   * liveness (a dead identity, a superseding consent change): checked with the scope's after the adapter's last read, right before the write.
   */
  workflowScope(workflowId: string, restriction?: TagRestriction): ActionsScope;
  /** Whether this host minted the given authority (of context `kind`, when given), including revoked authorities. */
  owns(actions: GuardedActions, kind?: ActionContext["kind"]): boolean;
  /**
   * A child scope of the scope `actions` came from (see `ActionsScope.child`): what a tool dispatch hands its handler, so
   * the handler's actions end when the handler settles while the caller's own actions (a running workflow's) stay live.
   * Throws for actions this host did not mint.
   */
  delegate(actions: GuardedActions): ActionsScope;
}

interface GuardedActionsDeps {
  policy: ExecutionPolicy;
  confirmation: UserConfirmation;
  /** The raw ports: held here and nowhere else. */
  mail: MailActions;
  mcp: McpClient;
  /** Shows a message (`messageDisplay.open`); raw like `mail`, held here and nowhere else. */
  opener: MailOpener;
  /**
   * Reconciles every ref before any `MailActions` or open call (AC-MAIL-3): the call goes ahead only on `resolved`, and
   * with the resolver's updated ref (current numeric id, current folder), never the caller's.
   */
  resolver: MailIdentityResolver;
  cleanupResolver?: MailIdentityResolver;
  /** Where `callToolOnce` persists its keys (AC-MCP-8). Without it a background workflow cannot call MCP at all. */
  dedup?: McpDedup;
  latch?: ClearLatch;
  logger?: Logger;
  /** Where the raw mail mutations of workflow and module scopes are registered until they settle (AC-CONS-15: Clear all waits for them). */
  inflight?: InflightMutations;
  /** AC-HARD-2: who approves a workflow's MCP call (the host, from its grants); without it no background MCP call is approved. */
  workflowApproval?: WorkflowMcpApproval;
}

export function createGuardedActions(deps: GuardedActionsDeps): GuardedActionsHost {
  const { policy, confirmation, logger } = deps;

  /** Scope of every `GuardedActions` this host minted, so a dispatch can derive a child from the actions it was handed. */
  const minted = new WeakMap<GuardedActions, { scope: ActionsScope; kind: ActionContext["kind"] }>();

  const make = (given: ActionContext, parentRevoked: () => boolean = () => false, watchParent?: (listener: () => void) => () => void, restriction?: TagRestriction, untag?: readonly string[], tracked = false, asker: UserConfirmation = confirmation): ActionsScope => {
    let ownRevoked = false;
    /** Revoked itself, or through the scope it was derived from. */
    const isRevoked = () => ownRevoked || parentRevoked();
    const listeners = new Set<() => void>();
    let notified = false;
    const notifyRevoked = (): void => {
      if (notified) return;
      notified = true;
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch (error) {
          logger?.warn("revocation listener failed", { error });
        }
      }
      listeners.clear();
    };
    const onRevoked = (listener: () => void): (() => void) => {
      if (notified) {
        listener();
        return () => {};
      }
      listeners.add(listener);
      return () => void listeners.delete(listener);
    };
    // Revoking the scope this one came from ends this one too, and says so.
    const unwatchParent = watchParent?.(notifyRevoked);
    // The context is authority: the policy's allow-list is looked up by `workflowId`. The guards read only this
    // private frozen snapshot; the copy exposed as `GuardedActions.context` is a different frozen object, so neither
    // a caller (cast or not) nor a module that was handed the actions can change who the actions act as.
    const context: ActionContext = deepFreeze(structuredClone(given));
    const exposed: ActionContext = deepFreeze(structuredClone(given));
    const decide = (action: string): PolicyDecision => (isRevoked() || (restriction && action !== MAIL_TAG) || (context.kind === "cleanup" && action !== MAIL_UNTAG) || (context.kind === "background" && (!restriction && action === MAIL_TAG || action === MAIL_UNTAG)) ? "deny" : policy.decide({ action, context }));
    const revokedDenial = <T>(action: string): Guarded<T> => ({ status: "denied", reason: "revoked", action });
    /** A raw mail mutation concerning `messages` messages; registered with the host until it settles when this scope is tracked. */
    const mutation = <T>(messages: number, effect: () => Promise<T>): Promise<T> => (tracked && deps.inflight ? deps.inflight.track(messages, effect) : effect());

    /** The outcome of reconciling refs: the resolved refs (same order), or why the call must not go ahead. */
    type Prepared<P> = { ok: true; value: P } | { ok: false; reason: UnresolvedReason };

    /**
     * Reconciles `refs` with the resolver. Every ref must resolve; the first that does not decides the reason. A resolver
     * failure propagates (the call rejects, no raw port is touched).
     */
    const reconcile = async (refs: MailRef[], signal?: AbortSignal): Promise<Prepared<MailRef[]>> => {
      const resolved: MailRef[] = [];
      for (const r of refs) {
        if (signal?.aborted) break;
        const resolver = context.kind === "cleanup" && deps.latch?.held() ? deps.cleanupResolver ?? deps.resolver : deps.resolver;
        const outcome = await untilAborted(resolver.resolve(structuredClone(r), signal ? { signal } : undefined), signal).catch((error: unknown) => {
          if (!signal?.aborted) throw error;
          return undefined;
        });
        if (!outcome) break;
        if (outcome.status !== "resolved") return { ok: false, reason: outcome.status };
        resolved.push(structuredClone(outcome.ref));
      }
      return { ok: true, value: resolved };
    };

    /**
     * Runs `effect` after the policy (and, for `confirm`, one user approval). The effect is not called otherwise.
     * With `prepare` (every mail action that names messages) the refs are reconciled after the policy and before the
     * user is asked, so nobody confirms an action on a message that is gone, and again after the approval, right
     * before the effect, so the effect receives refs that were resolved at the moment it runs. `missing` or `ambiguous`
     * makes zero raw calls and returns a denial with a user-visible message (AC-MAIL-3).
     */
    const guard = async <T, P = undefined>(
      action: string,
      ask: (prepared: P) => Parameters<UserConfirmation["confirm"]>[0],
      effect: (prepared: P) => Promise<T>,
      signal?: AbortSignal,
      prepare?: () => Promise<Prepared<P>>,
      asks: UserConfirmation = asker,
    ): Promise<Guarded<T>> => {
      if (isRevoked()) return revokedDenial(action);
      const decision = decide(action);
      logger?.info("policy decision", { action, decision, context: context.kind });
      if (decision === "deny") return { status: "denied", reason: "policy", action };
      // A cancelled call never asks the user and never reaches the raw port, also when the approval arrives late.
      const cancelled = (): Guarded<T> => ({ status: "denied", reason: "cancelled", action });
      if (signal?.aborted) return cancelled();
      const unresolved = (reason: UnresolvedReason, stage: DenialStage): Guarded<T> => {
        logger?.info("reference not resolved; nothing called", { action, reason, stage });
        return { status: "denied", reason, action, message: UNRESOLVED_MESSAGES[reason], stage };
      };
      const none = { ok: true, value: undefined as P } as const;
      let prepared = prepare ? await prepare() : none;
      if (signal?.aborted) return cancelled();
      if (!prepared.ok) return unresolved(prepared.reason, "pre_confirm");
      if (isRevoked()) return revokedDenial(action);
      if (decision === "confirm") {
        let approved = false;
        try {
          approved = (await untilAborted(asks.confirm(structuredClone(ask(prepared.value)), signal ? { signal } : undefined), signal)) === true;
        } catch (error) {
          logger?.warn("confirmation failed; treated as declined", { action, error });
        }
        if (signal?.aborted) return cancelled();
        if (!approved) return { status: "denied", reason: "declined", action };
      }
      if (signal?.aborted) return cancelled();
      // Revoked while the user was deciding: the approval is moot and the raw port is never reached.
      if (isRevoked()) return revokedDenial(action);
      // The mailbox may have changed while the user decided: reconcile once more, right before the effect.
      if (prepare && decision === "confirm") {
        prepared = await prepare();
        if (signal?.aborted) return cancelled();
        if (!prepared.ok) return unresolved(prepared.reason, "post_confirm");
        if (isRevoked()) return revokedDenial(action);
      }
      return { status: "ok", value: await effect(prepared.value) };
    };

    const denyByPolicy = (action: string): Promise<Guarded<void>> => {
      logger?.info("policy decision", { action, decision: "deny", context: context.kind, reason: "tag restriction" });
      return Promise.resolve({ status: "denied", reason: "policy", action });
    };
    const tagRequest = (operation: "add" | "remove", tagKey: string, refs: MailRef[]) => ({ kind: "tag" as const, operation, tagKey, messageCount: refs.length });
    // Every input is snapshotted synchronously, when the method is called and before the policy or the user is
    // consulted. The confirmation shows, and the raw port receives, that snapshot: a caller that mutates its arrays or
    // objects while a confirmation is pending changes neither what was approved nor what is executed. The request
    // handed to `confirm` is a copy too, so a confirmation implementation cannot alter the action either.
    const snapshot = <T>(value: T): T => structuredClone(value);
    const approvedRef = (ref: MailRef): boolean => restriction?.refs.some((approved) =>
      approved.accountId === ref.accountId && approved.folderPath === ref.folderPath &&
      approved.messageId === ref.messageId && approved.fingerprint === ref.fingerprint) ?? false;
    const actions: GuardedActions = {
      context: exposed,
      decide,
      isLive: () => !isRevoked(),
      onRevoked,
      mail: {
        // Key rule, enforced here so no policy table can widen it: removal is for extension-owned keys only, and an
        // unattended (background) workflow adds only extension-owned keys; interactively the user confirms any key.
        addTag: async (refs, tagKey, options) => {
          const r = snapshot(refs);
          const key = String(tagKey);
          if (isRevoked()) return revokedDenial(MAIL_TAG);
          if (context.kind === "background" && (!isExtensionTagKey(key) || !restriction)) return denyByPolicy(MAIL_TAG);
          if (restriction && (!(restriction.tagKeys ?? [restriction.tagKey]).includes(key) || r.some((ref) => !approvedRef(ref)) || decide(MAIL_TAG) === "deny")) return denyByPolicy(MAIL_TAG);
          if (r.length === 0) return { status: "ok", value: undefined };
          if (!restriction) return guard(MAIL_TAG, () => tagRequest("add", key, r), (ok) => mutation(ok.length, () => deps.mail.addTag(ok, key)), options?.signal, () => reconcile(r, options?.signal));
          // Reconciliation may find a moved message; approval covers the original folder only.
          let refused = false;
          const result = await guard(MAIL_TAG, () => tagRequest("add", key, r), async (ok) => {
            if (ok.some((ref, i) => !approvedRef(ref) || ref.accountId !== r[i]!.accountId || ref.folderPath !== r[i]!.folderPath || ref.messageId !== r[i]!.messageId || ref.fingerprint !== r[i]!.fingerprint)) {
              refused = true;
              return;
            }
            let current = false;
            try { current = await restriction.current(); } catch { /* Fail closed if consent cannot be checked. */ }
            if (!current || isRevoked() || options?.signal?.aborted) { refused = true; return; }
            try {
              await mutation(ok.length, () => deps.mail.addTag(ok, key, { live: () => !isRevoked() && !options?.signal?.aborted && restriction.live?.() !== false, current: async () => {
                if (isRevoked() || options?.signal?.aborted) return false;
                try { return await restriction.current() && !isRevoked() && !options?.signal?.aborted; } catch { return false; }
              } }));
            } catch (error) {
              if (!(error instanceof TagAuthorizationError)) throw error;
              refused = true;
            }
          }, options?.signal, () => reconcile(r, options?.signal));
          return refused ? { status: "denied", reason: isRevoked() ? "revoked" : options?.signal?.aborted ? "cancelled" : "policy", action: MAIL_TAG } : result;
        },
        removeTag: async (refs, tagKey, options) => {
          const r = snapshot(refs);
          const key = String(tagKey);
          if (isRevoked()) return revokedDenial(MAIL_UNTAG);
          if (context.kind === "background" || !isExtensionTagKey(key) || (untag && !tagOwnedBy(untag, key))) return denyByPolicy(MAIL_UNTAG);
          if (r.length === 0) return { status: "ok", value: undefined };
          return guard(MAIL_UNTAG, () => tagRequest("remove", key, r), (ok) => mutation(ok.length, () => deps.mail.removeTag(ok, key)), options?.signal, () => reconcile(r, options?.signal));
        },
        move: async (ref, folder, options) => {
          const m = snapshot(ref);
          const f = snapshot(folder);
          return guard(MAIL_MOVE, () => ({ kind: "move" as const, accountId: f.accountId, folderPath: f.path, messageCount: 1 }), ([ok]) => mutation(1, () => deps.mail.move(ok!, f)), options?.signal, () => reconcile([m], options?.signal));
        },
        createFolder: async (parent, name, options) => {
          const p = snapshot(parent);
          const n = String(name);
          return guard(MAIL_CREATE_FOLDER, () => ({ kind: "createFolder" as const, accountId: p.accountId, parentPath: p.path, name: n }), () => mutation(1, () => deps.mail.createFolder(p, n)), options?.signal);
        },
        open: async (ref, options) => {
          const m = snapshot(ref);
          return guard(MAIL_OPEN, () => ({ kind: "open" as const, messageCount: 1 }), ([ok]) => deps.opener.open(ok!), options?.signal, () => reconcile([m], options?.signal));
        },
        showTagFolder: async (tagKey, options) => {
          const key = String(tagKey);
          if (isRevoked()) return revokedDenial(MAIL_SHOW_TAG_FOLDER);
          // Only the extension's own tag folders: the policy table cannot widen this (as for removal).
          if (!isExtensionTagKey(key)) return denyByPolicy(MAIL_SHOW_TAG_FOLDER);
          return guard(MAIL_SHOW_TAG_FOLDER, () => ({ kind: "open" as const, messageCount: 0 }), () => deps.opener.showTagFolder(key), options?.signal);
        },
      },
      mcp: guardedMcp({ context, deps, logger, isRevoked, decide, guard }),
    };
    // The facade is frozen as well: a module cannot swap `mail`, `mcp` or `decide` on a shared instance.
    Object.freeze(actions.mail);
    Object.freeze(actions.mcp);
    const scope: ActionsScope = Object.freeze({
      actions: Object.freeze(actions),
      revoke: () => {
        ownRevoked = true;
        unwatchParent?.();
        notifyRevoked();
      },
      child: () => make(context, isRevoked, onRevoked, restriction, untag, tracked, asker),
    });
    minted.set(scope.actions, { scope, kind: context.kind });
    return scope;
  };

  return {
    interactive: () => make({ kind: "interactive" }).actions,
    // Workflow and module scopes are tracked (AC-CONS-15); the shell's `interactive()` and Clear all's own `untagScope` are not.
    forWorkflow: (workflowId) => make({ kind: "background", workflowId }, undefined, undefined, undefined, undefined, true).actions,
    interactiveScope: (asks) => make({ kind: "interactive" }, undefined, undefined, undefined, undefined, true, asks ?? confirmation),
    clearProjectionActions: () => make({ kind: "cleanup" }, () => !deps.latch?.held()).actions,
    untagScope: (tagKeys) => make({ kind: "cleanup" }, undefined, undefined, undefined, Object.freeze(tagKeys.map(String))),
    workflowScope: (workflowId, restriction) => make({ kind: "background", workflowId }, undefined, undefined, restriction ? { ...restriction, refs: structuredClone(restriction.refs) } : undefined, undefined, true),
    owns: (actions, kind) => minted.has(actions) && (kind === undefined || minted.get(actions)!.kind === kind),
    delegate: (actions) => {
      const scope = minted.get(actions)?.scope;
      if (scope === undefined) throw new Error("no_authority: these actions were not minted by this host");
      return scope.child();
    },
  };
}

export { toolGate, deniedToolResult } from "./tool-gate";
