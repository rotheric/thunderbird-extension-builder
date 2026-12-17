import { isExtensionTagKey } from "../domain";

/** A module can reserve its own namespace for user-defined tags. Only concrete
 * keys from the reviewed grant reach background writes. */
export function tagOwnedBy(declarations: readonly string[], key: string): boolean {
  return isExtensionTagKey(key) && declarations.some(d => d === key || (d.endsWith("_*") && key.startsWith(d.slice(0, -1))));
}

export function overlap(a: string, b: string): boolean {
  const prefix = (s: string) => s.endsWith("_*") ? s.slice(0, -1) : s;
  return a === b || (a.endsWith("_*") && prefix(b).startsWith(prefix(a))) || (b.endsWith("_*") && prefix(a).startsWith(prefix(b)));
}
