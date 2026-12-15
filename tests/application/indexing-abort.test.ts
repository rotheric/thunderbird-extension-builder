// Class (vi): "cancel jobs" and "Clear index" wait for the work in flight, and that work awaits the Thunderbird API. A host call that never settles (a messages.query
// that never answers) must not keep `cancelAll` or `clear` from settling: the mail adapters end with the signal of the operation they serve.
import { describe, expect, it } from "vitest";
import { INDEX_WORKFLOW_ID } from "../../src/application";
import type { VectorStore } from "../../src/domain";
import { rig } from "./index-rig";

const never = <T>(): Promise<T> => new Promise<T>(() => {});
const settlesWithin = (promise: Promise<unknown>, ms = 2_000): Promise<boolean> =>
  Promise.race([promise.then(() => true, () => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);
const until = async (r: ReturnType<typeof rig>, condition: () => boolean) => {
  for (let i = 0; i < 100 && !condition(); i++) await r.flush();
  expect(condition()).toBe(true);
};

/** From now on `messages.query` never answers; counts the calls it received. */
function hangQueries(r: ReturnType<typeof rig>): { calls: () => number } {
  let calls = 0;
  r.mailbox.messages.query = () => (calls++, never());
  return { calls: () => calls };
}

describe("a never-settling messages.query does not block cancelAll or clear", () => {
  it("a direct indexMessages (the resolver read of its batch hangs): cancelAll settles and the call ends", async () => {
    const r = rig();
    r.addMessages(3);
    const refs = await r.refsOf();
    const hung = hangQueries(r);
    const batch = r.indexing.indexMessages(refs, { actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID) });
    const ended = batch.then(() => "done", () => "rejected");
    await until(r, () => hung.calls() > 0);
    expect(await settlesWithin(r.indexing.cancelAll())).toBe(true);
    expect(await settlesWithin(ended)).toBe(true);
  });

  it("a direct indexMessages: clear (Clear index) settles and the call ends", async () => {
    const r = rig();
    r.addMessages(3);
    const refs = await r.refsOf();
    const hung = hangQueries(r);
    const ended = r.indexing.indexMessages(refs, { actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID) }).then(() => "done", () => "rejected");
    await until(r, () => hung.calls() > 0);
    expect(await settlesWithin(r.indexing.clear())).toBe(true);
    expect(await settlesWithin(ended)).toBe(true);
    expect(await r.vectors.count()).toBe(0);
  });

  it("a scan (its resolver read hangs): cancelAll settles", async () => {
    const r = rig();
    r.addMessages(3);
    await r.indexing.indexMessages(await r.refsOf(), { actions: r.guarded.forWorkflow(INDEX_WORKFLOW_ID) });
    expect(await r.vectors.count()).toBe(3);
    const hung = hangQueries(r);
    const ended = r.indexing.scan({ actions: r.interactive() }).then(() => "done", () => "rejected");
    await until(r, () => hung.calls() > 0);
    expect(await settlesWithin(r.indexing.cancelAll())).toBe(true);
    expect(await settlesWithin(ended)).toBe(true);
  });

  /** A job whose first batch reaches `#stillInScope` (the vector lookup that precedes it is the signal) while the host's messages.query no longer answers. */
  function jobAtStillInScope() {
    let reached = false;
    const r = rig({
      wrapVectors: (inner: VectorStore) =>
        new Proxy(inner, {
          get(target, key) {
            const value = Reflect.get(target, key, target) as unknown;
            if (key !== "findByContentHash" || typeof value !== "function") return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
            return async (...args: unknown[]) => {
              reached = true;
              r.mailbox.messages.query = () => (hungQueries++, never<never>());
              return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
            };
          },
        }),
    });
    let hungQueries = 0;
    return { r, reached: () => reached, hungQueries: () => hungQueries };
  }

  it("a job batch whose #stillInScope read hangs: cancelAll settles and the job is cancelled", async () => {
    const { r, hungQueries } = jobAtStillInScope();
    r.addMessages(3);
    const started = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (started.status !== "started") throw new Error("not started");
    await until(r, () => hungQueries() > 0);
    expect(await settlesWithin(r.indexing.cancelAll())).toBe(true);
    expect((await r.jobs.get(started.job.id))!.status).toBe("cancelled");
  });

  it("a job batch whose #stillInScope read hangs: clear (Clear index) settles and leaves nothing", async () => {
    const { r, hungQueries } = jobAtStillInScope();
    r.addMessages(3);
    const started = await r.indexing.start({ scope: r.scope() }, r.interactive());
    if (started.status !== "started") throw new Error("not started");
    await until(r, () => hungQueries() > 0);
    expect(await settlesWithin(r.indexing.clear())).toBe(true);
    expect(await r.jobs.get(started.job.id)).toBeUndefined();
    expect(await r.vectors.count()).toBe(0);
  });
});
