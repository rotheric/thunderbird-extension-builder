/**
 * Which model / embedding endpoint URLs the extension will send mail-derived text and credentials to. `https` is accepted
 * for any host; plain `http` only for the loopback hosts the optional host permissions in the permission table of
 * docs/compatibility.md cover (`http://localhost/*`, `http://127.0.0.1/*`, `http://[::1]/*`): exactly `localhost`,
 * `127.0.0.1` and `[::1]`. Other loopback addresses (`127.0.0.2`, ...) are refused: no documented permission covers them.
 * Anything else, and any URL that carries userinfo (`user:pw@host`, which also feeds the "localhost@evil.org" trick), is refused.
 * The host is judged on what `URL` parsed, never on the text before it, so `http://localhost@evil.org` is `evil.org`.
 */
export function endpointUrlProblem(text: string): string | undefined {
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return "baseUrl must be an http(s) URL";
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "baseUrl must be an http(s) URL";
  if (u.username !== "" || u.password !== "") return "baseUrl must not contain credentials (user:password@host)";
  if (!isLiteralHost(u.hostname)) return "baseUrl must name one literal host: wildcards, empty or trailing-dot hosts, percent-encodings and IPv6 zone ids are not allowed";
  if (u.protocol === "http:" && !isLoopbackHost(u.hostname)) return `baseUrl must use https unless the host is localhost, 127.0.0.1 or [::1] (plain http would send your mail text and API key unencrypted to ${u.hostname})`;
  return undefined;
}

/** True when `text` is an endpoint URL the extension may call (see `endpointUrlProblem`). */
export const isAllowedEndpointUrl = (text: string): boolean => endpointUrlProblem(text) === undefined;

/**
 * A host that names exactly one machine and cannot widen a match pattern: dot-separated non-empty labels of `[a-z0-9_-]` (what `URL`
 * leaves of a domain after lower-casing and punycode: an IDN arrives as `xn--...`), or a bracketed IPv6 literal of `[0-9a-f:.]`
 * (a zone id's `%` is not in it). `*` (the match-pattern wildcard), `%`, an empty label (leading, doubled or TRAILING dot) and
 * anything else are refused. `URL` itself accepts `*` and a trailing dot in a host, so the check is ours.
 */
const LITERAL_HOST = /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*|\[[0-9a-f:.]+\])$/;
export const isLiteralHost = (hostname: string): boolean => LITERAL_HOST.test(hostname);

const PLAIN_HTTP_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isLoopbackHost(hostname: string): boolean {
  return PLAIN_HTTP_HOSTS.has(hostname);
}

/**
 * The host-permission match pattern that covers `url`'s origin: `scheme://host/*`. Firefox match patterns cannot carry a port
 * (https://developer.mozilla.org/docs/Mozilla/Add-ons/WebExtensions/Match_patterns), so the pattern covers the host on every
 * port: that is the narrowest origin the platform can express, and it is what the permission table's optional host
 * patterns (any https host, plus http for localhost, 127.0.0.1 and [::1]) admit. `undefined` for a URL the
 * endpoint rule refuses, so a permission is never requested for an address the extension would not call.
 */
export function originPattern(url: string): string | undefined {
  if (endpointUrlProblem(url) !== undefined) return undefined;
  const u = new URL(url);
  return buildOriginPattern(u.protocol, u.hostname);
}

/**
 * The one place a host-permission pattern is assembled. Defensive: a host that is not one literal host (a `*` above all) never
 * becomes a pattern, whatever the caller validated before, so no path can request a wildcard origin.
 */
export function buildOriginPattern(protocol: string, hostname: string): string {
  if (hostname.includes("*") || !isLiteralHost(hostname)) throw new Error("a host-permission pattern is built from one literal host only");
  return `${protocol}//${hostname}/*`;
}

/**
 * True for exactly the match patterns `originPattern` builds: `https://<one literal host>/*`, or `http://` with one of the loopback hosts. The
 * narrowest point before `browser.permissions` is asked for, tested for or told to drop an origin: anything else (an all-hosts or any-scheme pattern, `<all_urls>`,
 * a wildcard subdomain, a path other than the bare origin) is not a pattern this extension ever builds.
 */
export function isEndpointOriginPattern(pattern: string): boolean {
  const m = /^(https?):\/\/([^/]+)\/\*$/.exec(pattern);
  if (m === null) return false;
  const host = m[2]!;
  return isLiteralHost(host) && (m[1] === "https" || PLAIN_HTTP_HOSTS.has(host));
}

/** True when `url` points at this machine (`localhost`, `127.0.0.1`, `[::1]`): what is sent there does not leave the computer. */
export function isLoopbackUrl(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** The endpoint a provider uses when no `baseUrl` is configured (OpenAI and Anthropic are cloud endpoints; Ollama is local). */
export const PROVIDER_DEFAULT_ENDPOINTS: Readonly<Record<"ollama" | "openai" | "anthropic", string>> = Object.freeze({
  ollama: "http://localhost:11434/v1",
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
});
