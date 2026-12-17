import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { REDACTED, createLogger, redact, redactText, type LogEntry } from "../../src/application";
import { SENTINELS } from "../../scripts/lib/xpi.mjs";

const capture = () => {
  const entries: LogEntry[] = [];
  return { entries, log: createLogger({ sink: (e) => entries.push(e), minLevel: "debug" }) };
};

// Every name `redactText` knows, in the spellings a dump can carry.
const CRED_NAMES = ["access_token", "refresh_token", "id_token", "token", "api_key", "apiKey", "x-api-key", "password", "passwd", "secret", "client_secret", "credentials", "authorization", "Authorization", "cookie", "set-cookie", "code_verifier"];

describe("Logger redaction (spec Decision 9)", () => {
  it("never lets a test sentinel credential reach the sink, in a message, a field value or a key-named field", () => {
    const { entries, log } = capture();
    for (const s of SENTINELS) {
      log.info(`calling with ${s}`, { note: `Authorization: Bearer ${s}`, apiKey: s, nested: { list: [s, { token: s }], url: `https://x.test/?key=${s}` }, error: new Error(`failed with ${s}`) });
    }
    expect(JSON.stringify(entries)).not.toMatch(new RegExp(SENTINELS.join("|")));
    expect(entries).toHaveLength(SENTINELS.length);
  });

  it("property: no sentinel survives in any string, at any depth", () => {
    const { entries, log } = capture();
    fc.assert(
      fc.property(fc.constantFrom(...SENTINELS), fc.string(), fc.string(), fc.jsonValue(), (s, pre, post, extra) => {
        entries.length = 0;
        log.warn(`${pre}${s}${post}`, { text: `${pre}${s}${post}`, extra, arr: [`${s}`] });
        expect(JSON.stringify(entries)).not.toContain(s);
      }),
    );
  });

  it("filters by level, keeps harmless fields, and survives cycles", () => {
    const entries: LogEntry[] = [];
    const log = createLogger({ sink: (e) => entries.push(e), minLevel: "warn" });
    log.info("hidden");
    const cyc: Record<string, unknown> = { a: 1 };
    cyc.self = cyc;
    log.error("shown", { count: 3, cyc });
    expect(entries).toEqual([{ level: "error", message: "shown", fields: { count: 3, cyc: { a: 1, self: "[circular]" } } }]);
    expect(redact({ password: "p", ok: "fine" })).toEqual({ password: "[redacted]", ok: "fine" });
  });

  it("redacts sentinels used as object keys (the redacted key is what is emitted), at any depth, in arrays and in Errors' fields", () => {
    const { entries, log } = capture();
    for (const s of SENTINELS) {
      log.info("keys", { [s]: "value", nested: { [`pre ${s} post`]: 1, deeper: [{ [s]: { [s]: 2 } }] } });
      const fields = entries.at(-1)!.fields as { nested: { deeper: [Record<string, unknown>] } } & Record<string, unknown>;
      expect(JSON.stringify(entries)).not.toContain(s);
      expect(Object.keys(fields)).toEqual([REDACTED, "nested"]);
      expect(Object.keys(fields.nested)).toEqual([`pre ${REDACTED} post`, "deeper"]);
      expect(Object.keys(fields.nested.deeper[0])).toEqual([REDACTED]);
    }
    expect(redact({ ok: 1, [SENTINELS[0]!]: 2 })).toEqual({ ok: 1, [REDACTED]: 2 });
  });

  it("redacts sentinels in Error.name and Error.message, also for errors nested in objects and arrays, and for subclass names", () => {
    const { entries, log } = capture();
    class CustomError extends Error {
      override name = "CustomError";
    }
    for (const s of SENTINELS) {
      const named = new Error("plain message");
      named.name = `Auth-${s}`;
      const both = new TypeError(`bad ${s}`);
      both.name = s;
      const sub = new CustomError(`Authorization: Bearer ${s}`);
      log.error(`failed ${s}`, { error: named, list: [both, { inner: sub }] });
    }
    const text = JSON.stringify(entries);
    for (const s of SENTINELS) expect(text).not.toContain(s);
    expect(entries[0]!.fields).toEqual({
      error: { name: `Auth-${REDACTED}`, message: "plain message" },
      list: [{ name: REDACTED, message: `bad ${REDACTED}` }, { inner: { name: "CustomError", message: `Authorization: ${REDACTED}` } }],
    });
  });

  it("property: a sentinel as a key, an error name or an error message never reaches the sink", () => {
    const { entries, log } = capture();
    fc.assert(
      fc.property(fc.constantFrom(...SENTINELS), fc.string(), fc.string(), (s, pre, post) => {
        entries.length = 0;
        const e = new Error(`${pre}${s}${post}`);
        e.name = `${pre}${s}`;
        log.warn("x", { [`${pre}${s}${post}`]: { [s]: [e] } });
        expect(JSON.stringify(entries)).not.toContain(s);
      }),
    );
  });

  // Credential-bearing shapes of free text: each builds a string around a generated secret.
  const SHAPES: [string, (secret: string) => string][] = [
    ["Authorization Bearer", (s) => `Authorization: Bearer ${s}`],
    ["Authorization Basic", (s) => `Authorization: Basic ${s}`],
    ["Authorization Digest", (s) => `Authorization: Digest username="u", nonce="n", response="${s}"`],
    ["Authorization custom scheme", (s) => `authorization: Custom ${s} extra`],
    ["Authorization bare value", (s) => `AUTHORIZATION=${s}`],
    ["Authorization quoted JSON", (s) => `{"Authorization":"Basic ${s}","ok":1}`],
    ["Proxy-Authorization", (s) => `Proxy-Authorization: Basic ${s}`],
    ["X-API-Key", (s) => `X-API-Key: ${s}`],
    ["x-api-key", (s) => `x-api-key: ${s}`],
    ["api-key", (s) => `api-key: ${s}`],
    ["anthropic-api-key", (s) => `anthropic-api-key: ${s}`],
    ["api_key assignment", (s) => `api_key=${s}`],
    ["quoted api key JSON", (s) => `{"x-api-key": "${s}"}`],
    ["Cookie", (s) => `Cookie: theme=dark; session=${s}; lang=en`],
    ["Set-Cookie", (s) => `Set-Cookie: sid=${s}; Path=/; HttpOnly`],
    ["URL api_key", (s) => `https://h.test/p?api_key=${s}&x=1`],
    ["URL token", (s) => `https://h.test/p?x=1&token=${s}`],
    ["URL key", (s) => `https://h.test/p?key=${s}#frag`],
    ["URL access_token", (s) => `GET /v1?access_token=${s} HTTP/1.1`],
    ["URL userinfo", (s) => `https://user:${s}@h.test/p`],
    ["URL userinfo with an empty user name", (s) => `https://:${s}@h.test/p`],
    ["sk- key", (s) => `sk-${s}`],
    // One name list, every name form: quoted JSON, JS-ish single quotes, escaped quotes, YAML-ish.
    ...CRED_NAMES.flatMap((n): [string, (secret: string) => string][] => [
      [`JSON "${n}"`, (s) => `{"${n}": "${s}"}`],
      [`JSON compact "${n}"`, (s) => `{"a":1,"${n}":"${s}","b":2}`],
      [`single-quoted '${n}'`, (s) => `{ '${n}': '${s}' }`],
      [`JSON-in-string \\"${n}\\"`, (s) => JSON.stringify(JSON.stringify({ [n]: s }))],
      [`YAML ${n}`, (s) => `${n}: ${s}`],
      [`assignment ${n}`, (s) => `${n}=${s}`],
    ]),
    ["JSON value with escaped quotes", (s) => `{"password":"${s}\\"tail\\"more"}`],
    ["single-quoted value with escaped quotes", (s) => `{'api_key': '${s}\\'tail'}`],
    ["JSON value cut off before the closing quote", (s) => `{"password":"${s}`],
  ];
  const secret = fc.stringMatching(/^[A-Za-z0-9._~+\/=-]{6,30}$/).map((v) => `Zq9${v}`);

  it.each(SHAPES)("property: a generated secret embedded as %s never reaches the sink (message, field, key, Error name and message)", (_label, shape) => {
    const { entries, log } = capture();
    fc.assert(
      fc.property(secret, fc.string({ maxLength: 12 }), fc.string({ maxLength: 12 }), (sec, pre, post) => {
        const text = `${pre}${shape(sec)}${post}`;
        entries.length = 0;
        const err = new Error(text);
        err.name = text;
        log.error(text, { text, [text]: 1, nested: [{ text }], err, list: [err] });
        expect(JSON.stringify(entries)).not.toContain(sec);
      }),
      { numRuns: 60 },
    );
  });

  it("redacts the value of each header shape and keeps prose about tokens and keys intact", () => {
    expect(redact("Authorization: Basic abc123XYZ")).toBe(`Authorization: ${REDACTED}`);
    expect(redact("Proxy-Authorization: Bearer abc123XYZ")).toBe(`Proxy-Authorization: ${REDACTED}`);
    expect(redact("x-api-key: abc123XYZ failed")).toBe(`x-api-key: ${REDACTED} failed`);
    expect(redact("https://h.test/p?api_key=abc123XYZ&x=1")).toBe(`https://h.test/p?api_key=${REDACTED}&x=1`);
    for (const prose of ["the token expired", "key not found", "a token and a key", "Authorization failed", "cookie jar is empty", "tokenizer: fast", "monkey=1"]) {
      expect(redact(prose)).toBe(prose);
    }
  });

  it("redacts quoted JSON, single-quoted JS-ish and escaped credential names and values", () => {
    expect(redactText('{"access_token": "x"}')).toBe(`{"access_token": ${REDACTED}}`);
    expect(redactText('{"password":"x"}')).toBe(`{"password":${REDACTED}}`);
    expect(redactText("{ 'api_key': 'x' }")).toBe(`{ 'api_key': ${REDACTED} }`);
    expect(redactText('{"password":"a\\"b"}')).toBe(`{"password":${REDACTED}}`);
    expect(redactText(JSON.stringify(JSON.stringify({ password: "x", ok: 1 })))).not.toContain('x\\"');
    expect(redactText("password: hunter2")).toBe(`password: ${REDACTED}`);
    expect(redactText("my_access_token=abc123")).toBe(`my_access_token=${REDACTED}`);
  });

  it("redacts the OAuth authorization code and PKCE verifier: fields named code or code_verifier, a verifier in text, a code as a query or form parameter", () => {
    const { entries, log } = capture();
    log.warn("the exchange failed", { code: "AUTHCODE-1234", code_verifier: "VERIFIER-5678", codeVerifier: "VERIFIER-9012", errorCode: "invalid_grant" });
    expect(JSON.stringify(entries)).not.toMatch(/AUTHCODE|VERIFIER/);
    // A field that only contains the word (an error's code name) stays readable.
    expect(entries[0]!.fields).toMatchObject({ errorCode: "invalid_grant" });
    expect(redactText("grant_type=authorization_code&code=AUTHCODE-1234&code_verifier=VERIFIER-5678")).toBe(`grant_type=authorization_code&code=${REDACTED}&code_verifier=${REDACTED}`);
    expect(redactText('{"code_verifier": "VERIFIER-5678"}')).toBe(`{"code_verifier": ${REDACTED}}`);
    expect(redactText("https://tbas.test/cb?code=AUTHCODE-1234&state=s")).toBe(`https://tbas.test/cb?code=${REDACTED}&state=s`);
  });

  it("keeps prose that merely mentions credential words", () => {
    for (const prose of ["the password was wrong", "no token", "secret santa", "tokenizer: fast", "monkey=1", "credentials expired", "passwords differ"]) {
      expect(redactText(prose)).toBe(prose);
    }
  });

  // An object with a credential key at any depth, serialized as JSON (and as JSON inside a JSON string).
  const nested = (name: string, sec: string, path: string[], sibling: unknown): unknown =>
    path.reduceRight<unknown>((inner, key) => ({ sibling, [key]: inner }), { before: sibling, [name]: sec, after: sibling });

  it("property: redactText(JSON.stringify(obj)) hides a credential-named value at any depth, also JSON-in-string and in a message", () => {
    const { entries, log } = capture();
    fc.assert(
      fc.property(fc.constantFrom(...CRED_NAMES), secret, fc.array(fc.constantFrom("a", "data", "x-y", "list"), { maxLength: 4 }), fc.jsonValue(), fc.boolean(), (name, sec, path, sibling, asNumber) => {
        const obj = nested(name, sec, path, sibling) as Record<string, unknown>;
        const json = JSON.stringify(obj);
        expect(redactText(json)).not.toContain(sec);
        expect(redactText(JSON.stringify(json))).not.toContain(sec);
        expect(redactText(JSON.stringify({ wrapped: json }))).not.toContain(sec);
        entries.length = 0;
        log.info(json);
        expect(JSON.stringify(entries)).not.toContain(sec);
        // the value form too: a numeric credential is dropped as well
        expect(redactText(JSON.stringify({ [name]: asNumber ? 123456789 : sec }))).not.toMatch(/123456789|Zq9/);
      }),
      { numRuns: 200 },
    );
  });
});

describe("credentials inside serialized JSON, at any serialization depth", () => {
  // Exported diagnostics can carry JSON that was serialized more than once (a field holding a JSON string, a log line written
  // into another JSON document): the credential's quotes are then escaped once (\\"), three times (\\\\\\"), and so on.
  // The secret alphabet holds quotes, backslashes and JSON punctuation, so the value's own escaped quotes look like closers.
  // Marker letters occur nowhere in the surrounding text: one that survives came from the secret.
  const MARKS = ["Q", "X", "Z", "J"];
  const hostile = fc
    .array(fc.constantFrom(...MARKS, '"', "\\", "'", " ", ":", ",", "{", "}", "=", "/"), { minLength: 1, maxLength: 24 })
    .map((chars) => chars.join(""))
    .filter((s) => MARKS.some((m) => s.includes(m)));
  const serialized = (value: unknown, times: number): string => {
    let out: unknown = value;
    for (let i = 0; i < times; i++) out = JSON.stringify(out);
    return out as string;
  };
  const survivors = (text: string) => MARKS.filter((m) => text.includes(m));

  it("property: a credential-named value serialized 1 to 4 times leaves no character of the secret, and the fields before it stay readable", () => {
    const { entries, log } = capture();
    fc.assert(
      fc.property(fc.constantFrom(...CRED_NAMES), hostile, fc.integer({ min: 1, max: 4 }), (name, sec, times) => {
        const text = serialized({ user: "alice", [name]: sec, n: 1 }, times);
        const out = redactText(text);
        expect(survivors(out)).toEqual([]);
        expect(out).toContain("alice");
        entries.length = 0;
        log.info("export", { payload: text, nested: { line: text } });
        expect(survivors(JSON.stringify(entries))).toEqual([]);
      }),
      { numRuns: 400 },
    );
  });

  it("a doubly and a triply serialized apiKey whose value holds quotes and backslashes is redacted whole", () => {
    const inner = { apiKey: 'sQ"X\\Z' };
    const doubly = JSON.stringify(JSON.stringify(inner));
    const triply = JSON.stringify(doubly);
    expect(survivors(redactText(doubly))).toEqual([]);
    expect(survivors(redactText(triply))).toEqual([]);
    expect(redactText(doubly)).toBe(`"{\\"apiKey\\":${REDACTED}}"`);
  });
});

describe("redactText runs in linear time", () => {
  const timed = (text: string) => {
    const start = performance.now();
    const out = redactText(text);
    return { out, ms: performance.now() - start };
  };

  // A scheme prefix tried at every letter of a run is quadratic: 100k letters took seconds. 50 ms is far above the linear
  // cost (single-digit ms) and far below the quadratic one, so it neither flakes nor lets a regression through.
  it.each([
    ["100k repeated letters", "a".repeat(100_000)],
    ["100k letters then ://", `${"a".repeat(100_000)}://`],
    ["100k letters then ://user@", `${"a".repeat(100_000)}://user@`],
    ["100k alternating letters and digits", "a1".repeat(50_000)],
    ["50k repeated scheme separators, no @", "a://u:".repeat(20_000)],
  ])("%s", (_name, input) => {
    const { out, ms } = timed(input);
    expect(out).toBe(input);
    expect(ms).toBeLessThan(50);
  });

  it("escaped credential values of many serialization depths, mostly unclosed, are redacted in linear time", () => {
    const input = Array.from({ length: 4_000 }, (_, i) => `password:${"\\".repeat((i % 40) + 1)}"x`).join(" ");
    const { out, ms } = timed(input);
    expect(out.startsWith(`password:${REDACTED}`)).toBe(true);
    expect(ms).toBeLessThan(50);
  });

  it("still redacts userinfo credentials: after a long run, glued to other text, and in several URLs", () => {
    const long = "a".repeat(100_000);
    expect(redactText(`${long} see https://bob:hunter2@example.test/x and ftp://u:p@h`)).toBe(`${long} see https://bob:${REDACTED}@example.test/x and ftp://u:${REDACTED}@h`);
    expect(redactText("1http://u:pw@h")).toBe(`1http://u:${REDACTED}@h`);
    expect(redactText("see:postgres://app:s3cret@db.internal:5432/x")).toBe(`see:postgres://app:${REDACTED}@db.internal:5432/x`);
    expect(redactText("https://no-credentials.example.test/path")).toBe("https://no-credentials.example.test/path");
  });

  it("redacts the password of a userinfo with an empty user name and keeps the host visible", () => {
    expect(redactText("https://:pw@example.test/x")).toBe(`https://:${REDACTED}@example.test/x`);
    expect(redactText("connect to wss://:s3cret@relay.example.test:443 failed")).toBe(`connect to wss://:${REDACTED}@relay.example.test:443 failed`);
    expect(redactText("https://u:pw@example.test")).toBe(`https://u:${REDACTED}@example.test`);
  });
});
