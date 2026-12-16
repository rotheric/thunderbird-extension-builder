// The confirmation relay (S14): a confirm-class action inside a page's module request asks THAT page (`tbas.confirm` naming the request id), which
// answers only for requests it has in flight, with its own dialog, closed when the request settles; interim results (`tbas.progress`) reach the
// listener of the request they name and are never answered.
import { describe, expect, it } from "vitest";
import { CONFIRM_MESSAGE, PROGRESS_MESSAGE, PageRelay, TAG_PERMISSIONS, READ_PERMISSIONS, relayConfirmation, type ModuleFactory } from "../../src/application";
import type { ConfirmationRequest, JsonValue, MailRef, UserConfirmation } from "../../src/domain";
import { refsOf, world } from "./onboarding-rig";

const ask: ConfirmationRequest = { kind: "tag", tagKey: "work", tagName: "work", count: 1, created: false } as unknown as ConfirmationRequest;

/** A page confirmation that records what it was asked and answers `answer` (or waits for its signal when `answer` is "wait"). */
function recording(answer: boolean | "wait" = true) {
  const asks: Array<{ request: ConfirmationRequest; signal?: AbortSignal }> = [];
  const confirmation: UserConfirmation = {
    confirm: (request, options) => {
      asks.push({ request, ...(options?.signal ? { signal: options.signal } : {}) });
      if (answer !== "wait") return Promise.resolve(answer);
      return new Promise((resolve) => options?.signal?.addEventListener("abort", () => resolve(true), { once: true }));
    },
  };
  return { asks, confirmation };
}

describe("relayConfirmation (background side)", () => {
  it.each<[string, unknown, boolean]>([
    ["an explicit approval", { approved: true }, true],
    ["a decline", { approved: false }, false],
    ["a truthy non-boolean", { approved: "yes" }, false],
    ["no answer (no page has the request)", undefined, false],
    ["a non-object", true, false],
    ["an array", [{ approved: true }], false],
  ])("approves only on `{ approved: true }`: %s", async (_name, answer, approved) => {
    const sent: unknown[] = [];
    const relay = relayConfirmation(async (message) => (sent.push(message), answer), "m-1");
    expect(await relay.confirm(ask)).toBe(approved);
    expect(sent).toEqual([{ type: CONFIRM_MESSAGE, request: "m-1", ask }]);
  });

  it("a failed send, or a signal that aborts before or while it waits, declines", async () => {
    expect(await relayConfirmation(async () => Promise.reject(new Error("no receiver")), "m-1").confirm(ask)).toBe(false);
    let sends = 0;
    expect(await relayConfirmation(async () => (sends++, { approved: true }), "m-1").confirm(ask, { signal: AbortSignal.abort() })).toBe(false);
    expect(sends).toBe(0);
    const controller = new AbortController();
    const pending = relayConfirmation(() => new Promise(() => {}), "m-1").confirm(ask, { signal: controller.signal });
    controller.abort();
    expect(await pending).toBe(false);
  });

  it("sends a copy of the request: the confirmation shown cannot alter what the caller holds", async () => {
    const request = structuredClone(ask);
    await relayConfirmation(async (message) => (((message as { ask: { tagKey: string } }).ask.tagKey = "changed"), { approved: true }), "m-1").confirm(request);
    expect(request).toEqual(ask);
  });
});

describe("PageRelay (page side)", () => {
  it("answers `undefined` synchronously for a request it does not track, another message type, or a malformed message", () => {
    const relay = new PageRelay();
    const { asks, confirmation } = recording();
    relay.track("mine");
    for (const message of [{ type: CONFIRM_MESSAGE, request: "theirs", ask }, { type: "tbas.other", request: "mine", ask }, { type: CONFIRM_MESSAGE, ask }, null, "tbas.confirm", [{ type: CONFIRM_MESSAGE, request: "mine" }]]) {
      expect(relay.answer(message, confirmation)).toBeUndefined();
    }
    expect(asks).toEqual([]);
  });

  it("asks its dialog for a tracked request and relays the answer", async () => {
    const relay = new PageRelay();
    const yes = recording(true);
    const no = recording(false);
    relay.track("a");
    expect(await relay.answer({ type: CONFIRM_MESSAGE, request: "a", ask }, yes.confirmation)).toEqual({ approved: true });
    expect(await relay.answer({ type: CONFIRM_MESSAGE, request: "a", ask }, no.confirmation)).toEqual({ approved: false });
    expect(yes.asks.map((a) => a.request)).toEqual([ask]);
  });

  it.each<[string, unknown]>([["no ask", undefined], ["an unknown kind", { kind: "delete" }], ["a kind that is not a string", { kind: 1 }], ["an array", ["tag"]]])("declines without asking for %s", async (_name, given) => {
    const relay = new PageRelay();
    const { asks, confirmation } = recording(true);
    relay.track("a");
    expect(await relay.answer({ type: CONFIRM_MESSAGE, request: "a", ask: given }, confirmation)).toEqual({ approved: false });
    expect(asks).toEqual([]);
  });

  it("a dialog that throws declines", async () => {
    const relay = new PageRelay();
    relay.track("a");
    expect(await relay.answer({ type: CONFIRM_MESSAGE, request: "a", ask }, { confirm: async () => Promise.reject(new Error("closed")) })).toEqual({ approved: false });
  });

  it("the dialog's signal aborts when the request settles, and an approval given after that is a decline", async () => {
    const relay = new PageRelay();
    const { asks, confirmation } = recording("wait");
    const end = relay.track("a");
    const answer = relay.answer({ type: CONFIRM_MESSAGE, request: "a", ask }, confirmation);
    expect(asks[0]!.signal!.aborted).toBe(false);
    end();
    expect(asks[0]!.signal!.aborted).toBe(true);
    expect(await answer).toEqual({ approved: false }); // the dialog resolved `true` on abort: too late
    expect(relay.answer({ type: CONFIRM_MESSAGE, request: "a", ask }, confirmation)).toBeUndefined();
  });

  it("an ended registration's end, called again after the id was tracked anew, leaves the new one tracked", () => {
    const relay = new PageRelay();
    const first = relay.track("a");
    first();
    relay.track("a");
    first();
    expect(relay.answer({ type: CONFIRM_MESSAGE, request: "a", ask }, recording().confirmation)).toBeDefined();
  });

  it("delivers progress to the listener of the request it names, as a copy, never answering it", () => {
    const relay = new PageRelay();
    const a: JsonValue[] = [];
    const b: JsonValue[] = [];
    relay.track("a", (data) => void a.push(data));
    relay.track("b", (data) => void b.push(data));
    relay.track("c");
    const data = { n: [1] };
    expect(relay.answer({ type: PROGRESS_MESSAGE, request: "a", data }, recording().confirmation)).toBeUndefined();
    data.n.push(2);
    expect(relay.answer({ type: PROGRESS_MESSAGE, request: "b", data: "x" }, recording().confirmation)).toBeUndefined();
    expect(relay.answer({ type: PROGRESS_MESSAGE, request: "a", data: 2 }, recording().confirmation)).toBeUndefined();
    expect(relay.answer({ type: PROGRESS_MESSAGE, request: "c", data: 3 }, recording().confirmation)).toBeUndefined(); // no listener: dropped
    expect(relay.answer({ type: PROGRESS_MESSAGE, request: "gone", data: 4 }, recording().confirmation)).toBeUndefined();
    expect(a).toEqual([{ n: [1] }, 2]);
    expect(b).toEqual(["x"]);
  });

  it("a listener that throws does not stop later progress", () => {
    const relay = new PageRelay();
    const got: JsonValue[] = [];
    relay.track("a", (data) => {
      got.push(data);
      if (data === 1) throw new Error("view failed");
    });
    relay.answer({ type: PROGRESS_MESSAGE, request: "a", data: 1 }, recording().confirmation);
    relay.answer({ type: PROGRESS_MESSAGE, request: "a", data: 2 }, recording().confirmation);
    expect(got).toEqual([1, 2]);
  });

  it("tracking(send) tracks a message with a string id while its answer is pending (with its listener), and nothing else", async () => {
    const relay = new PageRelay();
    const got: JsonValue[] = [];
    let release!: (value: unknown) => void;
    const send = (message: unknown) => (typeof (message as { id?: unknown }).id === "string" ? new Promise((resolve) => (release = resolve)) : Promise.resolve("untracked"));
    const tracked = relay.tracking(send);
    const confirmation = recording().confirmation;
    expect(await tracked({ type: "tbas.module.m.run", id: 7 })).toBe("untracked");
    expect(relay.answer({ type: CONFIRM_MESSAGE, request: "7", ask }, confirmation)).toBeUndefined();
    const pending = tracked({ type: "tbas.module.m.run", id: "m-1" }, { onProgress: (data) => void got.push(data) });
    relay.answer({ type: PROGRESS_MESSAGE, request: "m-1", data: "p" }, confirmation);
    expect(relay.answer({ type: CONFIRM_MESSAGE, request: "m-1", ask }, confirmation)).toBeDefined();
    release({ ok: true });
    expect(await pending).toEqual({ ok: true });
    expect(got).toEqual(["p"]);
    expect(relay.answer({ type: CONFIRM_MESSAGE, request: "m-1", ask }, confirmation)).toBeUndefined();
    // A rejected send ends the tracking too.
    const failing = relay.tracking(() => Promise.reject(new Error("no background")));
    await expect(failing({ type: "tbas.module.m.run", id: "m-2" })).rejects.toThrow("no background");
    expect(relay.answer({ type: CONFIRM_MESSAGE, request: "m-2", ask }, confirmation)).toBeUndefined();
  });
});

describe("a confirm-class action in a page's request, end to end (background and pages composed over one world)", () => {
  /** A module whose request tags the ref it is given with the user's key "work" (confirm-class under the interactive policy). */
  const tagger: ModuleFactory = () => ({
    id: "tagger",
    requests: {
      handle: async (request, ctx) => {
        const ref = request.ref as unknown as MailRef;
        return { status: (await ctx.actions.mail.addTag([ref], "work")).status };
      },
    },
  });

  const setup = async () => {
    const w = world();
    w.mailPermissions.grantRead();
    for (const p of [...TAG_PERMISSIONS, ...READ_PERMISSIONS]) w.mailPermissions.granted.add(p);
    w.startBackground({ modules: [tagger] });
    const [ref] = await refsOf(w, [w.uids.inbox[0]!]);
    return { w, ref: ref! };
  };
  const request = (page: ReturnType<ReturnType<typeof world>["startPage"]>, ref: MailRef) => page.modules.contexts().get("tagger")!.background.request("tag", { ref: ref as unknown as JsonValue } as Record<string, JsonValue>);

  it("asks the requesting page's dialog with the action's details; a decline there leaves the message untagged although the background's own confirmation would approve", async () => {
    const { w, ref } = await setup();
    const page = recording(false);
    const app = w.startPage({ modules: [tagger], confirmation: page.confirmation });
    expect(await request(app, ref)).toEqual({ status: "denied" });
    expect(page.asks.map((a) => a.request)).toEqual([expect.objectContaining({ kind: "tag" })]);
    expect(w.mailbox.tagsOf(w.uids.inbox[0]!)).toEqual([]);
  });

  it("an approval in the requesting page tags the message", async () => {
    const { w, ref } = await setup();
    const page = recording(true);
    const app = w.startPage({ modules: [tagger], confirmation: page.confirmation });
    expect(await request(app, ref)).toEqual({ status: "ok" });
    expect(page.asks).toHaveLength(1);
    expect(w.mailbox.tagsOf(w.uids.inbox[0]!)).toEqual(["work"]);
  });

  it("with two pages open only the page that sent the request is asked (the other one, opened first, does not answer)", async () => {
    const { w, ref } = await setup();
    const bystander = recording(true);
    const requester = recording(false);
    w.startPage({ modules: [tagger], confirmation: bystander.confirmation });
    const app = w.startPage({ modules: [tagger], confirmation: requester.confirmation });
    expect(await request(app, ref)).toEqual({ status: "denied" });
    expect(bystander.asks).toEqual([]);
    expect(requester.asks).toHaveLength(1);
    expect(w.mailbox.tagsOf(w.uids.inbox[0]!)).toEqual([]);
  });
});

describe("request ids are unique across pages (two page realms cannot collide)", () => {
  it("two independently loaded pages, at the same millisecond, mint different ids for their first request", async () => {
    const { vi } = await import("vitest");
    const ids: string[] = [];
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      for (let page = 0; page < 2; page++) {
        vi.resetModules();
        const { bindBackground } = await import("../../src/application/module-background");
        const services = { send: async (message: { id?: string }) => (ids.push(String(message.id)), { ok: true }) } as never;
        await bindBackground(services, () => "briefing", () => false).request("status");
      }
    } finally {
      now.mockRestore();
      vi.resetModules();
    }
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toEqual(ids[1]);
    for (const id of ids) expect(id).toMatch(/^briefing-[0-9a-f-]{36}$/);
  });

  it("PageRelay refuses to track an id it already tracks, and `tracking` rejects such a send without sending it", async () => {
    const relay = new PageRelay();
    const end = relay.track("m-1");
    expect(() => relay.track("m-1")).toThrow(/already/);
    const sent: unknown[] = [];
    const send = relay.tracking(async (message) => (sent.push(message), { ok: true }));
    await expect(send({ type: "tbas.module.m.x", id: "m-1" })).rejects.toThrow(/already/);
    expect(sent).toEqual([]);
    // The first registration is untouched: it still answers, and once it ends the id may be used again.
    expect(relay.answer({ type: CONFIRM_MESSAGE, request: "m-1", ask }, { confirm: async () => true })).toBeDefined();
    end();
    await expect(send({ type: "tbas.module.m.x", id: "m-1" })).resolves.toEqual({ ok: true });
  });
});
