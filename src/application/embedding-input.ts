/** Apply the provider's UTF-16 code unit limit without splitting a surrogate pair. */
export function truncateEmbeddingInput(full: string, maxInputChars: number): { input: string; truncated: boolean } {
  if (full.length <= maxInputChars) return { input: full, truncated: false };
  let cut = full.slice(0, maxInputChars);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return { input: cut, truncated: true };
}
