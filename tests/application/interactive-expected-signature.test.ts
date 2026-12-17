// AC-HARD-1: an interactive model send is bound to the destination the page displayed, not only when the request starts. The executor's and the
// agent's model binding take the expected signature, compare it when the client is built and again before every fetch (a 429 retry included):
// another model saved meanwhile is refused as `destination_changed`, and nothing reaches the old or the new endpoint after the change.
import { describe, expect, it } from "vitest";
import { MODEL_SETTINGS_KEYS, modelSignature, type ModuleContext } from "../../src/application";
import { sse, streamResponse } from "../adapters/pi/recorded";
import { world } from "./onboarding-rig";

const origin = "https://gen.example.test";
const request = { input: "mail", instructions: "classify", schema: { jsonSchema: { type: "object" }, parse: () => ({ ok: true as const, value: true }) }, options: { maxRetries: 0 } };

const noJson = (): Response => streamResponse([sse.role(), sse.text("not json"), sse.finish("stop"), sse.usage(), sse.done()]);

/** A background whose probe module hands out its context; the generative model configured and permitted. `rateLimited`: every answer is a 429. `onAsk`: called as each request arrives (answered with no JSON). */
function fixture(options: { rateLimited?: boolean; onSleep?: () => void; onAsk?: () => void } = {}) {
  const w = world(options.rateLimited ? { fetchRoutes: { [origin]: () => new Response("{}", { status: 429, headers: { "retry-after": "1" } }) } } : options.onAsk ? { fetchRoutes: { [origin]: () => (options.onAsk!(), noJson()) } } : {});
  w.configure(w.defaultGenerative);
  w.origins.granted.add(`${origin}/*`);
  let ctx!: ModuleContext;
  const c = w.startBackground({ sleep: async () => options.onSleep?.(), modules: [(context) => ((ctx = context), { id: "probe" })] });
  const shown = modelSignature(w.defaultGenerative);
  // Another model id at the same endpoint: another destination.
  const other = { ...w.defaultGenerative, model: "gen-2" };
  return { w, c, ctx: () => ctx, shown, other };
}

describe("an interactive prompt bound to the displayed destination", () => {
  it("is refused when another model is configured when the request starts: nothing is sent", async () => {
    const { w, c, ctx, shown, other } = fixture();
    w.configure(other);
    const result = await ctx().promptExecutor.runOne({ ...request, actions: c.guarded.interactive(), expectedSignature: shown });
    expect(result).toMatchObject({ status: "error", error: { kind: "destination_changed" }, attempts: 0, sent: false });
    expect(w.fetchDouble.requests).toHaveLength(0);
  });

  it("is refused when another model is saved after the request started and before the send: nothing is sent", async () => {
    const { w, c, ctx, shown, other } = fixture();
    // `render` runs after the model binding and before the item's send: the configuration changes in between.
    const run = ctx().promptExecutor.run({ ...request, items: ["mail"], render: (item: string) => (w.configure(other), item), actions: c.guarded.interactive(), expectedSignature: shown });
    const { results } = await run.result;
    expect(results[0]).toMatchObject({ status: "error", error: { kind: "destination_changed" }, sent: false });
    expect(w.fetchDouble.requests).toHaveLength(0);
  });

  it("is refused between a first attempt and its retry: the retry is not sent, and the item fails, not as a network error, as one that was sent", async () => {
    const holder: { w?: ReturnType<typeof fixture>["w"]; other?: ReturnType<typeof fixture>["other"] } = {};
    const f = fixture({ rateLimited: true, onSleep: () => holder.w!.configure(holder.other!) });
    Object.assign(holder, { w: f.w, other: f.other });
    const result = await f.ctx().promptExecutor.runOne({ ...request, actions: f.c.guarded.interactive(), expectedSignature: f.shown });
    expect(result).toMatchObject({ status: "error", error: { kind: "destination_changed" }, sent: true });
    expect(f.w.fetchDouble.requests).toHaveLength(1);
  });

  it("is refused before a re-ask: the invalid answer's request was sent, the re-ask is not, and the item reports it was sent", async () => {
    const holder: { w?: ReturnType<typeof fixture>["w"]; other?: ReturnType<typeof fixture>["other"] } = {};
    const f = fixture({ onAsk: () => holder.w!.configure(holder.other!) });
    Object.assign(holder, { w: f.w, other: f.other });
    const result = await f.ctx().promptExecutor.runOne({ ...request, options: { maxRetries: 1 }, actions: f.c.guarded.interactive(), expectedSignature: f.shown });
    expect(result).toMatchObject({ status: "error", error: { kind: "destination_changed" }, attempts: 2, sent: true });
    expect(f.w.fetchDouble.requests).toHaveLength(1);
  });

  it("is refused as a changed destination, not as an unconfigured model, when the configuration shown was removed: nothing is sent", async () => {
    const { w, c, ctx, shown } = fixture();
    w.storage.data.delete(MODEL_SETTINGS_KEYS.generative);
    const result = await ctx().promptExecutor.runOne({ ...request, actions: c.guarded.interactive(), expectedSignature: shown });
    expect(result).toMatchObject({ status: "error", error: { kind: "destination_changed" }, attempts: 0, sent: false });
    expect(w.fetchDouble.requests).toHaveLength(0);
  });

  it("sends to the displayed destination when it is still the configured one", async () => {
    const { w, c, ctx, shown } = fixture();
    const result = await ctx().promptExecutor.runOne({ ...request, actions: c.guarded.interactive(), expectedSignature: shown });
    // The default reply is no JSON: the item was sent, and failed validation.
    expect(result.status).toBe("invalid_output");
    expect(w.fetchDouble.requests).toHaveLength(1);
  });
});

// The filter's model field: another model id of the configured provider, typed on the page next to the destination it shows. The bound
// destination is the one shown with that model id: the configuration a send goes to is compared with it, and the configuration shown must
// still be the one stored, when the client is built and before every fetch.
describe("an interactive prompt with a model override", () => {
  const override = "gen-override";
  const modelsAsked = (w: ReturnType<typeof fixture>["w"]) => w.fetchDouble.requests.map((r) => r.body?.model);

  it("is sent to the override model at the destination shown, while the configuration shown is the stored one", async () => {
    const { w, c, ctx, shown } = fixture();
    const result = await ctx().promptExecutor.runOne({ ...request, model: override, actions: c.guarded.interactive(), expectedSignature: shown });
    expect(result.status).toBe("invalid_output");
    expect(modelsAsked(w)).toEqual([override]);
  });

  it("is refused when the configuration shown was replaced, even by the override model itself: nothing is sent", async () => {
    const { w, c, ctx, shown } = fixture();
    w.configure({ ...w.defaultGenerative, model: override });
    const result = await ctx().promptExecutor.runOne({ ...request, model: override, actions: c.guarded.interactive(), expectedSignature: shown });
    expect(result).toMatchObject({ status: "error", error: { kind: "destination_changed" }, sent: false });
    expect(w.fetchDouble.requests).toHaveLength(0);
  });

  it("is refused when another model is saved after the client was built and before the send: nothing is sent", async () => {
    const { w, c, ctx, shown, other } = fixture();
    const run = ctx().promptExecutor.run({ ...request, model: override, items: ["mail"], render: (item: string) => (w.configure(other), item), actions: c.guarded.interactive(), expectedSignature: shown });
    expect((await run.result).results[0]).toMatchObject({ status: "error", error: { kind: "destination_changed" }, sent: false });
    expect(w.fetchDouble.requests).toHaveLength(0);
  });
});

describe("an interactive prompt while host permissions are removed", () => {
  // `render` runs after the client is built and before the item's send: the removal event is delivered in between.
  const sendAfterRemoving = async (removed: string) => {
    const { w, c, ctx, shown } = fixture();
    const run = ctx().promptExecutor.run({ ...request, items: ["mail"], render: (item: string) => (w.events.removed({ origins: [removed] }), item), actions: c.guarded.interactive(), expectedSignature: shown });
    return { w, results: (await run.result).results };
  };

  it("still sends when an unrelated origin is removed", async () => {
    const { w, results } = await sendAfterRemoving("https://unrelated.example.test/*");
    expect(results[0]?.status).toBe("invalid_output");
    expect(w.fetchDouble.requests).toHaveLength(1);
  });

  it.each([`${origin}/*`, "<all_urls>", "https://*/*"])("is refused when %s, which covers the destination, is removed: nothing is sent", async (removed) => {
    const { w, results } = await sendAfterRemoving(removed);
    expect(results[0]).toMatchObject({ status: "error", error: { kind: "permission_denied" } });
    expect(w.fetchDouble.requests).toHaveLength(0);
  });
});

describe("an interactive agent run bound to the displayed destination", () => {
  it("rejects its start when another model is configured: nothing is sent", async () => {
    const { w, c, ctx, shown, other } = fixture();
    w.configure(other);
    await expect(ctx().agent.start({ prompt: "hi", actions: c.guarded.interactive(), expectedSignature: shown })).rejects.toMatchObject({ kind: "destination_changed" });
    expect(w.fetchDouble.requests).toHaveLength(0);
  });

  it("ends with a destination_changed failure when another model is saved before a retry: the retry is not sent", async () => {
    const holder: { w?: ReturnType<typeof fixture>["w"]; other?: ReturnType<typeof fixture>["other"] } = {};
    const f = fixture({ rateLimited: true, onSleep: () => holder.w!.configure(holder.other!) });
    Object.assign(holder, { w: f.w, other: f.other });
    const run = await f.ctx().agent.start({ prompt: "hi", actions: f.c.guarded.interactive(), expectedSignature: f.shown });
    const result = await run.result;
    expect(result).toMatchObject({ status: "error", failure: { kind: "destination_changed" } });
    expect(f.w.fetchDouble.requests).toHaveLength(1);
  });
});
