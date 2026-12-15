#!/usr/bin/env node
// One-off in-VM smoke (spec Decision 14, AC-FEAS-5). A throwaway script, not a maintained
// harness (an automated harness is out of scope for this epic).
//
//   node scripts/smoke/run-smoke.mjs [--install esr/stable|latest/candidate]
//                                    [--xpi dist/<name>.xpi] [--out <dir>] [--idle-wait-ms 75000]
//                                    [--variant messagesRead|scripting] [--default-signing]
//                                    [--no-cors] [--no-host-permissions] [--keep-profile]
//   --install <channel>      first runs `sudo snap install thunderbird --channel=<channel>` (or
//                            `sudo snap refresh ...` when the snap is already installed); needs sudo.
//                            Only esr/stable and latest/candidate are accepted. Without it the script
//                            uses whatever thunderbird snap is installed, so run one of these first:
//                              sudo snap install thunderbird --channel=esr/stable      # ESR (153.9.0esr)
//                              sudo snap refresh thunderbird --channel=latest/candidate # Release candidate (162.0)
//   --default-signing        leave xpinstall.signatures.required unset (the build's own default),
//                            to observe whether an unsigned XPI installs without that override
//   --no-cors                the mock endpoints send no CORS headers (a real provider's behaviour
//                            toward an origin it does not allow)
//   --no-host-permissions    the smoke manifest requests no host_permissions
//
// What it does, in this VM (Linux, no Mozilla aarch64 tarball, so the Thunderbird snap):
//   1. checks `snap`, `xvfb-run` and the installed `thunderbird` snap;
//   2. starts a local mock OpenAI-compatible streaming endpoint and a local mock MCP HTTP server,
//      both reached by the extension as http://localhost:<port>;
//   3. builds the smoke-only bundle (`vite build --mode smoke`: the probe and CSP watcher with the real
//      Pi and MCP dependencies; the shipping XPI contains none of it), audits it (check:bundle with
//      --allow-feasibility, check:notices), copies the packaged XPI, adds the smoke bundle and a trigger
//      script to ONLY the copy, patches the copy's manifest (required permissions for the tag API,
//      the two extra background scripts) and sideloads it into a disposable profile under $HOME (snap
//      confinement) with xpinstall.signatures.required=false and extensions.autoDisableScopes=0;
//   4. runs Thunderbird under xvfb-run, reads the probe's `TBAS_SMOKE_RESULT` line from its
//      stdout/stderr (and the report POST), watches the event page's idle `onSuspend`;
//   5. prints the observations and writes <out>/smoke-result.json + <out>/thunderbird.log.
//    smoke-result.json records the SHA-256 of the production XPI it started from, of the smoke build,
//    and of the patched XPI that was actually sideloaded.
// Exit 0 = every AC-FEAS-5 check observed passing, 1 = ran and something failed, 2 = could not run.
// Probe steps that could not run in this host (ok: null, skipped: true) are listed separately and are
// never counted as passes.
// Nothing here fakes a result: a missing observation is reported as such.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkBundle } from "../check-bundle.mjs";
import { checkXpi } from "../check-xpi.mjs";
import { buildMetaDir } from "../lib/build-meta.mjs";
import { sha256 } from "../lib/chunk-map.mjs";
import { createXpiBytes, readXpiEntries } from "../lib/xpi.mjs";
import { startMockMcp } from "./mock-mcp.mjs";
import { startMockModel } from "./mock-model.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Prefs for a quiet, unsigned-install-friendly disposable profile. */
export const PROFILE_PREFS = {
  "xpinstall.signatures.required": false,
  "extensions.autoDisableScopes": 0,
  "extensions.enabledScopes": 15,
  "extensions.startupScanScopes": 15,
  // Console output of the event page reaches stdout.
  "devtools.console.stdout.chrome": true,
  "devtools.console.stdout.content": true,
  "browser.dom.window.dump.enabled": true,
  // No first-run noise.
  "mail.provider.suppress_dialog_on_startup": true,
  "mail.shell.checkDefaultClient": false,
  "mailnews.start_page.enabled": false,
  "mail.rights.version": 1,
  "app.update.enabled": false,
  "app.update.auto": false,
  "datareporting.policy.dataSubmissionEnabled": false,
  "datareporting.healthreport.uploadEnabled": false,
  "toolkit.telemetry.reportingpolicy.firstRun": false,
  "toolkit.telemetry.enabled": false,
  "mailnews.auto_config_url": "",
};

export function profilePrefs({ defaultSigning = false } = {}) {
  const prefs = { ...PROFILE_PREFS };
  if (defaultSigning) delete prefs["xpinstall.signatures.required"];
  return prefs;
}

export const userJs = (prefs) => Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join("\n") + "\n";

/** The two Thunderbird channels the smoke is run on, and the only values `--install` accepts. */
export const SNAP_CHANNELS = ["esr/stable", "latest/candidate"];

/**
 * The command `--install <channel>` runs: install when the snap is absent, refresh (which also
 * switches channel) when it is present. Never built from free text: the channel must be listed.
 * @returns {{cmd: string, args: string[]}}
 */
export function installCommand(channel, installed) {
  if (!SNAP_CHANNELS.includes(channel)) throw new Error(`--install expects one of ${SNAP_CHANNELS.join(", ")}, got ${JSON.stringify(channel)}`);
  return { cmd: "sudo", args: ["snap", installed ? "refresh" : "install", "thunderbird", `--channel=${channel}`] };
}

/**
 * Probe steps by outcome. A step with ok: null / skipped: true could not run in this host; it is
 * neither a pass nor a failure and is reported on its own.
 * @param {{steps?: {name: string, ok: boolean | null, skipped?: boolean, detail?: unknown}[]} | null} report
 */
export function summarizeSteps(report) {
  const steps = report?.steps ?? [];
  return {
    passed: steps.filter((s) => s.ok === true && !s.skipped).map((s) => s.name),
    failed: steps.filter((s) => s.ok === false).map((s) => s.name),
    skipped: steps.filter((s) => s.skipped === true || s.ok === null).map((s) => ({ name: s.name, reason: String(s.detail ?? "") })),
  };
}

/**
 * Joins output chunks into lines. A line (a probe report is one very long JSON line) is often split
 * across chunks, so each stream needs its own buffer: stdout and stderr chunks must never be
 * stitched together, and the unterminated tail is kept until its newline arrives (or `flush`).
 * @param {(line: string) => void} onLine
 * @returns {{write: (chunk: string | Uint8Array) => void, flush: () => void}}
 */
export function createLineSplitter(onLine) {
  const decoder = new TextDecoder();
  let tail = "";
  const emit = (text) => {
    const parts = (tail + text).split(/\r?\n/);
    tail = parts.pop() ?? "";
    for (const line of parts) if (line) onLine(line);
  };
  return {
    write: (chunk) => emit(typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })),
    flush: () => {
      emit(decoder.decode());
      if (tail) onLine(tail);
      tail = "";
    },
  };
}

/** Files under `<dir>/smoke/` (the smoke build's emitted files) as POSIX path -> bytes. */
export function readSmokeFiles(dir) {
  const files = {};
  const walk = (abs) => {
    for (const name of readdirSync(abs).sort()) {
      const p = join(abs, name);
      if (statSync(p).isDirectory()) walk(p);
      else files[relative(dir, p).split("\\").join("/")] = readFileSync(p);
    }
  };
  if (existsSync(join(dir, "smoke"))) walk(join(dir, "smoke"));
  return files;
}

/** SHA-256 of a file set: of the sorted "<path> <sha256 of content>" lines. Names and contents both count. */
export function hashFileSet(files) {
  const lines = Object.keys(files).sort().map((path) => `${path} ${sha256(Buffer.from(files[path]))}`);
  return sha256(Buffer.from(lines.join("\n") + "\n", "utf8"));
}

/**
 * The smoke-only copy of the manifest: the tag API and display-script registration need
 * permissions the shipping manifest lists as optional (a run-time user gesture grants them), so
 * the copy lists them as required. The smoke bundle (smoke/feasibility.js: the probe and CSP
 * watcher) and the trigger script that starts it are appended after the real background.
 */
export function patchManifest(manifest, { variant = "messagesRead", hostPermissions = true } = {}) {
  const permissions = new Set(manifest.permissions ?? []);
  for (const p of ["messagesTags", "messagesTagsList", "messagesRead"]) permissions.add(p);
  if (variant === "scripting") permissions.add("scripting");
  const bg = manifest.background ?? {};
  // A permission the copy now requires is not also left optional (the host may reject or warn on a name listed twice).
  const stillOptional = (manifest.optional_permissions ?? []).filter((p) => !permissions.has(p));
  return {
    ...manifest,
    permissions: [...permissions],
    ...(manifest.optional_permissions === undefined ? {} : { optional_permissions: stillOptional }),
    ...(hostPermissions ? { host_permissions: ["http://localhost/*", "http://127.0.0.1/*"] } : {}),
    background: { ...bg, scripts: [...(bg.scripts ?? []), "smoke/feasibility.js", "smoke/trigger.js"] },
  };
}

export function triggerSource(config) {
  return `// smoke-only: starts the feasibility probe in this event page. When the probe signals completion
// (the "tbas-feasibility-done" event, dispatched whether it finished or failed) it runs a control
// that PROVOKES a CSP violation, so a clean result is known to be detectable. The control never
// starts on a timer: a slow probe must not be cut short by it.
const config = ${JSON.stringify(config)};
globalThis.addEventListener("tbas-feasibility-done", () => {
  console.log("TBAS_SMOKE_CSP_CONTROL_BEGIN");
  let blocked = false;
  let violation = false;
  document.addEventListener("securitypolicyviolation", () => { violation = true; });
  try { new Function("return 1")(); } catch { blocked = true; }
  setTimeout(() => console.log("TBAS_SMOKE_CSP_CONTROL " + JSON.stringify({ blocked, violation })), 500);
}, { once: true });
globalThis.dispatchEvent(new CustomEvent("tbas-feasibility", { detail: config }));
`;
}

const CSP_LINE = /Content[- ]Security[- ]Policy|TBAS_SMOKE_CSP_VIOLATION/i;

/**
 * Splits the console lines at the control marker. Violations before the marker (the whole log when
 * the control never started) are ordinary and fail the run; only the lines from the marker on belong
 * to the control, which provokes one on purpose.
 * @param {{line: string}[]} logLines
 */
export function partitionCspLines(logLines) {
  const begin = logLines.findIndex((l) => /TBAS_SMOKE_CSP_CONTROL_BEGIN/.test(l.line));
  const before = begin >= 0 ? logLines.slice(0, begin) : logLines;
  const after = begin >= 0 ? logLines.slice(begin) : [];
  return { ordinary: before.filter((l) => CSP_LINE.test(l.line)).map((l) => l.line), control: after.filter((l) => CSP_LINE.test(l.line)).map((l) => l.line), controlStarted: begin >= 0 };
}

/** Console lines the production background (src/background/index.ts) writes; the smoke never adds or fakes them. */
export const PRODUCTION_BACKGROUND_STARTED = /thunderbird-agent-skeleton: background started/;
/** The composition root's fallback when a browser API the extension needs is missing: the page ran, but degraded. */
export const PRODUCTION_STARTUP_DEGRADED = /browser\.alarms is unavailable/;

/**
 * Did the PRODUCTION background (the S3 composition root, `background.js` of the packaged XPI, which runs before the
 * smoke scripts in the same event page) finish start-up, and without falling back? A fallback is logged and survived
 * by design, so "the event page started" alone would not notice a missing permission.
 * @param {{line: string}[]} logLines
 */
export function productionBackgroundStatus(logLines) {
  const started = logLines.find((l) => PRODUCTION_BACKGROUND_STARTED.test(l.line));
  const degraded = logLines.filter((l) => PRODUCTION_STARTUP_DEGRADED.test(l.line)).map((l) => l.line);
  return { started: Boolean(started), startedLine: started?.line ?? null, degraded };
}

/**
 * The probe report from one Thunderbird console line. Thunderbird prints
 * `console.log: "<JSON-escaped string>"`, so the string is decoded first, then the object.
 * @returns {object|null}
 */
export function parseResultLine(line, marker = "TBAS_SMOKE_RESULT") {
  const at = line.indexOf("console.log: ");
  if (at < 0) return null;
  try {
    const printed = JSON.parse(line.slice(at + "console.log: ".length));
    if (typeof printed !== "string" || !printed.startsWith(`${marker} `)) return null;
    return JSON.parse(printed.slice(marker.length + 1));
  } catch {
    return null;
  }
}

/** The newest-by-name `.xpi` in dist/, or a path that does not exist (reported by the caller). Reads dist/ only when called. */
export function defaultXpiPath(repoRoot = REPO_ROOT) {
  const dist = join(repoRoot, "dist");
  const name = existsSync(dist) ? readdirSync(dist).find((f) => f.endsWith(".xpi")) : undefined;
  return join(dist, name ?? "missing.xpi");
}

/** `--xpi` wins; dist/ is consulted (lazily) only when it is not given, so `--xpi` works without a dist/. */
export function resolveXpiPath(xpiArg, repoRoot = REPO_ROOT) {
  return resolve(xpiArg ?? defaultXpiPath(repoRoot));
}

/**
 * Stops every process started with `-profile <profile>` (`--` ends pkill's options, so a pattern
 * is never read as a flag) and confirms none survives. Escalates from SIGTERM to SIGKILL. Returns
 * true only when pgrep reports no match; an unconfirmed result (a survivor, or pgrep failing)
 * returns false so the caller keeps the profile.
 */
export async function stopProfileProcesses(profile, { run = spawnSync, wait = sleep, attempts = 6, delayMs = 500 } = {}) {
  const pattern = `-profile ${profile}`;
  for (let i = 0; i < attempts; i++) {
    run("pkill", i < 2 ? ["-f", "--", pattern] : ["-KILL", "-f", "--", pattern]);
    const alive = run("pgrep", ["-f", "--", pattern]);
    if (alive.status === 1) return true; // pgrep: 1 = no process matched
    await wait(delayMs);
  }
  return false;
}

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
const has = (name) => process.argv.includes(name);

function which(cmd) {
  const r = spawnSync("sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

function preflight() {
  const problems = [];
  if (process.platform !== "linux") problems.push(`platform is ${process.platform}; this script drives the Linux snap`);
  if (!which("snap")) problems.push("snap is not installed");
  if (!which("xvfb-run")) problems.push("xvfb-run is not installed (apt install xvfb)");
  const snaps = which("snap") ? spawnSync("snap", ["list", "thunderbird"], { encoding: "utf8" }) : null;
  if (snaps && snaps.status !== 0) problems.push("the thunderbird snap is not installed (sudo snap install thunderbird --channel=esr/stable)");
  return { problems, snapLine: snaps?.status === 0 ? snaps.stdout.trim().split("\n").pop() : null };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * check:xpi over what the smoke would sideload, before the smoke-only patches: the production XPI's
 * entries plus the smoke build's files, attributed with the SMOKE chunk map (the one that covers
 * `smoke/*.js`) merged with the PRODUCTION chunk map (the shipping chunks bundle the Pi packages since S4, so their
 * vendor `Function` reads need attribution too; the paths never overlap). The patched manifest and the trigger script are left out on purpose: the manifest
 * lists permissions the shipping manifest keeps optional, and the trigger provokes a CSP violation.
 * @param {Map<string, Uint8Array>} productionEntries
 * @param {Record<string, Uint8Array | string>} smokeFiles
 * @param {string} compatMarkdown
 * @param {any} smokeChunkMap
 * @param {any} [productionChunkMap]
 * @returns {{code: string, message: string}[]}
 */
export function checkSmokeXpi(productionEntries, smokeFiles, compatMarkdown, smokeChunkMap, productionChunkMap = null) {
  const entries = new Map(productionEntries);
  for (const [path, bytes] of Object.entries(smokeFiles)) entries.set(path, typeof bytes === "string" ? Buffer.from(bytes) : bytes);
  const chunkMap = smokeChunkMap && productionChunkMap ? { ...smokeChunkMap, files: { ...productionChunkMap.files, ...smokeChunkMap.files } } : smokeChunkMap;
  return checkXpi(entries, compatMarkdown, { chunkMap });
}

/** `vite build --mode smoke`, then check:bundle (allowing src/feasibility), check:notices and check:xpi on its output. */
function buildSmokeBundle(productionEntries) {
  const metaDir = join(buildMetaDir(REPO_ROOT), "smoke");
  const vite = spawnSync(process.execPath, [join(REPO_ROOT, "node_modules/vite/bin/vite.js"), "build", "--mode", "smoke"], { cwd: REPO_ROOT, stdio: ["ignore", "inherit", "inherit"] });
  if (vite.status !== 0) return { problems: ["the smoke build (vite build --mode smoke) failed"] };
  const outDir = join(metaDir, "out");
  const bundle = checkBundle(outDir, { modulesFile: join(metaDir, "bundle-modules.json"), allowFeasibility: true });
  const notices = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/check-notices.mjs"), "--packages", join(metaDir, "bundled-packages.json"), "--notices", join(metaDir, "THIRD-PARTY-NOTICES.txt")], { encoding: "utf8" });
  const files = readSmokeFiles(outDir);
  const chunkMapPath = join(metaDir, "chunk-modules.json");
  const productionChunkMapPath = join(buildMetaDir(REPO_ROOT), "chunk-modules.json");
  const xpi = existsSync(chunkMapPath) && existsSync(productionChunkMapPath)
    ? checkSmokeXpi(productionEntries, files, readFileSync(join(REPO_ROOT, "docs/compatibility.md"), "utf8"), JSON.parse(readFileSync(chunkMapPath, "utf8")), JSON.parse(readFileSync(productionChunkMapPath, "utf8")))
    : [{ code: "CHUNK_MAP_MISSING", message: `${existsSync(chunkMapPath) ? productionChunkMapPath : chunkMapPath} does not exist` }];
  const problems = [
    ...bundle.map((x) => `check:bundle ${x.code}: ${x.message}`),
    ...(notices.status === 0 ? [] : [`check:notices failed: ${notices.stderr.trim()}`]),
    ...xpi.map((x) => `check:xpi ${x.code}: ${x.message}`),
  ];
  return { problems, outDir, files };
}

async function main() {
  const installChannel = arg("--install", null);
  if (has("--install") && !installChannel) {
    console.error(`smoke: --install needs a channel: ${SNAP_CHANNELS.join(" or ")}`);
    return 2;
  }
  if (installChannel) {
    let cmd;
    try {
      cmd = installCommand(installChannel, spawnSync("snap", ["list", "thunderbird"], { stdio: "ignore" }).status === 0);
    } catch (e) {
      console.error(`smoke: ${e.message}`);
      return 2;
    }
    console.log(`smoke: ${cmd.cmd} ${cmd.args.join(" ")}`);
    if (spawnSync(cmd.cmd, cmd.args, { stdio: "inherit" }).status !== 0) {
      console.error("smoke: the snap install/refresh failed (sudo needed)");
      return 2;
    }
  }
  const out = resolve(arg("--out", join(homedir(), "tbas-smoke-out")));
  const idleWaitMs = Number(arg("--idle-wait-ms", "75000"));
  const variant = arg("--variant", "messagesRead");
  const defaultSigning = has("--default-signing");
  const noCors = has("--no-cors");
  const hostPermissions = !has("--no-host-permissions");
  mkdirSync(out, { recursive: true });

  const { problems, snapLine } = preflight();
  if (problems.length) {
    console.error(`smoke: cannot run: ${problems.join("; ")}`);
    return 2;
  }
  const xpiPath = resolve(arg("--xpi", null) ?? defaultXpiPath());
  if (!existsSync(xpiPath)) {
    console.error(`smoke: no XPI at ${xpiPath} (run npm run build && npm run package)`);
    return 2;
  }

  const productionXpiBytes = readFileSync(xpiPath);
  const entries = readXpiEntries(productionXpiBytes);
  if ([...entries.keys()].some((p) => p.startsWith("smoke/"))) {
    console.error(`smoke: ${xpiPath} already contains smoke/ files: it is not a production XPI`);
    return 2;
  }
  const smokeBuild = buildSmokeBundle(entries);
  if (smokeBuild.problems.length) {
    console.error(`smoke: cannot run: ${smokeBuild.problems.join("; ")}`);
    return 2;
  }

  const reports = [];
  const model = await startMockModel({ onReport: (b) => reports.push(b), cors: !noCors });
  const mcp = await startMockMcp({ cors: !noCors });
  // Positive control for upgrade-insecure-requests: the same kind of plain-HTTP server on a
  // non-loopback address. When the policy is in force, a request to it arrives as a TLS ClientHello.
  const lanIp = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address ?? null;
  const control = lanIp ? await startMockModel({ host: "0.0.0.0", cors: true }) : null;
  const manifest = JSON.parse(Buffer.from(entries.get("manifest.json")).toString("utf8"));
  const geckoId = manifest.browser_specific_settings.gecko.id;
  const config = {
    modelBaseUrl: `http://localhost:${model.port}/v1`,
    mcpUrl: `http://localhost:${mcp.port}/mcp`,
    reportUrl: `http://localhost:${model.port}/__report`,
    localhostPingUrl: `http://localhost:${model.port}/__ping`,
    loopbackPingUrl: `http://127.0.0.1:${model.port}/__ping`,
    ...(control ? { controlPingUrl: `http://${lanIp}:${control.port}/__ping` } : {}),
  };

  const files = { ...Object.fromEntries(entries), ...smokeBuild.files };
  files["manifest.json"] = JSON.stringify(patchManifest(manifest, { variant, hostPermissions }), null, 2);
  files["smoke/trigger.js"] = triggerSource(config);
  files["smoke/display-script.js"] = "// smoke-only: registered and unregistered by the probe, never run on a message\n";

  // The profile lives under $HOME: snap confinement blocks most other places.
  const base = join(homedir(), "tbas-smoke");
  const profile = join(base, `profile-${Date.now()}`);
  mkdirSync(join(profile, "extensions"), { recursive: true });
  writeFileSync(join(profile, "user.js"), userJs(profilePrefs({ defaultSigning })));
  const testedXpi = createXpiBytes(files);
  writeFileSync(join(profile, "extensions", `${geckoId}.xpi`), testedXpi);

  const logLines = [];
  const startedAt = Date.now();
  const child = spawn("xvfb-run", ["-a", "-s", "-screen 0 1280x1024x24", "snap", "run", "thunderbird", "-profile", profile, "-no-remote"], { stdio: ["ignore", "pipe", "pipe"], detached: true });
  const record = (line) => logLines.push({ t: Date.now() - startedAt, line });
  const stdoutLines = createLineSplitter(record);
  const stderrLines = createLineSplitter(record);
  child.stdout.on("data", (chunk) => stdoutLines.write(chunk));
  child.stderr.on("data", (chunk) => stderrLines.write(chunk));

  const found = (re) => logLines.find((l) => re.test(l.line));
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline && !found(/TBAS_SMOKE_RESULT /) && reports.length === 0 && child.exitCode === null) await sleep(500);
  const resultSeenAt = Date.now();
  // The detector control starts when the probe signals completion (no fixed delay): wait for its
  // result line, then give the event page time to go idle (default extensions.background.idle.timeout is 30 s).
  while (Date.now() - resultSeenAt < 30_000 && !found(/TBAS_SMOKE_CSP_CONTROL \{/) && child.exitCode === null) await sleep(500);
  const idleFrom = Date.now();
  while (Date.now() - idleFrom < idleWaitMs && !found(/TBAS_SMOKE onSuspend/) && child.exitCode === null) await sleep(500);

  const addonRecord = (() => {
    try {
      const json = JSON.parse(readFileSync(join(profile, "extensions.json"), "utf8"));
      const a = json.addons?.find((x) => x.id === geckoId);
      return a ? { id: a.id, active: a.active, userDisabled: a.userDisabled, appDisabled: a.appDisabled, signedState: a.signedState, location: a.location, version: a.version, permissions: a.userPermissions ?? null, startupDisabled: a.startupDisabled ?? null } : null;
    } catch {
      return null;
    }
  })();

  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {}
  await sleep(3000);
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {}
  const profileProcessesGone = await stopProfileProcesses(profile);
  const controlTls = control ? control.tlsClientHellos() : null;
  const controlRequests = control ? control.requests.map((r) => `${r.method} ${r.url}`) : null;
  stdoutLines.flush();
  stderrLines.flush();
  await Promise.all([model.close(), mcp.close(), control?.close()]);

  const raw = logLines.map((l) => `[+${String(l.t).padStart(6)}ms] ${l.line}`).join("\n");
  writeFileSync(join(out, "thunderbird.log"), raw + "\n");

  const resultLine = found(/TBAS_SMOKE_RESULT /);
  let report = resultLine ? parseResultLine(resultLine.line) : null;
  if (resultLine && !report) console.error(`smoke: could not parse the TBAS_SMOKE_RESULT line; see ${join(out, "thunderbird.log")}`);
  const reportChannel = report ? "console" : reports[0] ? "http post to the mock endpoint" : "none";
  report ??= reports[0] ?? null;
  // The detector control provokes a violation on purpose; only what came before it counts.
  const { ordinary: consoleCsp, control: controlConsoleLines } = partitionCspLines(logLines);
  const controlLine = logLines.find((l) => /TBAS_SMOKE_CSP_CONTROL \{/.test(l.line));
  const controlResult = controlLine ? parseResultLine(controlLine.line, "TBAS_SMOKE_CSP_CONTROL") : null;
  const suspend = found(/TBAS_SMOKE onSuspend/);
  const start = found(/TBAS_SMOKE event-page-start/);
  const step = (name) => report?.steps?.find((s) => s.name === name) ?? null;
  const tlsOnModel = model.tlsClientHellos();
  const productionBackground = productionBackgroundStatus(logLines);

  const result = {
    ranAt: new Date().toISOString(),
    snap: snapLine,
    hashes: {
      // The production XPI (dist/) this run started from, the smoke bundle added to the copy, and
      // the patched XPI that was actually sideloaded.
      productionXpiSha256: sha256(productionXpiBytes),
      smokeBuildSha256: hashFileSet(smokeBuild.files),
      smokeBuildFiles: Object.keys(smokeBuild.files).sort(),
      testedXpiSha256: sha256(testedXpi),
    },
    userAgent: report?.userAgent ?? null,
    variant,
    options: { defaultSigning, noCors, hostPermissions },
    unsignedInstall: addonRecord,
    eventPageStarted: Boolean(start || report),
    eventPageStartLog: start?.line ?? null,
    productionBackground,
    consoleChannel: logLines.length > 0 ? "thunderbird stdout/stderr" : "none",
    reportChannel,
    checks: {
      // The shipping background.js (composition root included) ran to its end and did not fall back.
      productionBackgroundStarted: productionBackground.started && productionBackground.degraded.length === 0,
      // `=== true`: a skipped step (ok: null) is not a pass.
      modelStream: step("model-stream")?.ok === true,
      toolCall: step("agent-tool-call")?.ok === true,
      mcpInitializeAndToolsList: step("mcp-initialize-list-call")?.ok === true,
      noCspViolation: report ? report.cspViolations.length === 0 && consoleCsp.length === 0 : false,
      // The detector works: new Function() provoked on purpose is blocked, raises the page event
      // and shows up on the console. Without this a clean result could mean "nothing was watching".
      cspViolationDetectorControl: Boolean(controlResult?.blocked && controlResult?.violation && controlConsoleLines.length > 0),
    },
    steps: summarizeSteps(report),
    observations: {
      localhostFetchOverHttp: step("fetch-localhost-ping"),
      loopbackIpFetchOverHttp: step("fetch-127.0.0.1-ping"),
      nonLoopbackControl: { probe: step("fetch-nonloopback-control"), url: config.controlPingUrl ?? null, tlsClientHellosAtControlServer: controlTls, requestsAtControlServer: controlRequests },
      mockModelTlsClientHellos: tlsOnModel,
      mockModelRequests: model.requests.map((r) => `${r.method} ${r.url}`),
      originHeaderSeenByModelEndpoint: [...new Set(model.requests.map((r) => r.origin))],
      originHeaderSeenByMcpEndpoint: [...new Set(mcp.requests.map((r) => r.origin))],
      mockMcpRpcMethods: mcp.requests.map((r) => r.rpcMethod).filter(Boolean),
      tagKeyDollarPrefix: step("tag-key:$tbas_result"),
      tagKeyPlain: step("tag-key:tbas_result"),
      displayScriptRegistration: step("display-script-registration"),
      cspDetectorControl: { result: controlResult, consoleLines: controlConsoleLines },
      cspViolationsInPage: report?.cspViolations ?? null,
      cspLinesInConsole: consoleCsp,
      manifestCsp: report?.manifestCsp ?? null,
      eventPageIdleSuspendObserved: Boolean(suspend),
      eventPageIdleSuspendLine: suspend?.line ?? null,
      eventPageIdleMsAfterResult: suspend ? suspend.t - (resultLine?.t ?? start?.t ?? 0) : null,
      eventPageIdleWaitedMs: idleWaitMs,
    },
    report,
  };
  writeFileSync(join(out, "smoke-result.json"), JSON.stringify(result, null, 2) + "\n");
  if (has("--keep-profile")) console.log(`smoke: profile kept at ${profile}`);
  else if (profileProcessesGone) rmSync(profile, { recursive: true, force: true });
  else console.warn(`smoke: a process matching "-profile ${profile}" is still running; the profile was NOT deleted (remove it by hand once the process is gone)`);

  console.log(JSON.stringify(result.checks, null, 2));
  const { passed, failed, skipped } = result.steps;
  console.log(`probe steps: ${passed.length} passed, ${failed.length} failed, ${skipped.length} skipped`);
  for (const name of failed) console.log(`  FAILED: ${name}`);
  for (const sk of skipped) console.log(`  SKIPPED (not a pass): ${sk.name}: ${sk.reason}`);
  console.log(`hashes: ${JSON.stringify({ productionXpiSha256: result.hashes.productionXpiSha256, smokeBuildSha256: result.hashes.smokeBuildSha256, testedXpiSha256: result.hashes.testedXpiSha256 })}`);
  console.log(`smoke: details in ${join(out, "smoke-result.json")}, console in ${join(out, "thunderbird.log")}`);
  const ok = Object.values(result.checks).every(Boolean) && result.eventPageStarted;
  console.log(`SMOKE_STATUS: ${ok ? "ran_pass" : "ran_fail"}`);
  return ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(`smoke: ${e.stack ?? e}`);
      process.exit(2);
    },
  );
}
