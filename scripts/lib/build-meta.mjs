// Where the build writes its non-XPI side outputs (bundled-packages.json, chunk-modules.json,
// THIRD-PARTY-NOTICES.txt).
// One resolver shared by vite.config.ts (writer) and package.mjs (reader), so a redirected
// TBAS_BUILD_META_DIR is honoured identically on both sides.
import { join, resolve } from "node:path";

/** @param {string} root project root @param {Record<string, string|undefined>} [env] */
export function buildMetaDir(root, env = process.env) {
  return resolve(env.TBAS_BUILD_META_DIR || join(root, "build-meta"));
}

/** The repo-root notices file the build writes; TBAS_NOTICES_FILE redirects it (tests, CI). */
export function noticesFile(root, env = process.env) {
  return resolve(env.TBAS_NOTICES_FILE || join(root, "THIRD-PARTY-NOTICES.txt"));
}
