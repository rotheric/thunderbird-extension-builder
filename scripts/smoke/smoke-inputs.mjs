// Pure helpers of the smoke runner: which production XPI it starts from, and which CSP console lines
// belong to the detector control rather than to the extension.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const CSP_LINE = /Content[- ]Security[- ]Policy|TBAS_SMOKE_CSP_VIOLATION/i;

/**
 * The violation the detector control provokes on purpose: `new Function(...)` in the smoke trigger script, which the
 * event page's CSP blocks as an eval under script-src. Nothing outside the control window is exempt.
 */
export const CSP_CONTROL = { source: "smoke/trigger.js", directive: "script-src", blocked: "eval" };

/** The control's result line; it closes the control window (the trigger prints it 500 ms after the provocation). */
export const CSP_CONTROL_RESULT = /TBAS_SMOKE_CSP_CONTROL \{/;
const CSP_CONTROL_BEGIN = /TBAS_SMOKE_CSP_CONTROL_BEGIN/;

/** The 1-based line of the trigger script that provokes the control violation (`new Function(`), or null. */
export function controlSourceLine(triggerText) {
  const i = triggerText.split("\n").findIndex((l) => l.includes("new Function("));
  return i >= 0 ? i + 1 : null;
}

const WATCHER_LINE = /TBAS_SMOKE_CSP_VIOLATION (\S+) blocked=(\S*) at (\S+?)"?\s*$/;
const SCRIPT_FILE = /[^\s"'“”()]+\.m?js(?=[:\s"'”)]|$)/g;
// ESR 153 and Release 162 report an extension script's sourceFile as the bare scheme ("moz-extension"), not its URL,
// so the CSP watcher prints `at moz-extension:<line>`. A full URL ending in the trigger's path is accepted too.
const WATCHER_SOURCE = new RegExp(`^(?:moz-extension|\\S*/${CSP_CONTROL.source.replace(/[.]/g, "\\.")}):(\\d+)(?::\\d+)?$`);

/**
 * Is this CSP console line the control's own violation? The CSP watcher's line must name the control's directive,
 * an eval, and the trigger script (by URL, or by the bare scheme Thunderbird reports) at `controlLine`, the line
 * that provokes it. Thunderbird's own "blocked a JavaScript eval (script-src)" line must be an eval under that
 * directive and name no script file other than the trigger. Every recorded run on ESR 153 and Release 162 raised the
 * event twice for the one `new Function`, so the watcher line repeats; each copy matches.
 * @param {string} line
 * @param {number | null} controlLine
 */
export function isControlViolation(line, controlLine) {
  const w = WATCHER_LINE.exec(line);
  if (w) {
    const [, directive, blocked, source] = w;
    const at = WATCHER_SOURCE.exec(source);
    return directive === CSP_CONTROL.directive && blocked === CSP_CONTROL.blocked && at !== null && controlLine != null && Number(at[1]) === controlLine;
  }
  if (/TBAS_SMOKE_CSP_VIOLATION/.test(line)) return false; // a watcher line in an unexpected shape is never exempt
  if (!/\beval\b/i.test(line) || !line.includes(`(${CSP_CONTROL.directive})`)) return false;
  return [...line.matchAll(SCRIPT_FILE)].every((m) => m[0].endsWith(CSP_CONTROL.source));
}

/**
 * Splits the console lines into ordinary violations, which fail the run, and the control's own. The control window
 * runs from the BEGIN marker to the control's result line (to the end of the log when that line never came). Inside
 * it only the control's own violation (isControlViolation at `controlLine`) is set aside as `control`; every other
 * CSP line, inside the window or outside it (the whole log when the control never started), is ordinary.
 * @param {{line: string}[]} logLines
 * @param {{controlLine: number | null}} options the trigger line that provokes the control (controlSourceLine)
 */
export function partitionCspLines(logLines, { controlLine }) {
  const begin = logLines.findIndex((l) => CSP_CONTROL_BEGIN.test(l.line));
  const endAt = begin >= 0 ? logLines.findIndex((l, i) => i > begin && CSP_CONTROL_RESULT.test(l.line)) : -1;
  const end = begin < 0 ? begin : endAt >= 0 ? endAt : logLines.length;
  const ordinary = [];
  const control = [];
  logLines.forEach((l, i) => {
    if (!CSP_LINE.test(l.line)) return;
    if (i > begin && begin >= 0 && i < end && isControlViolation(l.line, controlLine)) control.push(l.line);
    else ordinary.push(l.line);
  });
  return { ordinary, control, controlStarted: begin >= 0 };
}

/**
 * The production XPI in <repoRoot>/dist/ when --xpi is not given: the only `.xpi` there, or, among several, the
 * `<name>-<version>.xpi` that `npm run package` writes for package.json. With none, a path that does not exist
 * (the caller reports it). Several and none of them that file: throws, naming the candidates and --xpi.
 */
export function defaultXpiPath(repoRoot) {
  const dist = join(repoRoot, "dist");
  const candidates = existsSync(dist) ? readdirSync(dist).filter((f) => f.endsWith(".xpi")).sort() : [];
  if (candidates.length <= 1) return join(dist, candidates[0] ?? "missing.xpi");
  const pkgFile = join(repoRoot, "package.json");
  const pkg = existsSync(pkgFile) ? JSON.parse(readFileSync(pkgFile, "utf8")) : {};
  const own = `${pkg.name}-${pkg.version}.xpi`;
  if (candidates.includes(own)) return join(dist, own);
  throw new Error(`dist/ holds ${candidates.length} XPIs (${candidates.join(", ")}) and none is ${own}; pass the one to test with --xpi <path>`);
}

/** `--xpi` wins; dist/ is consulted (lazily) only when it is not given, so `--xpi` works without a dist/. */
export function resolveXpiPath(xpiArg, repoRoot) {
  return resolve(xpiArg ?? defaultXpiPath(repoRoot));
}
