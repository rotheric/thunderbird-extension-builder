// The smoke itself needs Thunderbird and a display, so it is a script, not a test. These tests pin
// the parts that do not: what the smoke-only XPI changes (and does not), the profile prefs the
// task requires, and the console-line decoding. The shipping XPI must stay free of the probe's
// trigger and of required permissions the permission table marks optional.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkXpi } from "../../scripts/check-xpi.mjs";
import { createXpiBytes, readXpiEntries } from "../../scripts/lib/xpi.mjs";
import { controlSourceLine } from "../../scripts/smoke/smoke-inputs.mjs";
import { PROFILE_PREFS, SNAP_CHANNELS, checkSmokeXpi, createLineSplitter, defaultXpiPath, hashFileSet, installCommand, parseResultLine, partitionCspLines, patchManifest, productionBackgroundStatus, profilePrefs, resolveXpiPath, stopProfileProcesses, summarizeSteps, triggerSource, userJs } from "../../scripts/smoke/run-smoke.mjs";
import { startMockModel } from "../../scripts/smoke/mock-model.mjs";
import { REPO, goodFiles, readRepo } from "../build/helpers";

const manifest = JSON.parse(readRepo("manifest.json"));

describe("smoke profile and XPI preparation", () => {
  it("sets the prefs Decision 14 needs for an unsigned sideload", () => {
    expect(PROFILE_PREFS["xpinstall.signatures.required"]).toBe(false);
    expect(PROFILE_PREFS["extensions.autoDisableScopes"]).toBe(0);
    expect(userJs({ "a.b": false, "c.d": 0, "e.f": "x" })).toBe('user_pref("a.b", false);\nuser_pref("c.d", 0);\nuser_pref("e.f", "x");\n');
  });

  it("--default-signing leaves xpinstall.signatures.required unset and changes nothing else", () => {
    const withDefault = profilePrefs({ defaultSigning: true });
    expect("xpinstall.signatures.required" in withDefault).toBe(false);
    expect({ ...withDefault, "xpinstall.signatures.required": false }).toEqual(PROFILE_PREFS);
  });

  it("patches only a copy: tag permissions, the smoke bundle and trigger script after the real background, optional host grants", () => {
    const patched = patchManifest(manifest);
    expect(patched.permissions).toEqual(expect.arrayContaining(["storage", "messagesTags", "messagesTagsList", "messagesRead"]));
    expect(patched.background.scripts).toEqual([...manifest.background.scripts, "smoke/feasibility.js", "smoke/trigger.js"]);
    expect(patched.host_permissions).toEqual(["http://localhost/*", "http://127.0.0.1/*"]);
    expect(manifest.permissions).toEqual(["alarms", "identity", "menus", "storage"]); // the shipping manifest is untouched
    expect(patchManifest(manifest, { variant: "scripting" }).permissions).toContain("scripting");
    expect(patchManifest(manifest, { variant: "messagesRead" }).permissions).not.toContain("scripting");
    expect(patchManifest(manifest, { hostPermissions: false }).host_permissions).toBeUndefined();
    // A permission the smoke copy requires is not also listed as optional.
    const both = patchManifest({ ...manifest, optional_permissions: ["messagesRead", "messagesMove"] });
    expect(both.optional_permissions).toEqual(["messagesMove"]);
    expect(both.permissions).toContain("messagesRead");
    expect(patchManifest(manifest).permissions).not.toContain("messagesModify");
  });

  it("the smoke manifest is exactly what check-xpi rejects for the shipping XPI: it is smoke-only", () => {
    const files = { ...goodFiles(), "manifest.json": JSON.stringify(patchManifest(manifest)), "smoke/trigger.js": triggerSource({}) };
    const codes = checkXpi(readXpiEntries(createXpiBytes(files)), readRepo("docs/compatibility.md")).map((v) => v.code);
    expect(codes).toEqual(expect.arrayContaining(["PERMISSION_OPTIONAL_AS_REQUIRED", "HOST_PERMISSION_MODEL_ORIGIN"]));
  });

  it("the trigger dispatches the event the probe listens for, carrying the config", () => {
    const src = triggerSource({ mcpUrl: "http://localhost:1/mcp" });
    expect(src).toContain('"tbas-feasibility"');
    expect(src).toContain('"mcpUrl":"http://localhost:1/mcp"');
    expect(readRepo("src/feasibility/probe.ts")).toContain('"tbas-feasibility"');
  });

  it("the trigger also carries the CSP-detector control, and only the smoke copy has it (check-xpi would reject it in a shipping XPI)", () => {
    const src = triggerSource({});
    expect(src).toContain("TBAS_SMOKE_CSP_CONTROL_BEGIN");
    expect(src).toContain('new Function("return 1")');
    const shipping = { ...goodFiles(), "background.js": src };
    const codes = checkXpi(readXpiEntries(createXpiBytes(shipping)), readRepo("docs/compatibility.md")).map((v) => v.code);
    expect(codes).toContain("EVAL_USE");
    expect(readRepo("src/background/index.ts") + readRepo("src/feasibility/probe.ts")).not.toContain("new Function");
  });

  it("the CSP control starts on the probe's completion signal, never on a timer", () => {
    const logs: string[] = [];
    const timers: (() => void)[] = [];
    const target = new EventTarget();
    const g = { addEventListener: target.addEventListener.bind(target), dispatchEvent: target.dispatchEvent.bind(target) };
    const run = new Function("globalThis", "document", "console", "CustomEvent", "setTimeout", triggerSource({ modelBaseUrl: "x" }));
    run(g, { addEventListener() {} }, { log: (m: string) => logs.push(m) }, CustomEvent, (fn: () => void) => timers.push(fn));
    // Every timer fires, however late: without the completion signal the control must not begin.
    for (const t of timers.splice(0)) t();
    expect(logs).toEqual([]);
    // The probe started: the trigger dispatched the config event it listens for.
    // The probe signals completion: only now does the control run.
    g.dispatchEvent(new CustomEvent("tbas-feasibility-done"));
    expect(logs).toEqual(["TBAS_SMOKE_CSP_CONTROL_BEGIN"]);
    for (const t of timers.splice(0)) t();
    expect(logs[1]).toMatch(/^TBAS_SMOKE_CSP_CONTROL \{"blocked":(?:true|false),"violation":false\}$/);
  });

  it("the probe dispatches the completion event the trigger waits for, whether it finished or failed", () => {
    const probe = readRepo("src/feasibility/probe.ts");
    expect(probe).toContain('"tbas-feasibility-done"');
    expect(probe).toMatch(/\.catch\([^]*\.finally\([^]*tbas-feasibility-done/);
  });

  it("partitions CSP console lines: only the control's own eval violation inside its window is exempt", () => {
    const log = (...lines: string[]) => lines.map((line) => ({ line }));
    const at = controlSourceLine(triggerSource({ modelBaseUrl: "http://localhost:1" }));
    expect(at).toBe(controlSourceLine(triggerSource({})));
    expect(triggerSource({}).split("\n")[at! - 1]).toContain('new Function("return 1")');
    const opts = { controlLine: at };
    const begin = "console.log: \"TBAS_SMOKE_CSP_CONTROL_BEGIN\"";
    const end = 'console.log: "TBAS_SMOKE_CSP_CONTROL {\\"blocked\\":true,\\"violation\\":true}"';
    const v = "console.log: TBAS_SMOKE_CSP_VIOLATION script-src-elem blocked=inline at moz-extension://u/ui/pages/space.html:3";
    // What ESR 153.9.0 and Release 162.0 print: the bare scheme as sourceFile, and the line twice for one new Function.
    const own = `console.log: "TBAS_SMOKE_CSP_VIOLATION script-src blocked=eval at moz-extension:${at}"`;
    const ownUrl = `console.log: "TBAS_SMOKE_CSP_VIOLATION script-src blocked=eval at moz-extension://u/smoke/trigger.js:${at}:9"`;
    const native = "Content-Security-Policy: The page’s settings blocked a JavaScript eval (script-src) from being executed because it violates the following directive: “script-src 'self'”";

    // The recorded host log (tbas-smoke-out/thunderbird.log): the duplicated control violation passes.
    const recorded = partitionCspLines(log("TBAS_SMOKE_RESULT {}", begin, own, own, end), opts);
    expect(recorded).toEqual({ ordinary: [], control: [own, own], controlStarted: true });
    expect(partitionCspLines(log("x", v, begin, ownUrl, native, end), opts)).toEqual({ ordinary: [v], control: [ownUrl, native], controlStarted: true });

    // The control never started (the probe never finished): every violation is ordinary, and nothing counts as control.
    expect(partitionCspLines(log(v, v), opts)).toEqual({ ordinary: [v, v], control: [], controlStarted: false });
    expect(partitionCspLines(log(own, own), opts)).toEqual({ ordinary: [own, own], control: [], controlStarted: false });
    // The control started but its violation never reached the console: no control line, so the detector check fails.
    expect(partitionCspLines(log(begin, end), opts)).toEqual({ ordinary: [], control: [], controlStarted: true });
    // A violation raised mid-probe, before the marker, is ordinary.
    const late = partitionCspLines(log("TBAS_SMOKE event received", "... 20 s of probe ...", v, "TBAS_SMOKE_RESULT {}", begin), opts);
    expect(late.ordinary).toEqual([v]);
    // The control's own shape after its result line closed the window is ordinary: the window does not stay open.
    expect(partitionCspLines(log(begin, own, end, own), opts)).toEqual({ ordinary: [own], control: [own], controlStarted: true });
    // Without the provoking line, nothing in the window is exempt.
    expect(partitionCspLines(log(begin, own, end), { controlLine: null }).ordinary).toEqual([own]);

    // Inside the window, a violation from another script or line, of another directive or of another kind fails the run.
    const otherLine = `console.log: "TBAS_SMOKE_CSP_VIOLATION script-src blocked=eval at moz-extension:${at! + 40}"`;
    const otherSource = `console.log: TBAS_SMOKE_CSP_VIOLATION script-src blocked=eval at moz-extension://u/smoke/feasibility.js:${at}`;
    const otherScheme = `console.log: TBAS_SMOKE_CSP_VIOLATION script-src blocked=eval at https:${at}`;
    const otherDirective = `console.log: TBAS_SMOKE_CSP_VIOLATION connect-src blocked=https://evil.example at moz-extension:${at}`;
    const otherKind = `console.log: TBAS_SMOKE_CSP_VIOLATION script-src blocked=https://cdn.example/x.js at moz-extension:${at}`;
    const nativeOther = "Content-Security-Policy: The page’s settings blocked the loading of a resource (img-src) at https://evil.example/p.png";
    const nativeOtherFile = `${native} at moz-extension://u/smoke/feasibility.js:90`;
    const b = partitionCspLines(log(begin, own, otherLine, otherSource, otherScheme, otherDirective, otherKind, nativeOther, nativeOtherFile, native, own, end), opts);
    expect(b.control).toEqual([own, native, own]);
    expect(b.ordinary).toEqual([otherLine, otherSource, otherScheme, otherDirective, otherKind, nativeOther, nativeOtherFile]);
  });

  it("decodes the escaped console line Thunderbird prints, and nothing else", () => {
    const report = { steps: [{ name: "x", ok: true }], cspViolations: [] };
    const line = `console.log: ${JSON.stringify(`TBAS_SMOKE_RESULT ${JSON.stringify(report)}`)}`;
    expect(parseResultLine(line)).toEqual(report);
    expect(parseResultLine(`[+ 10ms] ${line}`)).toEqual(report);
    expect(parseResultLine('console.log: "TBAS_SMOKE onSuspend t=1"')).toBeNull();
    expect(parseResultLine('console.log: "TBAS_SMOKE_CSP_CONTROL {\\"blocked\\":true,\\"violation\\":true}"', "TBAS_SMOKE_CSP_CONTROL")).toEqual({ blocked: true, violation: true });
    expect(parseResultLine("console.error: TBAS_SMOKE_RESULT {}")).toBeNull();
    expect(parseResultLine('console.log: "TBAS_SMOKE_RESULT {not json"')).toBeNull();
  });
});

describe("production background check", () => {
  const lines = (...text: string[]) => text.map((line) => ({ line }));
  it("started: the production background's own console line, with no fallback line", () => {
    expect(productionBackgroundStatus(lines('console.info: "thunderbird-agent-skeleton: background started" ""'))).toEqual({ started: true, startedLine: 'console.info: "thunderbird-agent-skeleton: background started" ""', degraded: [] });
  });
  it("not started: the probe's lines are not the production background's", () => {
    const status = productionBackgroundStatus(lines("TBAS_SMOKE event-page-start", 'console.log: "TBAS_SMOKE_RESULT {}"'));
    expect(status.started).toBe(false);
  });
  it("degraded: a started page that fell back because browser.alarms is missing is reported, not passed", () => {
    const status = productionBackgroundStatus(lines('console.error: "browser.alarms is unavailable; scheduling is disabled"', 'console.info: "thunderbird-agent-skeleton: background started"'));
    expect(status.started).toBe(true);
    expect(status.degraded).toHaveLength(1);
  });
  it("run-smoke makes it a check that gates SMOKE_STATUS and records it in smoke-result.json", () => {
    const src = readRepo("scripts/smoke/run-smoke.mjs");
    expect(src).toMatch(/productionBackgroundStarted: productionBackground\.started && productionBackground\.degraded\.length === 0/);
    expect(src).toMatch(/Object\.values\(result\.checks\)\.every\(Boolean\)/);
  });
  it("the shipping background logs the line the smoke looks for (and the probe's TBAS_SMOKE literals stay out of it)", () => {
    const bg = readRepo("src/background/index.ts");
    expect(bg).toContain("thunderbird-agent-skeleton: background started");
    expect(bg).not.toContain("TBAS_SMOKE");
  });
});

describe("smoke runner helpers", () => {
  it("--install runs snap install when the snap is absent and snap refresh when present, for the two channels only", () => {
    expect(SNAP_CHANNELS).toEqual(["esr/stable", "latest/candidate"]);
    expect(installCommand("esr/stable", false)).toEqual({ cmd: "sudo", args: ["snap", "install", "thunderbird", "--channel=esr/stable"] });
    expect(installCommand("latest/candidate", true)).toEqual({ cmd: "sudo", args: ["snap", "refresh", "thunderbird", "--channel=latest/candidate"] });
    for (const bad of ["latest/stable", "esr/stable --classic", "", "esr/stable; rm -rf /", undefined]) expect(() => installCommand(bad as string, true), String(bad)).toThrow(/--install expects one of/);
  });

  it("--install without a valid channel exits 2 before anything is installed", () => {
    for (const args of [["--install"], ["--install", "bogus"], ["--install", "--out", "x"]]) {
      const r = spawnSync(process.execPath, [join(REPO, "scripts/smoke/run-smoke.mjs"), ...args], { encoding: "utf8" });
      expect(r.status, args.join(" ")).toBe(2);
      expect(r.stderr, args.join(" ")).toMatch(/--install/);
    }
  });

  it("names both channel commands as preconditions in the script header and in docs/compatibility.md", () => {
    for (const text of [readRepo("scripts/smoke/run-smoke.mjs"), readRepo("docs/compatibility.md")]) {
      expect(text).toContain("sudo snap install thunderbird --channel=esr/stable");
      expect(text).toContain("sudo snap refresh thunderbird --channel=latest/candidate");
    }
  });

  it("summarizes probe steps: a skipped step (ok: null) is listed on its own and is not a pass", () => {
    const report = {
      steps: [
        { name: "a", ok: true, detail: "x" },
        { name: "b", ok: false, detail: "boom" },
        { name: "c", ok: null, skipped: true, detail: "no browser.messages.tags" },
      ],
    };
    expect(summarizeSteps(report)).toEqual({ passed: ["a"], failed: ["b"], skipped: [{ name: "c", reason: "no browser.messages.tags" }] });
    expect(summarizeSteps(null)).toEqual({ passed: [], failed: [], skipped: [] });
    // An all-skipped report has no passes at all.
    expect(summarizeSteps({ steps: [{ name: "c", ok: null, skipped: true, detail: "n/a" }] }).passed).toEqual([]);
  });

  it("hashes a file set by name and content, independent of key order", () => {
    const a = { "smoke/x.js": Buffer.from("1"), "smoke/chunks/y.js": Buffer.from("2") };
    const reordered = { "smoke/chunks/y.js": Buffer.from("2"), "smoke/x.js": Buffer.from("1") };
    expect(hashFileSet(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashFileSet(reordered)).toBe(hashFileSet(a));
    expect(hashFileSet({ ...a, "smoke/x.js": Buffer.from("changed") })).not.toBe(hashFileSet(a));
    expect(hashFileSet({ "smoke/x2.js": a["smoke/x.js"], "smoke/chunks/y.js": a["smoke/chunks/y.js"] })).not.toBe(hashFileSet(a));
  });

  it("the runner records the production XPI, smoke build and tested XPI hashes in smoke-result.json", () => {
    const src = readRepo("scripts/smoke/run-smoke.mjs");
    for (const key of ["productionXpiSha256", "smokeBuildSha256", "testedXpiSha256"]) expect(src, key).toContain(`${key}:`);
    expect(src).toContain("sha256(testedXpi)");
  });
});

describe("console line splitter (stdout and stderr buffered separately)", () => {
  it("parses a JSON line split across chunks", () => {
    const lines: string[] = [];
    const split = createLineSplitter((l) => lines.push(l));
    const report = `console.log: ${JSON.stringify(`TBAS_SMOKE_RESULT ${JSON.stringify({ steps: [{ name: "x", ok: true }], cspViolations: [] })}`)}`;
    const half = Math.floor(report.length / 2);
    split.write(report.slice(0, half));
    expect(lines).toEqual([]);
    split.write(report.slice(half) + "\nnext");
    expect(lines).toEqual([report]);
    expect(parseResultLine(lines[0]!)).toEqual({ steps: [{ name: "x", ok: true }], cspViolations: [] });
    split.flush();
    expect(lines).toEqual([report, "next"]); // the unterminated tail is emitted at flush
  });

  it("does not stitch stdout and stderr chunks together: one splitter per stream", () => {
    const lines: string[] = [];
    const out = createLineSplitter((l) => lines.push(`out:${l}`));
    const err = createLineSplitter((l) => lines.push(`err:${l}`));
    out.write("TBAS_SMOKE_RES");
    err.write("JavaScript error: boom\n");
    out.write("ULT {}\n");
    expect(lines).toEqual(["err:JavaScript error: boom", "out:TBAS_SMOKE_RESULT {}"]);
  });

  it("handles CRLF, blank lines and multi-byte characters split across byte chunks", () => {
    const lines: string[] = [];
    const split = createLineSplitter((l) => lines.push(l));
    const bytes = Buffer.from("a\r\n\nä\u20ac\n");
    split.write(bytes.subarray(0, 5)); // ends inside the multi-byte euro sign
    split.write(bytes.subarray(5));
    expect(lines).toEqual(["a", "ä\u20ac"]);
  });

  it("run-smoke feeds each of the child's streams through its own splitter", () => {
    const src = readRepo("scripts/smoke/run-smoke.mjs");
    expect(src).toMatch(/child\.stdout\.on\("data", \(chunk\) => stdoutLines\.write/);
    expect(src).toMatch(/child\.stderr\.on\("data", \(chunk\) => stderrLines\.write/);
  });
});

describe("mock model CORS preflight", () => {
  it("explicitly allows authorization and content-type, not only the wildcard", async () => {
    const mock = await startMockModel();
    try {
      const res = await fetch(`${mock.baseUrl}/chat/completions`, { method: "OPTIONS", headers: { origin: "moz-extension://x", "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type" } });
      expect(res.status).toBe(204);
      const allowed = (res.headers.get("access-control-allow-headers") ?? "").toLowerCase().split(/\s*,\s*/);
      expect(allowed).toEqual(expect.arrayContaining(["authorization", "content-type"]));
    } finally {
      await mock.close();
    }
  });
});

describe("smoke XPI audit (check:xpi before install)", () => {
  const compat = readRepo("docs/compatibility.md");
  const prod = () => readXpiEntries(createXpiBytes(goodFiles()));
  it("passes for clean smoke files and aborts the run on a violation", () => {
    expect(checkSmokeXpi(prod(), { "smoke/feasibility.js": "export const a = 1;\n" }, compat, null)).toEqual([]);
    const bad = checkSmokeXpi(prod(), { "smoke/feasibility.js": 'new Function("return 1")();\n', "smoke/x.js.map": "{}" }, compat, null).map((v) => v.code);
    expect(bad).toEqual(expect.arrayContaining(["EVAL_USE", "SOURCEMAP"]));
  });

  it("run-smoke passes the production entries in, turns violations into problems, and exits 2 before installing", () => {
    const src = readRepo("scripts/smoke/run-smoke.mjs");
    expect(src).toContain("buildSmokeBundle(entries)");
    expect(src).toMatch(/xpi\.map\(\(x\) => `check:xpi \$\{x\.code\}/);
    // the problems check (return 2) sits before the profile is created and Thunderbird is spawned
    expect(src.indexOf("smokeBuild.problems.length")).toBeLessThan(src.indexOf("spawn(\"xvfb-run\""));
    expect(src).toMatch(/smokeBuild\.problems\.length\) \{[\s\S]{0,200}return 2/);
  });
});

describe("smoke XPI path resolution", () => {
  it("--xpi given with no dist/ does not read dist/ (and does not throw)", () => {
    const repo = mkdtempSync(join(tmpdir(), "tbas-nodist-"));
    expect(() => resolveXpiPath("/some/where/x.xpi", repo)).not.toThrow();
    expect(resolveXpiPath("/some/where/x.xpi", repo)).toBe("/some/where/x.xpi");
  });

  it("without --xpi, picks the single .xpi in dist/, or reports a missing path when dist/ has none", () => {
    const repo = mkdtempSync(join(tmpdir(), "tbas-dist-"));
    expect(resolveXpiPath(null, repo)).toBe(join(repo, "dist", "missing.xpi"));
    mkdirSync(join(repo, "dist"));
    expect(resolveXpiPath(null, repo)).toBe(join(repo, "dist", "missing.xpi"));
    writeFileSync(join(repo, "dist", "ext.xpi"), "x");
    expect(defaultXpiPath(repo)).toBe(join(repo, "dist", "ext.xpi"));
    expect(resolveXpiPath(null, repo)).toBe(join(repo, "dist", "ext.xpi"));
  });

  it("with several .xpi in dist/, picks <name>-<version>.xpi from package.json, else fails naming the candidates and --xpi", () => {
    const repo = mkdtempSync(join(tmpdir(), "tbas-dist-many-"));
    mkdirSync(join(repo, "dist"));
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "ext", version: "1.2.0" }));
    for (const f of ["a-old.xpi", "z-other.xpi"]) writeFileSync(join(repo, "dist", f), "x");
    expect(() => defaultXpiPath(repo)).toThrow(/a-old\.xpi[\s\S]*z-other\.xpi[\s\S]*--xpi/);
    expect(() => resolveXpiPath(null, repo)).toThrow(/--xpi/);
    expect(resolveXpiPath("/some/where/x.xpi", repo)).toBe("/some/where/x.xpi");
    writeFileSync(join(repo, "dist", "ext-1.2.0.xpi"), "x");
    expect(defaultXpiPath(repo)).toBe(join(repo, "dist", "ext-1.2.0.xpi"));
  });

  it("run-smoke resolves the XPI through resolveXpiPath and turns a selection failure into a usage error (exit 2)", () => {
    const src = readRepo("scripts/smoke/run-smoke.mjs");
    expect(src).toMatch(/resolveXpiPath\(arg\("--xpi", null\)\)/);
    expect(src).toMatch(/catch \(e\) \{[\s\S]{0,120}smoke: [\s\S]{0,80}return 2/);
  });
});

describe("smoke profile process cleanup", () => {
  const profile = "/home/u/tbas-smoke-out/profile-1";
  const fake = (pgrepStatuses: number[]) => {
    const calls: { cmd: string; args: string[] }[] = [];
    let p = 0;
    const run = (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      return { status: cmd === "pgrep" ? (pgrepStatuses[Math.min(p++, pgrepStatuses.length - 1)] ?? 1) : 0 };
    };
    return { calls, run: run as any, wait: async () => {} };
  };

  it("ends pkill's options with -- before the pattern, so a pattern is never read as a flag", async () => {
    const f = fake([1]);
    expect(await stopProfileProcesses("-weird", f)).toBe(true);
    expect(f.calls[0]).toEqual({ cmd: "pkill", args: ["-f", "--", "-profile -weird"] });
    expect(f.calls[1]).toEqual({ cmd: "pgrep", args: ["-f", "--", "-profile -weird"] });
  });

  it("returns true as soon as no matching process survives", async () => {
    const f = fake([0, 1]);
    expect(await stopProfileProcesses(profile, f)).toBe(true);
    expect(f.calls.filter((c) => c.cmd === "pgrep")).toHaveLength(2);
  });

  it("retries, escalating to SIGKILL, then returns false while a matching process survives (the profile must be kept)", async () => {
    const f = fake([0]);
    expect(await stopProfileProcesses(profile, { ...f, attempts: 4 })).toBe(false);
    const pkills = f.calls.filter((c) => c.cmd === "pkill");
    expect(pkills).toHaveLength(4);
    expect(pkills[0]!.args).not.toContain("-KILL");
    expect(pkills[3]!.args[0]).toBe("-KILL");
  });

  it("does not treat an unverifiable pgrep (exit 2+) as 'gone'", async () => {
    expect(await stopProfileProcesses(profile, { ...fake([2]), attempts: 2 })).toBe(false);
  });

  it("run-smoke deletes the profile only when the processes are confirmed gone, and warns otherwise", () => {
    const src = readRepo("scripts/smoke/run-smoke.mjs");
    expect(src).toMatch(/else if \(profileProcessesGone\) rmSync\(profile/);
    expect(src).toMatch(/console\.warn\(`smoke: a process matching/);
  });
});
