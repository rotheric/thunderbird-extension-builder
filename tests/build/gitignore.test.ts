import { spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO } from "./helpers";

const walk = (rel: string): string[] =>
  readdirSync(join(REPO, rel)).flatMap((name) => {
    const child = posix.join(rel, name);
    return statSync(join(REPO, child)).isDirectory() ? walk(child) : [child];
  });

describe(".gitignore", () => {
  it("never ignores anything under tests/ (root-output patterns are anchored)", () => {
    const r = spawnSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: REPO, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    const listed = new Set(r.stdout.split("\n"));
    const missing = walk("tests").filter((f) => !listed.has(f));
    expect(missing).toEqual([]);
    for (const f of walk("tests/build").filter((f) => f.endsWith(".test.ts"))) expect(listed.has(f), f).toBe(true);
  });

  it("ignores node_modules/ at any depth, and the root outputs, but not tests/ files", () => {
    const ignored = (path: string) => spawnSync("git", ["check-ignore", "-q", path], { cwd: REPO }).status === 0;
    for (const p of ["node_modules/x", "src/node_modules/x", "tests/fixtures/eval-pkg/node_modules/x", "build/x", "dist/x", "build-meta/x"]) {
      expect(ignored(p), p).toBe(true);
    }
    for (const p of ["src/build/x", "tests/build/helpers.ts", "tests/seeded/xpi/csp-non-self.json"]) {
      expect(ignored(p), p).toBe(false);
    }
  });
});
