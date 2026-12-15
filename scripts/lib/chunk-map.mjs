// Chunk -> package attribution map. A Vite plugin records, for every emitted chunk, the
// character span of each bundled node_modules module (read from the bundler's own
// per-module rendered code), keyed by the chunk's SHA-256. check-xpi looks eval/Function
// positions up here instead of parsing comments out of minable JavaScript, so own code
// after a vendor module and marker-like text inside string literals cannot change the
// attribution.
import { createHash } from "node:crypto";
import { packageNameOf, writeIfChanged } from "./notices.mjs";

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * Vendor spans of one chunk: modules are rendered in order, so each module's code is
 * searched for from the end of the previous one; an unlocatable module is left out
 * (its code is then treated as own code, the conservative direction).
 * @param {string} code @param {Record<string, {code?: string|null}>} modules
 * @returns {{start: number, end: number, pkg: string}[]}
 */
export function vendorSpans(code, modules) {
  const spans = [];
  let cursor = 0;
  for (const [id, mod] of Object.entries(modules)) {
    const rendered = mod.code;
    if (!rendered) continue;
    let at = code.indexOf(rendered, cursor);
    if (at < 0) {
      const first = code.indexOf(rendered);
      at = first >= 0 && first === code.lastIndexOf(rendered) ? first : -1;
    }
    if (at < 0) continue;
    cursor = Math.max(cursor, at + rendered.length);
    const pkg = packageNameOf(id);
    if (pkg) spans.push({ start: at, end: at + rendered.length, pkg });
  }
  return spans;
}

/**
 * Plugin: writes {version, files: {<chunk file name>: {sha256, spans}}} to `file`.
 * @param {{file?: string|null}} [opts]
 */
export function chunkMapPlugin({ file = null } = {}) {
  return {
    name: "tbas-chunk-map",
    // writeBundle, not generateBundle: Vite's import analysis rewrites chunk code (preload
    // dependency lists) after user plugins' generateBundle, and the map must hash and index the
    // bytes that are actually written. Vite's HTML plugin also drops script-less HTML entry
    // chunks late, so only chunks that were really written are listed (or check-xpi would
    // report them missing).
    writeBundle(_options, bundle) {
      if (!file) return;
      const files = {};
      for (const chunk of Object.values(bundle).sort((a, b) => (a.fileName < b.fileName ? -1 : 1))) {
        if (chunk.type !== "chunk") continue;
        files[chunk.fileName] = { sha256: sha256(Buffer.from(chunk.code, "utf8")), spans: vendorSpans(chunk.code, chunk.modules) };
      }
      writeIfChanged(file, JSON.stringify({ version: 1, files }, null, 2) + "\n");
    },
  };
}
