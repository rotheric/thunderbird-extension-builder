// The capture side of the AC-SEC-2 sentinel run: a logger that records every call (as made, and as the redacting logger emits it), a
// `fetch` wrapper that records every request (url, headers, body text), a dump of every IndexedDB database, and the scanner that finds
// fixture body sentinels and credential sentinels in what was captured.
import { createLogger, type LogEntry } from "../../src/application";
import type { Logger } from "../../src/domain";
import { SENTINELS } from "../../scripts/lib/xpi.mjs";

/** The credential sentinels the release checks look for (the build rejects an XPI carrying one). */
export const CREDENTIAL_SENTINELS: readonly string[] = SENTINELS;
/** Every fixture message body carries one of these (`BODY-SENTINEL-<id>`). */
const BODY_SENTINEL = /BODY-SENTINEL-[A-Za-z0-9]+/g;

export const bodySentinelsIn = (text: string): string[] => [...new Set(text.match(BODY_SENTINEL) ?? [])];
export const credentialSentinelsIn = (text: string): string[] => CREDENTIAL_SENTINELS.filter((s) => text.includes(s));

/** JSON that keeps what plain `JSON.stringify` drops or hides: Errors (name, message, stack), typed arrays, Maps, Sets, bigints. */
export function serialize(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack, cause: v.cause };
    if (ArrayBuffer.isView(v)) return Array.from(v as unknown as ArrayLike<number>);
    if (v instanceof Map) return [...v.entries()];
    if (v instanceof Set) return [...v.values()];
    if (typeof v === "bigint") return v.toString();
    return v;
  });
}

export interface CapturedLogs {
  /** The logger to compose with: it records each call as made, then hands it to the product's redacting logger. */
  logger: Logger;
  /** Each call as the code made it (level, message, fields), serialized. */
  calls: string[];
  /** What the redacting logger emitted to its sink, every level. */
  output: LogEntry[];
}

export function captureLogs(): CapturedLogs {
  const calls: string[] = [];
  const output: LogEntry[] = [];
  const redacting = createLogger({ sink: (entry) => output.push(entry), minLevel: "debug" });
  const at = (level: keyof Logger) => (message: string, fields?: Record<string, unknown>) => {
    calls.push(serialize({ level, message, fields }));
    redacting[level](message, fields);
  };
  return { logger: { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") }, calls, output };
}

export interface WireRequest {
  /** `model` or `mcp`: which `fetch` of the composition sent it. */
  via: "model" | "mcp";
  url: string;
  origin: string;
  headers: Record<string, string>;
  body: string;
}

async function bodyText(body: unknown): Promise<string> {
  if (body === undefined || body === null) return "";
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return new TextDecoder().decode(body as ArrayBuffer);
  if (body instanceof Blob) return body.text();
  // A body this recorder cannot read must fail the run, not pass it unscanned.
  throw new Error(`unrecorded request body type ${Object.prototype.toString.call(body)}`);
}

/** Wraps `inner`, recording each request into `into` before it is sent. */
export function recordingFetch(inner: typeof fetch, via: WireRequest["via"], into: WireRequest[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : undefined;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? request?.headers).forEach((v, k) => (headers[k] = v));
    const body = init?.body !== undefined ? await bodyText(init.body) : request ? await request.clone().text() : "";
    into.push({ via, url, origin: new URL(url).origin, headers, body });
    return inner(input, init);
  }) as typeof fetch;
}

/** Every record of every object store of every database of `factory`: `[database/store, key, value]`, serialized. */
export async function dumpIndexedDb(factory: IDBFactory): Promise<Array<{ store: string; key: string; value: string }>> {
  const out: Array<{ store: string; key: string; value: string }> = [];
  const request = <T>(r: IDBRequest<T>) => new Promise<T>((resolve, reject) => ((r.onsuccess = () => resolve(r.result)), (r.onerror = () => reject(r.error))));
  for (const { name } of await factory.databases()) {
    const open = factory.open(name!);
    const db = await new Promise<IDBDatabase>((resolve, reject) => ((open.onsuccess = () => resolve(open.result)), (open.onerror = () => reject(open.error))));
    for (const store of Array.from(db.objectStoreNames)) {
      const os = db.transaction(store).objectStore(store);
      const [keys, values] = await Promise.all([request(os.getAllKeys()), request(os.getAll())]);
      keys.forEach((key, i) => out.push({ store: `${name}/${store}`, key: serialize(key), value: serialize(values[i]) }));
    }
    db.close();
  }
  return out;
}

/** An auth header a credential may travel in: the header, and the exact value, to one origin. */
export interface PermittedCredential {
  origin: string;
  header: string;
  value: string;
}

/**
 * The places a credential sentinel was found in `requests` that are not permitted: anywhere in a URL or a body, and in any header that is
 * not exactly one of `permitted` (that header, that value, to that origin).
 */
export function credentialLeaks(requests: readonly WireRequest[], permitted: readonly PermittedCredential[]): string[] {
  const leaks: string[] = [];
  requests.forEach((r, i) => {
    for (const s of credentialSentinelsIn(r.url)) leaks.push(`#${i} ${r.origin} url carries ${s}`);
    for (const s of credentialSentinelsIn(r.body)) leaks.push(`#${i} ${r.origin} body carries ${s}`);
    for (const [header, value] of Object.entries(r.headers)) {
      if (credentialSentinelsIn(`${header}: ${value}`).length === 0) continue;
      const allowed = permitted.some((p) => p.origin === r.origin && p.header === header && p.value === value);
      if (!allowed) leaks.push(`#${i} ${r.origin} header ${header} carries ${credentialSentinelsIn(value).join(", ")}`);
    }
  });
  return leaks;
}
