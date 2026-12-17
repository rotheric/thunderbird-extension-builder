// The AC-SEC-2 scanner is live: each capture surface of the sentinel run, seeded with a leak, reports it (a scanner that found nothing
// in the run because it looked nowhere would pass that test vacuously).
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { CREDENTIAL_SENTINELS, bodySentinelsIn, captureLogs, credentialLeaks, credentialSentinelsIn, dumpIndexedDb, recordingFetch, serialize, type WireRequest } from "./sentinel-scan";

const [KEY, BEARER] = CREDENTIAL_SENTINELS as [string, string];
const ok = async () => new Response("{}");

describe("the sentinel scanner catches a seeded leak on every surface", () => {
  it("a body sentinel in a log message, a nested field or an Error, in the calls as made and in the redacting logger's output", () => {
    const logs = captureLogs();
    logs.logger.debug("read BODY-SENTINEL-9 here");
    logs.logger.warn("x", { nested: { list: [{ text: "BODY-SENTINEL-8" }] } });
    logs.logger.error("y", { error: new Error("failed on BODY-SENTINEL-7") });
    expect(bodySentinelsIn(logs.calls.join("\n")).sort()).toEqual(["BODY-SENTINEL-7", "BODY-SENTINEL-8", "BODY-SENTINEL-9"]);
    // Body text is not a credential shape: the redacting logger passes it on, so its output carries it as well.
    expect(bodySentinelsIn(serialize(logs.output)).sort()).toEqual(["BODY-SENTINEL-7", "BODY-SENTINEL-8", "BODY-SENTINEL-9"]);
  });

  it("a credential in a log call is seen as made, and is gone from the redacting logger's output", () => {
    const logs = captureLogs();
    logs.logger.info(`key ${KEY}`, { bearer: BEARER });
    expect(credentialSentinelsIn(logs.calls.join("\n"))).toEqual([KEY, BEARER]);
    expect(credentialSentinelsIn(serialize(logs.output))).toEqual([]);
  });

  it("a sentinel in any database, store, key or value of the IndexedDB dump", async () => {
    const factory = new IDBFactory();
    const open = factory.open("seeded", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("things");
    const db = await new Promise<IDBDatabase>((resolve) => (open.onsuccess = () => resolve(open.result)));
    await new Promise<void>((resolve) => {
      const tx = db.transaction("things", "readwrite");
      tx.objectStore("things").put({ deep: [{ text: "BODY-SENTINEL-5" }], vector: new Float32Array([1, 2]) }, "a");
      tx.objectStore("things").put("plain", `key-${BEARER}`);
      tx.oncomplete = () => resolve();
    });
    db.close();
    const dump = serialize(await dumpIndexedDb(factory));
    expect(bodySentinelsIn(dump)).toEqual(["BODY-SENTINEL-5"]);
    expect(credentialSentinelsIn(dump)).toEqual([BEARER]);
  });

  it("records url, headers and body of plain and Request-object fetches, and refuses a body it cannot read", async () => {
    const wire: WireRequest[] = [];
    const f = recordingFetch(ok, "model", wire);
    await f("https://a.test/x", { method: "POST", headers: { authorization: `Bearer ${KEY}` }, body: JSON.stringify({ text: "BODY-SENTINEL-1" }) });
    await f(new Request("https://b.test/y", { method: "POST", body: new TextEncoder().encode(`k=${KEY}`) }));
    expect(wire.map((r) => [r.origin, r.headers.authorization ?? null, r.body])).toEqual([
      ["https://a.test", `Bearer ${KEY}`, '{"text":"BODY-SENTINEL-1"}'],
      ["https://b.test", null, `k=${KEY}`],
    ]);
    await expect(f("https://c.test", { method: "POST", body: new ReadableStream() })).rejects.toThrow(/unrecorded request body/);
  });

  it("a credential outside its permitted auth header: in a body, a URL, another header, or the right header to another origin", () => {
    const permitted = [{ origin: "https://gen.test", header: "authorization", value: `Bearer ${KEY}` }];
    const request = (origin: string, extra: Partial<WireRequest>): WireRequest => ({ via: "model", url: `${origin}/v1`, origin, headers: {}, body: "", ...extra });
    expect(credentialLeaks([request("https://gen.test", { headers: { authorization: `Bearer ${KEY}` } })], permitted)).toEqual([]);
    expect(credentialLeaks([request("https://gen.test", { body: `{"key":"${KEY}"}` })], permitted)).toHaveLength(1);
    expect(credentialLeaks([request("https://gen.test", { url: `https://gen.test/v1?key=${KEY}` })], permitted)).toHaveLength(1);
    expect(credentialLeaks([request("https://gen.test", { headers: { "x-debug": KEY } })], permitted)).toHaveLength(1);
    expect(credentialLeaks([request("https://other.test", { headers: { authorization: `Bearer ${KEY}` } })], permitted)).toHaveLength(1);
    // Another credential in the permitted header of that origin is not the configured one.
    expect(credentialLeaks([request("https://gen.test", { headers: { authorization: `Bearer ${BEARER}` } })], permitted)).toHaveLength(1);
  });
});
