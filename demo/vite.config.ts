// The demo's dev server (never part of the build or the XPI). OLLAMA_URL: where Ollama listens, seen from this machine.
import { resolve } from "node:path";
import { defineConfig } from "vite";

const ollama = process.env.OLLAMA_URL ?? "http://localhost:11434";

export default defineConfig({
  root: import.meta.dirname,
  server: {
    host: "127.0.0.1",
    fs: { allow: [resolve(import.meta.dirname, "..")] },
    proxy: { "/ollama": { target: ollama, changeOrigin: true, rewrite: (path) => path.replace(/^\/ollama/, "") } },
  },
});
