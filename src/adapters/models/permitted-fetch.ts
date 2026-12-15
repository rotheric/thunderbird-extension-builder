// Invariant E1 for the model transport: every model, agent and embedding request (the dimension probe included) goes through a
// `fetch` wrapped here, so a request to an origin whose host permission is not granted is never sent. The composition root wraps
// the `fetch` it hands to every model client; the check itself is the shared `hostPermitted`.
import { ModelError, hostPermitted, type OriginPermissions, type ProviderKind } from "../../domain";
import type { FetchFn } from "./retrying-fetch";

/** The refusal of a request whose origin is not allowed: the `permission_denied` kind, nothing was sent. */
export const permissionDenied = (provider: ProviderKind, pattern: string | undefined): ModelError =>
  new ModelError({
    kind: "permission_denied",
    provider,
    message: `access to ${pattern ?? "this address"} is not allowed; nothing was sent`,
    hint: "allow access to the endpoint in the settings",
  });

/** `base` guarded by the host permission of each request's own origin. */
export const permittedModelFetch = (base: FetchFn, origins: Pick<OriginPermissions, "has">, provider: ProviderKind): FetchFn =>
  hostPermitted(base, { origins, denied: (pattern) => permissionDenied(provider, pattern) });
