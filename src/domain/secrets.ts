/**
 * Cuts every configured secret out of `text`: each non-empty one, whatever its length (settings accept a key of any length, so a short
 * key is still a key). One pass, longest first: a secret that contains another goes whole, and the `[redacted]` marker that replaces one
 * is never searched for another.
 */
export function cutSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  const keys = [...new Set(secrets.filter((s): s is string => typeof s === "string" && s !== ""))].sort((a, b) => b.length - a.length);
  if (keys.length === 0) return text;
  return text.replace(new RegExp(keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g"), "[redacted]");
}
