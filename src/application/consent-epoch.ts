// The consent epoch of one background session (S25): a synchronous, append-only log of what can take consent away from a workflow grant. A removed
// permission is logged by `PermissionWatcher` the moment `permissions.onRemoved` is delivered, before any await; a saved or removed generative
// model is logged with the signature configured now. A grant records the generation it was activated under; anything logged after that which it
// depends on supersedes it for good, even when the permission is granted again before any handler ran: only a new grant is consent again.
import type { ModelSignature } from "./endpoint-setup";
import { sameModelSignature } from "./endpoint-setup";
import { TAG_PERMISSIONS } from "./projection-service";

/** Why a grant no longer applies. */
export type ConsentChange = "permission_removed" | "endpoint_permission_removed" | "model_changed";

/** What a grant depends on: the tag permissions (every grant names a tag), its endpoint's host permission and its model. */
interface ConsentDependencies {
  origin?: string;
  destination: ModelSignature;
}

/**
 * Whether a removed pattern covers `pattern`: the same pattern, every site (`<all_urls>`, or host and scheme `*`), or every host of the same
 * scheme (host `*`, path `/*`, scheme `https` or `http`). Complete only under an assumption: `pattern` is a literal-host origin as
 * `originPattern` builds it, and every pattern the extension can hold, and so lose, is one of these shapes: such an origin, or one of the
 * manifest's broad `optional_host_permissions`. A wildcard-subdomain or path-limited pattern would be neither; `consent-epoch.test.ts` checks
 * the manifest for one.
 */
export function patternCovers(removed: string, pattern: string): boolean {
  if (removed === pattern || removed === "<all_urls>" || removed === "*://*/*") return true;
  const scheme = /^(https?):\/\/\*\/\*$/.exec(removed)?.[1];
  return scheme !== undefined && pattern.startsWith(`${scheme}://`);
}

const sameModel = (a: ModelSignature | null, b: ModelSignature | null): boolean => (a === null || b === null ? a === b : sameModelSignature(a, b));

/**
 * Bounded: not every change is kept, only what decides whether a grant is superseded. For the tag permissions the latest removal; per removed origin
 * pattern its latest removal (as many as there are distinct patterns); for the model the latest change and the latest one to another signature
 * than that. "Is there a change after generation g that takes a dependency away" has the same answer as over the full log; when several kinds of
 * change apply, the reason is the first of permission, endpoint, model.
 */
export class ConsentEpoch {
  /** Identifies this background session: a generation is meaningful only within the session that counted it. */
  readonly session: string = crypto.randomUUID();
  #generation = 0;
  /** The latest removal that included a tag permission (0: none). */
  #tagRemoved = 0;
  readonly #origins = new Map<string, number>();
  /** The latest model change, and the latest change to a signature other than that one's (0: none). */
  #model: { generation: number; signature: ModelSignature | null } | undefined;
  #otherModel = 0;

  generation(): number {
    return this.#generation;
  }

  /** How many changes are kept (bounded by the number of distinct removed origin patterns, plus three). */
  get size(): number {
    return (this.#tagRemoved > 0 ? 1 : 0) + this.#origins.size + (this.#model === undefined ? 0 : 1) + (this.#otherModel > 0 ? 1 : 0);
  }

  /** Synchronous: call it in the `permissions.onRemoved` listener before anything awaits. */
  permissionsRemoved(permissions: readonly string[], origins: readonly string[]): void {
    const generation = ++this.#generation;
    if (permissions.some((p) => TAG_PERMISSIONS.includes(p))) this.#tagRemoved = generation;
    for (const origin of origins) this.#origins.set(String(origin), generation);
  }

  /** A generative configuration was saved or removed; `now` is what is configured afterwards. */
  modelChanged(now: ModelSignature | undefined): void {
    const signature = now === undefined ? null : { ...now };
    const generation = ++this.#generation;
    // The previous latest is the latest change to another signature than this one (and later than any such before it).
    if (this.#model !== undefined && !sameModel(this.#model.signature, signature)) this.#otherModel = this.#model.generation;
    this.#model = { generation, signature };
  }

  /**
   * A change after generation `since` of session `session` that takes away something `dependencies` need, or `undefined`. A generation of
   * another (earlier) session counts as before everything logged in this one.
   */
  changedSince(session: string, since: number, dependencies: ConsentDependencies): ConsentChange | undefined {
    const from = session === this.session ? since : 0;
    if (this.#tagRemoved > from) return "permission_removed";
    const origin = dependencies.origin;
    if (origin !== undefined) for (const [pattern, generation] of this.#origins) if (generation > from && patternCovers(pattern, origin)) return "endpoint_permission_removed";
    const model = this.#model;
    if (model === undefined || model.generation <= from) return undefined;
    // The latest change names another model; or it names this one, and a change to another one came after `from` too.
    return !sameModel(model.signature, dependencies.destination) || this.#otherModel > from ? "model_changed" : undefined;
  }
}
