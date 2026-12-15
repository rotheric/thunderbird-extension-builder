import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "../../src");
const text = readFileSync(join(SRC, "domain/mail.ts"), "utf8");

/** Method names declared in `export interface <name> { ... }` (first-level members only). */
function methodNames(source: string, iface: string): string[] {
  const start = source.indexOf(`export interface ${iface} {`);
  expect(start, `${iface} not found`).toBeGreaterThanOrEqual(0);
  const body = source.slice(source.indexOf("{", start) + 1, source.indexOf("\n}", start));
  return [...body.matchAll(/^\s{2}([A-Za-z]\w*)\s*\(/gm)].map((m) => m[1]!);
}

describe("MailActions exposes no delete, send, forward or upload (spec Decision 5)", () => {
  it("enumerates exactly the supported mutations", () => {
    expect(methodNames(text, "MailActions")).toEqual(["addTag", "removeTag", "move", "createFolder"]);
  });

  it("no member of MailActions, MailAccess or the guarded surface is named like a destructive or outbound operation", () => {
    const guarded = readFileSync(join(SRC, "application/guarded-actions.ts"), "utf8");
    const all = [...methodNames(text, "MailActions"), ...methodNames(text, "MailAccess"), ...methodNames(guarded, "GuardedMail")];
    expect(all.length).toBeGreaterThan(6);
    expect(all.filter((n) => /delet|remove(?!Tag)|send|forward|trash|expunge|upload|compose|reply/i.test(n))).toEqual([]);
  });

  it("MailAccess has no mutating method", () => {
    expect(methodNames(text, "MailAccess")).toEqual(["listFolders", "search", "read", "listAttachments", "getAttachment"]);
  });
});
