import { expect, it } from "vitest";
import { BackgroundModuleHost, BackgroundRequests, ClearLatch, DefaultExecutionPolicy, type GuardedActions } from "../../src/application";
import { hostDeps } from "../doubles/ports";

class Preview extends BackgroundRequests<string> {
  readonly latch = new ClearLatch();
  readonly host: BackgroundModuleHost;
  actions?: GuardedActions;
  work: (signal: AbortSignal) => Promise<string> = async () => "preview";
  child?: Promise<void>;

  constructor(timeoutMs = 1000) {
    super("preview.", () => "forbidden", 1);
    const { guarded } = hostDeps(new DefaultExecutionPolicy());
    this.host = new BackgroundModuleHost({ authority: () => guarded.interactiveScope(), latch: this.latch, index: false, timeoutMs });
  }

  protected async route(request: Record<string, unknown>) {
    if (typeof request.id !== "string") return "invalid";
    if (request.type === "preview.cancel") {
      this.cancel(request.id);
      return "ok";
    }
    if (request.type !== "preview.load") return undefined;
    return this.dispatch(request.id, () => "busy", (signal) => this.host.run<string>(signal, (reason) => reason, async ({ actions, operation }) => {
      this.actions = actions;
      if (this.child) operation.track(this.child);
      return this.work(operation.signal);
    }));
  }
}

const load = { type: "preview.load", id: "p" };
const stop = { type: "preview.cancel", id: "p" };
const stalled = () => new Promise<string>(() => {});

it("isolates module routes and rejects untrusted starts and cancels", async () => {
  const preview = new Preview();
  expect(await preview.handle({ ...load, type: "other.load" }, true)).toBeUndefined();
  expect(await preview.handle(load, false)).toBe("forbidden");
  expect(preview.actions).toBeUndefined();
  preview.work = stalled;
  const pending = preview.handle(load, true);
  expect(await preview.handle(stop, false)).toBe("forbidden");
  expect(await preview.handle(load, true)).toBe("busy");
  expect(await preview.handle({ ...load, id: "second" }, true)).toBe("busy");
  expect(preview.actions?.isLive()).toBe(true);
  await preview.handle(stop, true);
  expect(await pending).toBe("cancelled");
  expect(preview.inFlight).toBe(0);
  expect(preview.actions?.isLive()).toBe(false);
  preview.work = async () => "new";
  expect(await preview.handle(load, true)).toBe("new");
});

it("times out even if an external read ignores abort and releases after exceptions", async () => {
  const preview = new Preview(20);
  preview.work = stalled;
  expect(await preview.handle(load, true)).toBe("timeout");
  expect(preview.actions?.isLive()).toBe(false);
  preview.work = async () => { throw new Error("offline"); };
  await expect(preview.handle(load, true)).rejects.toThrow("offline");
  expect(preview.inFlight).toBe(0);
  expect(preview.actions?.isLive()).toBe(false);
});

it("retains registration through child cleanup and discards results cleared during drain", async () => {
  const preview = new Preview();
  let finish!: () => void;
  preview.child = new Promise((resolve) => { finish = resolve; });
  const result = preview.handle(load, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(preview.actions?.isLive()).toBe(false);
  expect(preview.inFlight).toBe(1);
  preview.latch.hold("all")();
  finish();
  expect(await result).toBe("clearing");
  expect(preview.inFlight).toBe(0);
});

it("keeps a non-index consumer alive through index clear and aborts on global clear", async () => {
  const preview = new Preview();
  let signal!: AbortSignal;
  preview.work = (stop) => { signal = stop; return stalled(); };
  const result = preview.handle(load, true);
  preview.latch.hold("index")();
  expect(signal.aborted).toBe(false);
  preview.latch.hold("all")();
  expect(signal.aborted).toBe(true);
  expect(preview.actions?.isLive()).toBe(false);
  expect(await result).toBe("clearing");
  expect(preview.inFlight).toBe(0);
});
