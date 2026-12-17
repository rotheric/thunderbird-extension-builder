// docs/privacy-and-safety.md states the prompt filter's real data scope (src/reference/filter/filter.ts). Lives with the module, so it is deleted with it.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMIT, MAX_BODY_CHARS } from "../../../src/reference/filter";

const doc = () => readFileSync(resolve(import.meta.dirname, "../../../docs/privacy-and-safety.md"), "utf8");
/** The "## Prompt filter" section, up to the next heading; line endings normalized like check:docs does (CRLF checkouts). */
const sectionOf = (text: string) => /^## Prompt filter\n([\s\S]*?)(?=^#)/m.exec(text.replace(/\r\n?/g, "\n"))?.[1] ?? "";
const section = () => sectionOf(doc());
const flat = (text: string) => text.replace(/\s+/g, " ");

describe("docs/privacy-and-safety.md, Prompt filter", () => {
  it("finds the same section in a CRLF checkout", () => {
    const text = doc().replace(/\r?\n/g, "\r\n");
    expect(sectionOf(text)).not.toBe("");
    expect(sectionOf(text)).toBe(section());
  });

  it("states that the unread and last-days scopes cover all folders, with each limit in its own phrase", () => {
    const filter = flat(section());
    expect(filter).toMatch(/all folders of all active accounts/);
    expect(filter).toContain(`A run takes at most ${DEFAULT_LIMIT} messages`);
    expect(filter).toContain(`up to ${MAX_BODY_CHARS} characters of each message's text`);
  });
});
