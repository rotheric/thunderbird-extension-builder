import { displayQuery, type ProviderKind } from "../domain";

/** The provider names the pages show. */
export const PROVIDER_LABELS: Readonly<Record<ProviderKind, string>> = Object.freeze({
  ollama: "Ollama (local)",
  "openai-compatible": "OpenAI-compatible endpoint",
  openai: "OpenAI",
  anthropic: "Anthropic",
});

/** What a `consentKey` names, taken from the key alone (it carries no credential: the query is only a digest). `undefined` fields: the key is not of the usual shape. */
interface DestinationParts {
  provider?: string;
  model: string;
  /** Scheme, host and port. */
  origin?: string;
  /** The path of the endpoint (without the trailing `/embeddings` the key strips). */
  path?: string;
  /** The SHA-256 digest of the canonical query, when the address has one. */
  queryFingerprint?: string;
}

const QUERY_MARK = "#query-sha256=";

function parseDestinationKey(key: string): DestinationParts {
  const nul = key.indexOf("\u0000");
  const providerId = nul < 0 ? key : key.slice(0, nul);
  const model = nul < 0 ? "" : key.slice(nul + 1);
  const colon = providerId.indexOf(":");
  if (colon <= 0) return { model };
  const provider = providerId.slice(0, colon);
  const rest = providerId.slice(colon + 1);
  const mark = rest.indexOf(QUERY_MARK);
  const endpoint = mark < 0 ? rest : rest.slice(0, mark);
  const queryFingerprint = mark < 0 ? undefined : rest.slice(mark + QUERY_MARK.length);
  try {
    const url = new URL(endpoint);
    return { provider, model, origin: url.origin, path: endpoint.slice(url.origin.length) || "/", ...(queryFingerprint === undefined ? {} : { queryFingerprint }) };
  } catch {
    return { provider, model };
  }
}

const labelOf = (provider: string | undefined): string => (provider === undefined ? "unknown" : (PROVIDER_LABELS as Record<string, string>)[provider] !== undefined ? `${(PROVIDER_LABELS as Record<string, string>)[provider]} (${provider})` : provider);

/**
 * The destination a consent key binds, as the review shows it: provider (name and id), model, the full origin with its port, the path, and the
 * query with credential-like values redacted (`url` is the address the configuration holds: only its query is read from it) and the fingerprint of the
 * whole query. Two keys that differ in any of those produce different lines (property-tested), and no line carries a credential.
 */
export function describeDestination(key: string, url?: string): string[] {
  const p = parseDestinationKey(key);
  if (p.origin === undefined) return [`Destination: ${JSON.stringify(key)}`];
  let query = "";
  if (p.queryFingerprint !== undefined && url !== undefined) {
    try {
      query = displayQuery(new URL(url).search);
    } catch {
      query = "";
    }
  }
  return [
    `Provider: ${labelOf(p.provider)}`,
    `Model: ${JSON.stringify(p.model)}`,
    `Server: ${p.origin}`,
    `Path: ${p.path}`,
    p.queryFingerprint === undefined ? "Query: none" : `Query: ${query === "" ? "(not shown)" : `?${query}`} (fingerprint ${p.queryFingerprint})`,
  ];
}

/** The same destination as ONE line (the settings label of future indexing). */
export function summarizeDestination(key: string): string {
  const p = parseDestinationKey(key);
  if (p.origin === undefined) return `destination ${JSON.stringify(key)}`;
  return `${labelOf(p.provider)}, model ${JSON.stringify(p.model)}, at ${p.origin}${p.path}${p.queryFingerprint === undefined ? "" : `, query fingerprint ${p.queryFingerprint}`}`;
}

/** A generative destination as one line: provider (name and id), model, scheme, host, port and path. The query is never shown, only that there is one. */
export function summarizeModelDestination(signature: { provider: ProviderKind; model: string; endpoint: string | null }): string {
  let where = "an endpoint that cannot be shown";
  if (signature.endpoint !== null) {
    try {
      const url = new URL(signature.endpoint);
      where = `${url.origin}${url.pathname}${url.search === "" ? "" : " (with a query)"}`;
    } catch {
      // keep the neutral wording
    }
  }
  return `${labelOf(signature.provider)}, model ${JSON.stringify(signature.model)}, at ${where}`;
}
