import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkXpi } from "../../scripts/check-xpi.mjs";
import { readXpiEntries } from "../../scripts/lib/xpi.mjs";
import { REPO, applySeed, buildEvalFixture, goodFiles, loadSeeds, readRepo, seededXpi } from "./helpers";

const seeds = loadSeeds();
const negatives = seeds.filter((s) => s.seed.expect !== null);

describe("check-xpi", () => {
  it("ships at least one seeded negative per AC-BUILD-2 / AC-BUILD-5 / AC-SEC-1 rule", () => {
    const codes = new Set(negatives.map((s) => s.seed.expect));
    for (const code of [
      "MANIFEST_NOT_AT_ROOT", "EXPERIMENT_APIS", "MANIFEST_VERSION", "SOURCEMAP", "FORBIDDEN_PATH", "DOTENV_FILE",
      "SENTINEL_CREDENTIAL", "CSP_UNSAFE_EVAL", "CSP_NON_SELF_SCRIPT", "REMOTE_SCRIPT", "DYNAMIC_IMPORT_HTTP", "EVAL_USE",
      "LICENSE_MISSING", "NOTICES_MISSING", "STRICT_MIN_VERSION_MISMATCH", "TESTED_VERSION_BELOW_MIN",
      "CSP_WASM_UNSAFE_EVAL", "EVAL_ALLOWLIST_NO_REASON", "MANIFEST_FILE_MISSING", "EVAL_ATTRIBUTION_STALE", "CHUNK_MAP_CHUNK_MISSING",
    ]) expect(codes, code).toContain(code);
  });

  it("flags the Function constructor used as a value, with a message that says so, and attributes it through the chunk map", async () => {
    const run = async (name: string) => {
      const { files, compat, chunkMap } = await applySeed(seeds.find((s) => s.name === name)!.seed);
      return checkXpi(readXpiEntries(seededXpi(files)), compat, { chunkMap });
    };
    for (const name of ["function-value-assigned", "function-value-argument", "function-value-comma-before", "function-value-comma-after", "function-value-ternary-and-return"]) {
      const v = await run(name);
      expect(v.map((x) => x.code), name).toEqual(["EVAL_USE"]);
      expect(v[0]!.message, name).toContain("the Function constructor as a value");
    }
    const own = await run("function-value-own-in-real-build");
    expect(own.map((x) => x.message).join("\n")).toContain("package: own code");
    expect(await run("function-value-vendor-allowlisted")).toEqual([]);
  });

  it("ships a seeded negative for each AC-FEAS-4 manifest-vs-permission-table rule", () => {
    const codes = new Set(negatives.map((s) => s.seed.expect));
    for (const code of ["PERMISSION_NOT_IN_TABLE", "PERMISSION_OPTIONAL_AS_REQUIRED", "PERMISSION_FORBIDDEN", "HOST_PERMISSION_MODEL_ORIGIN", "PERMISSION_CANNOT_BE_OPTIONAL", "PERMISSION_TABLE_MISSING"]) {
      expect(codes, code).toContain(code);
    }
    // messagesDelete and messagesSend are each their own negative (AC-FEAS-4).
    const names = negatives.map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(["permission-messages-delete-required", "permission-messages-send"]));
  });

  it("passes a clean file set", async () => {
    const { files, compat } = await applySeed({ description: "good", expect: null });
    expect(checkXpi(readXpiEntries(seededXpi(files)), compat)).toEqual([]);
  });

  for (const { name, seed } of seeds) {
    it(`seeded ${seed.expect === null ? "positive" : "negative"}: ${name}`, async () => {
      const { files, compat, chunkMap } = await applySeed(seed);
      const codes = checkXpi(readXpiEntries(seededXpi(files)), compat, { chunkMap }).map((v) => v.code);
      if (seed.expect === null) expect(codes).toEqual([]);
      else expect(codes).toContain(seed.expect);
    });
  }

  it("CLI exits non-zero naming the violation for every seeded negative, and 0 for a clean XPI", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tbas-checkxpi-"));
    const run = async (seed: Parameters<typeof applySeed>[0]) => {
      const { files, compat, chunkMap } = await applySeed(seed);
      writeFileSync(join(dir, "x.xpi"), seededXpi(files));
      writeFileSync(join(dir, "compat.md"), compat);
      // A seed without a build gets a map that covers no file (everything is own code); it
      // must not pick up a stale map from the repo's build-meta/.
      const map = join(dir, "chunk-modules.json");
      rmSync(map, { force: true });
      writeFileSync(map, JSON.stringify(chunkMap ?? { version: 1, files: {} }));
      return spawnSync(process.execPath, [join(REPO, "scripts/check-xpi.mjs"), join(dir, "x.xpi"), "--compat", join(dir, "compat.md"), "--chunk-map", map], { encoding: "utf8" });
    };
    const clean = await run({ description: "good", expect: null });
    expect(clean.status, clean.stderr).toBe(0);
    for (const { name, seed } of negatives) {
      const r = await run(seed);
      expect(r.status, name).toBe(1);
      expect(r.stderr, name).toContain(seed.expect!);
    }
  });

  it("rejects 'wasm-unsafe-eval' with an explicit message naming the decision and the fork opt-in", async () => {
    const { files, compat } = await applySeed(seeds.find((s) => s.name === "csp-wasm-unsafe-eval")!.seed);
    const v = checkXpi(readXpiEntries(seededXpi(files)), compat).find((x) => x.code === "CSP_WASM_UNSAFE_EVAL");
    expect(v?.message).toContain("'wasm-unsafe-eval'");
    expect(v?.message).toContain("no dependency needs WebAssembly");
    expect(v?.message).toContain("CSP_EXTRA_ALLOWED_SOURCES");
    expect(readRepo("docs/compatibility.md")).toContain("## CSP and WebAssembly");
  });

  it("applies script rules to default-src for every script context (elem, attr, worker) that has no more specific directive", async () => {
    const run = async (policy: string) => {
      const { files, compat } = await applySeed({ description: "x", expect: null, manifestPatch: { content_security_policy: { extension_pages: policy } } });
      return checkXpi(readXpiEntries(seededXpi(files)), compat).map((v) => v.code);
    };
    expect(await run("default-src 'self' https://cdn.example.com")).toContain("CSP_NON_SELF_SCRIPT");
    expect(await run("default-src https://cdn.example.com; script-src 'self'")).toEqual([]);
    expect(await run("default-src 'self'; img-src https://cdn.example.com")).toEqual([]);
  });

  it("resolves each script context's CSP fallback separately (a script-src-* never hides default-src)", async () => {
    const run = async (policy: string) => {
      const { files, compat } = await applySeed({ description: "x", expect: null, manifestPatch: { content_security_policy: { extension_pages: policy } } });
      return checkXpi(readXpiEntries(seededXpi(files)), compat).map((v) => v.code);
    };
    expect(await run("default-src https://example.org; script-src-attr 'self'")).toContain("CSP_NON_SELF_SCRIPT");
    expect(await run("default-src https://example.org; script-src-elem 'self'")).toContain("CSP_NON_SELF_SCRIPT");
    expect(await run("default-src 'self'; script-src-elem 'self'")).toEqual([]);
    // default-src still governs workers here, so the elem/attr overrides alone are not enough.
    expect(await run("default-src https://example.org; script-src-elem 'self'; script-src-attr 'self'")).toContain("CSP_NON_SELF_SCRIPT");
    expect(await run("default-src https://example.org; script-src-elem 'self'; script-src-attr 'self'; worker-src 'self'")).toEqual([]);
    expect(await run("script-src 'self'; worker-src 'self'; child-src 'self'")).toEqual([]);
    expect(await run("default-src https://example.org; script-src 'self'")).toEqual([]);
    expect(await run("default-src 'unsafe-eval'; script-src-attr 'self'")).toContain("CSP_UNSAFE_EVAL");
  });

  it("validates the eval policy (script-src -> default-src) even when every script context has its own directive", async () => {
    const run = async (policy: string) => {
      const { files, compat } = await applySeed({ description: "x", expect: null, manifestPatch: { content_security_policy: { extension_pages: policy } } });
      return checkXpi(readXpiEntries(seededXpi(files)), compat).map((v) => v.code);
    };
    const overridden = "script-src-elem 'self'; script-src-attr 'self'; worker-src 'self'";
    expect(await run(`default-src 'unsafe-eval'; ${overridden}`)).toEqual(["CSP_UNSAFE_EVAL"]);
    expect(await run(`default-src 'wasm-unsafe-eval'; ${overridden}`)).toEqual(["CSP_WASM_UNSAFE_EVAL"]);
    // eval falls back to script-src first: a 'self' script-src governs it, whatever default-src says.
    expect(await run(`default-src 'unsafe-eval'; script-src 'self'; ${overridden}`)).toEqual([]);
    // A remote default-src governs no script context here; only the eval keywords matter for eval.
    expect(await run(`default-src https://example.org; ${overridden}`)).toEqual([]);
  });

  it("the shipping manifest's CSP (or the MV3 default when it declares none) passes", async () => {
    const manifest = JSON.parse(readRepo("manifest.json"));
    const csp = manifest.content_security_policy ?? { extension_pages: "script-src 'self'; upgrade-insecure-requests;" };
    const { files, compat } = await applySeed({ description: "x", expect: null, manifestPatch: { content_security_policy: csp } });
    expect(checkXpi(readXpiEntries(seededXpi(files)), compat)).toEqual([]);
  });

  it("finds a remote dynamic import behind any comments, and a protocol-relative one; a local or variable specifier passes", () => {
    const codes = (js: string) => checkXpi(readXpiEntries(seededXpi({ ...goodFiles(), "background.js": js })), readRepo("docs/compatibility.md")).map((v) => v.code);
    for (const js of [
      'import(/* @vite-ignore */ "https://evil.example/x.js");',
      "import(\n  // a line comment\n  /* and */ /* two blocks */ `http://evil.example/x.js`);",
      "import ( '//evil.example/x.js' );",
    ]) expect(codes(js), js).toEqual(["DYNAMIC_IMPORT_HTTP"]);
    for (const js of ['import(/* @vite-ignore */ "./chunk.js");', "import(/* @vite-ignore */ url);", 'import("/chunks/a.js");']) expect(codes(js), js).toEqual([]);
  });

  it("flags a test sentinel in an archive entry name, not only in its content", () => {
    const v = checkXpi(readXpiEntries(seededXpi({ ...goodFiles(), "assets/sk-test-SENTINEL/a.txt": "clean" })), readRepo("docs/compatibility.md"));
    expect(v.map((x) => x.code)).toEqual(["SENTINEL_CREDENTIAL"]);
    expect(v[0]!.message).toContain("assets/sk-test-SENTINEL/a.txt");
  });

  it("the bare CLI resolves its default chunk map through TBAS_BUILD_META_DIR", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tbas-cli-meta-"));
    const { files, compat } = await applySeed({ description: "good", expect: null });
    writeFileSync(join(dir, "x.xpi"), seededXpi(files));
    writeFileSync(join(dir, "compat.md"), compat);
    const r = spawnSync(process.execPath, [join(REPO, "scripts/check-xpi.mjs"), join(dir, "x.xpi"), "--compat", join(dir, "compat.md")], {
      encoding: "utf8",
      env: { ...process.env, TBAS_BUILD_META_DIR: join(dir, "elsewhere") },
    });
    expect(r.stderr).toContain(join(dir, "elsewhere", "chunk-modules.json"));
  });

  it("fails closed without a chunk map: every eval occurrence is own code, even when its package is allowlisted", async () => {
    const built = await buildEvalFixture("vendor");
    const { compat } = await applySeed({ description: "x", expect: null, compat: "tests/seeded/compat/eval-allowlist-evalpkg.md" });
    const check = (files: Record<string, string>, chunkMap: any = null) => checkXpi(readXpiEntries(seededXpi({ ...goodFiles(), ...files })), compat, { chunkMap }).map((v) => v.code);
    expect(built.files["app.js"]).toMatch(/^\/\/ .*node_modules\/evalpkg\/index\.js$/m); // the comment is there, and must not be trusted
    expect(check(built.files, built.chunkMap)).toEqual([]); // attributed and allowlisted through the map
    expect(check(built.files)).toContain("EVAL_USE"); // no map: not allowlisted
    expect(check(built.files, { version: 1, files: {} })).toContain("EVAL_USE"); // map without this chunk
  });

  it("does not let a forged module-boundary comment in own code attribute an eval to an allowlisted package", async () => {
    const { compat } = await applySeed({ description: "x", expect: null, compat: "tests/seeded/compat/eval-allowlist-evalpkg.md" });
    const forged = { "app.js": "// /p/node_modules/evalpkg/index.js\nconsole.log(eval(\"2\"));\n" };
    expect(checkXpi(readXpiEntries(seededXpi({ ...goodFiles(), ...forged })), compat).map((v) => v.code)).toContain("EVAL_USE");
  });

  it("CLI fails with CHUNK_MAP_MISSING (exit 1) when --chunk-map names a file that does not exist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tbas-checkxpi-nomap-"));
    const { files, compat } = await applySeed({ description: "good", expect: null });
    writeFileSync(join(dir, "x.xpi"), seededXpi(files));
    writeFileSync(join(dir, "compat.md"), compat);
    const r = spawnSync(process.execPath, [join(REPO, "scripts/check-xpi.mjs"), join(dir, "x.xpi"), "--compat", join(dir, "compat.md"), "--chunk-map", join(dir, "absent.json")], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("CHUNK_MAP_MISSING");
  });

  it("flags a chunk that no longer matches the build's chunk map instead of guessing", async () => {
    const built = await buildEvalFixture("vendor");
    const { compat } = await applySeed({ description: "x", expect: null, compat: "tests/seeded/compat/eval-allowlist-evalpkg.md" });
    const tampered = { ...goodFiles(), ...built.files, "app.js": built.files["app.js"] + "\n" };
    expect(checkXpi(readXpiEntries(seededXpi(tampered)), compat, { chunkMap: built.chunkMap as any }).map((v) => v.code)).toContain("EVAL_ATTRIBUTION_STALE");
  });

  it("validates each mapped chunk's hash independently of eval occurrences", async () => {
    const built = await buildEvalFixture("vendor");
    const { compat } = await applySeed({ description: "x", expect: null, compat: "tests/seeded/compat/eval-allowlist-evalpkg.md" });
    const check = (files: Record<string, string>) => checkXpi(readXpiEntries(seededXpi({ ...goodFiles(), ...files })), compat, { chunkMap: built.chunkMap as any }).map((v) => v.code);
    expect(check(built.files)).toEqual([]);
    expect(check({ ...built.files, "app.js": "console.log(1);\n" })).toEqual(["EVAL_ATTRIBUTION_STALE"]); // no eval left, still stale, reported once
    const { "app.js": _gone, ...rest } = built.files;
    expect(check(rest)).toEqual(["CHUNK_MAP_CHUNK_MISSING"]);
  });

  it("declared-file check covers background.scripts, page, service_worker and the pages the manifest points at", async () => {
    const run = async (manifestPatch: Record<string, unknown>) => {
      const { files, compat } = await applySeed({ description: "x", expect: null, manifestPatch });
      return checkXpi(readXpiEntries(seededXpi(files)), compat).filter((v) => v.code === "MANIFEST_FILE_MISSING").map((v) => v.message);
    };
    expect(await run({})).toEqual([]);
    expect((await run({ background: { scripts: ["background.js", "other.js"] } }))[0]).toContain("other.js");
    expect(await run({ background: { page: "bg.html" } })).toHaveLength(1);
    expect(await run({ browser_action: { default_popup: "p.html" }, options_page: "o.html" })).toHaveLength(2);
    expect(await run({ web_accessible_resources: ["ui/pages/space.html", "assets/*", "https://example.org/x.js"] })).toEqual([]);
  });

  it("keeps the committed compatibility record parseable", () => {
    expect(readRepo("docs/compatibility.md")).toContain("## Eval allowlist");
  });
});
