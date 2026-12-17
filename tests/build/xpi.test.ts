import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createXpiBytes, findSentinelFiles, readXpiEntries } from "../../scripts/lib/xpi.mjs";
import { REPO } from "./helpers";

const fileSet = fc.dictionary(
  fc.stringMatching(/^[a-z]{1,6}(\/[a-z]{1,6}){0,2}\.[a-z]{2,3}$/),
  fc.uint8Array({ maxLength: 64 }),
  { minKeys: 1, maxKeys: 8 },
);

describe("createXpiBytes", () => {
  it("is independent of input key order and round-trips content (property)", () => {
    fc.assert(
      fc.property(fileSet, fc.nat(), (files, seed) => {
        const entries = Object.entries(files);
        const rotated = [...entries.slice(seed % entries.length), ...entries.slice(0, seed % entries.length)].reverse();
        const a = createXpiBytes(files);
        const b = createXpiBytes(Object.fromEntries(rotated));
        expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
        const back = readXpiEntries(a);
        expect([...back.keys()]).toEqual(Object.keys(files).sort());
        for (const [path, data] of entries) expect(Buffer.from(back.get(path)!).equals(Buffer.from(data))).toBe(true);
      }),
    );
  });

  it("does not depend on the host time zone", () => {
    const script = `import { createXpiBytes } from ${JSON.stringify(pathToFileURL(join(REPO, "scripts/lib/xpi.mjs")).href)};
      process.stdout.write(Buffer.from(createXpiBytes({ "a.txt": "x", "b/c.txt": "y" })).toString("hex"));`;
    // A bare absolute path is not a valid ESM specifier on Windows (C:\\...); it must be a file: URL.
    expect(script).toMatch(/from "file:\/\/\//);
    const hexIn = (tz: string) =>
      spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, TZ: tz }, encoding: "utf8" }).stdout;
    const utc = hexIn("UTC");
    expect(utc.length).toBeGreaterThan(0);
    expect(hexIn("Pacific/Auckland")).toBe(utc);
    expect(hexIn("America/Los_Angeles")).toBe(utc);
  });
});

describe("findSentinelFiles (AC-SEC-1)", () => {
  it("reports files holding a test-sentinel credential and ignores clean ones", () => {
    const dir = mkdtempSync(join(tmpdir(), "tbas-sentinel-"));
    writeFileSync(join(dir, "clean.js"), "const a = 1;");
    writeFileSync(join(dir, "leak.js"), "const k = 'tbas-bearer-SENTINEL';");
    expect(findSentinelFiles(dir)).toEqual(["leak.js"]);
  });

  it("reports a file whose relative path names a test sentinel, even when its content is clean", () => {
    const dir = mkdtempSync(join(tmpdir(), "tbas-sentinel-name-"));
    mkdirSync(join(dir, "sk-test-SENTINEL"));
    writeFileSync(join(dir, "sk-test-SENTINEL", "a.txt"), "clean");
    writeFileSync(join(dir, "tbas-bearer-SENTINEL.js"), "clean");
    writeFileSync(join(dir, "clean.js"), "clean");
    expect(findSentinelFiles(dir).sort()).toEqual(["sk-test-SENTINEL/a.txt", "tbas-bearer-SENTINEL.js"]);
  });
});
