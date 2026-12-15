// AC-FEAS-2 against REAL builds: the project's own vite.config.ts (TBAS_* redirected into a temp
// dir) builds an extra entry that imports something forbidden, and check:bundle must fail on the
// record the build itself wrote. The seeded negatives in check-bundle.test.ts prove each rule on a
// hand-written record; these prove the build records what the rules read.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkBundle } from "../../scripts/check-bundle.mjs";
import { buildRealProject } from "./helpers";

interface RealCase {
  name: string;
  source: string;
  code: string;
  /** Text the violation message must contain (names the module or the importer). */
  mentions: string;
}

const CASES: RealCase[] = [
  { name: "node:fs", source: `import fs from "node:fs";\nconsole.log(fs.readFileSync);\n`, code: "NODE_BUILTIN_IMPORT", mentions: "inject.js" },
  { name: "MCP stdio client transport", source: `import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";\nconsole.log(StdioClientTransport);\n`, code: "MCP_FORBIDDEN_MODULE", mentions: "@modelcontextprotocol/client/dist/stdio" },
  { name: "MCP validators/ajv", source: `import * as ajv from "@modelcontextprotocol/client/validators/ajv";\nconsole.log(ajv);\n`, code: "AJV_IN_BUNDLE", mentions: "ajv" },
  { name: "@modelcontextprotocol/server", source: `import * as server from "@modelcontextprotocol/server";\nconsole.log(server);\n`, code: "MCP_FORBIDDEN_MODULE", mentions: "@modelcontextprotocol/server" },
  { name: "pi-ai /compat", source: `import * as compat from "@earendil-works/pi-ai/compat";\nconsole.log(compat);\n`, code: "PI_FORBIDDEN_SUBPATH", mentions: "@earendil-works/pi-ai/dist/compat" },
  // New edge-allowlist rule: /providers/faux passes the deny-list (it is deliberately let through
  // there), so only the import-edge allowlist stops own code from importing it.
  { name: "pi-ai /providers/faux imported by own code", source: `import * as faux from "@earendil-works/pi-ai/providers/faux";\nconsole.log(faux);\n`, code: "PI_IMPORT_EDGE_FORBIDDEN", mentions: "providers/faux.js" },
  { name: "pi-ai root imported as a value by own code", source: `import * as pi from "@earendil-works/pi-ai";\nconsole.log(pi);\n`, code: "PI_IMPORT_EDGE_FORBIDDEN", mentions: "the pi-ai root as a value" },
  // The MCP client imported directly, bypassing src/adapters/mcp/client.ts: no zod-jitless guard in the chunk.
  { name: "MCP client imported without the zod-jitless guard", source: `import { Client } from "@modelcontextprotocol/client";\nconsole.log(Client);\n`, code: "ZOD_JITLESS_ORDER", mentions: "src/adapters/mcp/zod-jitless.ts" },
  // The same rules reached through dynamic import(): the module graph records those edges
  // separately (dynamicImporters), and every rule must read them.
  { name: "dynamic import(\"node:fs\") and import(\"path\")", source: `const a = await import("node:fs");\nconst b = await import("path");\nconsole.log(a.readFileSync, b.join);\n`, code: "NODE_BUILTIN_IMPORT", mentions: "inject.js" },
  { name: "dynamic import of the MCP stdio client transport", source: `const m = await import("@modelcontextprotocol/client/stdio");\nconsole.log(m.StdioClientTransport);\n`, code: "MCP_FORBIDDEN_MODULE", mentions: "@modelcontextprotocol/client/dist/stdio" },
  { name: "dynamic import of MCP validators/ajv", source: `const m = await import("@modelcontextprotocol/client/validators/ajv");\nconsole.log(m);\n`, code: "AJV_IN_BUNDLE", mentions: "ajv" },
  { name: "dynamic import of @modelcontextprotocol/server", source: `const m = await import("@modelcontextprotocol/server");\nconsole.log(m);\n`, code: "MCP_FORBIDDEN_MODULE", mentions: "@modelcontextprotocol/server" },
  { name: "dynamic import of pi-ai /compat", source: `const m = await import("@earendil-works/pi-ai/compat");\nconsole.log(m);\n`, code: "PI_FORBIDDEN_SUBPATH", mentions: "@earendil-works/pi-ai/dist/compat" },
  { name: "dynamic import of pi-ai /providers/faux by own code", source: `const m = await import("@earendil-works/pi-ai/providers/faux");\nconsole.log(m);\n`, code: "PI_IMPORT_EDGE_FORBIDDEN", mentions: "dynamically imports" },
  { name: "dynamic import of the pi-ai root by own code", source: `const m = await import("@earendil-works/pi-ai");\nconsole.log(m);\n`, code: "PI_IMPORT_EDGE_FORBIDDEN", mentions: "the pi-ai root as a value" },
  { name: "dynamic import of the MCP client without the zod-jitless guard", source: `const m = await import("@modelcontextprotocol/client");\nconsole.log(m.Client);\n`, code: "ZOD_JITLESS_ORDER", mentions: "src/adapters/mcp/zod-jitless.ts" },
];

describe("check:bundle on real builds with a forbidden import injected (AC-FEAS-2)", () => {
  for (const c of CASES) {
    it(`fails on ${c.name} with ${c.code}`, async () => {
      const built = await buildRealProject({ inject: c.source });
      const hits = checkBundle(built.buildDir, { modulesFile: built.modulesFile }).filter((v) => v.code === c.code);
      expect(hits.length, JSON.stringify(checkBundle(built.buildDir, { modulesFile: built.modulesFile }))).toBeGreaterThan(0);
      expect(hits.map((h) => h.message).join("\n")).toContain(c.mentions);
    });
  }

  it("the faux case is the edge allowlist's own catch: the deny-list does not name it", async () => {
    const faux = CASES.find((c) => c.name.includes("faux"))!;
    const built = await buildRealProject({ inject: faux.source });
    const codes = new Set(checkBundle(built.buildDir, { modulesFile: built.modulesFile }).map((v) => v.code));
    expect(codes.has("PI_IMPORT_EDGE_FORBIDDEN")).toBe(true);
    expect(codes.has("PI_FORBIDDEN_SUBPATH")).toBe(false);
  });

  it("a dynamic built-in import is attributed to its importer in the record (builtinStubImporters)", async () => {
    const built = await buildRealProject({ inject: `const a = await import("node:fs");\nconst b = await import("path");\nconsole.log(a, b);\n` });
    const record = JSON.parse(readFileSync(built.modulesFile, "utf8"));
    expect(record.builtinStubImporters.some((i: string) => i.endsWith("/inject.js"))).toBe(true);
  });

  it("the build records import edges and per-chunk module order that the rules read", async () => {
    const built = await buildRealProject({ inject: CASES.find((c) => c.name.includes("faux"))!.source });
    const record = JSON.parse(readFileSync(built.modulesFile, "utf8"));
    const faux = Object.keys(record.importers).find((m) => m.endsWith("@earendil-works/pi-ai/dist/providers/faux.js"))!;
    expect(record.importers[faux].some((i: string) => i.endsWith("/inject.js"))).toBe(true);
    expect(Object.values(record.chunks).every((c: any) => Array.isArray(c.modules))).toBe(true);
  });
});
