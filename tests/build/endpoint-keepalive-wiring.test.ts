// The background's EndpointOps is built with the keep-alive: its bounded network operations must reach their own bound in a page the browser would
// otherwise stop while it only waits. (The seam is tested in tests/application/clear-endpoint-abort.test.ts; this pins the composition root's use of it.)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("composition: EndpointOps is built over keepAliveWhile", () => {
  it("the `new EndpointOps({...})` of the background passes keepAlive wrapping keepAliveWhile", () => {
    const source = readFileSync(join(__dirname, "..", "..", "src", "composition.ts"), "utf8");
    const call = source.split("\n").find((line) => line.includes("new EndpointOps("));
    expect(call).toBeDefined();
    expect(call).toMatch(/keepAlive:\s*\(work\)\s*=>\s*keepAliveWhile\(work\)/);
  });
});
