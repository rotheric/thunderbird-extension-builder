import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkBundle } from "../../scripts/check-bundle.mjs";
import { parseCompatibility } from "../../scripts/lib/compat.mjs";
import { REPO, readRepo } from "./helpers";

const pkg = JSON.parse(readRepo("package.json"));
const manifest = JSON.parse(readRepo("manifest.json"));
const compat = parseCompatibility(readRepo("docs/compatibility.md"));

describe("manifest (AC-BUILD-5)", () => {
  it("is MV3 with a gecko id and the strict_min_version recorded for the target ESR", () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.browser_specific_settings.gecko.id).toMatch(/^[a-z0-9._-]+@[a-z0-9.-]+$/);
    expect(compat.targetEsr).toBe("153.9.0esr");
    expect(manifest.browser_specific_settings.gecko.strict_min_version).toBe(compat.strictMinVersion);
    expect(compat.strictMinVersion).toBe("153.0");
  });

  it("requests only alarms (the scheduler), identity (OAuth sign-in for MCP servers, no prompt), menus (the message-list context menu, S14) and storage, and no required host permissions or experiments", () => {
    expect(manifest.permissions).toEqual(["alarms", "identity", "menus", "storage"]);
    expect(manifest).not.toHaveProperty("host_permissions");
    expect(manifest).not.toHaveProperty("experiment_apis");
  });

  it("lists exactly the four optional host patterns, so a model or MCP origin is requested at run time from a click (AC-PERM-1)", () => {
    expect(manifest.optional_host_permissions).toEqual(["https://*/*", "http://localhost/*", "http://127.0.0.1/*", "http://[::1]/*"]);
  });

  it("opens the settings page from options_ui, in a tab, and ships both S10 pages", () => {
    expect(manifest.options_ui).toEqual({ page: "ui/pages/settings.html", open_in_tab: true });
    for (const page of ["ui/pages/settings.html", "ui/pages/onboarding.html"]) expect(readRepo(`src/${page}`)).toContain("<script type=\"module\"");
  });

  it("uses the default MV3 CSP (no override)", () => {
    expect(manifest).not.toHaveProperty("content_security_policy");
  });

  it("agrees with package.json on the version", () => {
    expect(manifest.version).toBe(pkg.version);
  });
});

describe("package.json (AC-BUILD-1)", () => {
  it("declares engines.node and docs/build-and-distribution.md states the same range", () => {
    expect(pkg.engines.node).toBeTruthy();
    expect(readRepo("docs/build-and-distribution.md")).toContain(pkg.engines.node);
  });

  it("exposes the script surface later stories extend", () => {
    for (const s of ["typecheck", "test", "build", "package", "verify:reproducible", "check:notices", "check:xpi", "check:bundle"]) {
      expect(pkg.scripts, s).toHaveProperty(s);
    }
  });

  it("pins every dependency to an exact version", () => {
    for (const deps of [pkg.dependencies, pkg.devDependencies]) {
      for (const [name, version] of Object.entries<string>(deps ?? {})) expect(version, name).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });
});

describe("check:bundle plumbing (the forbidden-import rules are in check-bundle.test.ts)", () => {
  it("fails closed without a module-graph record: a manifest alone does not vouch for a bundle", () => {
    const dir = mkdtempSync(join(tmpdir(), "tbas-build-"));
    writeFileSync(join(dir, "manifest.json"), "{}");
    expect(checkBundle(dir).map((v) => v.code)).toEqual(["BUNDLE_MODULES_MISSING"]);
  });

  it("seeded negative: rejects a missing build directory (CLI exit 1)", () => {
    const empty = mkdtempSync(join(tmpdir(), "tbas-nobuild-"));
    const r = spawnSync(process.execPath, [join(REPO, "scripts/check-bundle.mjs"), empty], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("BUILD_MISSING");
  });
});
