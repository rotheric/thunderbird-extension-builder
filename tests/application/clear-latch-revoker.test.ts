// S25: the only latch-exempt write is a revocation, and it is a capability: `ClearLatch.revoker()` hands it out once (the composition gives it to
// WorkflowGrants), so no other code can make a write the clear latch does not refuse. A revocation is drained like every write.
import { describe, expect, it } from "vitest";
import { ClearLatch } from "../../src/application";

describe("ClearLatch revocation capability", () => {
  it("has no public bypass: the latch itself offers only the refused write", () => {
    const latch = new ClearLatch();
    expect("revocation" in latch).toBe(false);
  });

  it("hands its revoker out once", () => {
    const latch = new ClearLatch();
    const revoke = latch.revoker();
    expect(typeof revoke).toBe("function");
    expect(() => latch.revoker()).toThrow(/already/);
  });

  it("a revocation is not refused while a clear holds the latch, and the clear's drain waits for it", async () => {
    const latch = new ClearLatch();
    const revoke = latch.revoker();
    const release = latch.hold("all");
    await expect(latch.write(async () => "refused")).rejects.toThrow();
    let finish!: () => void;
    const writing = revoke(() => new Promise<string>((r) => (finish = () => r("written"))));
    let drained = false;
    const draining = latch.drainWrites().then(() => (drained = true));
    await new Promise((r) => setTimeout(r, 5));
    expect(drained).toBe(false);
    finish();
    expect(await writing).toBe("written");
    await draining;
    expect(drained).toBe(true);
    release();
  });

  it("the composition has claimed it for the host's grants", () => {
    // Every background composition builds one latch and gives its revoker to WorkflowGrants at once: there is none left to take.
    const source = (require("node:fs") as typeof import("node:fs")).readFileSync(require("node:path").join(__dirname, "..", "..", "src", "composition.ts"), "utf8") as string;
    expect(source.match(/latch\.revoker\(\)/g) ?? []).toHaveLength(1);
    expect(source).toMatch(/revoke:\s*latch\.revoker\(\)/);
  });
});
