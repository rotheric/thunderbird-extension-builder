import type { LogLevel, Logger } from "../domain";

export interface LogEntry {
  level: LogLevel;
  message: string;
  fields?: Record<string, unknown>;
}

export const REDACTED = "[redacted]";
// `code` only as the whole key (the OAuth authorization code): `errorCode` or `statusCode` name no secret.
const SENSITIVE_KEY = /api[-_]?key|token|secret|password|passwd|authorization|credential|bearer|cookie|x-api-key|code[-_]?verifier|^code$/i;
// Credential shapes inside free text (spec Decision 9). ONE list of credential names feeds every name form: header
// `Name: value`, assignment `name=value`, quoted JSON `"name": "value"` (also JS-ish single quotes, and JSON escaped
// inside another string: `\"name\":\"value\"`), YAML-ish `name: value`, and URL query parameters. The name may be quoted
// or glued to other text (`my_access_token`): a credential next to other text must not survive, and over-redacting is the
// safe error. A name is only ever acted on when a `:`/`=` separator and a value follow it, so ordinary prose that merely
// mentions "token" or "key" (or `tokenizer: fast`, `monkey=1`) is left alone.
const CREDENTIAL_NAMES: { name: string; wholeLine?: boolean }[] = [
  // The value may hold spaces and `;` (`Basic abc`, `Digest a="b", c="d"`, `a=b; c=d`): the whole value goes.
  { name: String.raw`(?:proxy-)?authorization`, wholeLine: true },
  { name: String.raw`(?:set-)?cookie`, wholeLine: true },
  { name: String.raw`api[-_]?key` },
  { name: String.raw`(?:access|refresh|id)[-_]?token` },
  { name: "token" },
  { name: String.raw`(?:client[-_]?)?secret` },
  { name: "password" },
  { name: "passwd" },
  { name: "credentials?" },
  { name: "bearer" },
  // The PKCE verifier of an OAuth exchange.
  { name: String.raw`code[-_]?verifier` },
];
// Ambiguous as a bare word, credentials as a URL query parameter (`code`: the OAuth authorization code of a callback or a form-encoded exchange;
// as free text it would also take JSON-RPC error codes and every `statusCode`).
const QUERY_ONLY_NAMES = ["key", "apikey", "auth", "sig", "signature", "code"];
const namesOf = (wholeLine: boolean) => CREDENTIAL_NAMES.filter((n) => Boolean(n.wholeLine) === wholeLine).map((n) => n.name).join("|");
const SEP = String.raw`(\\*["']?\s*[:=]\s*)`;
// A quoted value: escaped quotes (JSON serialized once more inside a string, at any depth), then "..." and '...' that may hold
// escaped quotes. An escaped value opens with N backslashes and a quote and closes at the same N backslashes and quote with no
// further backslash before them: a quote of the value itself is escaped once more (2N+1 backslashes), so it never closes it,
// whatever the depth (up to 15 backslashes, five serializations; the bound keeps the scan linear). A value that ends in a backslash
// may run on past its closer: over-redacting is the safe error.
const QUOTED = String.raw`(?<bs>\\{1,15})(?<q>["'])(?:(?!(?<!\\)\k<bs>\k<q>).)*(?<!\\)\k<bs>\k<q>|"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'`;
// A bare value, or a quoted one that was cut off before its closing quote.
const BARE = String.raw`(?:\\*["'])?[^\s"',;&]+`;
const SENSITIVE_TEXT: [RegExp, string][] = [
  [new RegExp(String.raw`(${namesOf(true)})${SEP}(?:${QUOTED}|[^\r\n]*)`, "gi"), `$1$2${REDACTED}`],
  [new RegExp(String.raw`(${namesOf(false)})${SEP}(?:${QUOTED}|${BARE})`, "gi"), `$1$2${REDACTED}`],
  [/(Bearer\s+)[^\s"',;]+/gi, `$1${REDACTED}`],
  [new RegExp(String.raw`([?&](?:${namesOf(false)}|${QUERY_ONLY_NAMES.join("|")})=)[^&\s"']+`, "gi"), `$1${REDACTED}`],
  [/sk-[A-Za-z0-9_.~+/=-]{4,}/g, REDACTED],
  [/tbas-bearer-[A-Za-z0-9_-]+/g, REDACTED],
];

// Credentials in a URL's userinfo (`scheme://user:secret@host`, the user name possibly empty: `scheme://:secret@host`). Scheme, user and secret hold no whitespace, so each
// whitespace-delimited token is handled alone, and only up to its last `@` (a secret needs one after it). The scheme is
// anchored at the start of its run of scheme characters, so no start position rescans text an earlier one covered: the
// scan is linear in the text (a free-form `[a-z][a-z0-9+.-]*` prefix tried at every letter is quadratic on a long run of letters).
const URL_USERINFO = /(?<![a-z0-9+.-])([a-z0-9+.-]+:\/\/[^\s/:@]*:)[^\s@]+@/gi;

function redactUrlUserinfo(text: string): string {
  if (!text.includes("://")) return text;
  return text.replace(/\S+/g, (token) => {
    const at = token.lastIndexOf("@");
    if (at < 0 || !token.includes("://")) return token;
    return token.slice(0, at + 1).replace(URL_USERINFO, `$1${REDACTED}@`) + token.slice(at + 1);
  });
}

export function redactText(text: string): string {
  return redactUrlUserinfo(SENSITIVE_TEXT.reduce((acc, [re, to]) => acc.replace(re, to), text));
}

/**
 * Deep, cycle-safe copy with credentials removed: by key name (the value of a credential-named key is dropped), and by
 * shape inside strings (spec Decision 9). Strings are redacted wherever they occur, so object keys (the redacted key is
 * what is emitted) and `Error.name` / `Error.message` are covered as well as values. An Error is reduced to its redacted
 * `name` and `message`; its `stack` (which repeats the message) and other own properties are never emitted.
 */
export function redact(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return redactText(value);
  if (typeof value !== "object" || value === null) return typeof value === "function" || typeof value === "symbol" ? String(typeof value) : value;
  if (value instanceof Error) return { name: redactText(String(value.name)), message: redactText(String(value.message)) };
  if (seen.has(value)) return "[circular]";
  if (depth >= 6) return "[truncated]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((candidate) => redact(candidate, depth + 1, seen));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [redactText(k), SENSITIVE_KEY.test(k) ? REDACTED : redact(v, depth + 1, seen)]));
}

const ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

/**
 * A `Logger` that redacts message and fields before they reach the sink.
 *
 * Structured fields are the primary guard: a field whose key names a credential is dropped whole, whatever its value
 * (object, array, string). Redaction of free text (the message, and string values and keys inside fields) is
 * best-effort: it recognises the common credential shapes (see `SENSITIVE_TEXT`) but cannot know a bare secret with no
 * name or recognisable prefix. Put credentials in a field named for what they are, never into a message.
 */
export function createLogger(options: { sink: (entry: LogEntry) => void; minLevel?: LogLevel }): Logger {
  const min = ORDER[options.minLevel ?? "info"];
  const emit = (level: LogLevel) => (message: string, fields?: Record<string, unknown>) => {
    if (ORDER[level] < min) return;
    const entry: LogEntry = { level, message: redactText(message) };
    if (fields) entry.fields = redact(fields) as Record<string, unknown>;
    options.sink(entry);
  };
  return { debug: emit("debug"), info: emit("info"), warn: emit("warn"), error: emit("error") };
}
