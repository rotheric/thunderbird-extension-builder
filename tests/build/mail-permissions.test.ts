// Every Thunderbird API call the mail adapters make has a row in the Permission table of docs/compatibility.md, and the
// permissions of that row are declared in the shipping manifest (all of them optional: a run-time user gesture grants them).
// None of those namespaces may be touched while the event page starts (see startup-permissions.test.ts).
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseCompatibility } from "../../scripts/lib/compat.mjs";
import { REPO, readRepo } from "./helpers";

const manifest = JSON.parse(readRepo("manifest.json")) as { permissions: string[]; optional_permissions?: string[] };
const compat = parseCompatibility(readRepo("docs/compatibility.md"));

/** `ns.method` pairs the adapters call on their injected API object (`api.messages.list(...)`). */
function adapterCalls(): string[] {
  const dir = join(REPO, "src/adapters/thunderbird");
  const found = new Set<string>();
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts") && f !== "api.ts")) {
    for (const m of readRepo(`src/adapters/thunderbird/${file}`).matchAll(/\bapi\.(accounts|folders|messages|messageDisplay|mailTabs)\.((?:tags\.)?\w+)\s*\(/g)) found.add(`${m[1]}.${m[2]}`);
  }
  return [...found].sort();
}

/** The table rows covering `browser.<ns>.<method>`. */
function rowsFor(call: string) {
  const [ns, ...rest] = call.split(".") as [string, ...string[]];
  const method = rest.join(".");
  return compat.permissionTable.filter((row) =>
    [...row.api.matchAll(/browser\.(\w+)\.([\w/*.]+)/g)].some(([, rowNs, methods]) => {
      // `messages.tags.list/get` names members of a nested namespace (`tags.list`, `tags.get`), not `messages.get`.
      const names = methods!.split("/");
      const prefix = names[0]!.includes(".") ? names[0]!.slice(0, names[0]!.lastIndexOf(".") + 1) : "";
      const qualified = names.map((n, i) => (i === 0 || n.includes(".") ? n : prefix + n));
      return rowNs === ns && qualified.some((m) => m === method || m === `${prefix}*` || m === "*");
    }),
  );
}

describe("mail adapters vs. the Permission table and the manifest", () => {
  it("finds the calls the adapters make (the scan is not vacuous)", () => {
    expect(adapterCalls()).toEqual(
      expect.arrayContaining(["accounts.list", "folders.create", "messageDisplay.open", "messages.continueList", "messages.get", "messages.getAttachmentFile", "messages.getFull", "messages.list", "messages.listAttachments", "messages.move", "messages.query", "messages.update", "messages.tags.list", "messages.tags.create", "folders.getTagFolder", "mailTabs.getSelectedMessages", "mailTabs.getSelectedFolders", "mailTabs.update", "mailTabs.create"]),
    );
  });

  it.each(adapterCalls())("%s has a Permission-table row whose permissions the manifest declares", (call) => {
    const rows = rowsFor(call);
    expect(rows.length, `no row in the Permission table for browser.${call}`).toBeGreaterThan(0);
    const declared = new Set([...manifest.permissions, ...(manifest.optional_permissions ?? [])]);
    for (const row of rows) for (const permission of row.permissions) expect(declared.has(permission), `browser.${call} needs ${permission}`).toBe(true);
  });

  it("the mail permissions are optional in the manifest, as the table says, and nothing destructive is requested", () => {
    for (const p of ["accountsRead", "messagesRead", "messagesMove", "accountsFolders", "messagesUpdate", "messagesTags", "messagesTagsList"]) {
      expect(manifest.optional_permissions).toContain(p);
      expect(manifest.permissions).not.toContain(p);
    }
    expect([...manifest.permissions, ...(manifest.optional_permissions ?? [])].filter((p) => /delete|send/i.test(p))).toEqual([]);
  });

  it("a call without a table row would be found (the lookup is sensitive)", () => {
    expect(rowsFor("messages.delete").some((r) => r.mode === "never")).toBe(true);
    expect(rowsFor("messages.notARealMethod")).toEqual([]);
  });
});
