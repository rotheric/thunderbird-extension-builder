import type { McpAuthConfig } from "./mcp";

/**
 * Display rule for the address a consent surface shows (invariant (xvii): what is shown is at least what the authorisation binds, and never a credential).
 * A query parameter whose NAME contains a credential-like fragment, or whose VALUE looks like an opaque token (20 or more URL-safe characters with no
 * space), is shown as `[redacted]`; so is a PATH SEGMENT that looks like an opaque token or has a known token shape (`bot<token>`, `sk-...`, `xoxb-...`,
 * `ghp_...`, ...): some APIs carry the credential in the path (`/bot123:ABC.../sendMessage`). Every other value is shown; in particular a SHORT value (under 20
 * characters) of a parameter whose name is not credential-like, and a short or ordinary path segment, is shown as it is: the rule cannot tell it from a
 * setting, and a credential that short under such a name is not protected by this display (keep credentials in the credential fields). The pairs are in the
 * canonical order of the consent key (stable by name). Redaction hides a value, so two addresses that differ only in a redacted value (in the query OR in
 * the path) are told apart by a FINGERPRINT the binding itself carries (an HMAC-SHA-256 under a per-install random key, `keyedFingerprint`: it names the
 * whole address without revealing it, and cannot be guessed offline from a short secret, which an unkeyed digest could).
 */
const CREDENTIAL_NAME = /key|token|secret|sig|auth|pass|pwd|cred|bearer|session|jwt|code|sas|otp|nonce|ticket/i;
const OPAQUE_VALUE = /^[A-Za-z0-9._~+/=-]{20,}$/;
/** A path segment may also carry `:` (`bot<id>:<secret>`). */
const OPAQUE_SEGMENT = /^[A-Za-z0-9._~+/=:-]{20,}$/;
/** Token shapes that are credentials whatever their length: Telegram `bot<id>:<secret>`, OpenAI-style `sk-`, Slack `xox?-`, GitHub `gh?_`, GitLab `glpat-`, AWS `AKIA`. */
const TOKEN_SHAPE = /^(?:bot[0-9]+:|bot(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{8,}$|sk-|xox[abprs]-|gh[pousr]_|glpat-|AKIA[0-9A-Z]{8})/;

export const REDACTED = "[redacted]";

/** The query as shown: canonical order, credential-like values redacted, the rest percent-encoded so the text is unambiguous. `""` when there is none. */
export function displayQuery(search: string): string {
  const params = new URLSearchParams(search);
  const pairs = [...params.entries()].map((pair, index) => ({ pair, index }));
  pairs.sort((a, b) => (a.pair[0] < b.pair[0] ? -1 : a.pair[0] > b.pair[0] ? 1 : a.index - b.index));
  return pairs.map(({ pair: [name, value] }) => `${encodeURIComponent(name)}=${CREDENTIAL_NAME.test(name) || OPAQUE_VALUE.test(value) ? REDACTED : encodeURIComponent(value)}`).join("&");
}

/** The path as shown: each segment that looks like a credential is `[redacted]`, the rest is kept (already percent-encoded by the URL parser). */
export function displayPath(pathname: string): string {
  return pathname
    .split("/")
    .map((segment) => {
      let text = segment;
      try {
        text = decodeURIComponent(segment);
      } catch {
        /* an undecodable segment is judged as it is */
      }
      return OPAQUE_SEGMENT.test(text) || TOKEN_SHAPE.test(text) ? REDACTED : segment;
    })
    .join("/");
}

/** An address as a confirmation shows it: origin with port, path (credential-like segments redacted), and the query with credential-like values redacted. */
export function describeAddress(url: string): string {
  try {
    const u = new URL(url);
    const query = displayQuery(u.search);
    return `${u.origin}${displayPath(u.pathname)}${query === "" ? "" : `?${query}`}${u.hash === "" ? "" : "#[fragment]"}`;
  } catch {
    return "(unreadable address)";
  }
}

/** The authentication of an MCP server as a confirmation says it (configuration only: header NAMES, never a value). */
export function describeAuth(auth: McpAuthConfig): string {
  switch (auth.kind) {
    case "none":
      return "none";
    case "header":
      return `header (${auth.headerNames.map((n) => JSON.stringify(n)).join(", ") || "no name"})`;
    case "bearer":
      return "bearer token";
    case "oauth":
      return `OAuth sign-in${auth.clientId === undefined ? "" : `, client ${JSON.stringify(auth.clientId)}`}${auth.scope === undefined ? "" : `, scope ${JSON.stringify(auth.scope)}`}`;
  }
}

const hex = (bytes: ArrayBuffer): string => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * The per-install secret that keys every fingerprint of a consent surface (32 random bytes, kept in `storage.local`, wiped by "Clear all local data" together
 * with the consents it protects, regenerated when absent). It is never shown, sent or logged.
 */
export type FingerprintKey = () => Promise<Uint8Array>;

/**
 * HMAC-SHA-256 of `text` under `key`, as lower-case hex cut to `length` characters (a fingerprint: it names a value without revealing it, and without the key
 * it cannot be checked against a guess, so a short secret in the address is not brute-forceable from the fingerprint). Equal inputs under the same key give equal
 * fingerprints (the consent key is stable within an install); another install's key gives another fingerprint.
 */
export async function keyedFingerprint(text: string, key: Uint8Array, length = 32): Promise<string> {
  const hmacKey = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", hmacKey, new TextEncoder().encode(text))).slice(0, length);
}

/**
 * SHA-256 of `text` as lower-case hex, cut to `length` characters. UNKEYED: only for a value that is neither shown nor stored and holds no guessable secret
 * (the revision token a settings page carries back to the background); anything a consent surface shows or a record keeps goes through `keyedFingerprint`.
 */
export async function digestOf(text: string, length = 32): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).slice(0, length);
}
