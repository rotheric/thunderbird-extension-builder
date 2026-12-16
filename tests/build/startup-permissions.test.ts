// The production event page (src/background/index.ts -> compose()) must start with only the permissions the shipping
// manifest requests. The page is executed against a `browser` whose namespaces exist only when a REQUIRED manifest
// permission grants them (per the Permission table in docs/compatibility.md, the same data check:xpi reads), and every
// namespace it reaches for at start-up is recorded. A namespace the manifest does not cover is a failure, whether or not
// the code under test tolerates its absence: tolerating it hides the missing permission, it does not remove the need.
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCompatibility } from "../../scripts/lib/compat.mjs";
import { readRepo } from "./helpers";

const manifest = JSON.parse(readRepo("manifest.json")) as { permissions: string[] };
const compat = parseCompatibility(readRepo("docs/compatibility.md"));

/** Permission-table rows by top-level `browser.<namespace>`: the permission sets of every row that mentions it. */
function rowsByNamespace(): Map<string, string[][]> {
  const byNamespace = new Map<string, string[][]>();
  for (const row of compat.permissionTable) {
    for (const m of row.api.matchAll(/browser\.([A-Za-z]+)\b/g)) {
      byNamespace.set(m[1]!, [...(byNamespace.get(m[1]!) ?? []), row.permissions]);
    }
  }
  return byNamespace;
}

/** How a namespace is covered: "free" (needs no permission), "unknown" (no table row), else the permission sets that grant it. */
function coverage(namespace: string, granted: ReadonlySet<string>): "free" | "unknown" | "granted" | "missing" {
  const rows = rowsByNamespace().get(namespace);
  if (!rows) return "unknown";
  if (rows.some((permissions) => permissions.length === 0)) return "free";
  return rows.some((permissions) => permissions.every((p) => granted.has(p))) ? "granted" : "missing";
}

/** A value that answers every property, call and `await` the way a working API would: undefined from promises, no-ops from listeners. */
const permissive = (): unknown => new Proxy(function () {}, { get: (_t, prop) => (prop === "then" ? undefined : permissive()), apply: () => Promise.resolve(undefined) });

/**
 * The only members of a data namespace the event page may read while it starts: event registrations. A listener is how an
 * event page is woken, so it has to be registered synchronously at top level; registering one reads no mail, creates nothing and
 * needs no user gesture. Everything else on these namespaces (`messages.list`, `permissions.request`, `accounts.list`, ...) is data or
 * a prompt and must wait for a call.
 */
const STARTUP_EVENT_MEMBERS: Readonly<Record<string, readonly string[]>> = {
  messages: ["onNewMailReceived"],
  permissions: ["onRemoved", "onAdded"],
};

/** Namespaces whose permission is optional but whose event registration the page attempts at start-up (feature-detected: absent without the permission). */
const FEATURE_DETECTED_AT_STARTUP = new Set(Object.keys(STARTUP_EVENT_MEMBERS));

/** Loads the production background with a `browser` limited to what `permissions` grants; returns the namespaces it reached for and, for the guarded data namespaces, the members. */
async function startBackground(permissions: readonly string[]): Promise<{ touched: string[]; missing: string[]; unknown: string[]; members: string[] }> {
  const granted = new Set(permissions);
  const touched = new Set<string>();
  const members = new Set<string>();
  vi.resetModules();
  vi.stubGlobal(
    "browser",
    new Proxy({}, {
      get: (_t, prop) => {
        if (typeof prop !== "string") return undefined;
        touched.add(prop);
        if (!["free", "granted"].includes(coverage(prop, granted))) return undefined; // an uncovered namespace is absent, as in the host
        if (!(prop in STARTUP_EVENT_MEMBERS)) return permissive();
        return new Proxy({}, { get: (_m, member) => (typeof member === "string" ? (members.add(`${prop}.${member}`), permissive()) : undefined) });
      },
    }),
  );
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  await import("../../src/background/index");
  const names = [...touched].sort();
  return { touched: names, missing: names.filter((n) => coverage(n, granted) === "missing" && !FEATURE_DETECTED_AT_STARTUP.has(n)), unknown: names.filter((n) => coverage(n, granted) === "unknown"), members: [...members].sort() };
}

describe("production background start-up vs. manifest permissions", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("every browser namespace the production background touches at start-up is covered by a required manifest permission", async () => {
    const { touched, missing, unknown } = await startBackground(manifest.permissions);
    expect(touched).toEqual(expect.arrayContaining(["alarms", "runtime"])); // the check is not vacuous
    expect(unknown, "a namespace with no row in the Permission table of docs/compatibility.md").toEqual([]);
    expect(missing, `manifest permissions ${JSON.stringify(manifest.permissions)} do not cover these namespaces`).toEqual([]);
  });

  it("the mail and tag adapters are wired lazily: start-up touches no mail, tag, mail-tab or identity namespace, and from `messages` and `permissions` only event registrations, whether or not the optional permissions are granted", async () => {
    // `messages` carries the tag API (messages.tags.*, messages.update); `folders` the tag folder; `mailTabs` the selection and
    // the tag-folder display; `accounts` the folder list. None may be read while the event page starts. `messages` and `permissions`
    // are read only for `messages.onNewMailReceived` and `permissions.onRemoved/onAdded` (listeners; no data, no prompt).
    const mail = ["accounts", "folders", "messageDisplay", "mailTabs", "identity"];
    const optional = (JSON.parse(readRepo("manifest.json")) as { optional_permissions: string[] }).optional_permissions;
    for (const granted of [manifest.permissions, [...manifest.permissions, ...optional]]) {
      const { touched, members } = await startBackground(granted);
      expect(touched.filter((n) => mail.includes(n))).toEqual([]);
      const allowed = new Set(Object.entries(STARTUP_EVENT_MEMBERS).flatMap(([ns, ms]) => ms.map((m) => `${ns}.${m}`)));
      expect(members.filter((m) => !allowed.has(m)), "a data member of messages/permissions read at start-up").toEqual([]);
    }
  });

  it("with the optional mail permissions granted the page registers the new-mail listener (the check above is not vacuous)", async () => {
    const optional = (JSON.parse(readRepo("manifest.json")) as { optional_permissions: string[] }).optional_permissions;
    const { members } = await startBackground([...manifest.permissions, ...optional]);
    expect(members).toContain("messages.onNewMailReceived");
    expect(members).toContain("permissions.onRemoved");
  });

  it("would have caught the missing `alarms` permission: with only `storage`, alarms (and menus, S14) are reported as uncovered", async () => {
    const { missing } = await startBackground(["storage"]);
    expect(missing).toEqual(["alarms", "menus"]);
  });

  it("the manifest lists `alarms` as a required permission, as the Permission table says", () => {
    const row = compat.permissionTable.find((r) => r.permissions.includes("alarms"))!;
    expect(row.mode).toBe("required");
    expect(manifest.permissions).toContain("alarms");
  });
});
