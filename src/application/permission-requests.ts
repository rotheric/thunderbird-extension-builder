import type { PermissionGate } from "../domain";

// Permission requests that belong to a feature's own read access, not to tag projection (which owns `TAG_PERMISSIONS`).

/** What reading mail needs (listing, searching, selection). A subset of `TAG_PERMISSIONS`. */
export const READ_PERMISSIONS: readonly string[] = Object.freeze(["accountsRead", "messagesRead"]);

const READ_GRANTED = "Reading mail is allowed.";
const READ_DENIED = "Reading mail was not allowed, so the filter cannot run.";

/**
 * Requests `READ_PERMISSIONS` from `gate`. Call it first in a click handler: the request is issued before any `await`, so
 * the user gesture is still live (AC-PERM-3). A denial, a request that rejects and a gate that throws synchronously all leave reading mail off.
 */
export function requestReadAccess(gate: PermissionGate): Promise<{ granted: boolean; message: string }> {
  let asked: Promise<boolean>;
  try {
    // Issued synchronously (the user gesture). The gate may also throw synchronously (`browser.permissions` is unavailable).
    asked = gate.request([...READ_PERMISSIONS]);
  } catch {
    return Promise.resolve({ granted: false, message: READ_DENIED });
  }
  return asked.then(
    (granted) => ({ granted: granted === true, message: granted === true ? READ_GRANTED : READ_DENIED }),
    () => ({ granted: false, message: READ_DENIED }),
  );
}
