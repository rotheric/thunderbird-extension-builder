// Runs only the benchmark (`npm run bench:vectors`). It is not matched by the default config's `tests/**/*.test.ts`, so
// `npm test` never runs it.
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  root: resolve(import.meta.dirname, "../.."),
  test: { include: ["scripts/bench/*.bench.ts"], testTimeout: 900_000, hookTimeout: 900_000, fileParallelism: false },
});
