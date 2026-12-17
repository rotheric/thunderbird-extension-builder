// @vitest-environment jsdom
// AC-HARD-7: the classifier's Enable text says, before the user enables it, that its tag syncs to IMAP servers and is visible to other mail programs
// (as the prompt filter's notice says before its first tag, AC-TAG-2).
import { describe, expect, it } from "vitest";
import { renderClassifierSettings } from "../../../src/reference/classification/view";

describe("AC-HARD-7: the classifier discloses that its tag syncs to IMAP servers", () => {
  it("the section shown next to Enable says the tag is synced to the server and seen by other mail programs, and stays until removed", () => {
    const target = document.createElement("div");
    document.body.append(target);
    const unmount = renderClassifierSettings(target, { background: { request: () => new Promise(() => {}) } as never, projection: { enable: async () => ({ enabled: false }) } as never, requestReadAccess: async () => ({ granted: false, message: "" }) });
    const text = target.textContent ?? "";
    expect(text).toMatch(/tbas_attention/);
    expect(text).toMatch(/IMAP account/);
    expect(text).toMatch(/syncs? (it|them|the tag) to the server/i);
    expect(text).toMatch(/every other mail program on that account/i);
    // Before the Enable button, so it is read before the click.
    const intro = [...target.querySelectorAll("p")].findIndex((p) => /IMAP/.test(p.textContent ?? ""));
    const all = [...target.querySelectorAll("p, button")];
    const enable = all.findIndex((n) => n.textContent === "Enable classification");
    expect(intro).toBeGreaterThanOrEqual(0);
    expect(all.indexOf(target.querySelectorAll("p")[intro]!)).toBeLessThan(enable);
    unmount();
  });
});
