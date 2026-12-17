// docs/privacy-and-safety.md states the chat's real data scope (src/reference/chat/tools.ts). Lives with the module, so it is deleted with it.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_LISTED, MAX_LISTED, MAX_READ_CHARS } from "../../../src/reference/chat";

const REPO = resolve(import.meta.dirname, "../../..");
const read = (path: string) => readFileSync(resolve(REPO, path), "utf8");
/** The "## Agent chat" section of a privacy document, up to the next heading; line endings normalized like check:docs does (CRLF checkouts). */
const sectionOf = (text: string) => /^## Agent chat\n([\s\S]*?)(?=^#)/m.exec(text.replace(/\r\n?/g, "\n"))?.[1] ?? "";
const chatSection = () => sectionOf(read("docs/privacy-and-safety.md"));
const flat = (text: string) => text.replace(/\s+/g, " ");

describe("docs/privacy-and-safety.md, Agent chat", () => {
  it("finds the same section in a CRLF checkout", () => {
    const text = read("docs/privacy-and-safety.md").replace(/\r?\n/g, "\r\n");
    expect(sectionOf(text)).not.toBe("");
    expect(sectionOf(text)).toBe(chatSection());
  });

  it("states that a search reaches every folder, not only the selection", () => {
    const chat = flat(chatSection());
    expect(chat).toMatch(/every folder of every active account/);
    expect(chat).toMatch(/not only the selected messages/);
  });

  it("binds each cap to its own phrase: default and maximum per search, characters per read", () => {
    const chat = flat(chatSection());
    expect(chat).toContain(`returns up to ${DEFAULT_LISTED} messages (at most ${MAX_LISTED})`);
    expect(chat).toContain(`up to ${MAX_READ_CHARS} characters of its text`);
    expect(chat).toContain(`(up to ${MAX_LISTED})`);
  });

  it("says each listed message carries its reference (account id, folder path, Message-ID) and unread flag to the model", () => {
    const chat = flat(chatSection());
    expect(chat).toMatch(/account id, folder path and Message-ID/);
    expect(chat).toMatch(/unread flag/);
    expect(chat).toMatch(/folder names can be sensitive/i);
  });

  it("says mail_read reads any reference the model has: from a search, the selection or an earlier turn", () => {
    const chat = flat(chatSection());
    expect(chat).toMatch(/`mail_read` tool reads any message whose reference the model has/);
    expect(chat).toMatch(/a search, the selection or an earlier turn/);
  });

  it("AGENTS.md's chat row states that its tools reach every folder", () => {
    const row = read("AGENTS.md").split("\n").find((line) => line.startsWith("| `src/reference/chat/`"));
    expect(row).toMatch(/every folder/i);
  });
});
