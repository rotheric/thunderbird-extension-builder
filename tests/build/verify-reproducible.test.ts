import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { npmCommand } from "../../scripts/verify-reproducible.mjs";
import { REPO } from "./helpers";

// Both cases use the real per-copy `npm ci` path (there is no shortcut flag).
const verify = (...flags: string[]) => spawnSync(process.execPath, [join(REPO, "scripts/verify-reproducible.mjs"), ...flags], { encoding: "utf8" });
const SLOW = 540_000;

describe("verify:reproducible (AC-BUILD-3)", () => {
  it("passes when two fresh builds are identical", () => {
    const r = verify();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("hashes equal");
  }, SLOW);

  it("seeded negative: a timestamp injected into the second build is rejected", () => {
    const r = verify("--inject-timestamp");
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toContain("NOT_REPRODUCIBLE");
  }, SLOW);

  it("resolves npm without a shell: node + npm_execpath when set, else npm.cmd on win32 / npm elsewhere", () => {
    expect(npmCommand({ npm_execpath: "/x/npm-cli.js" }, "linux", "/usr/bin/node")).toEqual({ cmd: "/usr/bin/node", prefix: ["/x/npm-cli.js"] });
    expect(npmCommand({ npm_execpath: "C:\\n\\npm-cli.js" }, "win32", "C:\\node.exe")).toEqual({ cmd: "C:\\node.exe", prefix: ["C:\\n\\npm-cli.js"] });
    expect(npmCommand({}, "win32")).toEqual({ cmd: "npm.cmd", prefix: [] });
    expect(npmCommand({ npm_execpath: "" }, "darwin")).toEqual({ cmd: "npm", prefix: [] });
    expect(npmCommand({}, "linux")).toEqual({ cmd: "npm", prefix: [] });
    const src = readFileSync(join(REPO, "scripts/verify-reproducible.mjs"), "utf8");
    expect(src).toMatch(/shell:\s*false/);
    expect(src).not.toMatch(/run\("npm"/);
  });

  it("has no node_modules-reuse shortcut and copies only git-committable files", () => {
    const src = readFileSync(join(REPO, "scripts/verify-reproducible.mjs"), "utf8");
    expect(src).not.toMatch(/reuse-node-modules|symlinkSync/);
    expect(src).toContain("ls-files");
    expect(src).toContain("--exclude-standard");
    expect(src).toMatch(/finally\s*\{/);
  });
});
