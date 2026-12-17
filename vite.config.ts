import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";
import { buildMetaDir, noticesFile as resolveNoticesFile } from "./scripts/lib/build-meta.mjs";
import { bundleModulesPlugin } from "./scripts/lib/bundle-modules.mjs";
import { chunkMapPlugin } from "./scripts/lib/chunk-map.mjs";
import { noticesPlugin } from "./scripts/lib/notices.mjs";

import { appearance } from "./src/ui/appearance.ts";
import manifest from "./manifest.json" with { type: "json" };

const root = import.meta.dirname;

// Where the build writes its non-XPI side outputs. Tests point these at a temp dir so they
// never rewrite the repo-root THIRD-PARTY-NOTICES.txt or build-meta/.
const noticesFile = resolveNoticesFile(root);
const metaDir = buildMetaDir(root);

/** Copies repo-root files that belong at the XPI root (manifest, license) verbatim. */
function copyRootFiles(files: string[]): Plugin {
  return {
    name: "tbas-copy-root-files",
    transformIndexHtml(html) {
      const text = manifest.name.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      return html.replaceAll("{{product}}", () => text).replace("<body", `<body data-density="${appearance.density}"`);
    },
    generateBundle() {
      for (const fileName of files) {
        this.emitFile({ type: "asset", fileName, source: readFileSync(resolve(root, fileName)) });
      }
    },
  };
}

const plugins = (dir: string, extra: Plugin[] = []): Plugin[] => [
  ...extra,
  noticesPlugin({ rootFile: dir === metaDir ? noticesFile : resolve(dir, "THIRD-PARTY-NOTICES.txt"), metaFile: resolve(dir, "bundled-packages.json"), supplementalDir: resolve(root, "licenses") }),
  chunkMapPlugin({ file: resolve(dir, "chunk-modules.json") }),
  bundleModulesPlugin({ file: resolve(dir, "bundle-modules.json"), root }),
];

const test = {
  root,
  include: ["tests/**/*.test.ts"],
  globalSetup: ["tests/global-setup.ts"],
  testTimeout: 120_000,
};

// Production: one ES build for the background event page, the page shells and the message display script
// (S14), which is self-contained so its ES output is a classic script (tests/ui/inline-panel.test.ts checks the built file). Output is unminified and un-hashed on purpose:
// reviewable, reproducible, and check-xpi can attribute code to packages.
const production = defineConfig({
  root: resolve(root, "src"),
  publicDir: false,
  base: "./",
  plugins: plugins(metaDir, [copyRootFiles(["manifest.json", "LICENSE"])]),
  build: {
    outDir: resolve(root, "build"),
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: {
        background: resolve(root, "src/background/index.ts"),
        "ui/pages/space": resolve(root, "src/ui/pages/space.html"),
        "ui/pages/onboarding": resolve(root, "src/ui/pages/onboarding.html"),
        "ui/pages/settings": resolve(root, "src/ui/pages/settings.html"),
        "ui/pages/popup": resolve(root, "src/ui/pages/popup.html"),
        // A classic script (a content script is not a module): the file imports and exports nothing, so the ES output is the plain IIFE.
        "ui/message-display/panel": resolve(root, "src/ui/message-display/panel.ts"),
      },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name].js",
        assetFileNames: "assets/[name][extname]",
      },
    },
  },
  test,
});

// `vite build --mode smoke` (S2 feasibility smoke only): builds src/feasibility/entry.ts, the
// probe and CSP watcher, with the real Pi and MCP dependencies, into <build-meta>/smoke/out. Its
// side outputs (chunk map, module-graph record, bundled-package list, notices) sit beside it in
// <build-meta>/smoke/, never next to the production ones. scripts/smoke/run-smoke.mjs adds the
// emitted smoke/ files to a copy of the packaged production XPI. The shipping XPI contains none of this
// (check:bundle fails on any src/feasibility module in the production record).
const smokeDir = resolve(metaDir, "smoke");
const smoke = defineConfig({
  root: resolve(root, "src"),
  publicDir: false,
  base: "./",
  // manifest.json is copied only so check:bundle recognizes the directory as a build; run-smoke
  // takes nothing but the smoke/ files from it.
  plugins: plugins(smokeDir, [copyRootFiles(["manifest.json"])]),
  build: {
    outDir: resolve(smokeDir, "out"),
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: { "smoke/feasibility": resolve(root, "src/feasibility/entry.ts") },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "smoke/chunks/[name].js",
        assetFileNames: "smoke/assets/[name][extname]",
      },
    },
  },
  test,
});

export default defineConfig(({ mode }) => (mode === "smoke" ? smoke : production));
