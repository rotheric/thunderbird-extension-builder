// AC-REL-2: the Checklist (docs/manual-verification.md) has numbered steps and an EMPTY results template for every MV row, and the
// steps the AC names. AC-REL-3 (static part): the release XPI path is not ignored, so it can be committed, and the README links the
// install instructions and the compatibility record. The hash equality with a fresh `npm run package` is a release step
// (docs/build-and-distribution.md, "Release"), not a unit test: it needs the committed file and a clean build of the same commit.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO, readRepo } from "./helpers";

const CHECKLIST = "docs/manual-verification.md";
const FIELDS = ["Thunderbird version", "OS", "Backend type (local IMAP / Local Folders)", "XPI SHA-256"];

/** The `## MV-n` sections of the Checklist: id, numbered steps, the field rows and the step rows of its results tables. */
function checks(text: string) {
  return text.split(/^## /m).slice(1).filter((s) => /^MV-\d+\b/.test(s)).map((section) => {
    const id = /^(MV-\d+)/.exec(section)![1]!;
    const steps = [...section.matchAll(/^(\d+)\. (.+(?:\n {3}.+)*)/gm)].map((m) => ({ n: Number(m[1]), text: m[2]!.replace(/\s+/g, " ") }));
    const rows = section.split("\n").filter((l) => l.startsWith("|") && !/^\|[-| ]+\|$/.test(l)).map((l) => l.slice(1, -1).split("|").map((c) => c.trim()));
    return { id, steps, rows };
  });
}

/** The MV ids of the epic's acceptance criteria (absent in a fork that dropped specs/: then the Checklist's own ids are the list). */
function specIds(): string[] | undefined {
  const path = join(REPO, "specs/epic-thunderbird-agent-skeleton/acceptance-criteria.md");
  if (!existsSync(path)) return undefined;
  const table = readFileSync(path, "utf8").split(/^## Manual Validation/m)[1] ?? "";
  return [...table.matchAll(/^\| (MV-\d+) \|/gm)].map((m) => m[1]!);
}

describe("AC-REL-2: the Checklist", () => {
  const text = readRepo(CHECKLIST);
  const all = checks(text);

  it("has one section per MV row of the acceptance criteria, in order", () => {
    const ids = specIds();
    expect(all.length).toBeGreaterThanOrEqual(6);
    if (ids) expect(all.map((c) => c.id)).toEqual(ids);
  });

  it.each(checks(readRepo(CHECKLIST)).map((c) => [c.id]))("%s: numbered steps 1..n, and a results template with every field and one pass/fail row per step, all empty", (id) => {
    const c = all.find((x) => x.id === id)!;
    expect(c.steps.length).toBeGreaterThanOrEqual(3);
    expect(c.steps.map((s) => s.n)).toEqual(c.steps.map((_, i) => i + 1));
    for (const field of FIELDS) expect(c.rows.find((r) => r[0] === field), `${id}: ${field}`).toEqual([field, ""]);
    const stepRows = c.rows.filter((r) => /^\d+$/.test(r[0]!));
    expect(stepRows.map((r) => Number(r[0]))).toEqual(c.steps.map((s) => s.n));
    // Agents never fill in results (Decision 21): every result cell is empty.
    for (const row of stepRows) expect(row.slice(1), `${id} step ${row[0]}`).toEqual(["", ""]);
    expect(c.rows.some((r) => r[0] === "Step" && r[1] === "Pass/fail")).toBe(true);
  });

  it("names the steps AC-REL-2 requires: MV-2 restart mid-projection, a non-inbox classifier scope and the re-registered wake; MV-4 indexing across the idle timeout", () => {
    const steps = (id: string) => all.find((c) => c.id === id)!.steps.map((s) => s.text).join("\n");
    expect(steps("MV-2")).toMatch(/projection[^\n]*quit Thunderbird[^\n]*Start Thunderbird again[^\n]*removed/i);
    expect(steps("MV-2")).toMatch(/non-inbox scope[^\n]*tbas_class_attention/i);
    expect(steps("MV-2")).toMatch(/narrowed[^\n]*widened[^\n]*monitorAllFolders[^\n]*update\(\)[^\n]*suspended[^\n]*wakes[^\n]*once/i);
    expect(steps("MV-4")).toMatch(/index[^\n]*more than 60 s[^\n]*suspended during the job[^\n]*complete/i);
  });

  // A message copied or moved in the Thunderbird UI does not fire messages.onNewMailReceived: the new-mail steps deliver it the way new
  // mail arrives (another IMAP client or a server-side rule, with Thunderbird checking every folder), and the negative of step 5 is bracketed
  // by positive deliveries and checks that Thunderbird saw the message as new, so "not tagged" cannot pass because no event fired at all.
  it("MV-2's new-mail steps deliver the message as new mail (never a UI copy), and step 5's negative is controlled", () => {
    const step = (n: number) => all.find((c) => c.id === "MV-2")!.steps.find((s) => s.n === n)!.text;
    for (const n of [5, 6]) {
      expect(step(n), `step ${n}`).toMatch(/another IMAP client|server-side rule/);
      expect(step(n), `step ${n}`).not.toMatch(/\bCopy a new message\b/);
    }
    expect(text.replace(/\s+/g, " ")).toMatch(/check (?:for new messages in )?all folders/i);
    expect(step(5)).toMatch(/Projects[^]*tagged[^]*Inbox[^]*shows it as new[^]*not tagged[^]*Projects[^]*tagged/);
  });

  it("says agents never fill in results, and records the tested XPI's SHA-256", () => {
    expect(text.replace(/\s+/g, " ")).toMatch(/agents never write results here/i);
    expect(text).toMatch(/SHA-256 of `dist\/<name>-<version>\.xpi`/);
  });
});

describe("AC-REL-3: the committed release XPI and the README", () => {
  const pkg = JSON.parse(readRepo("package.json")) as { name: string; version: string };
  const xpi = `dist/${pkg.name}-${pkg.version}.xpi`;

  it("the release XPI path is not ignored (it is committed); other dist/ output still is", () => {
    // --no-index: the rules alone decide. Without it a tracked path is never reported, so the check would pass vacuously once the XPI is committed.
    const ignored = (path: string) => spawnSync("git", ["check-ignore", "-q", "--no-index", path], { cwd: REPO }).status === 0;
    expect(ignored(xpi)).toBe(false);
    expect(ignored("dist/x")).toBe(true);
    expect(ignored(`dist/${pkg.name}-${pkg.version}.xpi.tmp`)).toBe(true);
  });

  it("README links the install instructions and the compatibility record", () => {
    const readme = readRepo("README.md");
    expect(readme).toMatch(/\[[^\]]*install[^\]]*\]\(docs\/build-and-distribution\.md#install-from-file\)/i);
    expect(readme).toMatch(/\[[^\]]*compatibility[^\]]*\]\(docs\/compatibility\.md\)/i);
    expect(readRepo("docs/build-and-distribution.md")).toMatch(/^## Install from file$/m);
  });

  it("the release procedure says how to prove the committed XPI equals a fresh package of the same commit", () => {
    const body = readRepo("docs/build-and-distribution.md").split(/^## /m).find((s) => s.startsWith("Release\n"))!;
    expect(body).toBeDefined();
    expect(body.replace(/\s+/g, " ")).toMatch(/npm run package`[^.]*git diff --exit-code -- dist\//);
    expect(body).toContain("npm run check:removal");
  });
});
