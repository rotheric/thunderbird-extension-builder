// (xxii) A transient check ("is the latch held?") misses a clear that started and finished between two check points; the generation does not.
import { describe, expect, it } from "vitest";
import { ClearLatch, observeClear, type ClearGate } from "../../src/application";

describe("ClearLatch.generation and observeClear", () => {
  it("every hold, whatever its reason and however it ends, moves the generation; a release does not", () => {
    const latch = new ClearLatch();
    const start = latch.generation();
    const releaseIndex = latch.hold("index");
    const releaseAll = latch.hold();
    expect(latch.generation()).toBe(start + 2);
    releaseIndex();
    releaseIndex();
    releaseAll();
    expect(latch.generation()).toBe(start + 2);
  });

  it("an observation sees a clear that started and ended after it, but not one that ended before it", () => {
    const latch = new ClearLatch();
    latch.hold("all")();
    const cleared = observeClear(latch);
    expect(cleared()).toBe(false);
    latch.hold("index")();
    expect(latch.held()).toBe(false);
    expect(cleared()).toBe(true);
  });

  it("an observation made while a clear holds the latch is true until it is released, then false", () => {
    const latch = new ClearLatch();
    const release = latch.hold("all");
    const cleared = observeClear(latch);
    expect(cleared()).toBe(true);
    release();
    expect(cleared()).toBe(false);
  });

  it("a gate that cannot count falls back to held(); no gate observes nothing", () => {
    let held = false;
    const gate: ClearGate = { held: () => held };
    const cleared = observeClear(gate);
    expect(cleared()).toBe(false);
    held = true;
    expect(cleared()).toBe(true);
    expect(observeClear(undefined)()).toBe(false);
  });
});
