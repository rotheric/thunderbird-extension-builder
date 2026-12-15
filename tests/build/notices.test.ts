import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { describe, expect, it } from "vitest";
import { collectBundledPackages, findLicenseProblems, findMissingNotices, noticesPlugin, renderNotices } from "../../scripts/lib/notices.mjs";
import { REPO } from "./helpers";

const checkNotices = (packages: string, notices: string) =>
  spawnSync(process.execPath, [join(REPO, "scripts/check-notices.mjs"), "--packages", packages, "--notices", notices], { encoding: "utf8" });
const seeded = (f: string) => join(REPO, "tests/seeded/notices", f);

describe("notices generation", () => {
  const fflateEntry = fileURLToPath(import.meta.resolve("fflate"));

  it("resolves package, version, license and license text from a bundled module id", () => {
    const [p] = collectBundledPackages([fflateEntry, "\0virtual", join(REPO, "src/background/index.ts")]);
    expect(p).toMatchObject({ name: "fflate", version: "0.8.4", license: "MIT" });
    expect(p!.licenseText).toContain("MIT");
  });

  it("renders an entry for every package (property: nothing missing in own output)", () => {
    const pkgs = collectBundledPackages([fflateEntry]);
    expect(findMissingNotices(pkgs, renderNotices(pkgs))).toEqual([]);
  });

  it("emits notices for packages that actually reach a real Vite bundle, and check:notices accepts them", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tbas-notices-"));
    const entry = join(tmp, "entry.js");
    writeFileSync(entry, `import { zipSync } from ${JSON.stringify(fflateEntry)};\nconsole.log(zipSync);\n`);
    const metaFile = join(tmp, "meta/bundled-packages.json");
    const rootFile = join(tmp, "THIRD-PARTY-NOTICES.txt");
    await build({
      configFile: false,
      logLevel: "silent",
      root: tmp,
      plugins: [noticesPlugin({ rootFile, metaFile })],
      build: { outDir: join(tmp, "out"), minify: false, rollupOptions: { input: entry } },
    });
    expect(readFileSync(rootFile, "utf8")).toMatch(/Package: fflate\nVersion: 0\.8\.4\nLicense: MIT/);
    expect(JSON.parse(readFileSync(metaFile, "utf8"))).toEqual([{ name: "fflate", version: "0.8.4", license: "MIT" }]);
    const ok = checkNotices(metaFile, rootFile);
    expect(ok.status, ok.stderr).toBe(0);
    // Seeded negative on the real output: drop the entry.
    writeFileSync(rootFile, "THIRD-PARTY NOTICES\n");
    const bad = checkNotices(metaFile, rootFile);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("fflate@0.8.4");
  });
});

describe("notices cover the module graph, not only rendered chunk modules", () => {
  it("a constant-only package whose exports are fully inlined still gets a notice entry", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tbas-const-"));
    cpSync(join(REPO, "tests/fixtures/const-pkg/constpkg"), join(tmp, "node_modules/constpkg"), { recursive: true });
    const entry = join(tmp, "entry.js");
    writeFileSync(entry, `import { LIMIT } from "constpkg";\nconsole.log(LIMIT);\n`);
    const metaFile = join(tmp, "meta/bundled-packages.json");
    const rootFile = join(tmp, "THIRD-PARTY-NOTICES.txt");
    await build({
      configFile: false,
      logLevel: "silent",
      root: tmp,
      plugins: [noticesPlugin({ rootFile, metaFile })],
      build: { outDir: join(tmp, "out"), minify: false, rollupOptions: { input: entry } },
    });
    // The bundler inlines the constant: the package is not in any chunk's rendered modules.
    const js = readdirSync(join(tmp, "out/assets")).filter((f) => f.endsWith(".js"));
    expect(js.length).toBeGreaterThan(0);
    for (const f of js) expect(readFileSync(join(tmp, "out/assets", f), "utf8")).not.toContain("node_modules/constpkg");
    expect(readFileSync(rootFile, "utf8")).toMatch(/Package: constpkg\nVersion: 1\.0\.0\nLicense: MIT/);
    expect(JSON.parse(readFileSync(metaFile, "utf8"))).toEqual([{ name: "constpkg", version: "1.0.0", license: "MIT" }]);
    const ok = checkNotices(metaFile, rootFile);
    expect(ok.status, ok.stderr).toBe(0);
  });
});

describe("license must be established (AC-BUILD-4)", () => {
  const noLicense = join(REPO, "tests/fixtures/nolicense-pkg/nolicensepkg");

  it("collectBundledPackages reports UNKNOWN and empty text for a package with no license field or file", () => {
    const tmp = mkdtempSync(join(tmpdir(), "tbas-nolicense-"));
    cpSync(noLicense, join(tmp, "node_modules/nolicensepkg"), { recursive: true });
    const [p] = collectBundledPackages([join(tmp, "node_modules/nolicensepkg/index.js")]);
    expect(p).toMatchObject({ name: "nolicensepkg", license: "UNKNOWN", licenseText: "" });
    expect(findLicenseProblems([p!], renderNotices([p!]))).toHaveLength(1);
  });

  it("a real build bundling a package without a license fails check:notices with NOTICE_LICENSE_UNKNOWN", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tbas-nolicense-"));
    cpSync(noLicense, join(tmp, "node_modules/nolicensepkg"), { recursive: true });
    const entry = join(tmp, "entry.js");
    writeFileSync(entry, `import { answer } from "nolicensepkg";\nconsole.log(answer());\n`);
    const metaFile = join(tmp, "meta/bundled-packages.json");
    const rootFile = join(tmp, "THIRD-PARTY-NOTICES.txt");
    await build({
      configFile: false,
      logLevel: "silent",
      root: tmp,
      plugins: [noticesPlugin({ rootFile, metaFile })],
      build: { outDir: join(tmp, "out"), minify: false, rollupOptions: { input: entry } },
    });
    expect(JSON.parse(readFileSync(metaFile, "utf8"))).toEqual([{ name: "nolicensepkg", version: "1.0.0", license: "UNKNOWN" }]);
    const r = checkNotices(metaFile, rootFile);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("NOTICE_LICENSE_UNKNOWN");
    expect(r.stderr).toContain("nolicensepkg@1.0.0");
  });

  it.each([
    ["packages-unknown-license.json", "notices-unknown-license.txt", "gamma@3.0.0"],
    ["packages-no-license-text.json", "notices-no-license-text.txt", "delta@4.0.0"],
  ])("rejects %s / %s", (packages, notices, named) => {
    const r = checkNotices(seeded(packages), seeded(notices));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("NOTICE_LICENSE_UNKNOWN");
    expect(r.stderr).toContain(named);
  });
});

describe("notice license must agree with the sidecar and survive truncation", () => {
  it("rejects a notice whose license differs from bundled-packages.json with NOTICE_LICENSE_MISMATCH", () => {
    const r = checkNotices(seeded("packages.json"), seeded("notices-license-mismatch.txt"));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("NOTICE_LICENSE_MISMATCH");
    expect(r.stderr).toContain("alpha@1.0.0");
  });

  it("rejects a notices file truncated right after its final License line (no trailing newline)", () => {
    const text = readFileSync(seeded("notices-truncated.txt"), "utf8");
    expect(text.endsWith("License: Apache-2.0")).toBe(true);
    const r = checkNotices(seeded("packages.json"), seeded("notices-truncated.txt"));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("NOTICE_LICENSE_UNKNOWN");
    expect(r.stderr).toContain("beta@2.1.0");
  });
});

describe("check:notices seeded negatives (AC-BUILD-4)", () => {
  it("accepts a complete notices file", () => {
    const r = checkNotices(seeded("packages.json"), seeded("notices-complete.txt"));
    expect(r.status, r.stderr).toBe(0);
  });

  it("accepts the complete notices file with CRLF line endings", () => {
    const raw = readFileSync(seeded("notices-complete-crlf.txt"), "utf8");
    expect(raw).toContain("\r\n");
    expect(raw.replace(/\r\n/g, "\n")).toBe(readFileSync(seeded("notices-complete.txt"), "utf8"));
    const r = checkNotices(seeded("packages.json"), seeded("notices-complete-crlf.txt"));
    expect(r.status, r.stderr).toBe(0);
    expect(findMissingNotices(JSON.parse(readFileSync(seeded("packages.json"), "utf8")), raw)).toEqual([]);
  });

  it("the standalone CLI defaults resolve through TBAS_BUILD_META_DIR and TBAS_NOTICES_FILE; explicit flags win", () => {
    const dir = mkdtempSync(join(tmpdir(), "tbas-cn-env-"));
    writeFileSync(join(dir, "bundled-packages.json"), readFileSync(seeded("packages.json")));
    writeFileSync(join(dir, "notices.txt"), readFileSync(seeded("notices-complete.txt")));
    const env = { ...process.env, TBAS_BUILD_META_DIR: dir, TBAS_NOTICES_FILE: join(dir, "notices.txt") };
    const bare = spawnSync(process.execPath, [join(REPO, "scripts/check-notices.mjs")], { encoding: "utf8", env });
    expect(bare.status, bare.stderr).toBe(0);
    // An explicit --notices beats the env default (here: an incomplete file).
    const flagged = spawnSync(process.execPath, [join(REPO, "scripts/check-notices.mjs"), "--notices", seeded("notices-missing-entry.txt")], { encoding: "utf8", env });
    expect(flagged.status).toBe(1);
    expect(flagged.stderr).toContain("NOTICE_MISSING");
  });

  it.each([
    ["notices-missing-entry.txt", "beta@2.1.0"],
    ["notices-wrong-version.txt", "beta@2.1.0"],
  ])("rejects %s naming the package", (file, named) => {
    const r = checkNotices(seeded("packages.json"), seeded(file));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("NOTICE_MISSING");
    expect(r.stderr).toContain(named);
  });

  it("fails loudly when there is no build to check", () => {
    expect(checkNotices(seeded("does-not-exist.json"), seeded("notices-complete.txt")).status).toBe(2);
  });
});

describe("licenses/supplemental.json provenance", () => {
  const entries = Object.entries(JSON.parse(readFileSync(join(REPO, "licenses/supplemental.json"), "utf8"))).filter(([k]) => !k.startsWith("_"));

  it("pins every upstream source URL to a release tag, never to a moving branch", () => {
    expect(entries.length).toBeGreaterThan(0);
    for (const [pkg, entry] of entries as [string, { source: string; file: string }][]) {
      expect(entry.source, pkg).toMatch(/\/blob\/v\d+\.\d+\.\d+\/LICENSE/);
      expect(entry.source, pkg).not.toMatch(/\/blob\/(?:main|master|HEAD)\//);
    }
  });
});
