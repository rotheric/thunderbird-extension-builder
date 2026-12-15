// Module-graph record for check:bundle. A Vite plugin writes build-meta/bundle-modules.json:
// every module id that reached the bundle (so a forbidden package is caught by identity, not by
// scanning minable text), the importers and dynamic importers of every bundled module (import
// edges: who pulled a module in), the importers and dynamic importers of bundler-stubbed Node built-ins, and, per
// emitted chunk, the SHA-256 of its bytes (so a stale record cannot vouch for a different bundle)
// and its modules in the order the bundler placed them (which is their execution order).
import { sha256 } from "./chunk-map.mjs";
import { writeIfChanged } from "./notices.mjs";

/** `__vite-browser-external` is what Vite substitutes for an imported Node built-in. */
const isBuiltinStub = (id) => id.replace(/^\0/, "").startsWith("__vite-browser-external");

/** Repo-relative, query-free, forward-slash form of a module id (the record is machine-independent). */
export function normalizeModuleId(id, root) {
  const clean = id.split("?")[0].replace(/\\/g, "/");
  const prefix = root.replace(/\\/g, "/").replace(/\/$/, "") + "/";
  return clean.startsWith(prefix) ? clean.slice(prefix.length) : clean;
}

/**
 * @param {{file?: string|null, root: string}} opts
 */
export function bundleModulesPlugin({ file = null, root }) {
  let record = null;
  return {
    name: "tbas-bundle-modules",
    generateBundle(_options, bundle) {
      const ids = new Set();
      for (const id of this.getModuleIds()) {
        const info = this.getModuleInfo(id);
        if (info && info.code !== null && info.code !== undefined) ids.add(id);
      }
      for (const chunk of Object.values(bundle)) if (chunk.type === "chunk") for (const id of Object.keys(chunk.modules)) ids.add(id);
      const stubImporters = new Set();
      for (const id of ids) {
        if (!isBuiltinStub(id)) continue;
        // A static `import "node:fs"` and a dynamic `import("node:fs")` both reach the stub.
        const info = this.getModuleInfo(id);
        for (const importer of [...(info?.importers ?? []), ...(info?.dynamicImporters ?? [])]) stubImporters.add(normalizeModuleId(importer, root));
      }
      // Import edges, keyed by the imported module. Importers are recorded whether or not they
      // reached the bundle themselves (a tree-shaken importer still shows who asked for the module).
      const importers = {};
      const dynamicImporters = {};
      const edgeMap = (target, id, list) => {
        const names = [...new Set((list ?? []).map((i) => normalizeModuleId(i, root)))].sort();
        if (names.length) target[normalizeModuleId(id, root)] = names;
      };
      for (const id of [...ids].sort()) {
        const info = this.getModuleInfo(id);
        edgeMap(importers, id, info?.importers);
        edgeMap(dynamicImporters, id, info?.dynamicImporters);
      }
      record = {
        version: 2,
        modules: [...ids].map((id) => normalizeModuleId(id, root)).sort(),
        importers,
        dynamicImporters,
        builtinStubImporters: [...stubImporters].sort(),
      };
    },
    // Chunk hashes are taken in writeBundle, from the bytes that are written (see chunk-map.mjs).
    writeBundle(_options, bundle) {
      if (!file || !record) return;
      const chunks = {};
      for (const chunk of Object.values(bundle).sort((a, b) => (a.fileName < b.fileName ? -1 : 1))) {
        if (chunk.type !== "chunk") continue;
        chunks[chunk.fileName] = {
          sha256: sha256(Buffer.from(chunk.code, "utf8")),
          externalImports: chunk.imports.filter((i) => !(i in bundle)).sort(),
          // In the order the bundler placed them in the chunk, which is the order they execute.
          modules: Object.keys(chunk.modules).map((id) => normalizeModuleId(id, root)),
        };
      }
      writeIfChanged(file, JSON.stringify({ ...record, chunks }, null, 2) + "\n");
    },
  };
}
