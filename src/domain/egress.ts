import { originPattern } from "./endpoint";
import type { OriginPermissions } from "./platform";

/** The shape of `fetch` the extension's transports use. */
type EgressFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const urlOf = (input: RequestInfo | URL): string => (typeof input === "string" ? input : input instanceof URL ? input.href : input.url);

interface HostPermittedOptions {
  /** `browser.permissions` for hosts: only `has` is used. A rejecting `has` is a refusal. */
  origins: Pick<OriginPermissions, "has">;
  /**
   * The match pattern a request must be covered by (`undefined`: none, which is a refusal). Default: the pattern of the request's own
   * URL. Both transports use the default: a model request needs its provider's origin, and an MCP request needs the origin it goes to,
   * so an OAuth request to an MCP server's authorization server needs that origin's own permission, never the server's (AC-HARD-3).
   */
  patternOf?: (url: string) => string | undefined;
  /** The typed refusal of the transport (`ModelError` or `McpError`, both `permission_denied`). Thrown instead of calling `base`. */
  denied: (pattern: string | undefined, url: string) => Error;
}

/**
 * Egress invariant E1 (docs/architecture.md, "Egress and consent invariants"): the one place that turns "this origin is not
 * allowed (any more)" into "nothing is sent". It wraps a `fetch`: before EVERY request it asks `origins.has` for the pattern the
 * request needs; a missing permission throws the transport's `permission_denied` error and `base` is never called, so a revoked
 * origin sees no request at all, whichever feature (model, agent, embedding with its dimension probe, MCP with its OAuth
 * refresh) and whichever job (new, resumed, rebuilt) asks. The check is made per request, not per client or per job, so a
 * permission withdrawn while a client is held (a paused job, an open session) is honoured by the next request.
 */
export function hostPermitted<F extends EgressFetch>(base: F, options: HostPermittedOptions): F {
  const patternOf = options.patternOf ?? originPattern;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    const pattern = patternOf(url);
    let granted = false;
    if (pattern !== undefined) granted = await options.origins.has(pattern).then((value) => value === true, () => false);
    if (!granted) throw options.denied(pattern, url);
    // The request's own signal, asked again after the permission read (an await): work that was stopped meanwhile (a cancel, a timeout, a clear
    // that aborted its controller) sends nothing, whatever the base transport does with an aborted signal.
    init?.signal?.throwIfAborted();
    return base(input, init);
  }) as F;
}
