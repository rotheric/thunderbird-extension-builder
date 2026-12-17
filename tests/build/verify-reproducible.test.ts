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

  it("resolves npm without a shell: node + npm_execpath when set, else node + the npm-cli.js installed next to this node", () => {
    const none = () => false;
    expect(npmCommand({ npm_execpath: "/x/npm-cli.js" }, "linux", "/usr/bin/node", none)).toEqual({ cmd: "/usr/bin/node", prefix: ["/x/npm-cli.js"] });
    expect(npmCommand({ npm_execpath: "C:\\n\\npm-cli.js" }, "win32", "C:\\node.exe", none)).toEqual({ cmd: "C:\\node.exe", prefix: ["C:\\n\\npm-cli.js"] });
    // win32: <dir of node.exe>\node_modules\npm\bin\npm-cli.js, run through node.exe (a .cmd cannot be spawned without a shell).
    const winCli = "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js";
    const seen: string[] = [];
    const winExists = (p: string) => (seen.push(p), p === winCli);
    expect(npmCommand({}, "win32", "C:\\Program Files\\nodejs\\node.exe", winExists)).toEqual({ cmd: "C:\\Program Files\\nodejs\\node.exe", prefix: [winCli] });
    expect(seen).toEqual([winCli]);
    // POSIX: <prefix>/bin/node -> <prefix>/lib/node_modules/npm/bin/npm-cli.js; an empty npm_execpath counts as unset.
    const posixCli = "/opt/node/lib/node_modules/npm/bin/npm-cli.js";
    for (const platform of ["linux", "darwin"] as const) {
      expect(npmCommand({ npm_execpath: "" }, platform, "/opt/node/bin/node", (p: string) => p === posixCli)).toEqual({ cmd: "/opt/node/bin/node", prefix: [posixCli] });
    }
    // No entry found: a clear error, never a bare npm / npm.cmd launch.
    expect(() => npmCommand({}, "win32", "C:\\node\\node.exe", none)).toThrow(/npm_execpath[\s\S]*npm-cli\.js[\s\S]*npm run verify:reproducible/);
    expect(() => npmCommand({}, "linux", "/usr/bin/node", none)).toThrow("/usr/lib/node_modules/npm/bin/npm-cli.js");
    const src = readFileSync(join(REPO, "scripts/verify-reproducible.mjs"), "utf8");
    expect(src).toMatch(/shell:\s*false/);
    expect(src).not.toMatch(/run\("npm"|npm\.cmd"/);
  });

  it("has no node_modules-reuse shortcut and copies only git-committable files", () => {
    const src = readFileSync(join(REPO, "scripts/verify-reproducible.mjs"), "utf8");
    expect(src).not.toMatch(/reuse-node-modules|symlinkSync/);
    expect(src).toContain("ls-files");
    expect(src).toContain("--exclude-standard");
    expect(src).toMatch(/finally\s*\{/);
  });
});
