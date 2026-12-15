// Source-level import discipline for the Pi and MCP spike (the bundle-level rules are in
// check-bundle.test.ts). Pi types and value imports stay inside src/adapters/pi; only the four
// allowed pi-ai subpaths are imported as values; the MCP client is imported from its root, and only
// by src/adapters/mcp/client.ts, whose first import is the zod-jitless guard.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "../../../src");
const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
const files = walk(SRC).filter((f) => /\.tsx?$/.test(f));

interface Import {
  file: string;
  spec: string;
  typeOnly: boolean;
}
const imports: Import[] = files.flatMap((file) => {
  const text = readFileSync(file, "utf8");
  return [...text.matchAll(/^\s*(?:import|export)\s+(type\s+)?(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']/gm)].map((m) => ({ file: relative(SRC, file), spec: m[2]!, typeOnly: Boolean(m[1]) }));
});

const ALLOWED_PI_AI_VALUE_SUBPATHS = new Set([
  "@earendil-works/pi-ai/models",
  "@earendil-works/pi-ai/providers/openai",
  "@earendil-works/pi-ai/providers/anthropic",
  "@earendil-works/pi-ai/api/openai-completions.lazy",
]);

describe("Pi and MCP import discipline in src/", () => {
  it("finds the imports it is meant to police", () => {
    expect(imports.some((i) => i.spec.startsWith("@earendil-works/pi-ai/"))).toBe(true);
    expect(imports.some((i) => i.spec === "@modelcontextprotocol/client")).toBe(true);
    // The walker sees nested files: a regression that stopped it recursing would hide a bad import.
    expect(files.some((f) => relative(SRC, f).replaceAll("\\", "/") === "adapters/mcp/client.ts")).toBe(true);
  });

  it("imports only the four allowed pi-ai subpaths as values (type-only imports of the root are erased)", () => {
    for (const i of imports.filter((x) => x.spec.startsWith("@earendil-works/pi-ai"))) {
      if (i.spec === "@earendil-works/pi-ai") expect(i.typeOnly, `${i.file} imports the pi-ai root as a value`).toBe(true);
      else expect(ALLOWED_PI_AI_VALUE_SUBPATHS, `${i.file}: ${i.spec}`).toContain(i.spec);
    }
  });

  it("keeps every Pi import inside src/adapters/pi", () => {
    for (const i of imports.filter((x) => x.spec.startsWith("@earendil-works/"))) expect(i.file.replaceAll("\\", "/"), i.spec).toMatch(/^adapters\/pi\//);
  });

  it("imports the MCP client from its root only, never ./stdio, the server, Node transports or Ajv", () => {
    for (const i of imports.filter((x) => /modelcontextprotocol|^ajv|cross-spawn/.test(x.spec))) {
      expect(i.spec, `${i.file}`).toBe("@modelcontextprotocol/client");
    }
  });

  it("imports @modelcontextprotocol/client only in src/adapters/mcp/client.ts: every other module goes through it", () => {
    const importers = imports.filter((x) => x.spec.startsWith("@modelcontextprotocol/")).map((x) => x.file.replaceAll("\\", "/"));
    expect([...new Set(importers)]).toEqual(["adapters/mcp/client.ts"]);
    // Sanity: the probe is a consumer and reaches the client through the module.
    expect(imports.some((i) => i.file.replaceAll("\\", "/") === "feasibility/probe.ts" && i.spec === "../adapters/mcp/client")).toBe(true);
  });

  it("src/adapters/mcp/client.ts imports the zod-jitless guard first, before the MCP client", () => {
    const text = readFileSync(join(SRC, "adapters/mcp/client.ts"), "utf8");
    const specs = [...text.matchAll(/^\s*(?:import|export)\s+(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']/gm)].map((m) => m[1]);
    expect(specs[0]).toBe("./zod-jitless");
    expect(specs.indexOf("@modelcontextprotocol/client")).toBeGreaterThan(0);
  });

  it("nothing outside src/feasibility imports the feasibility probe or the CSP watcher (the production entry stays free of them)", () => {
    for (const i of imports.filter((x) => !x.file.replaceAll("\\", "/").startsWith("feasibility/"))) expect(i.spec, `${i.file}`).not.toMatch(/feasibility/);
  });

  it("exports no Pi or MCP type from the Pi adapter's public surface or the domain ports it implements", () => {
    for (const f of ["adapters/pi/index.ts", "domain/agent.ts", "domain/model.ts", "domain/schema.ts"]) {
      expect(readFileSync(join(SRC, f), "utf8"), f).not.toMatch(/@earendil-works|@modelcontextprotocol/);
    }
  });
});
