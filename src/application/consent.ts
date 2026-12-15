/**
 * The identity of the destination a user consented to (invariant E2): which embedding provider and endpoint, and which model.
 * It is the embedding space's `providerId` (provider kind, origin, path and a digest of the query) and `modelId`, joined: the
 * dimension is a property of the model and is not part of what the user reviewed. The wizard's review shows it, confirmation
 * carries it back, the future-indexing opt-in stores it, and every new-mail event compares it with the configuration now.
 */
export const consentKey = (providerId: string, modelId: string): string => `${providerId}\u0000${modelId}`;

/** What the review step shows and the opt-in is bound to. */
export interface EmbeddingDestination {
  /** `consentKey` of the configuration. */
  key: string;
  /** The host-permission pattern of the endpoint. */
  origin?: string;
  /** True when the endpoint is on this computer. */
  local: boolean;
}

/** Thrown when the embedding configuration is no longer the destination a caller was told about; nothing was sent to it. */
export class DestinationChangedError extends Error {
  override readonly name = "DestinationChangedError";
  constructor() {
    super("the embedding endpoint changed after it was reviewed; nothing was sent");
  }
}
