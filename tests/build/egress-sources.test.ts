// Invariant E1, structural: a transport is never built over the bare global `fetch`. The only places in `src` that may call it are
// the composition root (the one default of the model transport, wrapped by `permittedModelFetch` before any client sees it), the MCP
// connector (whose global `fetch` is called only by the bound fetch, behind the required `origins` check) and the feasibility probe
// (its own local mock servers; a separate build). Anything else that calls `globalThis.fetch` or a bare `fetch(` is an unguarded egress.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..", "..", "src");
const ALLOWED = ["composition.ts", join("adapters", "mcp", "mcp-client.ts"), join("feasibility")];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
}

/** Calls only: `globalThis.fetch(`, `globalThis.fetch.bind(` and a bare `fetch(` (a type such as `typeof globalThis.fetch` is not a call). Comments are skipped. */
export const fetchCalls = (source: string): string[] =>
  source
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .filter((line) => /globalThis\.fetch\s*[(.]\s*(bind\b|\()?|(?<![\w.$#])fetch\(/.test(line) && !/typeof globalThis\.fetch/.test(line.replace(/globalThis\.fetch\s*\(/g, "CALL(")));

describe("E1: no unguarded egress in src", () => {
  it("the scanner finds calls and ignores types and comments", () => {
    expect(fetchCalls("const x = globalThis.fetch(a, b);")).toHaveLength(1);
    expect(fetchCalls("const x = globalThis.fetch.bind(globalThis);")).toHaveLength(1);
    expect(fetchCalls("await fetch(url);")).toHaveLength(1);
    expect(fetchCalls("export type FetchFn = typeof globalThis.fetch;")).toEqual([]);
    expect(fetchCalls("// calls fetch(url) later\n * fetch(url)")).toEqual([]);
    expect(fetchCalls("const f = options.fetch(url); const g = this.#fetch(url);")).toEqual([]);
  });

  it("only the allow-listed files call the global fetch", () => {
    const offenders = files(SRC)
      .map((f) => relative(SRC, f))
      .filter((f) => !ALLOWED.some((a) => f === a || f.startsWith(`${a}/`)))
      .filter((f) => fetchCalls(readFileSync(join(SRC, f), "utf8")).length > 0);
    expect(offenders).toEqual([]);
  });
});
