import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseCompatibility } from "../../scripts/lib/compat.mjs";

const doc = (allowlistBody: string) => `## Target ESR

| Target ESR | strict_min_version |
|---|---|
| 153.9.0esr | 153.0 |

## Tested versions

| Version | Result | Notes |
|---|---|---|

## Eval allowlist

${allowlistBody}

## Permission table

| API call | Permission | Required or optional |
|---|---|---|
`;

describe("parseCompatibility", () => {
  it("reads only the first table under a heading (a later table or table-like prose adds no rows)", () => {
    const parsed = parseCompatibility(
      doc(`| Package | Reason |
|---|---|
| a | reason a |

Another table follows, for example a changelog:

| Package | Reason |
|---|---|
| b | reason b |`),
    );
    expect(parsed.evalAllowlist).toEqual([{ pkg: "a", reason: "reason a" }]);
  });

  it("keeps an empty reason cell as an empty string", () => {
    expect(parseCompatibility(doc("| Package | Reason |\n|---|---|\n| a |  |")).evalAllowlist).toEqual([{ pkg: "a", reason: "" }]);
  });

  it("returns no rows for an empty table and still finds the target row", () => {
    const parsed = parseCompatibility(doc("| Package | Reason |\n|---|---|"));
    expect(parsed.evalAllowlist).toEqual([]);
    expect(parsed.strictMinVersion).toBe("153.0");
  });
});

describe("docs/compatibility.md manual checklist (a person fills it in, spec Decision 21)", () => {
  const rows = () => {
    const text = readFileSync(join(import.meta.dirname, "../../docs/compatibility.md"), "utf8");
    const section = text.slice(text.indexOf("## Manual checklist results"));
    return section
      .split("\n")
      .filter((l) => l.startsWith("|"))
      .map((l) => l.replace(/^\||\|$/g, "").split("|").map((c) => c.trim()))
      .slice(2); // header and separator
  };

  it("has an empty row for each tested version (ESR and Release) on Linux, Windows and macOS", () => {
    expect(rows().map(([version, os]) => `${version} ${os}`)).toEqual([
      "153.9.0esr Linux", "153.9.0esr Windows", "153.9.0esr macOS", "162.0 Linux", "162.0 Windows", "162.0 macOS",
    ]);
  });

  it("leaves Result and Notes blank in every row: agents do not write manual-validation results", () => {
    for (const [version, os, result, notes] of rows()) expect([result, notes], `${version} ${os}`).toEqual(["", ""]);
  });
});
